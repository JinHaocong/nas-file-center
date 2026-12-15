"""Present native transfer receipts without a local ledger."""
from __future__ import annotations

from datetime import datetime, timezone
import os
from pathlib import Path, PurePosixPath
import re
import stat

from app.batch.directory_compare import _open_directory_absolute, _open_directory_relative
from app.cloud_copy.handler import _absolute_path, _protected
from app.config import Settings

from .configuration import CloudConfiguration


TERMINAL = frozenset({"completed", "cancelled", "failed"})
_OL_ID = re.compile(r"[A-Za-z0-9_.~-]{1,128}")
_RC_ID = re.compile(r"[1-9][0-9]{0,18}")
_INSTANCE = re.compile(r"[A-Za-z0-9_-]{1,128}")


def parse_task_id(task_id: str) -> tuple[str, str, str | None]:
    provider, _, tail = task_id.partition(".")
    if provider == "openlist" and _OL_ID.fullmatch(tail):
        return provider, tail, None
    if provider == "pikpak" and re.fullmatch(r"[0-9a-f]{32}", tail):
        return provider, tail, None
    if provider == "rclone":
        instance, _, native_id = tail.partition(".")
        if _INSTANCE.fullmatch(instance) and _RC_ID.fullmatch(native_id):
            return provider, native_id, instance
    raise ValueError("Invalid native transfer identity")


def _time(raw: str | None) -> str:
    try:
        parsed = datetime.fromisoformat(raw) if raw else None
        return parsed.astimezone(timezone.utc).isoformat() if parsed and parsed.tzinfo else ""
    except ValueError:
        return ""


def _openlist_files(record: dict) -> list[dict]:
    if record.get("is_directory") is not False:
        return []
    total, progress = record.get("total_bytes"), record.get("progress")
    count = int(total * progress / 100) if total is not None and progress is not None else None
    return [{"name": record["name"], "status": record["status"], "progress": progress,
             "bytes": count, "total_bytes": total, "speed": None}]


def _mapped_target(provider: str, record: dict, config: CloudConfiguration) -> Path | None:
    """Translate only destinations below the operation's configured NAS mount."""
    root = config.openlist_root if provider == "openlist" else config.rclone_root
    reported = record.get("destination_path" if provider == "openlist" else "destination")
    if not (isinstance(reported, str) and root and config.local_root):
        return None
    try:
        path = _absolute_path(reported)
    except ValueError:
        return None
    if not path.is_relative_to(root) or (provider == "openlist" and path == root):
        return None
    return config.local_root / path.relative_to(root)


def _openable_directory(provider: str, record: dict, target: Path, settings: Settings) -> str | None:
    """Confirm the target still exists under the mapped NAS path, without following links."""
    if _protected(target, settings):
        return None
    try:
        if provider == "rclone":
            if record.get("destination_is_exact") is not True:
                return None
            os.close(_open_directory_absolute(target))
            return str(target)

        # OpenList reports the copied object. For a regular file, open its containing directory.
        parent_fd = _open_directory_absolute(target.parent)
        try:
            mode = os.stat(target.name, dir_fd=parent_fd, follow_symlinks=False).st_mode
            is_directory = record.get("is_directory")
            if is_directory is not False and stat.S_ISDIR(mode):
                os.close(_open_directory_relative(parent_fd, (target.name,)))
                return str(target)
            if is_directory is not True and stat.S_ISREG(mode):
                return str(target.parent)
        finally:
            os.close(parent_fd)
    except OSError:
        return None
    return None


def transfer_view(
    provider: str, record: dict, config: CloudConfiguration, settings: Settings,
    *, instance: str | None = None, destination: str | None = None,
) -> dict | None:
    if provider == "rclone":
        instance = instance or record.get("instance")
        if not instance:
            return None
        task_id = "rclone." + instance + "." + record["id"]
    else:
        task_id = "openlist." + record["id"]
    target = _mapped_target(provider, record, config)
    mapped = str(target.parent if provider == "openlist" else target) if target else None
    if not mapped and destination is None:
        return None
    status = record["status"]
    name = record.get("name") or "复制任务"
    source = record.get("source_path") or record.get("source") or ""
    remote = record.get("remote")
    if provider == "openlist" and source:
        source = str(PurePosixPath(source).parent).lstrip("/")
    elif provider == "rclone" and not remote and ":" in source:
        remote, source = source.split(":", 1)
    files = _openlist_files(record) if provider == "openlist" else record.get("files", [])
    result = {
        "id": task_id, "provider": provider, "remote": remote, "path": source,
        "destination": mapped or destination, "names": [name], "status": status,
        "bytes": files[0]["bytes"] if provider == "openlist" and files else record.get("bytes"),
        "total_bytes": record.get("total_bytes"),
        "progress": record.get("progress"), "speed": record.get("speed"), "error": record.get("error"),
        "created_at": _time(record.get("started_at") or record.get("ended_at")),
        "native_ids": [record["id"]], "files": files,
        "can_cancel": bool(mapped) and status in {"running", "queued"},
        "can_delete": bool(mapped) and (status in TERMINAL or (
            provider == "rclone" and record.get("history_only") is True
        )),
    }
    if status == "completed" and target and destination is None:
        directory = _openable_directory(provider, record, target, settings)
        if directory:
            result["destination_directory"] = directory
    if (provider == "openlist" and status == "completed" and record.get("is_directory") is True
            and mapped and record.get("source_path")):
        result["verification"] = {
            "source_id": str(config.openlist_source.id), "remote_root": record["source_path"].lstrip("/"),
            "local_root": str(PurePosixPath(mapped) / name),
        }
    if provider == "rclone" and status == "completed" and record.get("completion_statistics"):
        result["completion_statistics"] = record["completion_statistics"]
    return result
