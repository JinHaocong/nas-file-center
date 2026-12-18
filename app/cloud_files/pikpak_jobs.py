"""Report PikPak transfers independently of the native OpenList and rclone ledgers."""

from __future__ import annotations

import fcntl
import logging
from collections import defaultdict
from datetime import UTC, datetime
from pathlib import Path
from threading import Event, Thread
from unicodedata import normalize
from uuid import uuid4

from sqlalchemy import select, text
from sqlalchemy.exc import SQLAlchemyError

from app.cloud_copy.handler import _protected, open_destination_parent
from app.config import Settings

from .pikpak_cli import PikPakCLI, PikPakError
from .pikpak_models import PikPakPart as Part
from .pikpak_models import PikPakTransfer as Job
from .pikpak_policy import ParallelPolicy
from .pikpak_scheduler import DownloadScheduler
from .transfers import TERMINAL

log = logging.getLogger(__name__)
ACTIVE = ("queued", "running", "cancel_requested")


def _case_name(name):
    return normalize("NFC", name).casefold()


def _percent(count, total):
    return min(99, round(100 * count / total, 2)) if total else None


def _file_view(item, index, row, skipped, part):
    size = item["size"]
    if part:
        status = part.status
        speed = part.speed
        error = part.error
        count = part.received
    else:
        # Pre-2.0.33 jobs used a completed prefix, and never assigned files out of order.
        legacy = row.file_count is None
        if row.status == "completed" or (legacy and index < row.cursor):
            status = "completed"
        elif legacy and row.status == "failed" and index == row.cursor:
            status = "failed"
        else:
            status = "cancelled" if row.status in TERMINAL else "queued"
        speed = None
        error = row.error if status == "failed" else None
        count = size if status == "completed" else 0
    return {
        "name": item["name"],
        "status": status,
        "bytes": count,
        "total_bytes": size,
        "progress": 100 if status == "completed" else _percent(count, size) if count else None,
        "speed": speed,
        "speed_estimated": speed is not None,
        "error": error,
        "skipped": item["name"] in skipped,
    }


def _positions(db, limits):
    """Reserve the next vacant task slots so the POST receipt agrees with the next poll."""
    rows = db.execute(
        select(Job.id, Job.claimed).where(Job.status.in_(ACTIVE)).order_by(Job.created_at, Job.id)
    ).all()
    occupied = sum(row.claimed for row in rows)
    free = max(0, min(limits["tasks"], limits["effective_files"]) - occupied)
    queue = [row.id for row in rows if not row.claimed]
    return {key: i for i, key in enumerate(queue[free:], 1)}


def _unfinished(db, row):
    files = row.manifest["files"]
    if row.file_count is None:
        return files[row.cursor :]
    done = set(db.scalars(select(Part.position).where(Part.job_id == row.id, Part.status == "completed")))
    return [f for i, f in enumerate(files) if i not in done]


def _visible(row, config, settings):
    root = config.local_root
    path = Path(row.destination)
    return bool(root and path.is_relative_to(root) and not _protected(path, settings))


