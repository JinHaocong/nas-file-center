"""One elected dispatcher allocates task and file slots. CLI calls never hold a database transaction."""

from __future__ import annotations

import logging
import os
import time
from collections import deque
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import dataclass, field
from queue import Empty, SimpleQueue
from threading import BoundedSemaphore, Event
from unicodedata import normalize

from sqlalchemy import delete, select, text, update
from sqlalchemy.exc import OperationalError, SQLAlchemyError

from app.cloud_copy.handler import _protected, _reserved_parts
from app.download_verification.webdav import MAX_ENTRIES, relative_parts, segment

from .configuration import read_configuration
from .pikpak_cli import PikPakCLI, PikPakError
from .pikpak_models import PikPakPart as Part
from .pikpak_models import PikPakTransfer as Job
from .pikpak_storage import DestinationConflict, IncompleteDownload, PikPakStorage, PikPakStorageError

log = logging.getLogger(__name__)
_INTERRUPTED = "复制服务已重启，已保存的文件会保留。"
_RETRY_DELAY = 15
_FILE_ERRORS = {"PIKPAK_NETWORK", "PIKPAK_TIMEOUT", "PIKPAK_LIMIT", "PIKPAK_MISSING", "PIKPAK_INCOMPLETE"}


# A big folder tree means hundreds of `ls` calls. Read a few subdirectories
# ahead so the walk is not one slow round trip after another, and cap the
# listings running across all tasks so the account is not flooded.
_LISTING_AHEAD = 3
_LISTINGS = BoundedSemaphore(4)


def _manifest(cli, selected, check, cancelled):
    """Keep the selected directory level, including empty directories. Never follow aliases or cycles."""
    abort = Event()

    def stopped():
        return abort.is_set() or cancelled()

    def listing(key):
        with _LISTINGS:
            if stopped():
                raise PikPakError("PIKPAK_CANCELLED", "已取消复制。")
            return cli.children(key, cancelled=stopped)

    pool = ThreadPoolExecutor(_LISTING_AHEAD, thread_name_prefix="pikpak-ls")
    try:
        # The walk order is unchanged; only the listings are fetched ahead.
        pending = [((), selected)]
        seen = set()
        files, directories = [], []
        while pending:
            parent, rows = pending.pop()
            check()
            if isinstance(rows, Future):
                rows = rows.result()
            if len(rows) + len(seen) > MAX_ENTRIES:
                raise PikPakStorageError("文件数量超过上限，请分批复制。")
            names = set()
            for item in rows:
                name = segment(item["name"])
                parts = (*parent, name)
                relative = "/".join(parts)
                key = normalize("NFC", name).casefold()
                if (
                    key in names
                    or item["id"] in seen
                    or _reserved_parts(parts)
                    or name != name.strip()
                    or len(os.fsencode(name)) > 255
                    or len(relative) > 4096
                ):
                    raise PikPakStorageError("云端目录含有重名、循环或无法安全保存的项目。")
                names.add(key)
                seen.add(item["id"])
                if item["kind"] == "directory":
                    check()
                    directories.append(relative)
                    pending.append((parts, pool.submit(listing, item["id"])))
                else:
                    files.append({"id": item["id"], "name": relative, "size": item["size"]})
        return {"dirs": directories, "files": files}
    finally:
        # Stop listings still in flight when the walk fails or is cancelled.
        abort.set()
        pool.shutdown(wait=True, cancel_futures=True)


def _retry_busy(fn, attempts: int = 4, stop: Event | None = None):
    """Retry a short bookkeeping transaction when SQLite reports it is busy.

    One lock timeout used to tear the whole scheduler down, and the rebuild
    then marked every in-progress transfer as failed. Each attempt already
    waits out SQLite's own busy timeout, so keep the extra pauses short, and
    wake on ``stop`` so shutting down is not held up.
    """
    delay = 0.5
    for attempt in range(attempts):
        try:
            return fn()
        except OperationalError as exc:
            lowered = str(exc).lower()
            if ("locked" not in lowered and "busy" not in lowered) or attempt == attempts - 1:
                raise
            log.warning("PikPak bookkeeping hit a busy database; retrying")
            if stop is not None:
                stop.wait(delay)
            else:
                time.sleep(delay)
            delay = min(delay * 2, 2)


