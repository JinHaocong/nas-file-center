"""Report PikPak transfers independently of the native OpenList and rclone ledgers."""

from __future__ import annotations

import fcntl
import logging
import os
import time
from datetime import UTC, datetime
from pathlib import Path
from threading import Event, Thread
from unicodedata import normalize
from uuid import uuid4

from sqlalchemy import select, text, update
from sqlalchemy.exc import SQLAlchemyError

from app.cloud_copy.handler import _protected, _reserved_parts, open_destination_parent
from app.config import Settings
from app.download_verification.webdav import MAX_ENTRIES, relative_parts, segment

from .configuration import read_configuration
from .pikpak_cli import PikPakCLI, PikPakError
from .pikpak_models import PikPakTransfer as Job
from .pikpak_storage import PikPakStorage, PikPakStorageError
from .transfers import TERMINAL

log = logging.getLogger(__name__)
ACTIVE = ("queued", "running", "cancel_requested")
_INTERRUPTED = "复制服务已重启，已保存的文件会保留。"


class Interrupted(Exception):
    pass


def _percent(count, total):
    return min(99, round(100 * count / total, 2)) if total else None


def _file_view(item, index, row, skipped):
    size = item["size"]
    done = index < row.cursor
    current = index == row.cursor
    if done:
        status = "completed"
    elif current and row.status in ("running", "failed", "cancel_requested"):
        status = row.status
    else:
        status = "cancelled" if row.status in TERMINAL else "queued"
    speed = row.speed if status == "running" else None
    count = size if done else row.current_bytes if current else 0
    return {
        "name": item["name"],
        "status": status,
        "bytes": count,
        "total_bytes": size,
        "progress": 100 if done else _percent(count, size) if count else None,
        "speed": speed,
        "speed_estimated": speed is not None,
        "skipped": item["name"] in skipped,
        "error": row.error if status == "failed" else None,
    }


def _visible(row, config, settings):
    root = config.local_root
    path = Path(row.destination)
    return bool(root and path.is_relative_to(root) and not _protected(path, settings))


def _view(row: Job, config, settings, connection: str | None, *, detail=True):
    status = row.status
    ended = status in TERMINAL
    count = row.copied + row.current_bytes
    total = row.total
    skipped = set(row.skipped)
    data = {
        "id": "pikpak." + row.id,
        "native_ids": [row.id],
        "provider": "pikpak",
        "proxy": row.proxy,
        "names": row.names,
        "remote": None,
        "path": row.path,
        "destination": row.destination,
        "status": status,
        "progress": 100 if status == "completed" else _percent(count, total),
        "bytes": count,
        "total_bytes": total,
        "speed": row.speed,
        "speed_estimated": row.speed is not None,
        "created_at": row.created_at,
        "error": row.error,
        "can_cancel": status in ("queued", "running"),
        "can_delete": ended,
        "can_retry": bool(
            status == "failed"
            and not row.retried_by
            and connection == row.connection_id
            and settings.allow_mutation
        ),
        "skipped_names": row.preexisting + row.skipped,
        "files": [],
    }
    if detail:
        files = (
            row.manifest["files"] if row.manifest is not None else [f for f in row.selected if f["kind"] == "file"]
        )
        data["files"] = [_file_view(item, i, row, skipped) for i, item in enumerate(files)]
    if status == "completed":
        data["completion_statistics"] = {"files": row.cursor - len(skipped), "bytes": row.copied}
        folder = Path(row.destination)
        if len(row.selected) == 1 and row.selected[0]["kind"] == "directory":
            folder /= row.names[0]
        try:
            with open_destination_parent(config, settings, str(folder), "check"):
                data["destination_directory"] = str(folder)
        except (OSError, RuntimeError, ValueError):
            pass
    return data


def _manifest(cli, selected, check, cancelled):
    """Keep the selected directory level, including empty directories. Never follow aliases or cycles."""
    pending = [((), selected)]
    seen = set()
    files, directories = [], []
    while pending:
        parent, rows = pending.pop()
        check()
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
                pending.append((parts, cli.children(item["id"], cancelled=cancelled)))
            else:
                files.append({"id": item["id"], "name": relative, "size": item["size"]})
    return {"dirs": directories, "files": files}


