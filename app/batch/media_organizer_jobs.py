"""Recursive organizer previews and a resumable, one-confirmation Worker batch."""
from __future__ import annotations

import hashlib
import heapq
import json
import os
import stat
import time
from contextlib import closing, nullcontext
from datetime import date, timezone
from itertools import chain, islice
from pathlib import Path
from unicodedata import normalize
from uuid import uuid4

from sqlalchemy import func, select, text

from app.batch.album_organizer_scope import require_ordinary_scope
from app.batch.file_rename import _DIRECTORY_FLAGS, _open_directory_nofollow
from app.batch.media_organizer_archive import PROMOTE_ARCHIVE_CHILDREN
from app.batch.media_organizer_empty_buckets import (
    CLEANUP_EMPTY_MEDIA_BUCKET, generated_bucket_kind, remove_reviewed_empty_bucket,
)
from app.batch.media_organizer_link_intent import LinkIntent
from app.batch.media_organizer_planner import is_reserved_workspace
from app.batch.media_organizer_recycle import (
    LEGACY_RECYCLE_PROBE_NAME, RECYCLE_DOWNLOAD_EXTRAS, identity as recycle_identity,
    cleanup_empty_recycle_buckets, iter_recycle_candidates, omit_recycle_files, zspace_client,
)
from app.batch.media_organizer_recycle_rules import matches_reviewed_candidate
from app.batch.media_package_organizer import APPEND_MEDIA_OPERATIONS, MAX_FILES_PER_GROUP, MAX_SCOPE_ENTRIES_PER_DIRECTORY, _validate_scope
from app.batch.media_package_report_lifecycle import next_media_package_job_id
from app.batch.organizer_report_cleanup import (
    archived_result, organizer_checkpoint, preview_unavailable, report_missing, report_reclaimed, report_state,
)
from app.config import Settings
from app.execution.luolcy_assignment import LUOLCY_ASSIGNMENT_KIND
from app.filters.excludes import DEFAULT_EXCLUDE_DIR_NAMES
from app.filters.media_types import get_media_type
from app.maintenance.archive_files import HistoryArchiveUnavailable
from app.maintenance.organizer import archived_page, iter_archived_results
from app.models import TaskEvent, WorkJob, utcnow
from app.path_safety import validate_mutation_destination
from app.tasks.context import JobContext
from app.tasks.handlers_base import TaskHandler, register_handler
from app.tasks.logging import log_task_event, sanitize_text
from app.utils.sorting import _MaxHeapCandidate, natural_sort_key

PREVIEW_KIND = "media-organizer-preview"
BATCH_KIND = "media-organizer-batch"
FLOW = "recursive-batch-v1"
RESULT_EVENT = "media_organizer_unit_result"
ACTIVE = ("queued", "running", "paused", "cancel_requested")
PREVIEW_STATUSES = ("ready", "blocked", "already_organized", "skipped", "needs_assignment")
PREVIEW_PROGRESS_KEY = "organizer_preview_scan"
PREVIEW_PROGRESS_INTERVAL = 0.8
PREVIEW_PHASE_LABELS = {
    "preparing": "正在准备目录扫描",
    "attachments": "正在检查可回收附带文件",
    "semantic": "正在扫描非 Luolcy 目录",
    "luolcy": "正在扫描 Luolcy 目录",
    "writing": "正在保存预览报告",
}
RESULT_STATUSES = ("success", "skipped", "conflict", "failed")
RESULT_COMMIT_SIZE = 100
RESULT_COMMIT_INTERVAL = 0.8
# Keep the interactive graph bounded even for a unit with a different folder per file.
MAX_DIRECTORY_FLOW_RELATIONS = 2048
_CONTENTS_EXCLUDES = frozenset(name.casefold() for name in DEFAULT_EXCLUDE_DIR_NAMES)


def _selection(value: str, settings: Settings) -> Path:
    chosen = Path(value)
    if (not chosen.is_absolute() or "\0" in value or os.path.normpath(value) != value
            or not any(chosen.is_relative_to(root) for root in settings.allowed_roots)
            or chosen.is_relative_to(settings.quarantine_root) or is_reserved_workspace(chosen)):
        raise ValueError("请选择允许访问的目录")
    return chosen


def _job(session, kind: str, job_id: int) -> tuple[WorkJob, dict]:
    job = session.get(WorkJob, job_id)
    if job is None or job.kind != kind or preview_unavailable(job):
        raise KeyError(job_id)
    state = json.loads(job.state_json or "{}")
    if state.get("organizer_flow") != FLOW:
        raise KeyError(job_id)
    return job, state


def _batch_for_preview(session, preview_id: int) -> WorkJob | None:
    return session.scalar(select(WorkJob).where(
        WorkJob.kind == BATCH_KIND,
        func.json_extract(WorkJob.state_json, "$.organizer_flow") == FLOW,
        func.json_extract(WorkJob.state_json, "$.preview_job_id") == preview_id,
    ).order_by(WorkJob.id).limit(1))


def _new_job(session, settings: Settings, kind: str, state: dict, *, units: int = 0) -> WorkJob:
    job = WorkJob(
        id=next_media_package_job_id(session, settings), kind=kind,
        status="queued", progress_current=0, progress_total=units,
        progress_message="等待扫描" if kind == PREVIEW_KIND else "等待整理",
        state_json=json.dumps({"organizer_flow": FLOW, **state}, ensure_ascii=False),
        checkpoint_json=json.dumps({"schema_version": 1}),
    )
    session.add(job)
    session.commit()
    return job


def _receipt(job: WorkJob) -> dict:
    return {"job_id": str(job.id), "status": job.status}


def _progress(job: WorkJob) -> dict:
    return {"current": job.progress_current, "total": job.progress_total,
            "message": job.progress_message}


def _report_dir(settings: Settings, job_id: int) -> Path:
    return settings.reports_dir / "organizer-v1-previews" / str(job_id)


def _plan_summary(report: Path) -> dict:
    with closing(_rows(report / "summary.json")) as source:
        summary = next(source, None)
        if not isinstance(summary, dict):
            raise ValueError("目录预览报告不完整")
        return summary


def _rows(path: Path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, "r", encoding="utf-8") as source:
        for line in source:
            yield json.loads(line)


def _indexed_rows(path: Path):
    """Derive stable byte cursors from existing reports without another index on disk."""
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW), "rb") as source:
        offset = 0
        for line in source:
            yield offset, json.loads(line)
            offset += len(line)


def _read_indexed_unit(path: Path, cursor: int, unit: str) -> dict:
    """Only accept the requested report record, at its original line boundary."""
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW), "rb") as source:
        if cursor >= os.fstat(source.fileno()).st_size:
            raise KeyError(unit)
        if cursor:
            source.seek(cursor - 1)
            if source.read(1) != b"\n":
                raise KeyError(unit)
        line = source.readline(32 * 1024 * 1024 + 1)
        if len(line) > 32 * 1024 * 1024:
            raise ValueError("目录预览记录过大，请重新扫描")
        entry = json.loads(line)
    if entry.get("unit") != unit:
        raise KeyError(unit)
    return entry