def _view(row: Job, config, settings, connection, positions, parts, *, detail=True):
    status = row.status
    skipped = set(row.skipped)
    running = [p for p in parts if p.status == "running"]
    count = row.copied + sum(p.received for p in running)
    speeds = [p.speed for p in running if p.speed is not None]
    speed = sum(speeds) if speeds and status == "running" else None
    is_directory = len(row.selected) == 1 and row.selected[0]["kind"] == "directory"
    files_count = row.file_count
    if files_count is None:
        if status == "completed":
            files_count = row.cursor
        elif all(i["kind"] == "file" for i in row.selected):
            files_count = len(row.selected)
    data = {
        "id": "pikpak." + row.id,
        "native_ids": [row.id],
        "provider": "pikpak",
        "proxy": row.proxy,
        "connection_id": row.connection_id,
        "names": row.names,
        "remote": None,
        "path": row.path,
        "destination": row.destination,
        "status": status,
        "is_directory": is_directory,
        "progress": 100 if status == "completed" else _percent(count, row.total),
        "bytes": count,
        "total_bytes": row.total,
        "speed": speed,
        "speed_estimated": speed is not None,
        "created_at": row.created_at,
        "error": row.error,
        "can_cancel": status in ("queued", "running"),
        "can_delete": status in TERMINAL,
        "can_retry": bool(
            status == "failed"
            and not row.retried_by
            and connection == row.connection_id
            and settings.allow_mutation
        ),
        "skipped_names": row.preexisting + row.skipped,
        "files": [],
        "queue_position": positions.get(row.id),
        "total_files": files_count,
        "completed_files": row.cursor,
        "running_files": [
            _file_view({"size": p.size, "name": p.name}, p.position, row, skipped, p) for p in running
        ],
    }
    if detail:
        files = (
            row.manifest["files"] if row.manifest is not None else [f for f in row.selected if f["kind"] == "file"]
        )
        by_index = {p.position: p for p in parts}
        data["files"] = [_file_view(item, i, row, skipped, by_index.get(i)) for i, item in enumerate(files)]
    if status == "completed":
        data["completion_statistics"] = {"files": row.cursor - len(skipped), "bytes": row.copied}
        folder = Path(row.destination)
        if is_directory:
            folder /= row.names[0]
        try:
            with open_destination_parent(config, settings, str(folder), "check"):
                data["destination_directory"] = str(folder)
        except (OSError, RuntimeError, ValueError):
            pass
    return data


