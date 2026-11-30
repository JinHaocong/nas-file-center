"""Read the committed receipt of a confirmed file workflow."""
from __future__ import annotations

from collections import Counter
import json
import os
from pathlib import Path

from sqlalchemy import case, func, insert, select
from sqlalchemy.orm import Session, sessionmaker

from app.config import Settings
from app.models import BatchPlan, BatchPlanItem, OperationJournal, WorkJob, WorkflowQuickRunFailedItem
from app.path_safety import require_allowed_path, require_unreserved_path
from app.workflows.quick_run import QUICK_RUN_KIND

TERMINAL = frozenset({"completed", "failed", "cancelled"})
SNAPSHOT_KEY = "workflow_quick_run_result"
PAGE_SIZE = 10
_MAX_SQLITE_ID = "9223372036854775807"


def _object(raw: str | None) -> dict:
    try:
        value = json.loads(raw or "{}")
    except (TypeError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


def _items(session: Session, plan_id: int) -> list[BatchPlanItem]:
    return list(session.scalars(select(BatchPlanItem).where(
        BatchPlanItem.plan_id == plan_id,
    ).order_by(BatchPlanItem.sequence, BatchPlanItem.id)))


def _exact_id(value: object) -> bool:
    return (isinstance(value, str) and value.isascii() and value.isdecimal() and not value.startswith("0")
            and (len(value) < len(_MAX_SQLITE_ID) or len(value) == len(_MAX_SQLITE_ID) and value <= _MAX_SQLITE_ID))


def _counts(items: list[BatchPlanItem], failed: list[BatchPlanItem]) -> dict:
    completed = Counter(item.operation for item in items if item.state == "completed")
    reasons = {item.reason for item in failed}
    skipped = sum(item.state == "skipped" for item in items)
    done = sum(completed.values())
    moved, renamed = completed["move"], completed["rename"]
    return {
        "moved_count": moved,
        "renamed_count": renamed,
        "other_completed_count": done - moved - renamed,
        "skipped_count": skipped,
        "failed_count": len(failed),
        "unprocessed_count": len(items) - done - skipped - len(failed),
        "failure_reason": next(iter(reasons)) if len(reasons) == 1 else None,
    }


def capture_workflow_quick_run_result(session: Session, job: WorkJob, items: list[BatchPlanItem]) -> None:
    """Freeze exact failed rows and counts with the execution's terminal transition."""
    checkpoint = _object(job.checkpoint_json)
    if SNAPSHOT_KEY in checkpoint:
        return
    failed = [item for item in items if item.state == "failed"]
    if failed:
        session.execute(insert(WorkflowQuickRunFailedItem), [
            {"job_id": job.id, "item_id": item.id, "sequence": item.sequence, "operation": item.operation,
             "source_path": item.source_path, "target_path": item.target_path, "reason": item.reason}
            for item in failed
        ])
    checkpoint[SNAPSHOT_KEY] = _counts(items, failed)
    job.checkpoint_json = json.dumps(checkpoint, ensure_ascii=False)


def _destination(session: Session, settings: Settings, plan_id: int, child_id: int, count: int) -> str | None:
    if not count:
        return None
    journal = session.execute(select(OperationJournal.plan_item_id, OperationJournal.after_json).where(
        OperationJournal.plan_id == plan_id,
        OperationJournal.task_id == child_id,
        OperationJournal.operation.in_(("move", "rename")),
    ))

    # Use the journal's real final paths, including conflict auto-renames.
    seen = set()
    parents: set[Path] = set()
    for entry in journal:
        path = _object(entry.after_json).get("path")
        if not isinstance(path, str) or not path.startswith("/") or os.path.normpath(path) != path:
            return None
        parents.add(Path(path).parent)
        seen.add(entry.plan_item_id)
        if len(parents) > 1:
            return None
    if len(seen) != count or None in seen:
        return None
    directory = parents.pop()
    try:
        safe = require_allowed_path(directory, settings.allowed_roots)
        require_unreserved_path(safe, settings.quarantine_root)
        # Avoid redirecting to a directory that has since become a symlink alias.
        if directory == safe and safe.is_dir():
            return str(safe)
    except (OSError, RuntimeError, ValueError):
        pass
    return None


def _outcome(status: str, counts: dict) -> str:
    if status == "cancelled":
        return "cancelled"
    if status == "completed":
        return "completed"
    if any(counts[key] for key in ("moved_count", "renamed_count", "other_completed_count", "skipped_count")):
        return "partial"
    return "failed"


def _failed_row(item: BatchPlanItem | WorkflowQuickRunFailedItem) -> dict:
    item_id = item.item_id if isinstance(item, WorkflowQuickRunFailedItem) else item.id
    return {"id": str(item_id), "sequence": item.sequence, "operation": item.operation,
            "source": item.source_path, "target": item.target_path, "reason": item.reason}


def _bound_execution(session: Session, parent: WorkJob, actor_id: int) -> tuple[WorkJob, BatchPlan] | None:
    """Check that the preparation, execution and plan still refer to the same approval."""
    if parent.kind != QUICK_RUN_KIND:
        raise KeyError(parent.id)
    request = _object(parent.state_json)
    if request.get("requested_by_user_id") != str(actor_id):
        raise KeyError(parent.id)
    checkpoint = _object(parent.checkpoint_json)
    child_id, plan_id = checkpoint.get("execution_job_id"), checkpoint.get("plan_id")
    if not child_id:
        return None
    if not _exact_id(child_id) or not _exact_id(plan_id):
        raise KeyError(parent.id)
    child, plan = session.get(WorkJob, child_id), session.get(BatchPlan, plan_id)
    if child is None or child.kind != "batch-plan-execute" or plan is None:
        raise KeyError(parent.id)
    child_request = _object(child.state_json)
    binding = _object(plan.metadata_json).get("workflow_quick_run")
    if (child_request.get("workflow_quick_run_job_id") != str(parent.id)
            or str(child_request.get("plan_id")) != str(plan.id)
            or binding != {"job_id": str(parent.id), "requested_by_user_id": str(actor_id),
                           "request_id": request.get("request_id")}):
        raise KeyError(parent.id)
    return child, plan


def _legacy_items_available(session: Session, plan: BatchPlan, child: WorkJob) -> bool:
    """Older runs may read plan items until another execution can have changed them."""
    state = case((func.json_valid(WorkJob.state_json) == 1, WorkJob.state_json), else_="{}")
    return session.scalar(select(WorkJob.id).where(
        WorkJob.kind == "batch-plan-execute", WorkJob.id > child.id,
        WorkJob.started_at.is_not(None),
        func.json_extract(state, "$.plan_id").in_((plan.id, str(plan.id))),
    ).limit(1)) is None


def summarize_workflow_quick_run(session: Session, parent: WorkJob, actor_id: int) -> tuple[str, int | None]:
    """Read the receipt outcome and outstanding count without loading rows or journal paths."""
    bound = _bound_execution(session, parent, actor_id)
    if bound is None:
        return parent.status, None
    child, plan = bound
    if child.status not in TERMINAL:
        return child.status, max(child.progress_total - child.progress_current, 0) if child.progress_total else None
    counts = _object(child.checkpoint_json).get(SNAPSHOT_KEY)
    if counts is None:
        if not _legacy_items_available(session, plan, child):
            return child.status, None
        legacy = dict(session.execute(select(BatchPlanItem.state, func.count()).where(
            BatchPlanItem.plan_id == plan.id,
        ).group_by(BatchPlanItem.state)).all())
        counts = {
            "moved_count": 0, "renamed_count": 0, "other_completed_count": legacy.get("completed", 0),
            "skipped_count": legacy.get("skipped", 0), "failed_count": legacy.get("failed", 0),
            "unprocessed_count": sum(count for state, count in legacy.items() if state not in {"completed", "skipped", "failed"}),
        }
    keys = ("moved_count", "renamed_count", "other_completed_count", "skipped_count", "failed_count", "unprocessed_count")
    if not isinstance(counts, dict) or any(type(counts.get(key)) is not int for key in keys):
        return child.status, None
    return _outcome(child.status, counts), counts["failed_count"] + counts["unprocessed_count"]


def read_workflow_quick_run_result(
    sessions: sessionmaker, settings: Settings, actor_id: int, job_id: int, page: int,
) -> dict | None:
    """Return a bounded result page only for the owner of the linked run."""
    with sessions() as session:
        parent = session.get(WorkJob, job_id)
        if parent is None:
            raise KeyError(job_id)
        bound = _bound_execution(session, parent, actor_id)
        if bound is None:
            return None
        child, plan = bound
        if child.status not in TERMINAL:
            return None

        offset = (page - 1) * PAGE_SIZE
        counts = _object(child.checkpoint_json).get(SNAPSHOT_KEY)
        if counts is None:
            # Older task records may use live plan items until a later execution touches them.
            if not _legacy_items_available(session, plan, child):
                raise KeyError(job_id)
            items = _items(session, plan.id)
            failed = [item for item in items if item.state == "failed"]
            counts = _counts(items, failed)
            failures = failed[offset:offset + PAGE_SIZE]
        else:
            failures = session.scalars(select(WorkflowQuickRunFailedItem).where(
                WorkflowQuickRunFailedItem.job_id == child.id,
            ).order_by(WorkflowQuickRunFailedItem.sequence, WorkflowQuickRunFailedItem.item_id)
              .offset(offset).limit(PAGE_SIZE)) if offset < counts["failed_count"] else []
        return {
            **counts,
            "outcome": _outcome(child.status, counts),
            "execution_job_id": str(child.id),
            "plan_id": str(plan.id),
            "result_directory": _destination(session, settings, plan.id, child.id,
                                             counts["moved_count"] + counts["renamed_count"]),
            "failed_items": [_failed_row(item) for item in failures],
            "page": page,
            "page_size": PAGE_SIZE,
        }