def _report_file(path: Path):
    # API and Worker may use different UIDs with the same primary group.
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o640)
    try:
        os.fchmod(fd, 0o640)
        return os.fdopen(fd, "w", encoding="utf-8")
    except BaseException:
        os.close(fd)
        raise


def _write_json(stream, data: dict) -> None:
    stream.write(json.dumps(data, ensure_ascii=False, separators=(",", ":")) + "\n")


def _persist(stream) -> None:
    stream.flush()
    os.fsync(stream.fileno())


def enqueue_preview(session_factory, settings: Settings, selection: str) -> dict:
    chosen = _selection(selection, settings)
    with session_factory() as session:
        session.execute(text("BEGIN IMMEDIATE"))
        require_ordinary_scope(session, chosen)
        active = session.scalar(select(func.count(WorkJob.id)).where(
            WorkJob.kind == PREVIEW_KIND, WorkJob.status.in_(ACTIVE),
            func.json_extract(WorkJob.state_json, "$.organizer_flow") == FLOW,
        ))
        if active >= 3:
            raise ValueError("当前扫描任务较多，请稍后重试")
        return _receipt(_new_job(session, settings, PREVIEW_KIND, {"selection": str(chosen)}))


def get_preview(session_factory, settings: Settings, job_id: int, *,
                page: int, page_size: int, status_filter: str) -> dict:
    if status_filter not in ("all", *PREVIEW_STATUSES):
        raise ValueError("无效的预览状态")
    with session_factory() as session:
        job, state = _job(session, PREVIEW_KIND, job_id)
        batch = _batch_for_preview(session, job_id)
        scan = organizer_checkpoint(job).get(PREVIEW_PROGRESS_KEY)
        progress = _progress(job)
        if job.status == "running" and progress["message"] in (None, "", "等待扫描"):
            # A preview started before this upgrade may still report its queue message.
            progress["message"] = "正在扫描目录"
        result = {
            **_receipt(job), "selection": state["selection"], "error": job.error_text,
            "progress": progress, "batch_job_id": str(batch.id) if batch else None,
            "started_at": job.started_at.replace(tzinfo=timezone.utc).isoformat() if job.started_at else None,
            "heartbeat_at": job.heartbeat_at.replace(tzinfo=timezone.utc).isoformat() if job.heartbeat_at else None,
            "scan_progress": scan if isinstance(scan, dict) and job.status in ACTIVE else None,
            "execution_enabled": settings.allow_mutation and settings.allow_delete,
            "summary": None, "units": [], "filtered_total": 0, "read_only": True,
            "page": page, "page_size": page_size,
        }
    if result["status"] == "completed":
        report = _report_dir(settings, job_id)
        result["summary"] = {key: value for key, value in _plan_summary(report).items()
                             if key not in ("recycle_binding", "recycle_projection")}
        offset = (page - 1) * page_size
        for cursor, unit in _indexed_rows(report / "units.jsonl"):
            if status_filter != "all" and unit["status"] != status_filter:
                continue
            if offset <= result["filtered_total"] < offset + page_size:
                unit.pop("recycle_identity", None)
                unit.pop("_recycle_bucket_identity", None)
                unit.pop("_empty_bucket_identity", None)
                unit.pop("_empty_bucket_after", None)
                if unit["status"] == "already_organized":
                    unit["contents_cursor"] = str(cursor)
                elif unit.get("mapping_id") and unit["status"] == "ready":
                    unit["mapping_cursor"] = str(cursor)
                result["units"].append(unit)
            result["filtered_total"] += 1
    return result


def _contents_protected(path: Path, reserved: tuple[Path, ...]) -> bool:
    return (is_reserved_workspace(path) or any(part.casefold() in _CONTENTS_EXCLUDES for part in path.parts)
            or any(path.is_relative_to(root) for root in reserved))


def _list_current_entries(root: Path, directory: Path, *, page: int, page_size: int,
                          reserved: tuple[Path, ...]) -> tuple[list[dict], int]:
    """Open descendants relative to the observed root and enumerate one directory only."""
    fd = _open_directory_nofollow(root)
    try:
        device = os.fstat(fd).st_dev
        for segment in directory.relative_to(root).parts:
            child_fd = os.open(segment, _DIRECTORY_FLAGS, dir_fd=fd)
            os.close(fd)
            fd = child_fd
            if os.fstat(fd).st_dev != device:
                raise ValueError("此目录位于其他挂载点")
        first, end = (page - 1) * page_size, page * page_size
        candidates = []
        total = 0
        with os.scandir(fd) as entries:
            for index, entry in enumerate(entries):
                if index == MAX_SCOPE_ENTRIES_PER_DIRECTORY:
                    raise ValueError("目录条目过多，请在文件空间查看")
                path = directory / entry.name
                if _contents_protected(path, reserved):
                    continue
                try:
                    info = entry.stat(follow_symlinks=False)
                except FileNotFoundError:
                    continue
                folder = stat.S_ISDIR(info.st_mode)
                if info.st_dev != device or not (folder or stat.S_ISREG(info.st_mode)):
                    continue
                total += 1
                row = _MaxHeapCandidate((not folder, natural_sort_key(entry.name), entry.name), (path, folder))
                if len(candidates) < end:
                    heapq.heappush(candidates, row)
                elif row.sort_key < candidates[0].sort_key:
                    heapq.heapreplace(candidates, row)
        items = []
        for candidate in sorted(candidates, key=lambda row: row.sort_key)[first:end]:
            path, folder = candidate.val
            items.append({"name": path.name, "path": str(path), "type": "directory" if folder else "file",
                          **({"kind": get_media_type(path.suffix)} if not folder else {})})
        return items, total
    finally:
        os.close(fd)


def get_current_entries(session_factory, settings: Settings, job_id: int, *, unit: str, cursor: int,
                        directory: str, page: int, page_size: int) -> dict:
    """Show the live layout of an already-organized unit from a completed preview."""
    with session_factory() as session:
        job, state = _job(session, PREVIEW_KIND, job_id)
        if job.status != "completed":
            raise ValueError("预览尚未完成")
    row = _read_indexed_unit(_report_dir(settings, job_id) / "units.jsonl", cursor, unit)
    if row.get("status") != "already_organized":
        raise KeyError(unit)
    root = _selection(unit, settings)
    selection = _selection(state["selection"], settings)
    chosen = _selection(directory, settings)
    reserved = (settings.config_dir.resolve(), settings.quarantine_root.resolve())
    if (not root.is_relative_to(selection) or not chosen.is_relative_to(root)
            or _contents_protected(chosen, reserved)):
        raise ValueError("请选择该整理单元内的目录")
    entries, total = _list_current_entries(selection, chosen, page=page, page_size=page_size, reserved=reserved)
    return {"unit": unit, "directory": directory, "items": entries,
            "page": page, "page_size": page_size, "total": total, "read_only": True}