class PikPakJobs:
    """One serial CLI runner per shared configuration. Never hold a DB transaction during network I/O."""

    def __init__(self, settings: Settings, sessions):
        self.settings = settings
        self.sessions = sessions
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

    def list(self, config):
        connection = self._connection()
        with self.sessions() as db:
            return [
                _view(row, config, self.settings, connection, detail=False)
                for row in db.scalars(select(Job).order_by(Job.created_at.desc()))
                if _visible(row, config, self.settings)
            ]

    def _get(self, db, config, key):
        row = db.get(Job, key)
        if row is None or not _visible(row, config, self.settings):
            raise PikPakError("PIKPAK_NOT_FOUND", "找不到这笔 PikPak 传输。")
        return row

    def get(self, config, key):
        with self.sessions() as db:
            return _view(self._get(db, config, key), config, self.settings, self._connection())

    def disconnect(self, connection_id):
        with self.sessions.begin() as db:
            db.execute(text("BEGIN IMMEDIATE"))
            if db.scalar(select(Job.id).where(Job.status.in_(ACTIVE)).limit(1)):
                raise PikPakError("PIKPAK_BUSY", "请先等待传输结束，或取消正在进行的复制。")
            cli = PikPakCLI(self.settings)
            if cli.connection_id() != connection_id:
                raise PikPakError("PIKPAK_REVOKED", "当前连接已变化，请刷新后重试。")
            return cli.disconnect()

    def change(self, config, key, *, delete=False):
        with self.sessions.begin() as db:
            db.execute(text("BEGIN IMMEDIATE"))
            row = self._get(db, config, key)
            if delete:
                if row.status not in TERMINAL:
                    raise PikPakError("PIKPAK_BUSY", "请等待传输结束。")
                db.delete(row)
                return {"deleted": True}
            if row.status not in ("queued", "running"):
                raise PikPakError("PIKPAK_CHANGED", "传输已结束或正在取消。")
            row.status = "cancel_requested" if row.claimed else "cancelled"
            row.speed = None
            return _view(row, config, self.settings, None)

    def submit(
        self, config, *, path="", destination="", selected=None, connection=None, retry=None, preexisting=()
    ):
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
                    manifest = {**previous.manifest, "files": previous.manifest["files"][previous.cursor :]}
            state = PikPakCLI(self.settings).status()
            if not connection or connection != state.get("connection_id"):
                raise PikPakError("PIKPAK_REVOKED", "PikPak 连接已变化，请重新选择文件。")
            names = [i["name"] for i in selected]
            for active in db.scalars(select(Job).where(Job.status.in_(ACTIVE), Job.destination == destination)):
                if set(names).intersection(active.names):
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
            result = _view(row, config, self.settings, connection, detail=False)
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
                    self._recover()
                    while not self.stop.is_set():
                        self.wake.clear()
                        with self.sessions.begin() as db:
                            key = db.scalar(
                                select(Job.id).where(Job.status == "queued").order_by(Job.created_at).limit(1)
                            )
                            if key:
                                db.execute(
                                    update(Job).where(Job.id == key, Job.status == "queued").values(claimed=True)
                                )
                        if key:
                            self._execute(key)
                        else:
                            self.wake.wait(3)
            except (OSError, SQLAlchemyError):
                log.error("PikPak transfer runner unavailable. Retrying.")
                self.stop.wait(3)

    def _recover(self):
        with self.sessions.begin() as db:
            db.execute(
                update(Job)
                .where(Job.claimed, Job.status.in_(("running", "queued")))
                .values(status="failed", error=_INTERRUPTED, current_bytes=0, speed=None)
            )
            db.execute(update(Job).where(Job.status == "cancel_requested").values(status="cancelled", speed=None))

    def _execute(self, key):
        try:
            self._copy(key)
        except Interrupted:
            self._end(key, _INTERRUPTED)
        except (PikPakStorageError, PikPakError) as exc:
            self._end(key, str(exc))
        except Exception as exc:  # noqa: BLE001 - isolate each job without logging URLs, arguments or paths
            log.error("PikPak transfer %s failed (%s)", key, type(exc).__name__)
            self._end(key, "无法完成复制，请检查源文件和 NAS 存放位置。")
        else:
            self._end(key, None)

    def _end(self, key, error):
        with self.sessions.begin() as db:
            db.execute(text("BEGIN IMMEDIATE"))
            row = db.get(Job, key)
            if row is None or row.status in TERMINAL:
                return
            if row.status == "cancel_requested":
                row.status, row.error = "cancelled", None
            else:
                row.status, row.error = ("failed", error) if error else ("completed", None)
            row.speed = None
            row.current_bytes = 0

    def _copy(self, key):
        with self.sessions() as db:
            row = db.get(Job, key)
            if not row or row.status in TERMINAL:
                return
            config = read_configuration(db, self.settings)
            if not _visible(row, config, self.settings) or not self.settings.allow_mutation:
                raise PikPakStorageError("NAS 目标配置已变化。")
            manifest = row.manifest
        cli = PikPakCLI(self.settings).bind(row.connection_id)
        store = PikPakStorage(config, self.settings, row.destination)
        last_check = 0.0

        def cancelled(force=False):
            nonlocal last_check
            if self.stop.is_set() or not self.settings.allow_mutation:
                return True
            now = time.monotonic()
            if force or now - last_check >= 0.3:
                last_check = now
                with self.sessions() as db:
                    return db.scalar(select(Job.status).where(Job.id == key)) not in ("queued", "running")
            return False

        def check():
            if cancelled(True):
                raise Interrupted

        def save(**fields):
            with self.sessions.begin() as db:
                if not db.execute(
                    update(Job).where(Job.id == key, Job.status.in_(("queued", "running"))).values(**fields)
                ).rowcount:
                    raise Interrupted

        check()
        if manifest is None:
            manifest = _manifest(cli, row.selected, check, cancelled)
            save(manifest=manifest)
        total = sum(item["size"] for item in manifest["files"])
        save(total=total)
        for folder in manifest["dirs"]:
            check()
            store.ensure_directory(relative_parts(folder))
        copied, skipped = 0, []
        for idx, item in enumerate(manifest["files"]):
            check()
            size = item["size"]
            tick, prev = time.monotonic(), 0

            def progress(count, size=size):
                nonlocal tick, prev
                now = time.monotonic()
                count = min(size, max(prev, count))
                if now - tick >= 1 or count and prev == 0:
                    save(status="running", current_bytes=count, speed=int((count - prev) / max(now - tick, 0.1)))
                    tick, prev = now, count

            def download(path, file_id=item["id"], progress=progress):
                cli.download(file_id, path, cancelled=cancelled, progress=progress)
                check()

            added = store.save(relative_parts(item["name"]), size, download, cancelled=cancelled)
            if added:
                copied += size
            else:
                skipped.append(item["name"])
                total -= size
            save(cursor=idx + 1, copied=copied, current_bytes=0, speed=None, total=total, skipped=skipped)
