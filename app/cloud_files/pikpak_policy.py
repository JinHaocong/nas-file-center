"""PikPak download bounds and the runtime file budget shared by API processes."""

from __future__ import annotations

import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from threading import RLock
from time import monotonic

from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import CheckConstraint, text
from sqlalchemy.orm import Mapped, mapped_column

from app.config import Settings
from app.models import Base

from .pikpak_auth import PikPakError

_STABLE_SECONDS = 60
_RESTORED_SECONDS = 30
_CACHE_SECONDS = 0.5


class PikLimits(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    tasks: int = Field(ge=1, le=8)
    files: int = Field(ge=1, le=16)
    streams: int = Field(ge=1, le=8)
    auto: bool
    revision: int = Field(ge=0)


class PikPakPolicy(Base):
    __tablename__ = "pikpak_policy"
    __table_args__ = (
        CheckConstraint("id = 1"),
        CheckConstraint("tasks BETWEEN 1 AND 8"),
        CheckConstraint("files BETWEEN 1 AND 16"),
        CheckConstraint("streams BETWEEN 1 AND 8"),
        CheckConstraint("revision >= 0"),
        CheckConstraint("effective_files BETWEEN 1 AND files"),
        CheckConstraint("stage IN ('normal','draining','limited','recovering','restored')"),
        CheckConstraint("reason IN ('limit','timeout')"),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    tasks: Mapped[int]
    files: Mapped[int]
    streams: Mapped[int]
    auto: Mapped[bool]
    revision: Mapped[int]
    # Adaptive changes do not change the administrator's settings or their revision.
    effective_files: Mapped[int]
    stage: Mapped[str]
    reason: Mapped[str | None]
    next_step: Mapped[float | None]
    timeout_pending: Mapped[bool]

    def limits(self) -> dict:
        return {
            "tasks": self.tasks,
            "files": self.files,
            "streams": self.streams,
            "auto": self.auto,
            "revision": self.revision,
        }

    def snapshot(self) -> dict:
        return {
            **self.limits(),
            "stage": self.stage,
            "reason": self.reason,
            "effective_files": self.effective_files,
        }

    def reset(self) -> None:
        self.effective_files = self.files
        self.stage = "normal"
        self.reason = self.next_step = None
        self.timeout_pending = False

    def due(self, active_files: int, now: float) -> bool:
        if self.stage == "draining":
            return active_files <= self.effective_files
        return self.next_step is not None and now >= self.next_step

    def advance(self, now: float) -> None:
        if self.stage == "restored":
            self.reset()
        elif self.stage == "draining":
            self.stage = "limited"
            self.next_step = now + _STABLE_SECONDS
        else:
            # A restart or a long idle interval can grant at most one more slot per tick.
            self.effective_files += 1
            if self.effective_files == self.files:
                self.stage = "restored"
                self.reason = None
                self.next_step = now + _RESTORED_SECONDS
            else:
                self.stage = "recovering"
                self.next_step = now + _STABLE_SECONDS


class ParallelPolicy:
    """Only the elected runner ticks. API reads and updates use the same durable singleton."""

    def __init__(self, settings: Settings, sessions, *, clock: Callable[[], float] = time.time):
        self._settings = settings
        self._sessions = sessions
        self._clock = clock
        self._lock = RLock()
        self._cached: PikPakPolicy | None = None
        self._refresh_at = 0.0

    def _load(self, db) -> PikPakPolicy:
        row = db.get(PikPakPolicy, 1)
        if row is None:
            row = PikPakPolicy(id=1, tasks=2, files=4, auto=True, revision=0)
            row.reset()
        if row.revision == 0:
            # Preserve the deployment's PIKPAK_PARALLEL until the first explicit save.
            row.streams = self._settings.pikpak_parallel
        return row

    def _remember(self, row: PikPakPolicy) -> None:
        self._cached = row
        self._refresh_at = monotonic() + _CACHE_SECONDS

    def _read(self, *, fresh=False) -> PikPakPolicy:
        if not fresh and self._cached is not None and monotonic() < self._refresh_at:
            return self._cached
        with self._sessions() as db:
            row = self._load(db)
        self._remember(row)
        return row

    @contextmanager
    def _edit(self) -> Iterator[PikPakPolicy]:
        # Serialize first creation, stale revision checks and adaptive changes across processes.
        with self._sessions.begin() as db:
            db.execute(text("BEGIN IMMEDIATE"))
            row = self._load(db)
            yield row
            db.add(row)
            db.flush()
            db.expunge(row)
        self._remember(row)

    def snapshot(self) -> dict:
        with self._lock:
            return self._read(fresh=True).snapshot()

    def limits(self) -> dict:
        with self._lock:
            return self._read(fresh=True).limits()

    def save(self, payload: PikLimits) -> dict:
        with self._lock, self._edit() as row:
            if row.revision != payload.revision:
                raise PikPakError("PIKPAK_CONFLICT", "下载设置已被其他管理员修改，请刷新后再保存。")
            row.tasks = payload.tasks
            row.files = payload.files
            row.streams = payload.streams
            row.auto = payload.auto
            row.revision += 1
            if not row.auto or row.stage in ("normal", "restored") or row.files <= row.effective_files:
                row.reset()
            return row.limits()

    def report(self, code: str | None) -> None:
        """One report per completed file attempt. Do not write to SQLite for ordinary successes."""
        timeout = code == "PIKPAK_TIMEOUT"
        limited = code == "PIKPAK_LIMIT"
        unstable = code in ("PIKPAK_NETWORK", "PIKPAK_TIMEOUT")
        with self._lock:
            cached = self._read()
            if not cached.auto or cached.files == 1:
                return
            postpone = unstable and cached.stage in ("limited", "recovering")
            if not (limited or timeout or cached.timeout_pending or postpone):
                return
            with self._edit() as row:
                if not row.auto or row.files == 1:
                    return
                repeated = timeout and row.timeout_pending
                row.timeout_pending = timeout and not repeated
                if limited or repeated:
                    row.effective_files = min(row.effective_files, max(1, row.files // 2))
                    row.reason = "limit" if limited else "timeout"
                    row.stage = "draining"
                    row.next_step = None
                elif unstable and row.stage in ("limited", "recovering"):
                    row.next_step = self._clock() + _STABLE_SECONDS

    def tick(self, active_files: int) -> dict:
        """A reduced budget only stops new starts. Begin recovery after excess files drain."""
        with self._lock:
            row = self._read()
            now = self._clock()
            if row.due(active_files, now):
                with self._edit() as row:
                    if row.due(active_files, now):
                        row.advance(now)
            return row.snapshot()
