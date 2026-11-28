"""Read an existing batch conflict and recheck its reviewed organizing unit."""
from contextlib import closing
from dataclasses import dataclass
from pathlib import Path
import json
import os
import stat
from typing import Literal

from sqlalchemy import func, select, text

from app.batch import media_organizer_jobs as jobs
from app.batch.file_rename import _open_directory_nofollow
from app.batch.media_organizer_archive import PROMOTE_ARCHIVE_CHILDREN
from app.batch.media_organizer_planner import preview_organizing_unit
from app.batch.media_organizer_recycle import RECYCLE_DOWNLOAD_EXTRAS
from app.batch.organizer_report_cleanup import report_reclaimed, report_state
from app.config import Settings
from app.filters.media_types import get_media_type
from app.media.thumbnails import ImagePreview, ThumbnailUnavailable, load_image_preview
from app.models import TaskEvent


@dataclass(frozen=True)
class Conflict:
    selection: Path
    unit: Path
    result: dict
    original: dict
    position: int
    total: int
    previous_unit: str | None
    next_unit: str | None


def _read_conflict(session_factory, settings: Settings, job_id: int, unit: str) -> Conflict:
    """Require an exact historical conflict under the authorized batch selection."""
    with session_factory() as session:
        session.execute(text("BEGIN"))
        job, state = jobs._job(session, jobs.BATCH_KIND, job_id)
        if job.status in jobs.ACTIVE:
            raise ValueError("请等待原整理任务结束")
        if report_reclaimed(job) or report_state(job).get("status") == "pending":
            raise ValueError("此批次的整理报告已进入清理流程")
        unit_field = func.json_extract(TaskEvent.context_json, "$.unit")
        where = (
            TaskEvent.job_id == job_id,
            TaskEvent.event_type == jobs.RESULT_EVENT,
            func.json_extract(TaskEvent.context_json, "$.status") == "conflict",
        )
        matches = session.execute(select(TaskEvent.id, TaskEvent.context_json)
                                  .where(*where, unit_field == unit).limit(2)).all()
        if len(matches) != 1:
            raise KeyError(unit)
        event_id, outcome = matches[0]
        previous_unit = session.scalar(select(unit_field).where(*where, TaskEvent.id < event_id)
                                       .order_by(TaskEvent.id.desc()).limit(1))
        next_unit = session.scalar(select(unit_field).where(*where, TaskEvent.id > event_id)
                                   .order_by(TaskEvent.id).limit(1))
        position = session.scalar(select(func.count()).where(*where, TaskEvent.id <= event_id))
        total = session.scalar(select(func.count()).where(*where))
        preview_id = state["preview_job_id"]
        preview, preview_state = jobs._job(session, jobs.PREVIEW_KIND, preview_id)
        if preview.status != "completed" or preview_state["selection"] != state["selection"]:
            raise KeyError(unit)

    selection = jobs._selection(state["selection"], settings)
    chosen = jobs._selection(unit, settings)
    if not chosen.is_relative_to(selection):
        raise KeyError(unit)
    report = jobs._report_dir(settings, preview_id) / "units.jsonl"
    with closing(jobs._rows(report)) as rows:
        original = next((row for row in rows if row.get("unit") == unit), None)
    if original is None:
        raise KeyError(unit)
    return Conflict(selection, chosen, json.loads(outcome), original, position, total, previous_unit, next_unit)


def _scoped_path(value, conflict: Conflict, settings: Settings) -> Path | None:
    if not isinstance(value, str):
        return None
    try:
        path = jobs._selection(value, settings)
    except ValueError:
        return None
    reserved = (settings.config_dir.resolve(), settings.quarantine_root.resolve())
    if not path.is_relative_to(conflict.unit) or jobs._contents_protected(path, reserved):
        return None
    return path


def _entry(path: Path | None, device: int) -> dict | None:
    """Read current facts without following a replaced file or parent symlink."""
    if path is None:
        return None
    try:
        fd = _open_directory_nofollow(path.parent)
        try:
            info = os.stat(path.name, dir_fd=fd, follow_symlinks=False)
            if os.fstat(fd).st_dev != device or info.st_dev != device:
                return None
        finally:
            os.close(fd)
    except OSError:
        return None
    if stat.S_ISDIR(info.st_mode):
        return {"name": path.name, "path": str(path), "type": "directory"}
    if not stat.S_ISREG(info.st_mode):
        return None
    return {"name": path.name, "path": str(path), "type": "file",
            "kind": get_media_type(path.suffix), "bytes": info.st_size}


