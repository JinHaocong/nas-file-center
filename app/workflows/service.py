from __future__ import annotations

from collections import Counter
from datetime import datetime
import json
from math import ceil
from pathlib import Path
from typing import Any, Callable
from sqlalchemy import delete, select, text
from sqlalchemy.orm import Session, sessionmaker

from app.config import Settings
from app.models import AuditEvent, BatchPlan, BatchPlanItem, IndexRoot, ScanJob, Workflow, WorkflowRevision, utcnow
from app.planning.dedupe_config import canonical_config_dict, validate_and_canonicalize_config
from app.planning.dedupe_preview import (
    canonicalize_effective_safety_policy,
    canonicalize_safety_path,
    compute_current_dedupe_db_lineage_digest,
    DedupeEmptyPlanError,
)
from app.planning.stale import capture_source_snapshot
from app.organizers.structural import (
    STRUCTURAL_ACTION as ORGANIZER_STRUCTURAL_ACTION,
    compile_organizer_structural_stage,
)
from app.workflows.compiler import (
    DedupeWorkflowSafetySnapshot,
    MAX_WORKFLOW_CANDIDATES,
    MAX_WORKFLOW_PLAN_ITEMS,
    WorkflowCompiler,
)
from app.workflows.errors import (
    BuiltinWorkflowImmutableError,
    RecipeRevisionNotFoundError,
    WorkflowArchivedError,
    WorkflowNotArchivedError,
    WorkflowActivePlanDependencyError,
    WorkflowDigestMismatchError,
    WorkflowError,
    WorkflowNotFoundError,
    WorkflowRevisionConflictError,
    WorkflowValidationError,
)
from app.workflows.revision_cleanup import preview_revision_cleanup
from app.workflows.revisions import canonical_json_dumps, compute_definition_sha256
from app.workflows.schema import (
    DedupeStep,
    WorkflowCreateRequest,
    WorkflowDefinition,
    WorkflowGeneratePlanRequest,
    WorkflowPreviewRequest,
    WorkflowRevisionCleanupPreview,
    WorkflowRevisionCleanupRequest,
    WorkflowRevisionCleanupResult,
    WorkflowRollbackRequest,
    WorkflowUpdateRequest,
)
from app.workflows.validation import (
    resolve_mode_runtime_inputs,
    validate_and_canonicalize_workflow_scorer_config,
    validate_raw_steps_types,
    validate_workflow_definition,
)