def get_mapping(session_factory, settings: Settings, job_id: int, mapping_id: str, *,
                page: int, page_size: int) -> dict:
    if len(mapping_id) != 64 or any(c not in "0123456789abcdef" for c in mapping_id):
        raise KeyError(mapping_id)
    with session_factory() as session:
        job, _ = _job(session, PREVIEW_KIND, job_id)
        if job.status != "completed":
            raise ValueError("预览尚未完成")
    report = _report_dir(settings, job_id)
    path = report / f"{mapping_id}.jsonl"
    unit = next((row for row in _rows(report / "units.jsonl")
                 if row.get("mapping_id") == mapping_id), None)
    if unit is None:
        raise KeyError(mapping_id)
    offset = (page - 1) * page_size
    return {
        "job_id": str(job_id), "mapping_id": mapping_id, "page": page, "page_size": page_size,
        "total_moves": unit["total_proposals"], "read_only": True,
        "moves": list(islice(_rows(path), offset, offset + page_size)),
    }


def get_directory_flows(session_factory, settings: Settings, job_id: int, *, unit: str, cursor: int) -> dict:
    """Aggregate just the selected unit's recorded mapping, including legacy preview reports."""
    with session_factory() as session:
        job, _ = _job(session, PREVIEW_KIND, job_id)
        if job.status != "completed":
            raise ValueError("预览尚未完成")
    report = _report_dir(settings, job_id)
    row = _read_indexed_unit(report / "units.jsonl", cursor, unit)
    mapping_id = hashlib.sha256(unit.encode()).hexdigest()
    if row.get("status") != "ready" or row.get("mapping_id") != mapping_id:
        raise KeyError(unit)
    relations: dict[tuple[str, str], dict[str, int]] = {}
    count = 0
    with closing(_rows(report / f"{mapping_id}.jsonl")) as moves:
        for move in moves:
            if not isinstance(move, dict):
                raise ValueError("目录映射记录不完整")
            kind, source, target = move.get("kind"), move.get("source"), move.get("target")
            if (kind not in ("P", "V", "Other", "Directory")
                    or not isinstance(source, str) or not source.startswith("/")
                    or not isinstance(target, str) or not target.startswith("/")):
                raise ValueError("目录映射记录不完整")
            # A directory move represents that whole child. A file contributes one item
            # between its actual parent folders, including a rename in the same folder.
            pair = (source, target) if kind == "Directory" else (os.path.dirname(source), os.path.dirname(target))
            if pair not in relations and len(relations) >= MAX_DIRECTORY_FLOW_RELATIONS:
                return {"unit": unit, "too_many_relations": True, "relations": []}
            counts = relations.setdefault(pair, {})
            counts[kind] = counts.get(kind, 0) + 1
            count += 1
    if count != row.get("total_proposals"):
        raise ValueError("目录映射统计与原预览不一致，请重新扫描")
    return {
        "unit": unit, "too_many_relations": False,
        "relations": [{"source": source, "target": target, "counts": counts}
                      for (source, target), counts in relations.items()],
    }


def _loose_report(session_factory, settings: Settings, job_id: int, loose_id: str) -> tuple[dict, Path, Path]:
    """Bind a loose-file report ID to a completed preview and its original selection."""
    if len(loose_id) != 64 or any(c not in "0123456789abcdef" for c in loose_id):
        raise KeyError(loose_id)
    with session_factory() as session:
        job, state = _job(session, PREVIEW_KIND, job_id)
        if job.status != "completed":
            raise ValueError("预览尚未完成")
    report = _report_dir(settings, job_id)
    with closing(_rows(report / "units.jsonl")) as rows:
        unit = next((row for row in rows if row.get("loose_id") == loose_id), None)
    if unit is None or unit["status"] != "needs_assignment":
        raise KeyError(loose_id)
    return unit, report / f"loose-{loose_id}.jsonl", Path(state["selection"])


def get_loose_files(session_factory, settings: Settings, job_id: int, loose_id: str, *,
                    page: int, page_size: int) -> dict:
    """Read one page of real sources without exposing the filesystem identity fields."""
    unit, path, _ = _loose_report(session_factory, settings, job_id, loose_id)
    start = (page - 1) * page_size
    with closing(_rows(path)) as rows:
        header = next(rows, None)
        if not isinstance(header, dict):
            raise ValueError("散件预览报告不完整")
        files = []
        if start < unit["total_files"]:
            files = [{key: row[key] for key in ("source", "kind", "bytes")}
                     for row in islice(rows, start, start + page_size)]
    return {
        "job_id": str(job_id), "loose_id": loose_id, "author": unit["unit"],
        "page": page, "page_size": page_size, "total_files": unit["total_files"],
        "packages": list(header["packages"]), "files": files, "read_only": True,
    }


def _name_key(name: str) -> str:
    return normalize("NFC", name).casefold()


def _assignment_package(author: Path, author_fd: int, header: dict, name: str, *,
                        new_package: bool, settings: Settings) -> tuple[Path, list[int] | None]:
    if (not name or name in {".", ".."} or "/" in name or "\0" in name
            or (new_package and (name != name.strip() or "\\" in name or any(ord(char) < 32 for char in name)))):
        raise ValueError("请输入合法的资源包目录名")
    package = _selection(str(author / name), settings)
    target = validate_mutation_destination(package, settings.allowed_roots, settings.quarantine_root)
    if target != package:
        raise ValueError("目标资源包超出作者目录")
    if new_package:
        with os.scandir(author_fd) as entries:
            if any(_name_key(entry.name) == _name_key(name) for entry in entries):
                raise ValueError("新资源包名称已存在，请更换名称或选择现有资源包")
        return package, None
    expected = header["packages"].get(name)
    if expected is None:
        raise ValueError("请选择扫描时存在的同作者资源包")
    info = os.stat(name, dir_fd=author_fd, follow_symlinks=False)
    if not stat.S_ISDIR(info.st_mode) or [info.st_dev, info.st_ino] != expected:
        raise ValueError("目标资源包已经变化，请重新扫描")
    return package, expected


def _assignment_moves(author: Path, author_fd: int, package: Path, package_fd: int | None,
                      rows: dict[str, dict], settings: Settings) -> list[dict]:
    """Recheck source identity and build only same-name, no-overwrite MOVE items."""
    with os.scandir(package_fd) if package_fd is not None else nullcontext(()) as entries:
        occupied = {_name_key(entry.name) for entry in entries}
    moves = []
    for path, snapshot in rows.items():
        source = _selection(path, settings)
        if source.parent != author:
            raise ValueError("只可归属作者目录的直属文件")
        info = os.stat(source.name, dir_fd=author_fd, follow_symlinks=False)
        identity = [info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns]
        if (not stat.S_ISREG(info.st_mode) or identity !=
                [snapshot[key] for key in ("device", "inode", "bytes", "mtime_ns", "ctime_ns")]):
            raise ValueError(f"源文件已经变化，请重新扫描：{source.name}")
        if _name_key(source.name) in occupied:
            raise ValueError(f"目标已存在同名文件：{source.name}")
        occupied.add(_name_key(source.name))
        target = _selection(str(package / source.name), settings)
        if target != validate_mutation_destination(target, settings.allowed_roots, settings.quarantine_root):
            raise ValueError("目标文件超出资源包目录")
        moves.append({
            "operation": "move", "source": path, "target": str(target),
            "expected_device": info.st_dev, "expected_inode": info.st_ino,
            "expected_size": info.st_size, "expected_mtime_ns": info.st_mtime_ns,
        })
    return moves


