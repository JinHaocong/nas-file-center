"""Authorize a one-time utility preview when its saved index-root binding is lost."""
from __future__ import annotations

import json
from pathlib import Path

from sqlalchemy import case, func, select, text
from sqlalchemy.orm import Session

from app.config import Settings
from app.filters.excludes import DEFAULT_EXCLUDE_DIR_NAMES
from app.job_queue import enqueue_index_work
from app.models import IndexRoot, WorkflowRevision, WorkJob, utcnow
from app.tasks.logging import log_task_event
from app.tasks.state_machine import TERMINAL_STATES
from app.workflows.errors import WorkflowValidationError
from app.workflows.runtime_scope import require_file_run_directory


def saved_utility_root(session: Session, revision: WorkflowRevision) -> IndexRoot | None:
    """A reused SQLite ID cannot restore a binding to an older workflow version."""
    definition = json.loads(revision.definition_json)
    if definition.get("mode") != "utility":
        return None
    index_root = session.get(IndexRoot, definition["steps"][0]["root_id"])
    return index_root if index_root is not None and index_root.created_at <= revision.created_at else None


def _scope(settings: Settings, directory: str):
    protected = (settings.config_dir, settings.quarantine_root)
    path, info = require_file_run_directory(
        directory, allowed_roots=settings.allowed_roots, protected_roots=protected,
        excluded_names=DEFAULT_EXCLUDE_DIR_NAMES,
    )
    if any(item.resolve().is_relative_to(path) for item in protected):
        raise WorkflowValidationError("索引范围包含受保护目录，请选择更具体的目录",
                                      code="WORKFLOW_DIRECTORY_FORBIDDEN")
    return path, [info.st_dev, info.st_ino]


def _approval(actor_id: int, workflow_id: int, revision: WorkflowRevision, directory: str) -> dict:
    return {"actor": str(actor_id), "workflow": str(workflow_id), "revision": revision.revision,
            "definition_sha256": revision.definition_sha256, "directory": directory}


def _root_binding(root: IndexRoot) -> dict:
    # SQLite stores our UTC timestamps without the timezone suffix.
    return {"id": str(root.id), "path": root.root, "created_at": root.created_at.replace(tzinfo=None).isoformat()}


def _create_index_root(session: Session, directory: str) -> IndexRoot:
    """Avoid reusing a deleted ID still referenced by a saved workflow or schedule."""
    next_id = (session.scalar(select(func.max(IndexRoot.id))) or 0) + 1
    reserved = session.scalars(text("""
        SELECT entry.atom
        FROM workflow_revisions AS revision, json_tree(
            CASE WHEN json_valid(revision.definition_json) THEN revision.definition_json ELSE '{}' END
        ) AS entry
        WHERE entry.type = 'integer' AND entry.atom >= :next_id
            AND (entry.key IN ('root_id', 'destination_root_id') OR entry.path LIKE '%.root_ids')
        UNION
        SELECT entry.atom
        FROM schedules AS schedule, json_tree(
            CASE WHEN json_valid(schedule.target_json) THEN schedule.target_json ELSE '{}' END
        ) AS entry
        WHERE entry.type = 'integer' AND entry.atom >= :next_id AND entry.key = 'root_id'
        ORDER BY 1
    """), {"next_id": next_id})
    for root_id in reserved:
        if root_id != next_id:
            break
        next_id += 1
    root = IndexRoot(id=next_id, root=directory)
    session.add(root)
    session.flush()
    return root


def _binding_is_current(session: Session, state: dict, identity: list[int], scope: Path) -> IndexRoot | None:
    binding = state.get("index_root")
    if not isinstance(binding, dict) or state.get("workflow_index_identity") != identity:
        return None
    root = session.get(IndexRoot, binding.get("id")) if binding.get("id") else None
    return root if root and _root_binding(root) == binding and scope.is_relative_to(Path(root.root)) else None


def _changed_scope() -> WorkflowValidationError:
    return WorkflowValidationError("目录或工作流的索引范围已变化，请重新预览",
                                   code="WORKFLOW_INDEX_SCOPE_CHANGED", status_code=409)


def _invalid_receipt() -> WorkflowValidationError:
    return WorkflowValidationError("本次索引确认已失效，请重新预览",
                                   code="WORKFLOW_UTILITY_INDEX_INVALID", status_code=409)