class WorkflowService:
    def __init__(self, session_factory: sessionmaker, settings: Settings):
        self.SessionLocal = session_factory
        self.settings = settings

    def _capture_dedupe_safety_snapshot(self) -> DedupeWorkflowSafetySnapshot:
        protect_last_file = bool(getattr(self.settings, "protect_last_file", True))
        raw_allowed = getattr(self.settings, "allowed_roots", None) or ()
        allowed_roots = tuple(
            Path(canonicalize_safety_path(r))
            for r in raw_allowed
            if str(r).strip()
        )
        raw_quarantine = getattr(self.settings, "quarantine_root", None)
        quarantine_root = (
            Path(canonicalize_safety_path(raw_quarantine))
            if raw_quarantine is not None and str(raw_quarantine).strip()
            else None
        )
        effective_policy = canonicalize_effective_safety_policy(
            protect_last_file=protect_last_file,
            allowed_roots=allowed_roots,
            quarantine_root=quarantine_root,
        )
        return DedupeWorkflowSafetySnapshot(
            protect_last_file=protect_last_file,
            allowed_roots=allowed_roots,
            quarantine_root=quarantine_root,
            effective_policy=effective_policy,
        )

    def compile_workflow_definition(
        self,
        session: Session,
        definition: WorkflowDefinition,
        workflow_id: int,
        workflow_revision: int,
        definition_sha256: str,
        override_root_ids: list[int] | None = None,
        scan_job_id: int | None = None,
        selected_candidate_ids: list[str] | None = None,
        safety_snapshot: DedupeWorkflowSafetySnapshot | None = None,
        runtime_directory: str | None = None,
        utility_directory: str | None = None,
        revision_created_at: datetime | None = None,
        utility_index: tuple[str, IndexRoot] | None = None,
    ):
        if safety_snapshot is not None:
            allowed_roots = safety_snapshot.allowed_roots
            quarantine_root = safety_snapshot.quarantine_root
            protect_last_file = safety_snapshot.protect_last_file
        else:
            protect_last_file = bool(getattr(self.settings, "protect_last_file", True))
            allowed_roots = self.settings.allowed_roots
            quarantine_root = self.settings.quarantine_root

        compiler = WorkflowCompiler(
            session=session,
            allowed_roots=allowed_roots,
            quarantine_root=quarantine_root,
            protect_last_file=protect_last_file,
            safety_snapshot=safety_snapshot,
            protected_roots=(self.settings.config_dir,),
        )
        return compiler.compile(
            definition,
            workflow_id=workflow_id,
            workflow_revision=workflow_revision,
            revision_created_at=revision_created_at,
            definition_sha256=definition_sha256,
            override_root_ids=override_root_ids,
            scan_job_id=scan_job_id,
            selected_candidate_ids=selected_candidate_ids,
            runtime_directory=runtime_directory,
            utility_directory=utility_directory,
            utility_index=utility_index,
            max_candidates=MAX_WORKFLOW_CANDIDATES,
            max_plan_items=MAX_WORKFLOW_PLAN_ITEMS,
        )

    def _utility_index_binding(
        self,
        session: Session,
        *,
        definition: WorkflowDefinition,
        revision: WorkflowRevision,
        actor_id: int | None,
        directory: str | None,
        job_id: str | None,
    ) -> tuple[str, IndexRoot] | None:
        """Resolve the temporary index only for the authenticated, scoped utility request."""
        if job_id is None:
            return None
        if definition.mode != "utility" or directory is None or actor_id is None:
            raise WorkflowValidationError(
                "索引确认仅适用于本次目录工具流预览", code="WORKFLOW_DIRECTORY_MODE_FORBIDDEN",
            )
        from app.workflows.utility_index_recovery import resolve_utility_index

        root = resolve_utility_index(
            session, self.settings, actor_id=actor_id, workflow_id=revision.workflow_id,
            revision=revision, directory=directory, job_id=job_id,
        )
        return job_id, root

    def list_workflows(self, include_archived: bool = False) -> list[dict[str, Any]]:
        with self.SessionLocal() as session:
            stmt = (
                select(Workflow, WorkflowRevision.definition_json)
                .join(
                    WorkflowRevision,
                    (WorkflowRevision.workflow_id == Workflow.id)
                    & (WorkflowRevision.revision == Workflow.current_revision),
                )
            )
            if not include_archived:
                stmt = stmt.where(Workflow.archived_at.is_(None))
            stmt = stmt.order_by(Workflow.is_builtin.desc(), Workflow.updated_at.desc(), Workflow.id.desc())
            rows = session.execute(stmt).all()
            res = []
            for wf, def_json in rows:
                mode = "file"
                if def_json:
                    try:
                        mode = json.loads(def_json).get("mode", "file")
                    except Exception:
                        mode = "file"
                res.append({
                    "id": wf.id,
                    "name": wf.name,
                    "description": wf.description,
                    "mode": mode,
                    "current_revision": wf.current_revision,
                    "is_builtin": wf.is_builtin,
                    "archived_at": wf.archived_at.isoformat() if wf.archived_at else None,
                    "created_at": wf.created_at.isoformat(),
                    "updated_at": wf.updated_at.isoformat(),
                })
            return res

    def get_workflow(self, workflow_id: int) -> dict[str, Any]:
        with self.SessionLocal() as session:
            wf = session.get(Workflow, workflow_id)
            if not wf:
                raise WorkflowNotFoundError(f"Workflow {workflow_id} not found")

            rev = session.scalar(
                select(WorkflowRevision).where(
                    WorkflowRevision.workflow_id == wf.id,
                    WorkflowRevision.revision == wf.current_revision,
                )
            )
            if not rev:
                raise WorkflowNotFoundError(f"Current revision {wf.current_revision} for workflow {workflow_id} not found")

            definition_dict = json.loads(rev.definition_json)
            return {
                "id": wf.id,
                "name": wf.name,
                "description": wf.description,
                "current_revision": wf.current_revision,
                "is_builtin": wf.is_builtin,
                "created_by_user_id": wf.created_by_user_id,
                "archived_at": wf.archived_at.isoformat() if wf.archived_at else None,
                "created_at": wf.created_at.isoformat(),
                "updated_at": wf.updated_at.isoformat(),
                "definition": definition_dict,
                "definition_sha256": rev.definition_sha256,
            }

    def create_workflow(self, user_id: int | None, payload: WorkflowCreateRequest) -> dict[str, Any]:
        with self.SessionLocal() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            if payload.definition.mode == "dedupe":
                step = payload.definition.steps[0]
                if isinstance(step, DedupeStep):
                    step.scorer_config = validate_and_canonicalize_workflow_scorer_config(step.scorer_config)
            # Semantic validation
            validate_workflow_definition(payload.definition, session)

            raw_def = payload.definition.model_dump()
            canon_json = canonical_json_dumps(raw_def)
            sha256_hash = compute_definition_sha256(raw_def)

            wf = Workflow(
                name=payload.name.strip(),
                description=payload.description.strip(),
                current_revision=1,
                is_builtin=False,
                created_by_user_id=user_id,
            )
            session.add(wf)
            session.flush()

            rev = WorkflowRevision(
                workflow_id=wf.id,
                revision=1,
                definition_json=canon_json,
                definition_sha256=sha256_hash,
                created_by_user_id=user_id,
            )
            session.add(rev)
            session.commit()
            session.refresh(wf)

            return {
                "id": wf.id,
                "name": wf.name,
                "description": wf.description,
                "current_revision": wf.current_revision,
                "is_builtin": wf.is_builtin,
                "created_by_user_id": wf.created_by_user_id,
                "archived_at": None,
                "created_at": wf.created_at.isoformat(),
                "updated_at": wf.updated_at.isoformat(),
                "definition": raw_def,
                "definition_sha256": sha256_hash,
            }

    def update_workflow(
        self,
        user_id: int | None,
        workflow_id: int,
        payload: WorkflowUpdateRequest,
    ) -> dict[str, Any]:
        with self.SessionLocal() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            wf = session.get(Workflow, workflow_id)
            if not wf:
                raise WorkflowNotFoundError(f"Workflow {workflow_id} not found")
            if wf.is_builtin:
                raise BuiltinWorkflowImmutableError(f"Built-in workflow {workflow_id} cannot be modified")
            if wf.archived_at is not None:
                raise WorkflowArchivedError(f"Workflow {workflow_id} is archived")

            if payload.expected_current_revision != wf.current_revision:
                raise WorkflowRevisionConflictError(
                    f"Workflow revision conflict: expected {payload.expected_current_revision}, got {wf.current_revision}",
                    details={
                        "expected_revision": payload.expected_current_revision,
                        "current_revision": wf.current_revision,
                    },
                )

            if payload.name is not None:
                wf.name = payload.name.strip()
            if payload.description is not None:
                wf.description = payload.description.strip()

            active_definition: dict[str, Any] | None = None
            active_sha256: str | None = None

            next_rev = wf.current_revision + 1

            if payload.definition is not None:
                if payload.definition.mode == "dedupe":
                    step = payload.definition.steps[0]
                    if isinstance(step, DedupeStep):
                        step.scorer_config = validate_and_canonicalize_workflow_scorer_config(step.scorer_config)
                validate_workflow_definition(payload.definition, session)
                raw_def = payload.definition.model_dump()
                canon_json = canonical_json_dumps(raw_def)
                sha256_hash = compute_definition_sha256(raw_def)

                rev = WorkflowRevision(
                    workflow_id=wf.id,
                    revision=next_rev,
                    definition_json=canon_json,
                    definition_sha256=sha256_hash,
                    created_by_user_id=user_id,
                )
                session.add(rev)
                wf.current_revision = next_rev
                active_definition = raw_def
                active_sha256 = sha256_hash
            else:
                current_rev = session.scalar(
                    select(WorkflowRevision).where(
                        WorkflowRevision.workflow_id == wf.id,
                        WorkflowRevision.revision == wf.current_revision,
                    )
                )
                if not current_rev:
                    raise RecipeRevisionNotFoundError(f"Current revision {wf.current_revision} not found")
                rev = WorkflowRevision(
                    workflow_id=wf.id,
                    revision=next_rev,
                    definition_json=current_rev.definition_json,
                    definition_sha256=current_rev.definition_sha256,
                    created_by_user_id=user_id,
                )
                session.add(rev)
                wf.current_revision = next_rev
                active_definition = json.loads(current_rev.definition_json)
                active_sha256 = current_rev.definition_sha256

            wf.updated_at = utcnow()
            session.commit()
            session.refresh(wf)

            return {
                "id": wf.id,
                "name": wf.name,
                "description": wf.description,
                "current_revision": wf.current_revision,
                "is_builtin": wf.is_builtin,
                "created_by_user_id": wf.created_by_user_id,
                "archived_at": None,
                "created_at": wf.created_at.isoformat(),
                "updated_at": wf.updated_at.isoformat(),
                "definition": active_definition or {},
                "definition_sha256": active_sha256 or "",
            }

    def archive_workflow(
        self,
        user_id: int | None,
        workflow_id: int,
        expected_current_revision: int,
    ) -> None:
        with self.SessionLocal() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            wf = session.get(Workflow, workflow_id)
            if not wf:
                raise WorkflowNotFoundError(f"Workflow {workflow_id} not found")
            if wf.is_builtin:
                raise BuiltinWorkflowImmutableError(f"Built-in workflow {workflow_id} cannot be archived")
            if wf.archived_at is not None:
                raise WorkflowArchivedError(f"Workflow {workflow_id} is already archived")

            if expected_current_revision != wf.current_revision:
                raise WorkflowRevisionConflictError(
                    f"Workflow revision conflict: expected {expected_current_revision}, got {wf.current_revision}",
                    details={
                        "expected_revision": expected_current_revision,
                        "current_revision": wf.current_revision,
                    },
                )

            wf.archived_at = utcnow()
            wf.updated_at = utcnow()
            session.commit()

    def permanent_delete_workflow(
        self,
        user_id: int | None,
        workflow_id: int,
        *,
        expected_current_revision: int,
        confirmation: str,
    ) -> dict[str, Any]:
        if confirmation != "DELETE":
            raise WorkflowValidationError(
                "Permanent workflow deletion requires confirmation token DELETE",
                code="WORKFLOW_DELETE_CONFIRMATION_REQUIRED",
                status_code=400,
            )

        with self.SessionLocal() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            wf = session.get(Workflow, workflow_id)
            if not wf:
                raise WorkflowNotFoundError(f"Workflow {workflow_id} not found")
            if wf.is_builtin:
                raise BuiltinWorkflowImmutableError(
                    f"Built-in workflow {workflow_id} cannot be permanently deleted"
                )
            if wf.archived_at is None:
                raise WorkflowNotArchivedError(
                    f"Workflow {workflow_id} must be archived before permanent deletion"
                )
            if expected_current_revision != wf.current_revision:
                raise WorkflowRevisionConflictError(
                    f"Workflow revision conflict: expected {expected_current_revision}, got {wf.current_revision}",
                    details={
                        "expected_revision": expected_current_revision,
                        "current_revision": wf.current_revision,
                    },
                )

            active_statuses = ("draft", "frozen", "ready", "validating", "executing")
            active_plan_ids = list(
                session.scalars(
                    select(BatchPlan.id)
                    .where(
                        BatchPlan.kind == f"workflow-{workflow_id}",
                        BatchPlan.status.in_(active_statuses),
                    )
                    .order_by(BatchPlan.id.asc())
                ).all()
            )
            if active_plan_ids:
                raise WorkflowActivePlanDependencyError(
                    f"Workflow {workflow_id} still has active plans and cannot be permanently deleted",
                    details={"plan_ids": [int(plan_id) for plan_id in active_plan_ids]},
                )

            deleted_revision_count = len(wf.revisions)
            workflow_name = wf.name
            session.add(
                AuditEvent(
                    operation="workflow.permanent_delete",
                    path=f"workflow:{workflow_id}",
                    result="deleted",
                    details_json=json.dumps(
                        {
                            "workflow_id": workflow_id,
                            "workflow_name": workflow_name,
                            "deleted_revision_count": deleted_revision_count,
                            "deleted_by_user_id": user_id,
                        },
                        ensure_ascii=False,
                    ),
                )
            )
            session.delete(wf)
            session.commit()
            return {
                "status": "ok",
                "deleted": True,
                "workflow_id": workflow_id,
                "deleted_revision_count": deleted_revision_count,
            }

    def rollback_workflow(
        self,
        user_id: int | None,
        workflow_id: int,
        payload: WorkflowRollbackRequest,
    ) -> dict[str, Any]:
        with self.SessionLocal() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            wf = session.get(Workflow, workflow_id)
            if not wf:
                raise WorkflowNotFoundError(f"Workflow {workflow_id} not found")
            if wf.is_builtin:
                raise BuiltinWorkflowImmutableError(f"Built-in workflow {workflow_id} cannot be rolled back")
            if wf.archived_at is not None:
                raise WorkflowArchivedError(f"Workflow {workflow_id} is archived")

            if payload.expected_current_revision != wf.current_revision:
                raise WorkflowRevisionConflictError(
                    f"Workflow revision conflict: expected {payload.expected_current_revision}, got {wf.current_revision}",
                    details={
                        "expected_revision": payload.expected_current_revision,
                        "current_revision": wf.current_revision,
                    },
                )

            target_rev = session.scalar(
                select(WorkflowRevision).where(
                    WorkflowRevision.workflow_id == wf.id,
                    WorkflowRevision.revision == payload.target_revision,
                )
            )
            if not target_rev:
                raise RecipeRevisionNotFoundError(f"Target revision {payload.target_revision} not found")

            next_rev = wf.current_revision + 1
            new_rev = WorkflowRevision(
                workflow_id=wf.id,
                revision=next_rev,
                definition_json=target_rev.definition_json,
                definition_sha256=target_rev.definition_sha256,
                created_by_user_id=user_id,
            )
            session.add(new_rev)
            wf.current_revision = next_rev
            wf.updated_at = utcnow()
            session.commit()
            session.refresh(wf)

            return {
                "id": wf.id,
                "name": wf.name,
                "description": wf.description,
                "current_revision": wf.current_revision,
                "is_builtin": wf.is_builtin,
                "created_by_user_id": wf.created_by_user_id,
                "archived_at": None,
                "created_at": wf.created_at.isoformat(),
                "updated_at": wf.updated_at.isoformat(),
                "definition": json.loads(target_rev.definition_json),
                "definition_sha256": target_rev.definition_sha256,
            }

    def list_workflow_revisions(self, workflow_id: int) -> list[dict[str, Any]]:
        with self.SessionLocal() as session:
            wf = session.get(Workflow, workflow_id)
            if not wf:
                raise WorkflowNotFoundError(f"Workflow {workflow_id} not found")

            revisions = session.scalars(
                select(WorkflowRevision)
                .where(WorkflowRevision.workflow_id == wf.id)
                .order_by(WorkflowRevision.revision.asc())
            ).all()

            return [
                {
                    "id": r.id,
                    "workflow_id": r.workflow_id,
                    "revision": r.revision,
                    "definition": json.loads(r.definition_json),
                    "definition_sha256": r.definition_sha256,
                    "created_by_user_id": r.created_by_user_id,
                    "created_at": r.created_at.isoformat(),
                }
                for r in revisions
            ]

    def _load_workflow_for_revision_cleanup(self, session: Session, workflow_id: int) -> Workflow:
        """Apply deployment and workflow permissions for preview and confirmation."""
        if not self.settings.allow_mutation:
            raise WorkflowError("当前为只读模式，无法清理历史版本", code="MUTATION_DISABLED", status_code=403)
        if not self.settings.allow_delete:
            raise WorkflowError("当前未开启删除权限，无法清理历史版本", code="DELETE_DISABLED", status_code=403)

        workflow = session.get(Workflow, workflow_id)
        if workflow is None:
            raise WorkflowNotFoundError(f"Workflow {workflow_id} not found")
        if workflow.is_builtin:
            raise BuiltinWorkflowImmutableError("内置工作流的历史版本不能清理")
        return workflow

    def preview_workflow_revision_cleanup(self, workflow_id: int) -> WorkflowRevisionCleanupPreview:
        """Read the current revision, history, and references from one SQLite snapshot."""
        with self.SessionLocal() as session:
            session.execute(text("BEGIN"))
            workflow = self._load_workflow_for_revision_cleanup(session, workflow_id)
            return preview_revision_cleanup(session, workflow)

    def cleanup_workflow_revisions(
        self,
        user_id: int,
        workflow_id: int,
        payload: WorkflowRevisionCleanupRequest,
    ) -> WorkflowRevisionCleanupResult:
        """Recheck the confirmed set and audit deletion in the same write transaction."""
        with self.SessionLocal() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            workflow = self._load_workflow_for_revision_cleanup(session, workflow_id)
            preview = preview_revision_cleanup(session, workflow)
            revisions = preview.removable_revisions
            if (payload.expected_current_revision != preview.current_revision
                    or sorted(payload.expected_revisions) != revisions):
                raise WorkflowRevisionConflictError(
                    "历史版本或引用已变化，请重新核对清理范围",
                    details={"current_revision": preview.current_revision},
                )

            session.execute(delete(WorkflowRevision).where(
                WorkflowRevision.workflow_id == workflow_id,
                WorkflowRevision.revision.in_(revisions),
            ))
            session.add(AuditEvent(
                operation="workflow.revision_cleanup",
                path=f"workflow:{workflow_id}",
                result="deleted",
                details_json=json.dumps({
                    "workflow_id": workflow_id,
                    "current_revision": preview.current_revision,
                    "deleted_revisions": revisions,
                    "deleted_by_user_id": user_id,
                }, ensure_ascii=False),
            ))
            session.commit()
            return WorkflowRevisionCleanupResult(deleted_revisions=revisions)

    def get_workflow_revision(self, workflow_id: int, revision: int) -> dict[str, Any]:
        with self.SessionLocal() as session:
            wf = session.get(Workflow, workflow_id)
            if not wf:
                raise WorkflowNotFoundError(f"Workflow {workflow_id} not found")

            r = session.scalar(
                select(WorkflowRevision).where(
                    WorkflowRevision.workflow_id == wf.id,
                    WorkflowRevision.revision == revision,
                )
            )
            if not r:
                raise RecipeRevisionNotFoundError(f"Revision {revision} not found for workflow {workflow_id}")

            return {
                "id": r.id,
                "workflow_id": r.workflow_id,
                "revision": r.revision,
                "definition": json.loads(r.definition_json),
                "definition_sha256": r.definition_sha256,
                "created_by_user_id": r.created_by_user_id,
                "created_at": r.created_at.isoformat(),
            }

    def preview_workflow(
        self, workflow_id: int, payload: WorkflowPreviewRequest, *, actor_id: int | None = None,
    ) -> dict[str, Any]:
        with self.SessionLocal() as session:
            wf = session.get(Workflow, workflow_id)
            if not wf:
                raise WorkflowNotFoundError(f"Workflow {workflow_id} not found")
            if wf.archived_at is not None:
                raise WorkflowArchivedError(f"Workflow {workflow_id} is archived")

            target_revision = payload.revision if payload.revision is not None else wf.current_revision
            rev = session.scalar(
                select(WorkflowRevision).where(
                    WorkflowRevision.workflow_id == wf.id,
                    WorkflowRevision.revision == target_revision,
                )
            )
            if not rev:
                raise RecipeRevisionNotFoundError(f"Revision {target_revision} not found for workflow {workflow_id}")

            def_dict = json.loads(rev.definition_json)
            mode = def_dict.get("mode")
            validate_raw_steps_types(def_dict.get("steps", []), mode=mode)
            definition = WorkflowDefinition.model_validate(def_dict)

            if definition.mode == "utility":
                if payload.root_ids is not None or payload.runtime_inputs is not None:
                    raise WorkflowValidationError(
                        "Runtime root/scan overrides are forbidden in utility workflow mode",
                        code="UTILITY_RUNTIME_INPUTS_FORBIDDEN",
                        status_code=422,
                    )
                scan_job_id, effective_root_ids = None, None
            else:
                scan_job_id, effective_root_ids = resolve_mode_runtime_inputs(
                    definition.mode,
                    payload.root_ids,
                    payload.runtime_inputs,
                )
            safety_snapshot = self._capture_dedupe_safety_snapshot() if definition.mode == "dedupe" else None
            utility_index = self._utility_index_binding(
                session, definition=definition, revision=rev, actor_id=actor_id,
                directory=payload.utility_directory, job_id=payload.utility_index_job_id,
            )

            res = self.compile_workflow_definition(
                session=session,
                definition=definition,
                workflow_id=wf.id,
                workflow_revision=target_revision,
                definition_sha256=rev.definition_sha256,
                override_root_ids=effective_root_ids,
                scan_job_id=scan_job_id,
                safety_snapshot=safety_snapshot,
                runtime_directory=payload.runtime_inputs.directory if payload.runtime_inputs else None,
                utility_directory=payload.utility_directory,
                revision_created_at=rev.created_at,
                utility_index=utility_index,
            )

            if definition.mode == "dedupe":
                all_rows = res.compile_context.get("all_rows", [])
                if payload.only_changed:
                    selected_rows = [r for r in all_rows if r.get("changed")]
                else:
                    selected_rows = all_rows

                total = len(selected_rows)
                page_size = payload.page_size
                total_pages = ceil(total / page_size) if total > 0 else 0
                start = (payload.page - 1) * page_size
                end = start + page_size
                page_items = selected_rows[start:end]

                preview_items = [
                    {
                        "source_path": item["source"],
                        "target_path": item.get("target"),
                        "operation": item["operation"],
                        "mtime_ns": item.get("mtime_ns"),
                        "changed": item.get("changed", False),
                        "metadata": {k: v for k, v in item.items() if k not in {"source", "target", "operation", "mtime_ns", "changed"}},
                    }
                    for item in page_items
                ]

                compilation = res.compile_context["compilation"]
                released_bytes_by_scan_root_formatted = {
                    str(i): compilation.released_bytes_by_scan_root.get(i, 0)
                    for i in range(len(compilation.scan_roots))
                }
                dedupe_summary = {
                    "scan_job_id": compilation.scan_job_id,
                    "scan_roots": list(compilation.scan_roots),
                    "dedupe_engine_version": 1,
                    "selection_mode": compilation.summary.get("selection_mode", compilation.scorer_config.selection_mode),
                    "group_count": len(compilation.groups),
                    "candidate_member_count": compilation.candidate_member_count,
                    "actionable_group_count": compilation.actionable_group_count,
                    "skipped_group_count": compilation.skipped_group_count,
                    "planned_quarantine_count": compilation.planned_quarantine_count,
                    "expected_reclaim_bytes": compilation.expected_reclaim_bytes,
                    "released_bytes_by_scan_root": released_bytes_by_scan_root_formatted,
                    "scorer_config_digest": compilation.scorer_config_digest,
                    "source_snapshot_digest": compilation.source_snapshot_digest,
                    "decision_digest": compilation.decision_digest,
                    "preview_digest": res.compile_context["preview_digest"],
                    "effective_safety_policy": res.compile_context["effective_safety_policy"],
                }

                return {
                    "workflow_id": wf.id,
                    "revision": target_revision,
                    "workflow_revision": target_revision,
                    "definition_sha256": rev.definition_sha256,
                    "workflow_mode": "dedupe",
                    "preview_source": "completed-scan-readonly-safety",
                    "live_filesystem_verified": False,
                    "compile_digest": res.compile_digest,
                    "matched_count": res.matched_count,
                    "matched_bytes": res.matched_bytes,
                    "planned_operations_count": len(res.planned_operations),
                    "page": payload.page,
                    "page_size": page_size,
                    "total_pages": total_pages,
                    "items": preview_items,
                    "dedupe_summary": dedupe_summary,
                    "utility_summary": None,
                    "organizer_summary": None,
                }
            else:
                all_items = res.planned_operations
                changed_operations = {"rename", "move", "quarantine", "rmdir_empty"}
                directory = res.runtime_inputs.get("directory")
                file_summary = None
                if directory is not None:
                    changed_operations.add("touch")
                    file_summary = {
                        "directory": directory,
                        "operation_counts": dict(Counter(item["operation"] for item in all_items)),
                    }
                if payload.only_changed:
                    all_items = [item for item in all_items if item.get("operation") in changed_operations]

                total = len(all_items)
                page_size = payload.page_size
                total_pages = ceil(total / page_size) if total > 0 else 1
                start = (payload.page - 1) * page_size
                end = start + page_size
                page_items = all_items[start:end]

                preview_items = [
                    {
                        "source_path": item["source"],
                        "target_path": item.get("target"),
                        "operation": item["operation"],
                        "mtime_ns": item.get("mtime_ns"),
                        "changed": item.get("operation") in changed_operations,
                        "metadata": {k: v for k, v in item.items() if k not in {"source", "target", "operation", "mtime_ns"}},
                    }
                    for item in page_items
                ]

                if definition.mode == "utility":
                    candidates = res.compile_context.get("utility_candidates", [])
                    utility_summary = {
                        "utility_action": res.compile_context.get("utility_action"),
                        "scope_path": res.compile_context.get("scope_path"),
                        "candidate_count": len(candidates),
                        "ready_count": sum(1 for candidate in candidates if candidate.get("selectable")),
                        "candidates": candidates,
                        "selected_candidate_ids": res.compile_context.get("selected_candidate_ids", []),
                    }
                    organizer_summary = None
                    preview_source = "utility-live-readonly"
                elif definition.mode == "organizer":
                    utility_summary = None
                    organizer_summary = {
                        "preview_digest": res.compile_context.get("organizer_preview_digest"),
                        "source_snapshot_digest": res.compile_context.get("organizer_source_snapshot_digest"),
                        "config_digest": res.compile_context.get("organizer_config_digest"),
                        "summary": res.compile_context.get("organizer_summary") or {},
                        "advanced_enabled": bool(res.compile_context.get("organizer_advanced_readonly", False)),
                        "structural_required": bool(res.compile_context.get("organizer_structural_required", False)),
                    }
                    preview_source = "organizer-live-readonly"
                else:
                    utility_summary = None
                    organizer_summary = None
                    preview_source = "index"

                return {
                    "workflow_id": wf.id,
                    "revision": target_revision,
                    "workflow_revision": target_revision,
                    "definition_sha256": rev.definition_sha256,
                    "workflow_mode": definition.mode,
                    "preview_source": preview_source,
                    "live_filesystem_verified": False,
                    "compile_digest": res.compile_digest,
                    "matched_count": res.matched_count,
                    "matched_bytes": res.matched_bytes,
                    "planned_operations_count": len(res.planned_operations),
                    "page": payload.page,
                    "page_size": page_size,
                    "total_pages": total_pages,
                    "items": preview_items,
                    "dedupe_summary": None,
                    "utility_summary": utility_summary,
                    "organizer_summary": organizer_summary,
                    "file_summary": file_summary,
                }

    def generate_plan(
        self,
        user_id: int | None,
        workflow_id: int,
        payload: WorkflowGeneratePlanRequest,
        *,
        before_commit: Callable[[Session, BatchPlan], None] | None = None,
        utility_directory: str | None = None,
        utility_index_job_id: str | None = None,
    ) -> dict[str, Any]:
        with self.SessionLocal() as session:
            wf = session.get(Workflow, workflow_id)
            if not wf:
                raise WorkflowNotFoundError(f"Workflow {workflow_id} not found")
            if wf.archived_at is not None:
                raise WorkflowArchivedError(f"Workflow {workflow_id} is archived")

            target_revision = payload.revision if payload.revision is not None else wf.current_revision
            rev = session.scalar(
                select(WorkflowRevision).where(
                    WorkflowRevision.workflow_id == wf.id,
                    WorkflowRevision.revision == target_revision,
                )
            )
            if not rev:
                raise RecipeRevisionNotFoundError(f"Revision {target_revision} not found for workflow {workflow_id}")

            def_dict = json.loads(rev.definition_json)
            mode = def_dict.get("mode")
            validate_raw_steps_types(def_dict.get("steps", []), mode=mode)
            definition = WorkflowDefinition.model_validate(def_dict)
            if (utility_directory is not None or utility_index_job_id is not None) and (
                before_commit is None or definition.mode != "utility"
            ):
                raise WorkflowValidationError(
                    "仅目录工具流的后台任务可提交本次目录", code="WORKFLOW_DIRECTORY_MODE_FORBIDDEN",
                )
            if before_commit is not None and definition.mode != "file" and utility_directory is None:
                raise WorkflowValidationError("此工作流不支持快速运行", code="WORKFLOW_DIRECTORY_MODE_FORBIDDEN")

            if definition.mode == "utility":
                if payload.root_ids is not None or payload.runtime_inputs is not None:
                    raise WorkflowValidationError(
                        "Runtime root/scan overrides are forbidden in utility workflow mode",
                        code="UTILITY_RUNTIME_INPUTS_FORBIDDEN",
                        status_code=422,
                    )
                if payload.selected_candidate_ids is None:
                    raise WorkflowValidationError(
                        "selected_candidate_ids is required for utility workflow Generate",
                        code="UTILITY_SELECTION_REQUIRED",
                        status_code=422,
                    )
                scan_job_id, effective_root_ids = None, None
            else:
                if payload.selected_candidate_ids is not None:
                    raise WorkflowValidationError(
                        "selected_candidate_ids is only valid for utility workflow mode",
                        code="UTILITY_SELECTION_FORBIDDEN",
                        status_code=422,
                    )
                scan_job_id, effective_root_ids = resolve_mode_runtime_inputs(
                    definition.mode,
                    payload.root_ids,
                    payload.runtime_inputs,
                )
            safety_snapshot = self._capture_dedupe_safety_snapshot() if definition.mode == "dedupe" else None
            utility_index = self._utility_index_binding(
                session, definition=definition, revision=rev, actor_id=user_id,
                directory=utility_directory, job_id=utility_index_job_id,
            )

            # Phase A: Read-only recompile
            res = self.compile_workflow_definition(
                session=session,
                definition=definition,
                workflow_id=wf.id,
                workflow_revision=target_revision,
                definition_sha256=rev.definition_sha256,
                override_root_ids=effective_root_ids,
                scan_job_id=scan_job_id,
                selected_candidate_ids=(
                    payload.selected_candidate_ids if definition.mode == "utility" else None
                ),
                safety_snapshot=safety_snapshot,
                runtime_directory=payload.runtime_inputs.directory if payload.runtime_inputs else None,
                utility_directory=utility_directory,
                revision_created_at=rev.created_at,
                utility_index=utility_index,
            )

            if not payload.expected_compile_digest or payload.expected_compile_digest != res.compile_digest:
                raise WorkflowDigestMismatchError(
                    f"Workflow compile digest mismatch: expected '{payload.expected_compile_digest}', got '{res.compile_digest}'",
                    details={
                        "expected_compile_digest": payload.expected_compile_digest,
                        "actual_compile_digest": res.compile_digest,
                    },
                )

            organizer_advanced = (
                definition.mode == "organizer"
                and res.compile_context.get("organizer_advanced_readonly") is True
            )
            organizer_generated_snapshots: dict[str, dict[str, Any]] = {}
            organizer_structural = None
            plan_operations = list(res.planned_operations)
            if organizer_advanced:
                actual_preview_digest = res.compile_context.get("organizer_preview_digest")
                if (
                    not payload.expected_preview_digest
                    or payload.expected_preview_digest.lower() != str(actual_preview_digest).lower()
                ):
                    raise WorkflowDigestMismatchError(
                        "Organizer preview digest mismatch",
                        details={
                            "expected_preview_digest": payload.expected_preview_digest,
                            "actual_preview_digest": actual_preview_digest,
                        },
                    )

                organizer_summary = res.compile_context.get("organizer_summary") or {}
                if int(organizer_summary.get("conflicts", 0) or 0) > 0:
                    raise WorkflowValidationError(
                        "Organizer Advanced Rules preview contains blocking conflicts",
                        code="ORGANIZER_ADVANCED_CONFLICT",
                        status_code=409,
                    )

                if res.compile_context.get("organizer_structural_required") is True:
                    organizer_structural = compile_organizer_structural_stage(
                        res.compile_context.get("organizer_root") or "",
                        proposals=res.compile_context.get("organizer_wrapper_proposals") or [],
                        allowed_roots=self.settings.allowed_roots,
                        quarantine_root=self.settings.quarantine_root,
                        preview_digest=str(actual_preview_digest),
                        source_snapshot_digest=str(
                            res.compile_context.get("organizer_source_snapshot_digest") or ""
                        ),
                        limit=MAX_WORKFLOW_CANDIDATES,
                    )
                    plan_operations = list(organizer_structural.operations)
                    if not plan_operations:
                        raise WorkflowValidationError(
                            "Organizer Stage A has no actionable structural operations",
                            code="ORGANIZER_STRUCTURAL_EMPTY",
                            status_code=409,
                        )
                else:
                    for op in plan_operations:
                        if op.get("operation") == "rename":
                            organizer_generated_snapshots[op["source"]] = capture_source_snapshot(
                                op["source"],
                                allowed_roots=self.settings.allowed_roots,
                                quarantine_root=self.settings.quarantine_root,
                            )

            if not plan_operations:
                if definition.mode == "dedupe":
                    raise DedupeEmptyPlanError("Dedupe plan has no operations to execute")
                raise WorkflowValidationError("No operations planned in this workflow", code="EMPTY_PLAN")

        # Phase B: BEGIN IMMEDIATE short transaction
        with self.SessionLocal() as write_session:
            write_session.execute(text("BEGIN IMMEDIATE"))
            wf_b = write_session.get(Workflow, workflow_id)
            if not wf_b:
                write_session.rollback()
                raise WorkflowNotFoundError(f"Workflow {workflow_id} not found")
            if wf_b.archived_at is not None:
                write_session.rollback()
                raise WorkflowArchivedError(f"Workflow {workflow_id} is archived")

            rev_b = write_session.scalar(
                select(WorkflowRevision).where(
                    WorkflowRevision.workflow_id == wf_b.id,
                    WorkflowRevision.revision == target_revision,
                )
            )
            if not rev_b:
                write_session.rollback()
                raise RecipeRevisionNotFoundError(f"Revision {target_revision} not found for workflow {workflow_id}")

            if rev_b.definition_sha256 != rev.definition_sha256:
                write_session.rollback()
                raise WorkflowDigestMismatchError(
                    "Workflow definition changed during transaction",
                    details={"expected": rev.definition_sha256, "actual": rev_b.definition_sha256},
                )

            if utility_index_job_id is not None:
                self._utility_index_binding(
                    write_session, definition=definition, revision=rev_b, actor_id=user_id,
                    directory=utility_directory, job_id=utility_index_job_id,
                )

            if definition.mode == "dedupe":
                compilation = res.compile_context["compilation"]
                intents = res.compile_context["intents"]
                current_lineage = compute_current_dedupe_db_lineage_digest(write_session, scan_job_id)
                if current_lineage != compilation.db_lineage_digest:
                    write_session.rollback()
                    raise WorkflowDigestMismatchError(
                        "ScanJob duplicate lineage changed during transaction",
                        details={
                            "reason": "db_lineage_changed",
                            "expected_db_lineage_digest": compilation.db_lineage_digest,
                            "actual_db_lineage_digest": current_lineage,
                        },
                    )

                plan_name = payload.plan_name or f"工作流去重计划 - {wf_b.name} (r{target_revision})"
                plan_metadata = {
                    "source": "workflow",
                    "workflow_mode": "dedupe",
                    "workflow_id": wf_b.id,
                    "workflow_name": wf_b.name,
                    "workflow_revision": target_revision,
                    "definition_sha256": rev.definition_sha256,
                    "compile_digest": res.compile_digest,
                    "scan_job_id": scan_job_id,
                    "runtime_inputs": {
                        "scan_job_id": scan_job_id,
                    },
                    "dedupe_engine_version": 1,
                    "scorer_config": canonical_config_dict(compilation.scorer_config),
                    "scorer_config_digest": compilation.scorer_config_digest,
                    "source_snapshot_digest": compilation.source_snapshot_digest,
                    "decision_digest": compilation.decision_digest,
                    "preview_digest": res.compile_context["preview_digest"],
                    "db_lineage_digest": compilation.db_lineage_digest,
                    "selection_mode": compilation.summary.get("selection_mode"),
                    "effective_safety_policy": res.compile_context["effective_safety_policy"],
                    "summary": {
                        "actionable_group_count": compilation.actionable_group_count,
                        "skipped_group_count": compilation.skipped_group_count,
                        "planned_quarantine_count": compilation.planned_quarantine_count,
                        "expected_reclaim_bytes": compilation.expected_reclaim_bytes,
                        "released_bytes_by_scan_root": {
                            str(key): value
                            for key, value in sorted(compilation.released_bytes_by_scan_root.items())
                        },
                    },
                }

                plan = BatchPlan(
                    name=plan_name,
                    kind=f"workflow-{wf_b.id}",
                    status="draft",
                    expected_changes=len(intents),
                    expected_reclaim_bytes=compilation.expected_reclaim_bytes,
                    metadata_json=json.dumps(plan_metadata, ensure_ascii=False, sort_keys=True),
                )
                write_session.add(plan)
                write_session.flush()

                for intent in intents:
                    write_session.add(BatchPlanItem(
                        plan_id=plan.id,
                        sequence=intent.sequence,
                        operation=intent.operation,
                        source_path=intent.source_path,
                        target_path=None,
                        keep_path=intent.keep_path,
                        expected_size=intent.expected_size,
                        expected_mtime_ns=0,
                        expected_device=0,
                        expected_inode=0,
                        expected_hash=None,
                        state="planned",
                        metadata_json=intent.metadata_json,
                    ))

                write_session.commit()
                write_session.refresh(plan)

                return {
                    "plan_id": plan.id,
                    "plan_name": plan.name,
                    "status": plan.status,
                    "expected_changes": plan.expected_changes,
                    "compile_digest": res.compile_digest,
                }
            else:
                plan_name = payload.plan_name or f"工作流计划 - {wf_b.name} (r{target_revision})"
                plan_metadata = {
                    "source": "workflow",
                    "workflow_id": wf_b.id,
                    "workflow_name": wf_b.name,
                    "workflow_revision": target_revision,
                    "definition_sha256": rev.definition_sha256,
                    "compile_digest": res.compile_digest,
                    "runtime_inputs": res.runtime_inputs,
                    "compile_context": res.compile_context,
                    "matched_count": res.matched_count,
                    "matched_bytes": res.matched_bytes,
                }
                if definition.mode == "utility":
                    plan_metadata["workflow_mode"] = "utility"
                elif res.runtime_inputs.get("directory") is not None:
                    plan_metadata["workflow_mode"] = "file"
                elif organizer_advanced:
                    organizer_stage = "structural" if organizer_structural is not None else "rename"
                    plan_metadata.update({
                        "workflow_mode": "organizer",
                        "organizer_advanced": True,
                        "organizer_stage": organizer_stage,
                        "organizer_preview_digest": res.compile_context.get("organizer_preview_digest"),
                        "organizer_source_snapshot_digest": res.compile_context.get("organizer_source_snapshot_digest"),
                        "organizer_config_digest": res.compile_context.get("organizer_config_digest"),
                    })
                    if organizer_structural is not None:
                        plan_metadata.update({
                            "organizer_structural_action": ORGANIZER_STRUCTURAL_ACTION,
                            "organizer_structural_digest": organizer_structural.structural_digest,
                            "organizer_structural_candidates": list(organizer_structural.candidate_rows),
                        })

                plan = BatchPlan(
                    name=plan_name,
                    kind=f"workflow-{wf_b.id}",
                    status="draft",
                    expected_changes=len(plan_operations),
                    expected_reclaim_bytes=0,
                    metadata_json=json.dumps(plan_metadata, ensure_ascii=False),
                )
                write_session.add(plan)
                write_session.flush()

                for op in plan_operations:
                    item_metadata = {k: v for k, v in op.items() if k not in {"source", "target", "operation", "sequence"}}
                    if organizer_advanced:
                        organizer_stage = "structural" if organizer_structural is not None else "rename"
                        item_metadata["organizer_advanced"] = True
                        item_metadata["organizer_stage"] = organizer_stage
                        item_metadata["preview_only"] = False
                        if organizer_structural is not None:
                            item_metadata["organizer_structural_action"] = ORGANIZER_STRUCTURAL_ACTION
                        generated_snapshot = organizer_generated_snapshots.get(op["source"])
                        if generated_snapshot is not None:
                            item_metadata["organizer_generated_snapshot"] = generated_snapshot
                    source = res.directory_sources.get(op.get("candidate_id"), {})
                    item = BatchPlanItem(
                        plan_id=plan.id,
                        sequence=op.get("sequence", 0),
                        operation=op["operation"],
                        source_path=op["source"],
                        target_path=op.get("target"),
                        expected_inode=source.get("expected_inode", 0),
                        expected_device=source.get("expected_device", 0),
                        expected_mtime_ns=source.get("expected_mtime_ns", 0),
                        expected_size=source.get("expected_size", 0),
                        state="pending",
                        metadata_json=json.dumps(item_metadata, ensure_ascii=False) if item_metadata else "{}",
                    )
                    write_session.add(item)

                if before_commit is not None:
                    write_session.flush()
                    before_commit(write_session, plan)
                write_session.commit()
                write_session.refresh(plan)

                return {
                    "plan_id": plan.id,
                    "plan_name": plan.name,
                    "status": plan.status,
                    "expected_changes": plan.expected_changes,
                    "compile_digest": res.compile_digest,
                }