def create_assignment_draft(service, job_id: int, loose_id: str, *, sources: list[str],
                            package_name: str, new_package: bool) -> dict:
    """Create a MOVE draft from explicitly selected files in one Luolcy author report."""
    settings = service.settings
    unit, report, selection = _loose_report(service.SessionLocal, settings, job_id, loose_id)
    media_package_root = settings.media_package_root
    author = _selection(unit["unit"], settings)
    if media_package_root is None or not author.is_relative_to(selection):
        raise ValueError("作者目录超出原扫描范围")
    _, depth = _validate_scope(author, media_package_root=media_package_root,
                               allowed_roots=settings.allowed_roots, quarantine_root=settings.quarantine_root)
    if depth != 3:
        raise ValueError("只能从 Luolcy 的作者层生成归属草稿")
    selected = set(sources)
    if not selected or len(selected) != len(sources):
        raise ValueError("请选择不同的待归属文件")
    with closing(_rows(report)) as rows:
        header = next(rows, None)
        if not isinstance(header, dict):
            raise ValueError("散件预览报告不完整")
        matching = {row["source"]: row for row in rows if row["source"] in selected}
    if matching.keys() != selected:
        raise ValueError("所选文件不在此预览的待归属清单中")
    author_fd = _open_directory_nofollow(author)
    try:
        info = os.fstat(author_fd)
        if [info.st_dev, info.st_ino] != header["author_identity"]:
            raise ValueError("作者目录已经变化，请重新扫描")
        package, package_identity = _assignment_package(
            author, author_fd, header, package_name, new_package=new_package, settings=settings,
        )
        package_fd = None
        try:
            if package_identity is not None:
                package_fd = os.open(package.name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=author_fd)
                info = os.fstat(package_fd)
                if [info.st_dev, info.st_ino] != package_identity:
                    raise ValueError("目标资源包已经变化，请重新扫描")
            moves = _assignment_moves(author, author_fd, package, package_fd, matching, settings)
        finally:
            if package_fd is not None:
                os.close(package_fd)
    finally:
        os.close(author_fd)
    plan = service.create_plan(
        name=f"散件归属 · {author.name} / {package.name}", kind=LUOLCY_ASSIGNMENT_KIND, items=moves,
        metadata={"luolcy_assignment": {
            "assignment_id": uuid4().hex, "preview_job_id": str(job_id),
            "author": str(author), "package": str(package),
            "author_identity": header["author_identity"], "package_identity": package_identity,
            "sources": [[row["source"], [row[key] for key in ("expected_device", "expected_inode",
                                                               "expected_size", "expected_mtime_ns")]] for row in moves],
        }},
    )
    return {"plan_id": str(plan.id), "status": plan.status, "expected_changes": plan.expected_changes}


def enqueue_batch(session_factory, settings: Settings, preview_id: int) -> dict:
    if not (settings.allow_mutation and settings.allow_delete):
        raise PermissionError("当前环境未开启整理权限")
    with session_factory() as session:
        session.execute(text("BEGIN IMMEDIATE"))
        preview, state = _job(session, PREVIEW_KIND, preview_id)
        existing = _batch_for_preview(session, preview_id)
        if existing is not None:
            return _receipt(existing)
        if preview.status != "completed":
            raise ValueError("请等待目录扫描完成")
        require_ordinary_scope(session, _selection(state["selection"], settings))
        summary = _plan_summary(_report_dir(settings, preview_id))
        if summary["ready_count"] == 0:
            raise ValueError("没有可以整理的单元")
        if summary.get("recycle_count"):
            client = zspace_client(settings)
            if client is None or client.binding_id() != summary.get("recycle_binding"):
                raise ValueError("极空间回收预览已失效，请重新扫描")
        return _receipt(_new_job(session, settings, BATCH_KIND, {
            "selection": state["selection"], "preview_job_id": preview_id,
        }, units=summary["unit_count"]))


def _calendar_directory(unit: str) -> tuple[str, Path] | None:
    """Find the outer valid YYMM/YYMMDD pair without interpreting work names as dates."""
    path = Path(unit)
    for folder in reversed((path, *path.parents)):
        parent = folder.parent
        day = folder.name
        if len(day) != 6 or not day.isascii() or not day.isdecimal() or parent.name != day[:4]:
            continue
        try:
            date(2000 + int(day[:2]), int(day[2:4]), int(day[4:]))
        except ValueError:
            continue
        kind = "luolcy" if any(part.casefold() == "luolcy" for part in parent.parts) else "other"
        return kind, folder
    return None


def _organized_dates(events, *, date_directory: str | None, page: int, page_size: int) -> dict:
    """Aggregate completed changes and optionally page the successful units for one exact date."""
    months: dict[tuple[str, Path], dict[Path, int]] = {}
    items = []
    total = 0
    offset = (page - 1) * page_size
    for event in events:
        # This successful cleanup receipt also covers an already absent bucket.
        # It is valid for recovery, but it does not prove a new change.
        unit = event.get("unit")
        if not isinstance(unit, str) or event.get("reason") == "旧空桶已不存在":
            continue
        calendar = _calendar_directory(unit)
        if calendar is None:
            continue
        kind, day = calendar
        days = months.setdefault((kind, day.parent), {})
        days[day] = days.get(day, 0) + 1
        if str(day) == date_directory:
            if offset <= total < offset + page_size:
                items.append(event)
            total += 1
    groups = [
        {"kind": kind, "month": month.name, "directory": str(month), "unit_count": sum(days.values()),
         "days": [{"date": day.name, "directory": str(day), "unit_count": days[day]}
                  for day in sorted(days, reverse=True)]}
        for (kind, month), days in sorted(
            months.items(), key=lambda entry: (entry[0][0], -int(entry[0][1].name), str(entry[0][1])),
        )
    ]
    return {"organized_months": groups, **({"items": items, "filtered_total": total} if date_directory else {})}