def enqueue_utility_index(session: Session, settings: Settings, *, actor_id: int, workflow_id: int,
                          revision: WorkflowRevision, directory: str, index_directory: str) -> dict[str, str]:
    """Create or reuse only the exact approved lookup scope under the caller's writer lock."""
    if directory != index_directory or saved_utility_root(session, revision) is not None:
        raise _changed_scope()
    scope, identity = _scope(settings, directory)
    approval = _approval(actor_id, workflow_id, revision, directory)
    state = case((func.json_valid(WorkJob.state_json) == 1, WorkJob.state_json), else_="{}")

    active = session.scalars(select(WorkJob).where(
        WorkJob.kind == "index-root", WorkJob.status.not_in(TERMINAL_STATES),
        func.json_extract(state, "$.root") == directory,
    ).order_by(WorkJob.id)).all()
    for job in active:
        current = json.loads(job.state_json)
        if (current.get("utility_index_recovery") == approval
                and _binding_is_current(session, current, identity, scope)):
            return {"job_id": str(job.id), "index_directory": directory}
    if active:
        raise WorkflowValidationError("此目录有索引任务正在运行，请完成后重试",
                                      code="WORKFLOW_UTILITY_INDEX_BUSY", status_code=409)

    # A completed covering index is sufficient. Scanning its child as a separate
    # root would otherwise transfer those entries because paths are globally unique.
    roots = list(session.scalars(select(IndexRoot)))
    covering = max((root for root in roots if scope.is_relative_to(Path(root.root))),
                   key=lambda root: len(Path(root.root).parts), default=None)
    reuse = covering is not None and covering.last_indexed_at is not None
    if reuse:
        root = covering
        now = utcnow()
        job = WorkJob(kind="index-root", status="completed", created_at=now, started_at=now,
                      finished_at=now, progress_message="已使用覆盖本次目录的索引")
        session.add(job)
    else:
        if any(Path(root.root) != scope and
               (scope.is_relative_to(Path(root.root)) or Path(root.root).is_relative_to(scope)) for root in roots):
            raise WorkflowValidationError("当前目录与已管理的索引范围重叠，请先完成该范围的索引",
                                          code="WORKFLOW_INDEX_ROOT_OVERLAP", status_code=409)
        root = covering or _create_index_root(session, directory)
        indexed = enqueue_index_work(session, settings, root=directory, existing_index_root_id=root.id)
        job, root = indexed.work_job, indexed.index_root
    assert root is not None
    job.state_json = json.dumps({
        "root": directory, "workflow_index_preparation": True, "workflow_index_identity": identity,
        "utility_index_recovery": approval, "index_root": _root_binding(root), "reused_index": reuse,
    }, ensure_ascii=False)
    session.flush()
    log_task_event(session, job_id=job.id, event_type="completed" if reuse else "queued",
                   message="已复用本次目录的索引" if reuse else "已确认目录工具流的本次索引范围")
    return {"job_id": str(job.id), "index_directory": directory}


def resolve_utility_index(session: Session, settings: Settings, *, actor_id: int, workflow_id: int,
                          revision: WorkflowRevision, directory: str, job_id: str) -> IndexRoot:
    """Validate the exact actor, revision, completed task, root record and live selected directory."""
    if saved_utility_root(session, revision) is not None:
        raise _invalid_receipt()
    approval = _approval(actor_id, workflow_id, revision, directory)
    job = session.get(WorkJob, job_id)
    if not job or job.kind != "index-root":
        raise _invalid_receipt()
    state = json.loads(job.state_json or "{}")
    if state.get("utility_index_recovery") != approval or state.get("root") != directory:
        raise _invalid_receipt()
    if job.status not in TERMINAL_STATES:
        raise WorkflowValidationError("等待本次目录索引完成", code="WORKFLOW_UTILITY_INDEX_PENDING", status_code=409)
    if job.status != "completed":
        raise _invalid_receipt()
    try:
        scope, identity = _scope(settings, directory)
    except WorkflowValidationError as exc:
        raise _invalid_receipt() from exc
    root = _binding_is_current(session, state, identity, scope)
    if (root is None or root.last_indexed_at is None
            or (not state.get("reused_index") and root.last_indexed_at < job.created_at)):
        raise _invalid_receipt()
    return root
