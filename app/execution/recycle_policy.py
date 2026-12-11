from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.config import Settings
from app.models import BatchPlan, BatchPlanItem
from app.path_safety import is_native_recycle_stage


def _is_single_child_wrapper_cleanup_plan_context(plan_metadata: dict[str, Any]) -> bool:
    """Return True only for the two frozen plan contexts allowed to remove a wrapper."""
    if not isinstance(plan_metadata, dict):
        return False

    compile_context = plan_metadata.get("compile_context")
    utility_context = (
        plan_metadata.get("source") == "workflow"
        and plan_metadata.get("workflow_mode") == "utility"
        and isinstance(compile_context, dict)
        and compile_context.get("utility_action") == "single_child_wrapper_collapse"
    )
    if utility_context:
        return True

    return _is_organizer_single_child_wrapper_cleanup_plan_context(plan_metadata)


def _is_organizer_single_child_wrapper_cleanup_plan_context(
    plan_metadata: dict[str, Any],
) -> bool:
    return bool(
        plan_metadata.get("organizer_advanced") is True
        and plan_metadata.get("organizer_stage") == "structural"
        and plan_metadata.get("organizer_structural_action") == "single_child_wrapper_collapse"
        and (
            plan_metadata.get("source") == "organizer"
            or (
                plan_metadata.get("source") == "workflow"
                and plan_metadata.get("workflow_mode") == "organizer"
            )
        )
    )


def is_frozen_wrapper_cleanup(
    row: BatchPlanItem, plan: BatchPlan, session: Session, *, require_completed: bool,
) -> bool:
    """Match the exact frozen move and cleanup pair used for structural cleanup."""
    try:
        plan_metadata = json.loads(plan.metadata_json or "{}")
    except ValueError:
        return False
    if not _is_single_child_wrapper_cleanup_plan_context(plan_metadata):
        return False

    current = row
    if current.operation != "rmdir_empty":
        return False
    for frozen_identity in (
        current.expected_device,
        current.expected_inode,
    ):
        if (
            not isinstance(frozen_identity, int)
            or isinstance(frozen_identity, bool)
            or frozen_identity <= 0
        ):
            return False

    try:
        current_metadata = json.loads(current.metadata_json or "{}")
    except Exception:
        return False
    if not isinstance(current_metadata, dict):
        return False
    candidate_id = current_metadata.get("candidate_id")
    wrapper_path = current_metadata.get("wrapper_path")
    child_path = current_metadata.get("child_path")
    target_path = current_metadata.get("target_path")
    if not isinstance(candidate_id, str) or not candidate_id.strip():
        return False
    if wrapper_path != current.source_path:
        return False
    if not isinstance(child_path, str) or not child_path.strip():
        return False
    if not isinstance(target_path, str) or not target_path.strip():
        return False

    organizer_structural_context = (
        _is_organizer_single_child_wrapper_cleanup_plan_context(plan_metadata)
    )
    if organizer_structural_context:
        try:
            wrapper_device = int(current_metadata.get("wrapper_device") or 0)
            wrapper_inode = int(current_metadata.get("wrapper_inode") or 0)
            child_device = int(current_metadata.get("child_device") or 0)
            child_inode = int(current_metadata.get("child_inode") or 0)
        except (TypeError, ValueError):
            return False

        from app.batch_utilities.single_child_wrapper import (
            matches_single_child_wrapper_candidate_id,
        )

        if not matches_single_child_wrapper_candidate_id(
            candidate_id=candidate_id,
            wrapper_path=wrapper_path,
            wrapper_device=wrapper_device,
            wrapper_inode=wrapper_inode,
            child_path=child_path,
            child_device=child_device,
            child_inode=child_inode,
            child_object_type=current_metadata.get("child_object_type"),
            target_path=target_path,
            capability_reason=current_metadata.get("capability_reason"),
        ):
            return False

    predecessor_rows = list(
        session.scalars(
            select(BatchPlanItem).where(
                BatchPlanItem.plan_id == plan.id,
                BatchPlanItem.sequence == current.sequence - 1,
            )
        ).all()
    )
    if len(predecessor_rows) != 1:
        return False
    predecessor = predecessor_rows[0]
    if predecessor.operation != "move":
        return False
    if require_completed and predecessor.state != "completed":
        return False
    if predecessor.source_path != child_path:
        return False
    if predecessor.target_path != target_path:
        return False

    try:
        predecessor_metadata = json.loads(predecessor.metadata_json or "{}")
    except Exception:
        return False
    if not isinstance(predecessor_metadata, dict):
        return False
    binding_keys = (
        "candidate_id",
        "wrapper_path",
        "child_path",
        "target_path",
    )
    if organizer_structural_context:
        binding_keys = (
            "candidate_id",
            "wrapper_path",
            "wrapper_device",
            "wrapper_inode",
            "child_path",
            "child_device",
            "child_inode",
            "child_object_type",
            "capability_reason",
            "target_path",
        )
    for binding_key in binding_keys:
        if predecessor_metadata.get(binding_key) != current_metadata.get(binding_key):
            return False

    return True


def uses_recycle_destination(row: BatchPlanItem, plan: BatchPlan, session: Session) -> bool:
    """Match final quarantine operations, including standalone empty-directory removal."""
    return row.operation == "quarantine" or (
        row.operation == "rmdir_empty"
        and not is_frozen_wrapper_cleanup(row, plan, session, require_completed=False)
    )


def protected_recycle_source(path: Path | str, settings: Settings) -> bool:
    """Keep service data, storage roots and private recycle staging outside the recycle scope."""
    source = Path(path)
    try:
        resolved = source.resolve()
        protected = (settings.config_dir.resolve(), settings.quarantine_root.resolve())
    except (OSError, RuntimeError):
        return True
    return (
        is_native_recycle_stage(source) or is_native_recycle_stage(resolved)
        or resolved in settings.allowed_roots
        or any(resolved.is_relative_to(root) or root.is_relative_to(resolved) for root in protected)
    )