def get_batch(session_factory, settings: Settings, job_id: int, *, page: int, page_size: int,
              status_filter: str = "all", date_directory: str | None = None) -> dict:
    with session_factory() as session:
        # Hold one read snapshot across the checkpoint and the live event suffix.
        session.execute(text("BEGIN"))
        job, state = _job(session, BATCH_KIND, job_id)
        archived = report_state(job)
        cleanup_status = archived.get("status") if archived.get("status") == "pending" else None
        if report_reclaimed(job):
            cleanup_status = "released"
        elif cleanup_status is None and report_missing(settings, PREVIEW_KIND, state["preview_job_id"]):
            cleanup_status = "missing"
        metadata = {
            **_receipt(job), "selection": state["selection"], "error": job.error_text,
            "preview_job_id": str(state["preview_job_id"]), "progress": _progress(job),
            "finished_at": job.finished_at.replace(tzinfo=timezone.utc).isoformat() if job.finished_at else None,
            **({"report_cleanup_status": cleanup_status} if cleanup_status else {}),
            "page": page, "page_size": page_size,
        }
        where = (TaskEvent.job_id == job_id, TaskEvent.event_type == RESULT_EVENT)
        status = func.json_extract(TaskEvent.context_json, "$.status")
        cold = archived_page(session, job, settings.history_archives_dir, page=page,
                             page_size=0 if date_directory else page_size, status_filter=status_filter)
        dates: dict = {"items": [], "filtered_total": 0} if date_directory else {}
        if job.status == "completed" and (cold is None or cold.get("results_archived")):
            tail = session.scalars(select(TaskEvent.context_json).where(*where, status == "success")
                                   .order_by(TaskEvent.id).execution_options(yield_per=128))
            try:
                dates = _organized_dates(
                    chain(iter_archived_results(job, settings.history_archives_dir, "success"),
                          (json.loads(event) for event in tail)),
                    date_directory=date_directory, page=page, page_size=page_size,
                )
            except HistoryArchiveUnavailable:
                # An optional aggregate must not hide an otherwise readable result page.
                if date_directory:
                    raise
        if cold is not None:
            return {**metadata, **cold, **dates}
        counts = dict(session.execute(select(status, func.count()).where(*where).group_by(status)).all())
        event_query = select(TaskEvent.context_json).where(*where)
        if status_filter != "all":
            event_query = event_query.where(status == status_filter)
        events = session.scalars(event_query.order_by(
            TaskEvent.id,
        ).offset((page - 1) * page_size).limit(page_size))
        summary = archived_result(job) if not counts else None
        return {
            **metadata,
            "summary": summary or {f"{name}_count": counts.get(name, 0) for name in RESULT_STATUSES},
            "items": [] if date_directory else [json.loads(event) for event in events],
            "filtered_total": sum(counts.values()) if status_filter == "all" else counts.get(status_filter, 0),
            **dates,
        }


def _preview_row(record: dict, report: Path) -> dict:
    mapping = record.get("_mapping_items", []) if record["status"] == "ready" else []
    if record.get("operation") in APPEND_MEDIA_OPERATIONS:
        mapping = [move for move in mapping if move["source"] != move["target"]]
    mapping_id = hashlib.sha256(record["unit"].encode()).hexdigest() if mapping else None
    if mapping_id is not None:
        with _report_file(report / f"{mapping_id}.jsonl") as stream:
            for move in mapping:
                _write_json(stream, {key: move[key] for key in ("source", "target", "target_name", "kind", "bytes")})
            _persist(stream)
    loose_files = record.get("_loose_files", [])
    loose_id = hashlib.sha256(record["unit"].encode()).hexdigest() if loose_files else None
    if loose_id is not None:
        with _report_file(report / f"loose-{loose_id}.jsonl") as stream:
            _write_json(stream, {"packages": record["_packages"], "author_identity": record["_author_identity"]})
            for loose_file in loose_files:
                _write_json(stream, loose_file)
            _persist(stream)
    totals = record.get("totals", {})
    cleanup_paths = record.get("wrapper_cleanup", [])
    preserved_paths = record.get("preserved_directory_paths", [])
    recycling = record.get("operation") == RECYCLE_DOWNLOAD_EXTRAS
    return {
        "unit": record["unit"], "status": record["status"], "reason": record.get("reason"),
        "operation": record.get("operation"), "organizer_mode": record.get("organizer_mode"),
        **({"local_media_kinds": record["local_media_kinds"]} if record.get("local_media_kinds") else {}),
        **({"local_scope": record["local_scope"]} if record.get("local_scope") is not None else {}),
        **({"whole_author": True} if record.get("whole_author") else {}),
        **({"luolcy_author_siblings": record["luolcy_author_siblings"]}
           if record.get("luolcy_author_siblings") else {}),
        **({"luolcy_root_fingerprint": record["luolcy_root_fingerprint"]}
           if record.get("luolcy_root_fingerprint") is not None else {}),
        "totals": totals, "total_files": 1 if recycling else sum(totals.values()),
        **({"recycle_reason": record["recycle_reason"], "recycle_identity": record["recycle_identity"]}
           if recycling else {}),
        **({"_recycle_bucket_identity": record["_recycle_bucket_identity"]}
           if recycling and "_recycle_bucket_identity" in record else {}),
        **({key: record[key] for key in ("_empty_bucket_identity", "_empty_bucket_after") if key in record}),
        "total_bytes": record.get("total_bytes", 0), "groups": record.get("groups", []),
        **({"bucket_rule": record["bucket_rule"]} if mapping_id and "bucket_rule" in record else {}),
        "needed_moves": record.get("actual_moves", 0),
        "renamed_count": record.get("renamed_count", 0),
        "wrapper_cleanup_count": len(cleanup_paths),
        **({"wrapper_cleanup_paths": cleanup_paths[:10]} if cleanup_paths else {}),
        **({"preserved_directory_paths": preserved_paths} if preserved_paths else {}),
        "total_proposals": len(mapping), "mapping_id": mapping_id,
        **({"loose_id": loose_id} if loose_id is not None else {}),
        "sample_moves": mapping[:10], "truncated": len(mapping) > 10,
        "input_fingerprint": record.get("input_fingerprint"),
        "conflicts": record.get("conflicts", []), "read_only": True,
    }