class PikPakJobs:
    """One scheduling coordinator per shared configuration. Never hold a DB transaction during network I/O."""

    def __init__(self, settings: Settings, sessions):
        self.settings = settings
        self.sessions = sessions
        self.policy = ParallelPolicy(settings, sessions)
        self.stop = Event()
        self.wake = Event()
        self.thread = Thread(target=self._run, daemon=True, name="pikpak")

    def start(self):
        self.thread.start()

    def close(self):
        self.stop.set()
        self.wake.set()
        if self.thread.is_alive():
            self.thread.join(timeout=8)

    def _connection(self):
        try:
            return PikPakCLI(self.settings).connection_id()
        except (OSError, PikPakError):
            return None

    def snapshot(self, config):
        limits = self.policy.snapshot()
        connection = self._connection()
        with self.sessions() as db:
            db.execute(text("BEGIN"))
            positions = _positions(db, limits)
            by_job = defaultdict(list)
            for p in db.scalars(select(Part).where(Part.status == "running").order_by(Part.position)):
                by_job[p.job_id].append(p)
            items = []
            active = 0
            for row in db.scalars(select(Job).order_by(Job.created_at.desc())):
                if _visible(row, config, self.settings):
                    if row.claimed and row.status in ACTIVE:
                        active += 1
                    items.append(
                        _view(row, config, self.settings, connection, positions, by_job[row.id], detail=False)
                    )
        return items, {
            **limits,
            "active_tasks": active,
            "active_files": sum(len(item["running_files"]) for item in items),
            "proxy": PikPakCLI(self.settings).status()["proxy"],
        }

    def _detail(self, db, row, config, limits):
        parts = db.scalars(select(Part).where(Part.job_id == row.id).order_by(Part.position)).all()
        return _view(row, config, self.settings, self._connection(), _positions(db, limits), parts)

    def _get(self, db, config, key):
        row = db.get(Job, key)
        if row is None or not _visible(row, config, self.settings):
            raise PikPakError("PIKPAK_NOT_FOUND", "找不到这笔 PikPak 传输。")
        return row

    def get(self, config, key):
        limits = self.policy.snapshot()
        with self.sessions() as db:
            db.execute(text("BEGIN"))
            return self._detail(db, self._get(db, config, key), config, limits)

    def disconnect(self, connection_id):
        with self.sessions.begin() as db:
            db.execute(text("BEGIN IMMEDIATE"))
            if db.scalar(select(Job.id).where(Job.status.in_(ACTIVE)).limit(1)):
                raise PikPakError("PIKPAK_BUSY", "请先等待传输结束，或取消正在进行的复制。")
            cli = PikPakCLI(self.settings)
            if cli.connection_id() != connection_id:
                raise PikPakError("PIKPAK_REVOKED", "当前连接已变化，请刷新后重试。")
            return cli.disconnect()

    def change(self, config, key, *, delete=False, waiting_only=False):
        limits = self.policy.snapshot()
        with self.sessions.begin() as db:
            db.execute(text("BEGIN IMMEDIATE"))
            row = self._get(db, config, key)
            if delete:
                if row.status not in TERMINAL:
                    raise PikPakError("PIKPAK_BUSY", "请等待传输结束。")
                db.delete(row)
                return {"deleted": True}
            if waiting_only and (row.claimed or row.status != "queued"):
                raise PikPakError("PIKPAK_CHANGED", "此任务已经离开队列，请查看下载进度。")
            if row.status not in ("queued", "running"):
                raise PikPakError("PIKPAK_CHANGED", "传输已结束或正在取消。")
            row.status = "cancel_requested" if row.claimed else "cancelled"
            row.speed = None
            self.wake.set()
            return self._detail(db, row, config, limits)

    def submit(
        self, config, *, path="", destination="", selected=None, connection=None, retry=None, preexisting=()
    ):
        limits = self.policy.snapshot()
        if not self.settings.allow_mutation:
            raise PikPakError("PIKPAK_READ_ONLY", "当前部署为只读模式。")
        with self.sessions.begin() as db:
            db.execute(text("BEGIN IMMEDIATE"))
            manifest = None
            if retry:
                previous = self._get(db, config, retry)
                if previous.status != "failed" or previous.retried_by:
                    raise PikPakError("PIKPAK_CHANGED", "此任务已重试或状态已变化，请刷新。")
                path, destination = previous.path, previous.destination
                selected, connection = previous.selected, previous.connection_id
                if previous.manifest is not None:
                    manifest = {**previous.manifest, "files": _unfinished(db, previous)}
            state = PikPakCLI(self.settings).status()
            if not connection or connection != state.get("connection_id"):
                raise PikPakError("PIKPAK_REVOKED", "PikPak 连接已变化，请重新选择文件。")
            names = [i["name"] for i in selected]
            for active in db.scalars(select(Job).where(Job.status.in_(ACTIVE), Job.destination == destination)):
                if {_case_name(n) for n in names}.intersection(_case_name(n) for n in active.names):
                    raise PikPakError("PIKPAK_BUSY", "相同目标已有复制任务，请查看传输任务。")
            row = Job(
                id=uuid4().hex,
                status="queued",
                path=path,
                destination=destination,
                names=names,
                selected=selected,
                connection_id=connection,
                proxy=state["proxy"],
                preexisting=list(preexisting),
                created_at=datetime.now(UTC).isoformat(),
                manifest=manifest,
            )
            if retry:
                previous.retried_by = row.id
            db.add(row)
            db.flush()
            result = _view(row, config, self.settings, connection, _positions(db, limits), [], detail=False)
        self.wake.set()
        return {**result, "submitted_count": 1}

    def _run(self):
        # flock also covers service handover when more than one API process shares /config.
        while not self.stop.is_set():
            try:
                path = self.settings.config_dir / ".pikpak-runner.lock"
                with path.open("a") as lock:
                    try:
                        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    except BlockingIOError:
                        self.stop.wait(2)
                        continue
                    DownloadScheduler(self.settings, self.sessions, self.policy, self.stop, self.wake).run()
            except (OSError, SQLAlchemyError):
                log.exception("PikPak transfer runner unavailable. Retrying.")
                self.stop.wait(3)
            except Exception:
                # Any other error used to end this thread for good, stopping
                # every PikPak download until the container restarted.
                log.exception("PikPak transfer runner crashed. Restarting.")
                self.stop.wait(3)