@dataclass
class _Run:
    key: str
    cancel: Event = field(default_factory=Event)
    files: list | None = None
    store: PikPakStorage | None = None
    cli: PikPakCLI | None = None
    # Failed files get one extra pass after all original attempts have settled.
    retry: deque[int] = field(default_factory=deque)
    retrying: bool = False
    next_index: int = 0
    preparing: bool = True
    inflight: int = 0
    fatal_error: str | None = None
    file_error: str | None = None
    last_turn: int = 0

    def ready(self) -> bool:
        if self.files is None or self.fatal_error or self.cancel.is_set():
            return False
        if self.next_index < len(self.files):
            return True
        return bool(self.retry) and (self.retrying or not self.inflight)

    def check(self):
        if self.cancel.is_set():
            raise InterruptedError


class DownloadScheduler:
    def __init__(self, settings, sessions, policy, stop, wake):
        self.settings = settings
        self.sessions = sessions
        self.policy = policy
        self.stop = stop
        self.wake = wake
        self.runs: dict[str, _Run] = {}
        self.results: SimpleQueue = SimpleQueue()
        self.turn = 0
        self.retry_after = 0.0

    def run(self):
        self._recover()
        # Separate planning keeps a slow remote listing from blocking unrelated transfers.
        with (
            ThreadPoolExecutor(8, thread_name_prefix="pikpak-list") as listing,
            ThreadPoolExecutor(16, thread_name_prefix="pikpak-file") as workers,
        ):
            try:
                while not self.stop.is_set():
                    self.wake.clear()
                    self._reap()
                    used = sum(run.inflight for run in self.runs.values())
                    limits = self.policy.tick(used)
                    cap = limits["effective_files"]
                    task_cap = min(limits["tasks"], cap)
                    self._admit(listing, task_cap)
                    if time.monotonic() >= self.retry_after:
                        self._dispatch(workers, task_cap, cap - used, limits["streams"])
                    self.wake.wait(0.4 if self.runs else 3)
            finally:
                for run in self.runs.values():
                    run.cancel.set()
        self._reap()

    def _recover(self):
        with self.sessions.begin() as db:
            db.execute(
                update(Job)
                .where(Job.claimed, Job.status.in_(("running", "queued")))
                .values(status="failed", error=_INTERRUPTED, current_bytes=0, speed=None)
            )
            db.execute(update(Job).where(Job.status == "cancel_requested").values(status="cancelled", speed=None))
            db.execute(
                update(Part).where(Part.status == "running").values(status="cancelled", received=0, speed=None)
            )

    def _admit(self, pool, maximum):
        with self.sessions() as db:
            if self.runs:
                for key in db.scalars(select(Job.id).where(Job.status == "cancel_requested")):
                    if key in self.runs:
                        self.runs[key].cancel.set()
            free = maximum - len(self.runs)
            if free <= 0:
                return
            waiting = list(
                db.scalars(
                    select(Job.id)
                    .where(Job.status == "queued", Job.claimed.is_(False))
                    .order_by(Job.created_at, Job.id)
                    .limit(free)
                )
            )
        if not waiting:
            return
        def claim():
            claimed = []
            with self.sessions.begin() as db:
                for key in waiting:
                    if db.execute(
                        update(Job)
                        .where(Job.id == key, Job.status == "queued", Job.claimed.is_(False))
                        .values(claimed=True)
                    ).rowcount:
                        claimed.append(key)
            return claimed

        # Register runs only after the claim committed, so a retried claim
        # never leaves a run behind for a row that was not claimed.
        for key in _retry_busy(claim, stop=self.stop):
            self.runs[key] = _Run(key)
        for key in waiting:
            if key in self.runs:
                run = self.runs[key]
                self._watch(pool.submit(self._prepare, run), run)

    def _prepare(self, run):
        with self.sessions() as db:
            row = db.get(Job, run.key)
            config = read_configuration(db, self.settings)
            if (
                not config.local_root
                or not self.settings.allow_mutation
                or not os.path.isabs(row.destination)
                or _protected(config.local_root, self.settings)
            ):
                raise PikPakStorageError("NAS 目标配置已变化。")
            manifest = row.manifest
        run.check()
        cli = PikPakCLI(self.settings).bind(row.connection_id)
        if cli.connection_id() != row.connection_id:
            raise PikPakError("PIKPAK_REVOKED", "PikPak 连接已变化。")
        store = PikPakStorage(config, self.settings, row.destination)
        if manifest is None:
            manifest = _manifest(cli, row.selected, run.check, run.cancel.is_set)
        files = manifest["files"]
        total = sum(f["size"] for f in files)
        if total > 2**63 - 1:
            raise PikPakStorageError("任务总大小超出支持范围，请分批复制。")
        with self.sessions.begin() as db:
            current = db.get(Job, run.key)
            if current.status != "queued":
                raise InterruptedError
            if row.manifest is None:
                current.manifest = manifest
            current.file_count = len(files)
            current.total = total
        for folder in manifest["dirs"]:
            run.check()
            store.ensure_directory(relative_parts(folder))
        return cli, store, files

    def _watch(self, future, run, index=None, retry=False):
        def ready(done):
            self.results.put((run, index, retry, done))
            self.wake.set()

        future.add_done_callback(ready)

    def _dispatch(self, pool, task_cap, free, streams):
        # An administrator may lower the limits mid-transfer. Existing subprocesses
        # drain naturally. Admit only the oldest tasks while the new cap is binding.
        eligible = list(self.runs.values())[:task_cap]
        for _ in range(free):
            candidates = [r for r in eligible if r.ready()]
            if not candidates:
                return
            run = min(candidates, key=lambda r: (r.inflight, r.last_turn))
            retry = run.next_index == len(run.files)
            index = run.retry.popleft() if retry else run.next_index
            item = run.files[index]
            def start():
                with self.sessions.begin() as db:
                    if not db.execute(
                        update(Job)
                        .where(Job.id == run.key, Job.status.in_(("running", "queued")))
                        .values(status="running")
                    ).rowcount:
                        return False
                    if retry:
                        # Keep the failed row visible while waiting, then reuse its manifest position.
                        part = db.get(Part, (run.key, index))
                        part.status = "running"
                        part.error = part.speed = None
                        part.received = 0
                    else:
                        db.add(
                            Part(
                                job_id=run.key, position=index, name=item["name"], size=item["size"], status="running"
                            )
                        )
                    return True

            try:
                started = _retry_busy(start, stop=self.stop)
            except BaseException:
                if retry:
                    run.retry.appendleft(index)
                raise
            if not started:
                run.cancel.set()
                continue
            if retry:
                run.retrying = True
            self.turn += 1
            run.last_turn = self.turn
            run.inflight += 1
            if not retry:
                run.next_index += 1
            self._watch(pool.submit(self._download, run, index, streams), run, index, retry)

    def _download(self, run, index, streams):
        item = run.files[index]
        size = item["size"]
        cli = run.cli.with_parallel(streams)
        tick, prev = time.monotonic(), 0

        def progress(amount):
            nonlocal tick, prev
            now = time.monotonic()
            count = min(size, max(prev, amount))
            if now - tick >= 1 or count and not prev:
                try:
                    with self.sessions.begin() as db:
                        db.execute(
                            update(Part)
                            .where(Part.job_id == run.key, Part.position == index)
                            .values(received=count, speed=int((count - prev) / max(now - tick, 0.1)))
                        )
                except SQLAlchemyError:
                    # Progress is cosmetic. A busy database must not fail the
                    # download that is otherwise going fine; try next tick.
                    log.debug("Skipped PikPak progress update for %s", run.key, exc_info=True)
                    tick = now
                    return
                tick, prev = now, count

        def download(path):
            cli.download(item["id"], path, cancelled=run.cancel.is_set, progress=progress)
            run.check()
            with self.sessions() as db:
                if db.scalar(select(Job.status).where(Job.id == run.key)) != "running":
                    raise InterruptedError

        return run.store.save(relative_parts(item["name"]), size, download, cancelled=run.cancel.is_set)

    def _reap(self):
        while True:
            try:
                run, index, retry, future = self.results.get_nowait()
            except Empty:
                break
            self._result(run, index, retry, future)
        for key, run in list(self.runs.items()):
            if not run.inflight and not run.preparing and not run.ready():
                self._finish(run)
                del self.runs[key]

    def _result(self, run, index, retry, future: Future):
        error = future.exception()
        message = None
        code = None
        if error is not None:
            if isinstance(error, (PikPakError, PikPakStorageError)):
                message = str(error)
                if isinstance(error, PikPakError):
                    code = error.code
            elif isinstance(error, InterruptedError):
                message = _INTERRUPTED
            else:
                log.error("PikPak transfer %s failed (%s)", run.key, type(error).__name__)
                message = "无法完成复制，请检查源文件和 NAS 存放位置。"

        if index is None:
            run.preparing = False
            if error is None:
                run.cli, run.store, run.files = future.result()
            else:
                run.fatal_error = message
                if code in ("PIKPAK_LIMIT", "PIKPAK_TIMEOUT"):
                    self.policy.report(code)
            return

        run.inflight -= 1
        if code and code != "PIKPAK_CANCELLED":
            self.policy.report(code)
        elif error is None and future.result():
            self.policy.report(None)
        # A timeout on one file must not stall unrelated downloads. Repeated
        # timeouts still reduce the file budget via the adaptive policy above.
        if code == "PIKPAK_LIMIT" and self.policy.snapshot()["auto"]:
            self.retry_after = time.monotonic() + _RETRY_DELAY

        def record():
            with self.sessions.begin() as db:
                db.execute(text("BEGIN IMMEDIATE"))
                row = db.get(Job, run.key)
                part = db.get(Part, (run.key, index))
                part.speed = None
                if error is None:
                    part.status = "completed"
                    part.received = part.size
                    row.cursor += 1
                    if future.result():
                        row.copied += part.size
                    else:
                        row.skipped = [*row.skipped, part.name]
                        row.total -= part.size
                elif row.status == "cancel_requested" or run.cancel.is_set():
                    part.status = "cancelled"
                    part.received = 0
                else:
                    part.status = "failed"
                    part.received = 0
                    part.error = message
                    if isinstance(error, DestinationConflict):
                        # A same-name file of another size needs the owner's
                        # decision. Keep copying the other files, never retry
                        # it automatically, and end the job as failed.
                        run.file_error = run.file_error or message
                    elif code in _FILE_ERRORS or isinstance(error, IncompleteDownload):
                        if retry:
                            run.file_error = run.file_error or message
                        elif index not in run.retry:
                            # Idempotent: this block may be retried on a busy database.
                            run.retry.append(index)
                    else:
                        run.fatal_error = run.fatal_error or message

        _retry_busy(record, stop=self.stop)

    def _finish(self, run):
        def record():
            with self.sessions.begin() as db:
                db.execute(text("BEGIN IMMEDIATE"))
                row = db.get(Job, run.key)
                if row.status == "cancel_requested":
                    row.status = "cancelled"
                elif run.fatal_error or run.file_error or run.cancel.is_set():
                    row.status = "failed"
                    row.error = run.fatal_error or run.file_error or _INTERRUPTED
                else:
                    row.status = "completed"
                    # Fully completed rows are represented by the immutable manifest.
                    db.execute(delete(Part).where(Part.job_id == run.key))

        _retry_busy(record, stop=self.stop)