@register_handler
class MediaOrganizerPreviewHandler(TaskHandler):
    job_type = PREVIEW_KIND
    supports_retry = False

    def run(self, job: WorkJob, context: JobContext, settings: Settings) -> None:
        from app.batch.media_organizer_planner import iter_organizing_previews

        state = json.loads(job.state_json)
        if state.get("organizer_flow") != FLOW:
            raise ValueError("历史预览需重新扫描")
        selection = _selection(state["selection"], settings)
        with context.SessionLocal() as session:
            require_ordinary_scope(session, selection)
        summary = dict.fromkeys([f"{status}_count" for status in PREVIEW_STATUSES], 0)
        summary.update(unit_count=0, file_count=0, needed_moves=0, renamed_count=0,
                       total_bytes=0, wrapper_cleanup_count=0, read_only=True,
                       totals={"P": 0, "V": 0, "Other": 0})
        scan = {"phase": "preparing", "directory": str(selection), "directories_scanned": 0, "recycle_count": 0}
        checkpoint = organizer_checkpoint(job)
        last_check = time.monotonic()

        def publish_progress(*, force: bool = False) -> None:
            """Publish counters alongside the existing, throttled lease checkpoint."""
            nonlocal last_check
            now = time.monotonic()
            if not force and now - last_check < PREVIEW_PROGRESS_INTERVAL:
                return
            data = {
                **scan, "directory": sanitize_text(str(scan["directory"])),
                "files_count": summary["file_count"],
                **{key: summary[key] for key in (
                    "ready_count", "blocked_count", "needs_assignment_count", "already_organized_count",
                )},
            }
            context.checkpoint(
                progress_current=summary["unit_count"],
                progress_message=PREVIEW_PHASE_LABELS[scan["phase"]],
                checkpoint_data={**checkpoint, "schema_version": 1, PREVIEW_PROGRESS_KEY: data},
            )
            last_check = now

        def begin_phase(phase: str, path: Path) -> None:
            scan.update(phase=phase, directory=str(path), directories_scanned=0)
            publish_progress(force=True)

        def visit_directory(path: Path) -> None:
            scan["directory"] = str(path)
            scan["directories_scanned"] += 1
            publish_progress()

        publish_progress(force=True)
        report = _report_dir(settings, job.id)
        report.parent.mkdir(mode=0o750, exist_ok=True)
        report.mkdir(mode=0o750)
        client = zspace_client(settings)
        extras = []
        if client:
            begin_phase("attachments", selection)
            for candidate in iter_recycle_candidates(selection, settings, publish_progress, on_directory=visit_directory):
                extras.append(candidate)
                scan["recycle_count"] = len(extras)
                publish_progress()
        if extras:
            summary.update(recycle_count=len(extras), recycle_binding=client.binding_id())
        omissions = frozenset(Path(row["unit"]) for row in extras)
        if client:
            summary["recycle_projection"] = True
            omissions |= {settings.data_mount / LEGACY_RECYCLE_PROBE_NAME}
        with omit_recycle_files(omissions), _report_file(report / "units.jsonl") as stream:
            media = iter_organizing_previews(
                selection, allowed_roots=settings.allowed_roots, quarantine_root=settings.quarantine_root,
                media_package_root=settings.media_package_root, check_cancelled=publish_progress,
                include_mapping=True, on_phase=begin_phase, on_directory=visit_directory,
            )
            for record in chain(extras, media):
                row = _preview_row(record, report)
                _write_json(stream, row)
                summary[f"{row['status']}_count"] += 1
                summary["unit_count"] += 1
                summary["file_count"] += row["total_files"]
                for key in ("needed_moves", "renamed_count", "total_bytes", "wrapper_cleanup_count"):
                    summary[key] += row[key]
                for kind in summary["totals"]:
                    summary["totals"][kind] += row["totals"].get(kind, 0)
                publish_progress()
            begin_phase("writing", selection)
            _persist(stream)
        with _report_file(report / "summary.json") as stream:
            _write_json(stream, summary)
            _persist(stream)
        context.checkpoint(progress_current=summary["unit_count"], progress_total=summary["unit_count"],
                           progress_message="目录预览完成")


def _record_results(context: JobContext, ordinal: int, total: int, results: list[dict]) -> None:
    """Commit a contiguous run of results and advance its durable resume position."""
    from app.tasks.recovery import assert_active_worker_lease

    end = ordinal + len(results)
    with context.SessionLocal() as session:
        session.execute(text("BEGIN IMMEDIATE"))
        now = utcnow()
        assert_active_worker_lease(session, context.worker_id, now=now)
        job = session.get(WorkJob, context.job_id)
        if (job is None or job.status != "running" or job.progress_current != ordinal
                or job.progress_total != total or end > total):
            raise ValueError("批量整理进度已经变化")
        job.progress_current = end
        job.progress_message = f"已处理 {end}/{total} 个整理单元"
        job.heartbeat_at = now
        for index, result in enumerate(results, start=ordinal + 1):
            log_task_event(session, job_id=job.id, event_type=RESULT_EVENT,
                           message=f"已处理 {index}/{total} 个整理单元", context=result, timestamp=now)
        session.commit()


def _finish_unit(unit: dict, settings: Settings, path: Path, job_id: int, fence,
                 *, selection: Path) -> tuple[str, str | None, dict[str, str]]:
    from app.batch.media_organizer_archive import execute_repeated_archive, freeze_repeated_archive
    from app.batch.media_organizer_planner import _resolved_protected_roots, preview_organizing_unit
    from app.batch.media_package_execution import (
        MediaPackageExecutionConflict, execute_frozen_manifest, load_frozen_manifest,
        prepare_organizer_manifest, save_frozen_manifest,
    )

    if unit["status"] == "blocked":
        return "conflict", unit["reason"] or "预览发现目标或目录冲突", {}
    if unit["status"] != "ready":
        return "skipped", unit["reason"], {}
    try:
        chosen = _selection(unit["unit"], settings)
        if unit.get("operation") == PROMOTE_ARCHIVE_CHILDREN:
            if unit.get("organizer_mode") != "semantic" or not chosen.parent.is_relative_to(selection):
                raise ValueError("重复归档目标超出原确认范围")
            _selection(str(chosen.parent), settings)
            protected = _resolved_protected_roots(settings.media_package_root, settings.quarantine_root)
            fingerprint = unit.get("input_fingerprint")
            if not isinstance(fingerprint, str):
                raise ValueError("重复归档预览缺少目录指纹")
            if os.path.lexists(path):
                manifest = load_frozen_manifest(path, job_id=job_id, package=chosen)
            else:
                manifest = freeze_repeated_archive(
                    chosen, protected, fingerprint, job_id, check_cancelled=fence,
                    allow_fuse_compat=settings.media_package_fuse_compat_enabled,
                )
                fence()
                save_frozen_manifest(path, manifest)
            execute_repeated_archive(chosen, manifest, protected, fingerprint, lease_fence=fence,
                                     allow_fuse_compat=settings.media_package_fuse_compat_enabled,
                                     link_intent=LinkIntent(path.with_suffix(".link.json")))
            return "success", None, {}
        local_media_kinds = tuple(unit.get("local_media_kinds", ()))
        whole_author = unit.get("whole_author", False)
        options = {
            "mode": unit["organizer_mode"], "allowed_roots": settings.allowed_roots,
            "media_package_root": settings.media_package_root, "quarantine_root": settings.quarantine_root,
        }
        if os.path.lexists(path):
            manifest = load_frozen_manifest(path, job_id=job_id, package=chosen)
            package_root = settings.media_package_root
            if (manifest.get("organizer_mode") != options["mode"]
                    or tuple(manifest.get("local_media_kinds", ())) != local_media_kinds
                    or manifest.get("local_scope") != unit.get("local_scope")
                    or manifest.get("whole_author", False) != whole_author
                    or manifest.get("luolcy_author_siblings", {}) != unit.get("luolcy_author_siblings", {})
                    or manifest.get("luolcy_root_fingerprint") != unit.get("luolcy_root_fingerprint")
                    or manifest.get("input_fingerprint") != unit["input_fingerprint"]
                    or manifest.get("media_package_root") != (str(package_root) if package_root else None)
                    or manifest.get("quarantine_root") != (str(settings.quarantine_root)
                                                           if settings.quarantine_root else None)):
                raise MediaPackageExecutionConflict("当前目录设置或冻结记录已变化")
        else:
            manifest = prepare_organizer_manifest(chosen, preview_record=unit, job_id=job_id, **options)
            fence()
            save_frozen_manifest(path, manifest)
        execute_frozen_manifest(
            manifest, lease_fence=fence, allow_fuse_compat=settings.media_package_fuse_compat_enabled,
            link_intent=LinkIntent(path.with_suffix(".link.json")),
        )
        if options["mode"] == "luolcy" and whole_author:
            # The executor verified the exact frozen files and buckets at the author root.
            return "success", None, {}
        fresh = preview_organizing_unit(
            chosen, include_items=True, local_media_kinds=local_media_kinds, whole_author=whole_author,
            local_scope=unit.get("local_scope"),
            video_bucket_limit=manifest.get("video_bucket_limit", MAX_FILES_PER_GROUP), **options,
        )
        if fresh["status"] != "already_organized":
            raise MediaPackageExecutionConflict("整理后重新扫描时仍发现变更")
        expected = {row["final"]: row["identity"] for row in manifest["moves"]}
        live = {row["path"]: [row[key] for key in ("dev", "ino", "bytes", "mtime_ns")]
                for row in fresh["_snapshot_items"]}
        if live != expected:
            raise MediaPackageExecutionConflict("整理后文件与确认的预览记录不一致")
        return "success", None, {}
    except MediaPackageExecutionConflict as exc:
        return "conflict", str(exc), _conflict_paths(target=exc.target, source=exc.source)
    except ValueError as exc:
        return "conflict", str(exc), {}
    except OSError as exc:
        return "failed", str(exc), {}


