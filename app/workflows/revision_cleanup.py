"""Track persisted dependencies before removing old workflow revisions."""

from __future__ import annotations

import json
from typing import Any

from sqlalchemy import case, func, or_, select
from sqlalchemy.orm import Session

from app.models import BatchPlan, Schedule, ScheduleRun, Workflow, WorkflowRevision, WorkJob
from app.tasks.state_machine import TERMINAL_STATES
from app.workflows.errors import WorkflowError
from app.workflows.quick_run import QUICK_RUN_KIND
from app.workflows.schema import (
    WorkflowRetainedRevision,
    WorkflowRevisionCleanupPreview,
    WorkflowRevisionRetentionReason,
)


def _invalid_reference(reason: WorkflowRevisionRetentionReason) -> WorkflowError:
    return WorkflowError(
        "无法确认历史版本依赖，清理已暂停",
        code="WORKFLOW_REVISION_CLEANUP_REFERENCE_INVALID",
        details={"reason": reason},
        status_code=409,
    )


def _reference_data(raw: str, reason: WorkflowRevisionRetentionReason) -> dict[str, Any]:
    try:
        data = json.loads(raw)
    except (TypeError, ValueError, RecursionError) as exc:
        raise _invalid_reference(reason) from exc
    if not isinstance(data, dict):
        raise _invalid_reference(reason)
    return data


def _positive_reference(value: object) -> str | None:
    """Read legacy integer and string references without numeric coercion."""
    if type(value) is int and value > 0:
        return str(value)
    if isinstance(value, str) and value.isascii() and value.isdecimal() and not value.startswith("0"):
        return value
    return None


def preview_revision_cleanup(session: Session, workflow: Workflow) -> WorkflowRevisionCleanupPreview:
    """Classify revisions using the caller's transaction snapshot."""
    revisions = list(session.scalars(
        select(WorkflowRevision.revision)
        .where(WorkflowRevision.workflow_id == workflow.id)
        .order_by(WorkflowRevision.revision)
    ))
    if not revisions or revisions[-1] != workflow.current_revision:
        raise _invalid_reference("current")

    workflow_id = str(workflow.id)
    reasons: dict[str, set[WorkflowRevisionRetentionReason]] = {str(revision): set() for revision in revisions}
    reasons[str(workflow.current_revision)].add("current")

    def retain(
        data: dict[str, Any],
        reason: WorkflowRevisionRetentionReason,
        revision_key: str = "workflow_revision",
        *,
        assigned_to_workflow: bool = False,
    ) -> None:
        referenced_workflow = _positive_reference(data.get("workflow_id"))
        if referenced_workflow is None or (assigned_to_workflow and referenced_workflow != workflow_id):
            raise _invalid_reference(reason)
        if referenced_workflow != workflow_id:
            return
        revision = _positive_reference(data.get(revision_key))
        if revision is None or revision not in reasons:
            raise _invalid_reference(reason)
        reasons[revision].add(reason)

    # Older rows may identify the plan's origin only in its metadata.
    plan_kind = f"workflow-{workflow.id}"
    plan_metadata = case((func.json_valid(BatchPlan.metadata_json), BatchPlan.metadata_json), else_="{}")
    for kind, raw in session.execute(
        select(BatchPlan.kind, BatchPlan.metadata_json).where(or_(
            BatchPlan.kind.in_((plan_kind, "workflow")),
            func.json_extract(plan_metadata, "$.source") == "workflow",
        )).execution_options(yield_per=100)
    ):
        retain(_reference_data(raw, "plan"), "plan", assigned_to_workflow=kind == plan_kind)

    for raw in session.scalars(select(Schedule.target_json).where(Schedule.target_type == "workflow")):
        retain(_reference_data(raw, "schedule"), "schedule")

    for kind, raw in session.execute(
        select(WorkJob.kind, WorkJob.state_json).where(
            WorkJob.kind.in_((QUICK_RUN_KIND, "workflow-scheduled")),
            WorkJob.status.not_in(TERMINAL_STATES),
        )
    ):
        retain(_reference_data(raw, "run"), "run", "revision" if kind == QUICK_RUN_KIND else "workflow_revision")

    # A pending reservation may still carry the old target after the schedule is rebound.
    for raw in session.scalars(select(ScheduleRun.target_snapshot_json).where(ScheduleRun.status == "pending")):
        snapshot = _reference_data(raw, "run")
        if snapshot.get("type") == "workflow":
            retain(snapshot, "run")

    reason_order: tuple[WorkflowRevisionRetentionReason, ...] = ("current", "plan", "schedule", "run")
    return WorkflowRevisionCleanupPreview(
        current_revision=workflow.current_revision,
        removable_revisions=[revision for revision in revisions if not reasons[str(revision)]],
        retained=[
            WorkflowRetainedRevision(
                revision=revision,
                reasons=[reason for reason in reason_order if reason in reasons[str(revision)]],
            )
            for revision in revisions if reasons[str(revision)]
        ],
    )