def _comparison(conflict: Conflict, settings: Settings, device: int) -> tuple[Path | None, dict | None, dict | None]:
    """Compare the actual recorded conflict without guessing from sample moves."""
    target = _scoped_path(conflict.result.get("target_path"), conflict, settings)
    for block in conflict.original.get("conflicts", ()):
        proposed = _scoped_path(block.get("target") or block.get("directory"), conflict, settings)
        source = _scoped_path(block.get("source"), conflict, settings)
        occupant = _scoped_path(block.get("occupied_path"), conflict, settings)
        if proposed is None or (target is not None and target not in (proposed, occupant)):
            continue
        if occupant is not None and (occupant.parent != proposed.parent or occupant.name.casefold() != proposed.name.casefold()):
            occupant = None
        current = _entry(occupant or proposed, device)
        return proposed, _entry(source, device) if source != proposed else None, current
    source = _scoped_path(conflict.result.get("source_path"), conflict, settings)
    return target, _entry(source, device) if target and source != target else None, _entry(target, device)


def _can_recheck(conflict: Conflict, settings: Settings) -> bool:
    row = conflict.original
    return (
        row.get("status") in ("ready", "blocked")
        and isinstance(row.get("input_fingerprint"), str)
        and row.get("organizer_mode") in ("semantic", "luolcy")
        and (row["organizer_mode"] != "luolcy" or settings.media_package_root is not None)
        and row.get("operation") not in (PROMOTE_ARCHIVE_CHILDREN, RECYCLE_DOWNLOAD_EXTRAS)
        and _scoped_path(str(conflict.unit), conflict, settings) is not None
    )


def _comparison_details(conflict: Conflict, settings: Settings) -> dict:
    fd = _open_directory_nofollow(conflict.selection)
    try:
        device = os.fstat(fd).st_dev
        proposed, source, target = _comparison(conflict, settings, device)
        directory = Path(target["path"]) if target and target["type"] == "directory" else (
            proposed.parent if proposed else None
        )
        target_directory = _entry(directory, device) if directory and directory.is_relative_to(conflict.selection) else None
        return {
            "unit": str(conflict.unit), "source": source, "target": target,
            "target_path": str(proposed) if proposed else None,
            "target_directory": target_directory["path"] if target_directory and target_directory["type"] == "directory" else None,
            "position": conflict.position, "total": conflict.total,
            "previous_unit": conflict.previous_unit, "next_unit": conflict.next_unit,
            "can_recheck": _can_recheck(conflict, settings), "read_only": True,
        }
    finally:
        os.close(fd)


def get_conflict(session_factory, settings: Settings, job_id: int, unit: str) -> dict:
    return _comparison_details(_read_conflict(session_factory, settings, job_id, unit), settings)


def get_conflict_image(session_factory, settings: Settings, job_id: int, unit: str,
                       side: Literal["source", "target"]) -> ImagePreview:
    """Read only the authorized image from one side of this recorded conflict."""
    conflict = _read_conflict(session_factory, settings, job_id, unit)
    fd = _open_directory_nofollow(conflict.selection)
    try:
        device = os.fstat(fd).st_dev
        _, source, target = _comparison(conflict, settings, device)
        entry = source if side == "source" else target
        if entry is None or entry.get("kind") != "image":
            raise ThumbnailUnavailable
        return load_image_preview(Path(entry["path"]), settings, device=device)
    finally:
        os.close(fd)


def recheck_conflict(session_factory, settings: Settings, job_id: int, unit: str) -> dict:
    """Reuse the original unit's planner context without creating an executable preview."""
    conflict = _read_conflict(session_factory, settings, job_id, unit)
    row = conflict.original
    if not _can_recheck(conflict, settings):
        raise ValueError("此整理单元需要从原范围重新扫描")
    whole_author = row.get("whole_author", False)
    if row["organizer_mode"] == "semantic" and whole_author:
        whole_author = None
    selection_fd = _open_directory_nofollow(conflict.selection)
    try:
        updated = preview_organizing_unit(
            conflict.unit, mode=row["organizer_mode"], allowed_roots=settings.allowed_roots,
            quarantine_root=settings.quarantine_root, media_package_root=settings.media_package_root,
            local_media_kinds=tuple(row.get("local_media_kinds", ())) or None,
            whole_author=whole_author,
            local_scope=row.get("local_scope"), max_rows=1, expected_device=os.fstat(selection_fd).st_dev,
        )
    finally:
        os.close(selection_fd)
    details = _comparison_details(conflict, settings)
    status = updated["status"]
    reason = updated.get("reason")
    if details["source"] and details["target"]:
        status, reason = "blocked", "原目标位置仍被占用"
    elif status == "blocked" and not reason:
        reason = "当前预览仍发现冲突"
    return {**details, "status": status, "reason": reason}