def _archive_children_need_attention(context: JobContext, unit: str) -> bool:
    """A prior failure must retain the reported original descendant paths."""
    prefix = unit + "/"
    if sanitize_text(prefix) != prefix:
        # Stored task paths are sanitized. A redacted ancestor cannot prove
        # ownership of all failure events in this subtree.
        return True
    status = func.json_extract(TaskEvent.context_json, "$.status")
    path = func.json_extract(TaskEvent.context_json, "$.unit")
    with context.SessionLocal() as session:
        return session.scalar(select(TaskEvent.id).where(
            TaskEvent.job_id == context.job_id, TaskEvent.event_type == RESULT_EVENT,
            status.in_(("failed", "conflict")), func.substr(path, 1, len(prefix)) == prefix,
        ).limit(1)) is not None


def _finish_recycle(unit: dict, settings: Settings, client, fence, remember) -> tuple[str, str]:
    """Validate the reviewed file before saving an intent and requesting native recycle."""
    try:
        source = _selection(unit["unit"], settings)
        info = source.lstat()
        if (client is None or info.st_nlink != 1 or recycle_identity(info) != unit.get("recycle_identity")
                or not matches_reviewed_candidate(source, info, unit.get("recycle_reason"))):
            return "conflict", "附带文件已变化，请重新扫描"
        remember()
        client.recycle(source, identity=unit["recycle_identity"][:4], fence=fence)
        return "success", "已移入极空间回收站"
    except FileNotFoundError:
        return "conflict", "原文件已变化，请在极空间核对"
    except (OSError, ValueError) as exc:
        return "failed", str(exc)


def _finish_empty_bucket(unit: dict, settings: Settings, selection: Path, context: JobContext,
                         fence) -> tuple[str, str]:
    """Apply the approved empty-bucket entry after its owning move has committed."""
    if unit["status"] != "ready":
        return "failed", "空桶清理预览不完整"
    try:
        path = _selection(unit["unit"], settings)
        identity = unit.get("_empty_bucket_identity")
        if (path == selection or not path.is_relative_to(selection) or path in settings.allowed_roots
                or path.is_relative_to(settings.config_dir.resolve()) or generated_bucket_kind(path) is None
                or not isinstance(identity, list) or len(identity) != 3
                or any(type(value) is not int or value <= 0 for value in identity)):
            return "failed", "空桶清理范围或身份无效"
        owner = unit.get("_empty_bucket_after")
        if owner is not None:
            bound_owner = _selection(owner, settings)
            if (bound_owner == path or not path.is_relative_to(bound_owner)
                    or not bound_owner.is_relative_to(selection) or sanitize_text(owner) != owner):
                return "failed", "空桶所属整理单元无效"
            with context.SessionLocal() as session:
                prior = session.scalar(select(func.json_extract(TaskEvent.context_json, "$.status")).where(
                    TaskEvent.job_id == context.job_id,
                    TaskEvent.event_type == RESULT_EVENT,
                    func.json_extract(TaskEvent.context_json, "$.unit") == owner,
                ).order_by(TaskEvent.id.desc()).limit(1))
            if prior != "success":
                return "skipped", "所属目录整理未成功，已保留旧桶"
        result = remove_reviewed_empty_bucket(path, selection, identity, fence)
        if result.state == "completed":
            return "success", "已清理旧空桶"
        if result.state == "skipped":
            if result.reason == "source does not exist":
                return "success", "旧空桶已不存在"
            return "skipped", "旧桶内容、身份或挂载边界已变化，已保留"
        return "failed", result.reason
    except (OSError, ValueError) as exc:
        return "failed", str(exc)


def _recycled_buckets_for_cleanup(context: JobContext, report: Path, recycle_count: int) -> dict[Path, list[int]]:
    """Match frozen buckets to durable, confirmed recycle receipts, including on resume."""
    buckets: dict[Path, list[int] | None] = {}
    where = (TaskEvent.job_id == context.job_id, TaskEvent.event_type == RESULT_EVENT)
    with context.SessionLocal() as session, closing(_rows(report / "units.jsonl")) as rows:
        receipts = session.scalars(select(TaskEvent.context_json).where(*where).order_by(TaskEvent.id)
                                   .limit(recycle_count)).yield_per(100)
        with closing(receipts):
            count = 0
            for unit, raw in zip(islice(rows, recycle_count), receipts):
                count += 1
                result = json.loads(raw)
                if (unit.get("operation") != RECYCLE_DOWNLOAD_EXTRAS
                        or result.get("operation") != RECYCLE_DOWNLOAD_EXTRAS
                        or result.get("unit") != sanitize_text(unit["unit"])):
                    return {}
                bucket = Path(unit["unit"]).parent
                identity = unit.get("_recycle_bucket_identity")
                confirmed = (result.get("status") == "success" and isinstance(identity, list)
                             and len(identity) == 2 and all(type(value) is int and value > 0 for value in identity))
                buckets[bucket] = identity if confirmed and buckets.get(bucket, identity) == identity else None
        if count != recycle_count or not any(buckets.values()):
            return {}

        # A failed media operation can still need its frozen original folders.
        status = func.json_extract(TaskEvent.context_json, "$.status")
        operation = func.json_extract(TaskEvent.context_json, "$.operation")
        path = func.json_extract(TaskEvent.context_json, "$.unit")
        failed = session.scalars(select(path).where(
            *where, operation.is_distinct_from(RECYCLE_DOWNLOAD_EXTRAS), status.in_(("failed", "conflict")),
        ))
        failed_paths = {Path(value) for value in failed if isinstance(value, str) and Path(value).is_absolute()}
    ancestors = {parent for folder in failed_paths for parent in folder.parents}
    return {bucket: identity for bucket, identity in buckets.items()
            if identity is not None and sanitize_text(str(bucket)) == str(bucket)
            and bucket not in ancestors and bucket not in failed_paths
            and not any(parent in failed_paths for parent in bucket.parents)}


