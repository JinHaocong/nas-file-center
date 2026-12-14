from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Literal

from sqlalchemy.orm import Session

from app.batch_utilities.empty_dir_quarantine import safe_open_parent_fd
from app.config import Settings
from app.exceptions import StateConflictError
from app.execution import native_recycle
from app.execution.recycle_policy import uses_recycle_destination
from app.models import BatchPlan, BatchPlanItem, WorkJob


def reviewable_recycle_intent(recycle: dict, *, phase: Literal["staging", "dispatched"]) -> dict | None:
    """Identify a record with the evidence needed for the specified action."""
    intent = recycle.get("intent")
    if recycle.get("status") != "uncertain" or not isinstance(intent, dict) or intent.get("phase") != phase:
        return None
    strings = ("item_id", "path", "remote_path", "original_path", "review_token")
    if not all(isinstance(intent.get(key), str) and intent[key] for key in strings):
        return None
    if not intent["item_id"].isascii() or not intent["item_id"].isdecimal():
        return None
    identities = ("parent_device", "parent_inode", "source_device", "source_inode")
    if any(type(intent.get(key)) is not int or intent[key] < 0 for key in identities):
        return None
    if type(intent.get("is_directory")) is not bool:
        return None
    original, path = Path(intent["original_path"]), Path(intent["path"])
    if (not original.is_absolute() or not path.is_absolute() or ".." in original.parts or ".." in path.parts
            or str(original) != intent["original_path"] or str(path) != intent["path"]
            or native_recycle.is_native_recycle_stage(original)):
        return None
    # New requests use the exact original path. Only older records can name
    # a private sibling, either during staging or after dispatch.
    if path == original:
        if phase != "dispatched":
            return None
    elif path.parent != original.parent or not native_recycle.is_native_recycle_stage(path):
        return None
    return intent if isinstance(recycle.get("binding"), str) else None


def _verify_absent(
    source: Path,
    dispatched: Path,
    settings: Settings,
    expected_parent: tuple[int, int],
) -> None:
    """Check the names through the same anchored directory recorded at dispatch."""
    with safe_open_parent_fd(source, settings.allowed_roots) as (parent_fd, leaf):
        parent = os.fstat(parent_fd)
        if (parent.st_dev, parent.st_ino) != expected_parent:
            raise StateConflictError("回收请求的原父目录已变化，暂不能确认")
        for name in {leaf, dispatched.name}:
            try:
                os.stat(name, dir_fd=parent_fd, follow_symlinks=False)
            except FileNotFoundError:
                continue
            location = "原路径" if source == dispatched else "原路径或暂存路径"
            raise StateConflictError(f"{location}仍然存在，暂不能确认已经回收")
        current = source.parent.lstat()
        if source.parent.resolve(strict=True) != source.parent or (current.st_dev, current.st_ino) != expected_parent:
            raise StateConflictError("回收请求的原父目录已变化，暂不能确认")


def _bound_intent_item(
    session: Session, job: WorkJob, recycle: dict, settings: Settings,
    *, phase: Literal["staging", "dispatched"], review_token: str | None,
) -> tuple[dict, BatchPlanItem, Path, Path]:
    intent = reviewable_recycle_intent(recycle, phase=phase)
    if intent is None:
        raise StateConflictError("此任务没有可处理的极空间回收记录")
    if review_token != intent["review_token"]:
        raise StateConflictError("回收核对记录已变化，请刷新任务详情后重新确认")
    row = session.get(BatchPlanItem, intent["item_id"])
    payload = json.loads(job.state_json or "{}")
    plan = session.get(BatchPlan, row.plan_id) if row else None
    if (
        row is None or plan is None or str(row.id) != intent["item_id"]
        or str(plan.id) != str(payload.get("plan_id")) or row.state != "executing"
        or row.source_path != intent["original_path"] or not uses_recycle_destination(row, plan, session)
        or (row.expected_device and row.expected_device != intent["source_device"])
        or (row.expected_inode and row.expected_inode != intent["source_inode"])
    ):
        raise StateConflictError("回收记录已不属于当前计划")

    source = Path(row.source_path)
    dispatched = Path(intent["path"])
    try:
        client = native_recycle.native_client(settings)
        if client.binding_id() != recycle["binding"] or client.remote_path(dispatched) != intent["remote_path"]:
            raise StateConflictError("极空间回收映射已变化，暂不能确认")
    except StateConflictError:
        raise
    except (OSError, ValueError, RuntimeError) as exc:
        raise StateConflictError("无法核对极空间回收映射") from exc
    return intent, row, source, dispatched


def authorize_staging_recovery(
    session: Session, job: WorkJob, recycle: dict, settings: Settings, *, review_token: str | None,
) -> None:
    """Verify a staging retry without declaring that a recycle request was sent."""
    if not settings.allow_mutation:
        raise StateConflictError("文件变更已禁用")
    _bound_intent_item(session, job, recycle, settings, phase="staging", review_token=review_token)


def record_reviewed_recycle(
    session: Session, job: WorkJob, recycle: dict, settings: Settings, *, review_token: str | None,
) -> None:
    """Record the user's positive NAS confirmation only when the local witness agrees."""
    from app.tasks.batch_recycle import write_native_receipt

    intent, row, source, dispatched = _bound_intent_item(
        session, job, recycle, settings, phase="dispatched", review_token=review_token,
    )
    try:
        _verify_absent(source, dispatched, settings, (intent["parent_device"], intent["parent_inode"]))
    except StateConflictError:
        raise
    except (OSError, ValueError, RuntimeError) as exc:
        raise StateConflictError("无法核对极空间回收请求的原位置") from exc

    write_native_receipt(session, job, row, intent, reviewed=True)
    row.state = "completed"
    row.reason = "已移入极空间回收站"
    recycle["recycled_count"] = (recycle.get("recycled_count") or 0) + 1
    recycle["remaining_count"] = max(0, (recycle.get("remaining_count") or 0) - 1)
    if dispatched != source:
        recycle["staged_recycle_count"] = (recycle.get("staged_recycle_count") or 0) + 1
        if intent["is_directory"]:
            recycle["renamed_directory_count"] = (recycle.get("renamed_directory_count") or 0) + 1
    job.progress_current = min(job.progress_total, job.progress_current + 1)
