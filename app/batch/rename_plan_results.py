"""Read committed rename-plan outcomes and recheck selected saved mappings."""
from __future__ import annotations

from collections import Counter
import os
from pathlib import Path
import stat
from typing import Literal

from sqlalchemy import String, case, cast, func, select, text

from app.batch.file_rename import _open_directory_nofollow
from app.exceptions import StateConflictError
from app.models import BatchPlan, BatchPlanItem, WorkJob
from app.path_safety import require_allowed_path, require_unreserved_path

RenameOutcome = Literal["all", "attention"]
_ATTENTION = ("failed", "skipped", "stale")
_REVIEWABLE = ("completed", "partial", "failed", "stale")
_ACTIVE_JOB_STATES = ("queued", "running", "paused", "cancel_requested")
_TARGET_OCCUPIED = ("target already exists", "target_exists", "目标文件已存在")


def _rename_plan(session, plan_id: int) -> BatchPlan:
    plan = session.get(BatchPlan, plan_id)
    if plan is None or plan.kind != "rename":
        raise KeyError(plan_id)
    return plan


def _rename_rows(plan_id: int):
    return (BatchPlanItem.plan_id == plan_id, BatchPlanItem.operation == "rename")


def _execution_jobs(plan_id: int):
    state = case((func.json_valid(WorkJob.state_json), WorkJob.state_json), else_="{}")
    return (
        WorkJob.kind == "batch-plan-execute",
        cast(func.json_extract(state, "$.plan_id"), String) == str(plan_id),
    )


def _checked_entry(path: Path, settings):
    """Inspect a plan path without following a replacement leaf or ancestor symlink."""
    parent = require_allowed_path(path.parent, settings.allowed_roots)
    if (not path.is_absolute() or parent != path.parent or not path.name
            or path.is_relative_to(settings.config_dir.resolve())
            or any(part.casefold().startswith(".nfc-") for part in path.parts)):
        raise ValueError("原计划路径已变化")
    require_unreserved_path(parent, settings.quarantine_root)
    if settings.quarantine_root and path == settings.quarantine_root.resolve():
        raise ValueError("原计划路径已变化")
    parent_fd = _open_directory_nofollow(parent)
    try:
        return os.stat(path.name, dir_fd=parent_fd, follow_symlinks=False)
    except FileNotFoundError:
        return None
    finally:
        os.close(parent_fd)


def _occupied_path(path: Path, info: os.stat_result | None) -> str | None:
    return str(path) if info is not None and (stat.S_ISREG(info.st_mode) or stat.S_ISDIR(info.st_mode)) else None


def _historical_occupant(item: BatchPlanItem, settings) -> str | None:
    if item.state not in _ATTENTION or item.target_path is None or item.reason not in _TARGET_OCCUPIED:
        return None
    path = Path(item.target_path)
    try:
        return _occupied_path(path, _checked_entry(path, settings))
    except (ValueError, OSError, RuntimeError):
        return None


def get_rename_results(service, plan_id: int, page: int, page_size: int, outcome: RenameOutcome) -> dict:
    """Read one sorted page and plan-wide counts from the same committed snapshot."""
    with service.SessionLocal() as session:
        session.execute(text("BEGIN"))
        plan = _rename_plan(session, plan_id)
        where = _rename_rows(plan.id)
        counts = dict(session.execute(
            select(BatchPlanItem.state, func.count()).where(*where).group_by(BatchPlanItem.state)
        ).all())
        total = sum(counts.values())
        summary = {state: counts.get(state, 0) for state in ("completed", *_ATTENTION)}
        summary["pending"] = total - sum(summary.values())
        first, last = session.execute(
            select(func.min(BatchPlanItem.source_path), func.max(BatchPlanItem.source_path)).where(*where)
        ).one()
        scope = (os.path.commonpath((os.path.dirname(first), os.path.dirname(last)))
                 if first and last and os.path.isabs(first) and os.path.isabs(last) else None)
        task_id = session.scalar(select(WorkJob.id).where(*_execution_jobs(plan.id)).order_by(WorkJob.id.desc()).limit(1))
        if outcome == "attention":
            where = (*where, BatchPlanItem.state.in_(_ATTENTION))
            total = sum(summary[state] for state in _ATTENTION)
        rows = session.scalars(select(BatchPlanItem).where(*where).order_by(
            BatchPlanItem.sequence, BatchPlanItem.id).limit(page_size).offset((page - 1) * page_size)).all()
        return {
            "scope": scope, "total": total, "summary": summary, "task_id": str(task_id) if task_id else None,
            "items": [
                {"id": str(row.id), "source": row.source_path, "target": row.target_path, "state": row.state,
                 "reason": row.reason, "occupied_path": _historical_occupant(row, service.settings)}
                for row in rows
            ],
        }


def _check_mapping(item: BatchPlanItem, settings, repeated_target: bool) -> tuple[str | None, str | None]:
    """Keep each exact saved destination and test current source and target facts only."""
    source, target = Path(item.source_path), Path(item.target_path or "")
    if source == target or not item.target_path:
        return "原计划没有有效的改名目标", None
    try:
        source_info = _checked_entry(source, settings)
        if source_info is None:
            return "源文件已不存在", None
        if not (stat.S_ISREG(source_info.st_mode) or stat.S_ISDIR(source_info.st_mode)):
            return "源路径已变化，无法复查", None
        if ((item.expected_device and source_info.st_dev != item.expected_device)
                or (item.expected_inode and source_info.st_ino != item.expected_inode)
                or (item.expected_mtime_ns and source_info.st_mtime_ns != item.expected_mtime_ns)):
            return "源文件在执行后已变化", None
        occupied = _checked_entry(target, settings)
    except (ValueError, OSError, RuntimeError):
        return "源或目标目录已变化，无法复查", None
    if occupied is not None:
        return "目标文件名已被占用", _occupied_path(target, occupied)
    if repeated_target:
        return "所选项目中的多个源映射到同一目标", None
    return None, None


def recheck_rename_selection(service, plan_id: int, item_ids: list[str]) -> dict:
    """Resolve IDs against one terminal plan and make no filesystem or database writes."""
    with service.SessionLocal() as session:
        session.execute(text("BEGIN"))
        plan = _rename_plan(session, plan_id)
        active_job = session.scalar(select(WorkJob.id).where(
            *_execution_jobs(plan.id), WorkJob.status.in_(_ACTIVE_JOB_STATES)).limit(1))
        if plan.status not in _REVIEWABLE or active_job is not None:
            raise StateConflictError("请等当前计划结束后重新预览")
        rows = session.scalars(select(BatchPlanItem).where(
            *_rename_rows(plan.id), BatchPlanItem.state.in_(_ATTENTION), cast(BatchPlanItem.id, String).in_(item_ids)
        ).order_by(BatchPlanItem.sequence, BatchPlanItem.id)).all()
        if len(rows) != len(item_ids):
            raise StateConflictError("部分所选项已变化，请刷新执行结果后再试")
        target_counts = Counter(row.target_path for row in rows)
        results = []
        for row in rows:
            reason, occupied = _check_mapping(row, service.settings, target_counts[row.target_path] > 1)
            results.append({
                "id": str(row.id), "source": row.source_path, "target": row.target_path,
                "status": "blocked" if reason else "ready", "reason": reason, "occupied_path": occupied,
            })
        return {"items": results}