def _conflict_paths(*, target: str | None, source: str | None) -> dict[str, str]:
    def safe(path):
        return (isinstance(path, str) and Path(path).is_absolute() and "\0" not in path
                and sanitize_text(path) == path and len(path.encode()) <= 2048)
    if not safe(target):
        return {}
    return {"target_path": target, **({"source_path": source} if safe(source) else {})}


def _result_conflict_paths(unit: dict) -> dict[str, str]:
    """Keep the first confirmed mapping or path when safe to copy into the result."""
    for conflict in unit.get("conflicts", ()):
        paths = _conflict_paths(target=conflict.get("target") or conflict.get("directory"), source=conflict.get("source"))
        if paths:
            return paths
    return {}


@register_handler
class MediaOrganizerBatchHandler(TaskHandler):
    job_type = BATCH_KIND
    supports_cancel = False
    supports_retry = False
    supports_resume = True

    def run(self, job: WorkJob, context: JobContext, settings: Settings) -> None:
        from app.tasks.recovery import renew_and_assert_worker_lease

        if not (context.worker_id and settings.allow_mutation and settings.allow_delete):
            raise PermissionError("整理需要已授权的 Worker")
        state = json.loads(job.state_json)
        if state.get("organizer_flow") != FLOW:
            raise ValueError("未知的批量整理任务")
        selection = _selection(state["selection"], settings)
        with context.SessionLocal() as session:
            require_ordinary_scope(session, selection)
            preview, bound = _job(session, PREVIEW_KIND, state["preview_job_id"])
            if preview.status != "completed" or bound["selection"] != str(selection):
                raise ValueError("目录预览与批量整理范围不一致")
        report = _report_dir(settings, state["preview_job_id"])
        summary = _plan_summary(report)
        client = zspace_client(settings) if summary.get("recycle_count") else None
        if summary.get("recycle_count") and (
            client is None or client.binding_id() != summary.get("recycle_binding")
        ):
            raise ValueError("极空间回收预览已失效，请重新扫描")
        checkpoint = json.loads(job.checkpoint_json or '{"schema_version":1}')
        previous_intent = checkpoint.get("_zspace_recycle_ordinal")
        omissions = (frozenset({settings.data_mount / LEGACY_RECYCLE_PROBE_NAME})
                     if summary.get("recycle_projection") else frozenset())
        folder = settings.reports_dir / "organizer-v1-executions" / str(job.id)
        if client is not None:
            folder.mkdir(mode=0o750, parents=True, exist_ok=True)
            os.close(_open_directory_nofollow(folder))
        total = job.progress_total
        next_ordinal = job.progress_current
        if not 0 <= next_ordinal <= total:
            raise ValueError("批量整理进度已经变化")
        pending: list[dict] = []
        last_commit = time.monotonic()

        def fence() -> None:
            renew_and_assert_worker_lease(context.SessionLocal, context.worker_id)

        def commit_pending() -> None:
            nonlocal next_ordinal, last_commit
            if pending:
                _record_results(context, next_ordinal, total, pending)
                next_ordinal += len(pending)
                pending.clear()
                last_commit = time.monotonic()

        def remember_recycle(ordinal: int) -> None:
            """An interrupted remote action must not be submitted a second time."""
            fence()
            context.checkpoint(checkpoint_data={**checkpoint, "_zspace_recycle_ordinal": ordinal})

        count = 0
        with closing(_rows(report / "units.jsonl")) as units:
            for count, unit in enumerate(units, start=1):
                ordinal = count - 1
                if ordinal < next_ordinal:
                    continue
                if ordinal >= total or not Path(unit["unit"]).is_relative_to(selection):
                    commit_pending()
                    raise ValueError("预览单元超出原确认范围")
                ready = unit["status"] == "ready"
                if ready:
                    # Checkpoint the prefix before starting a frozen filesystem operation.
                    commit_pending()
                operation = unit.get("operation")
                recycling = operation == RECYCLE_DOWNLOAD_EXTRAS
                cleaning_bucket = operation == CLEANUP_EMPTY_MEDIA_BUCKET
                conflict_paths = {}
                if recycling and not ready:
                    raise ValueError("回收记录不完整")
                if recycling and previous_intent == ordinal:
                    status, reason = "failed", "上次回收请求在确认结果前中断，请在极空间核对"
                elif recycling:
                    status, reason = _finish_recycle(
                        unit, settings, client, fence, lambda: remember_recycle(ordinal),
                    )
                elif cleaning_bucket:
                    status, reason = _finish_empty_bucket(unit, settings, selection, context, fence)
                elif (ready and operation == PROMOTE_ARCHIVE_CHILDREN
                        and _archive_children_need_attention(context, unit["unit"])):
                    status, reason = "skipped", "归档内有未整理完成的子目录，已保留原位置"
                else:
                    with omit_recycle_files(omissions):
                        status, reason, conflict_paths = _finish_unit(
                            unit, settings, folder / f"{ordinal}.json", job.id, fence, selection=selection,
                        )
                result = {"unit": unit["unit"], "status": status, "reason": reason}
                if recycling or cleaning_bucket:
                    result["operation"] = operation
                if status == "conflict":
                    result.update(conflict_paths or _result_conflict_paths(unit))
                pending.append(result)
                if (ready or len(pending) >= RESULT_COMMIT_SIZE
                        or time.monotonic() - last_commit >= RESULT_COMMIT_INTERVAL):
                    commit_pending()
        commit_pending()
        # A truncated/unpublished report must never look like a complete batch.
        with context.SessionLocal() as session:
            saved = session.get(WorkJob, job.id)
            if count != total or saved is None or saved.progress_current != total or saved.progress_total != total:
                raise ValueError("目录预览报告不完整")
        if client is not None:
            # Freeze, apply and verify all media steps before removing source directories.
            buckets = _recycled_buckets_for_cleanup(context, report, summary["recycle_count"])
            if buckets:
                cleanup_empty_recycle_buckets(selection, settings, buckets, fence)
