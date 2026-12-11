from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
import json
import os
from pathlib import Path
from typing import Any, Iterable
from sqlalchemy import and_, func, select
from sqlalchemy.orm import Session

from app.batch_utilities.errors import BatchUtilityError
from app.batch_utilities.single_child_wrapper import discover_single_child_wrappers
from app.filters.compiler import compile_filter_to_sql
from app.filters.excludes import DEFAULT_EXCLUDE_DIR_NAMES, build_exclude_predicates
from app.filters.validation import validate_filter_ast
from app.fs_ops import NoreplaceProbeCleanupError
from app.models import FilterPolicy, IndexRoot, IndexedPath, ScanJob
from app.organizers.compiler import compile_organizer_preview
from app.organizers.profile_validation import (
    DEFAULT_ORGANIZER_RENAME_TEMPLATE,
    DEFAULT_ORGANIZER_STATISTICS_TEMPLATE,
)
from app.path_safety import require_allowed_path, require_unreserved_path
from app.planning.dedupe_engine import derive_recursive_balance_bucket, normalize_dedupe_path
from app.planning.dedupe_generate import build_advanced_dedupe_draft_intents
from app.planning.dedupe_preview import (
    canonicalize_effective_safety_policy,
    canonicalize_safety_path,
    compile_advanced_dedupe_preview,
    compute_preview_digest,
    DedupeScanNotFoundError,
    DedupeScanNotCompletedError,
)
from app.workflows.errors import (
    VirtualGraphCollisionError,
    VirtualGraphCycleError,
    WorkflowDigestMismatchError,
    WorkflowSafetyLimitExceededError,
    WorkflowValidationError,
)
from app.workflows.graph import VirtualCandidate, VirtualPathGraph
from app.workflows.revisions import compute_definition_sha256
from app.workflows.runtime_scope import (
    descendants, require_current_source_parents, require_file_run_directory, resolve_file_run_scope,
)
from app.workflows.schema import (
    DedupeStep,
    FilterStep,
    MoveStep,
    OrganizeStep,
    QuarantineStep,
    RenameStep,
    ScanStep,
    SingleChildWrapperCollapseStep,
    TouchStep,
    WorkflowDefinition,
)

MAX_WORKFLOW_CANDIDATES = 50_000
MAX_WORKFLOW_PLAN_ITEMS = 100_000


@dataclass(frozen=True)
class DedupeWorkflowSafetySnapshot:
    protect_last_file: bool
    allowed_roots: tuple[Path, ...]
    quarantine_root: Path | None
    effective_policy: dict[str, Any]


@dataclass
class CompilationResult:
    matched_count: int
    matched_bytes: int
    planned_operations: list[dict[str, Any]]
    compile_digest: str
    runtime_inputs: dict[str, Any]
    compile_context: dict[str, Any]
    directory_sources: dict[int, dict[str, int]] = field(default_factory=dict)


class WorkflowCompiler:
    def __init__(
        self,
        session: Session,
        allowed_roots: Iterable[Path | str],
        quarantine_root: Path | str | None = None,
        protect_last_file: bool = True,
        safety_snapshot: DedupeWorkflowSafetySnapshot | None = None,
        protected_roots: Iterable[Path | str] = (),
    ):
        self.session = session
        self.allowed_roots = [str(r) for r in allowed_roots]
        self.quarantine_root = str(quarantine_root) if quarantine_root else None
        self.protect_last_file = protect_last_file
        self.safety_snapshot = safety_snapshot
        self.protected_roots = tuple(str(path) for path in protected_roots)

    def compile(
        self,
        definition: WorkflowDefinition,
        *,
        workflow_id: int | None = None,
        workflow_revision: int | None = None,
        revision_created_at: datetime | None = None,
        definition_sha256: str | None = None,
        override_root_ids: list[int] | None = None,
        scan_job_id: int | None = None,
        selected_candidate_ids: list[str] | None = None,
        runtime_directory: str | None = None,
        utility_directory: str | None = None,
        utility_index: tuple[str, IndexRoot] | None = None,
        max_candidates: int = MAX_WORKFLOW_CANDIDATES,
        max_plan_items: int = MAX_WORKFLOW_PLAN_ITEMS,
    ) -> CompilationResult:
        """Compile a validated workflow definition into planned operations with compile_digest."""
        if runtime_directory is not None and definition.mode != "file":
            raise WorkflowValidationError(
                "仅文件工作流支持本次执行目录", code="WORKFLOW_DIRECTORY_MODE_FORBIDDEN",
            )
        if (utility_directory is not None or utility_index is not None) and definition.mode != "utility":
            raise WorkflowValidationError(
                "仅目录工具流支持本次预览目录", code="WORKFLOW_DIRECTORY_MODE_FORBIDDEN",
            )
        if definition.mode == "organizer":
            return self._compile_organizer_workflow(
                definition,
                workflow_id=workflow_id,
                workflow_revision=workflow_revision,
                definition_sha256=definition_sha256,
                override_root_ids=override_root_ids,
                max_candidates=max_candidates,
                max_plan_items=max_plan_items,
            )
        elif definition.mode == "file":
            return self._compile_file_workflow(
                definition,
                workflow_id=workflow_id,
                workflow_revision=workflow_revision,
                definition_sha256=definition_sha256,
                override_root_ids=override_root_ids,
                runtime_directory=runtime_directory,
                max_candidates=max_candidates,
                max_plan_items=max_plan_items,
            )
        elif definition.mode == "dedupe":
            return self._compile_dedupe_workflow(
                definition,
                workflow_id=workflow_id,
                workflow_revision=workflow_revision,
                definition_sha256=definition_sha256,
                scan_job_id=scan_job_id,
                max_plan_items=max_plan_items,
            )
        elif definition.mode == "utility":
            return self._compile_utility_workflow(
                definition,
                workflow_id=workflow_id,
                workflow_revision=workflow_revision,
                revision_created_at=revision_created_at,
                definition_sha256=definition_sha256,
                selected_candidate_ids=selected_candidate_ids,
                utility_directory=utility_directory,
                utility_index=utility_index,
                max_candidates=max_candidates,
                max_plan_items=max_plan_items,
            )
        else:
            raise WorkflowValidationError(f"Unsupported workflow mode: {definition.mode}")

    def _require_utility_scope(self, requested: str) -> Path:
        """Reject aliases or a scope containing protected directories before offering recovery."""
        protected = self.protected_roots
        if self.quarantine_root:
            protected = (*protected, self.quarantine_root)
        selected, _ = require_file_run_directory(
            requested, allowed_roots=self.allowed_roots, protected_roots=protected,
            excluded_names=DEFAULT_EXCLUDE_DIR_NAMES,
        )
        # Folding an immediate child may also move its entire subtree.
        if any(Path(path).resolve().is_relative_to(selected) for path in protected):
            raise WorkflowValidationError(
                "预览范围包含受保护目录，请选择更具体的目录", code="WORKFLOW_DIRECTORY_FORBIDDEN",
            )
        return selected

    def _utility_scope(
        self,
        step: SingleChildWrapperCollapseStep,
        selected: Path | None,
        revision_created_at: datetime | None,
        utility_index: tuple[str, IndexRoot] | None,
    ) -> tuple[str, str]:
        """Return the authoritative root and exact folder for one utility preview."""
        if utility_index is not None:
            _, index_root = utility_index
            if selected is None or not selected.is_relative_to(index_root.root):
                raise WorkflowValidationError("索引范围已变化，请重新预览", code="WORKFLOW_INDEX_SCOPE_CHANGED")
            # A covering index can satisfy preparation but may not grant a wider operation scope.
            return str(selected), str(selected)

        root_obj = self.session.get(IndexRoot, step.root_id)
        # SQLite can reuse an ID once the old index root is deleted.
        recycled_id = (
            root_obj is not None and revision_created_at is not None
            and root_obj.created_at.replace(tzinfo=None) > revision_created_at.replace(tzinfo=None)
        )
        if root_obj is None or recycled_id:
            if selected is not None:
                raise WorkflowValidationError(
                    "原索引根已失效，请确认本次目录后建立索引",
                    code="WORKFLOW_UTILITY_INDEX_REQUIRED",
                    details={"directory": str(selected), "index_directory": str(selected)},
                )
            raise WorkflowValidationError(f"Index root {step.root_id} not found", code="INDEX_ROOT_NOT_FOUND")

        lexical_root = Path(root_obj.root).expanduser()
        try:
            resolved_root = require_allowed_path(lexical_root, self.allowed_roots)
            require_unreserved_path(resolved_root, self.quarantine_root)
        except Exception as exc:
            raise WorkflowValidationError(
                f"Index root {step.root_id} is not allowed for utility workflow",
                code="INDEX_ROOT_NOT_FOUND",
                details={"root_id": step.root_id},
            ) from exc

        # Discovery must check the saved path components without following a symlink.
        authoritative_root = os.path.abspath(os.path.normpath(str(lexical_root)))
        scope = os.path.abspath(os.path.join(authoritative_root, step.subpath.strip()))
        if selected is None:
            return authoritative_root, scope
        if not selected.is_relative_to(scope):
            raise WorkflowValidationError(
                "选中目录超出工作流范围", code="UTILITY_SCOPE_OUTSIDE_WORKFLOW",
                details={"directory": str(selected), "scope_path": scope},
            )
        return authoritative_root, str(selected)

    def _compile_utility_workflow(
        self,
        definition: WorkflowDefinition,
        *,
        workflow_id: int | None = None,
        workflow_revision: int | None = None,
        revision_created_at: datetime | None = None,
        definition_sha256: str | None = None,
        selected_candidate_ids: list[str] | None = None,
        utility_directory: str | None = None,
        utility_index: tuple[str, IndexRoot] | None = None,
        max_candidates: int = MAX_WORKFLOW_CANDIDATES,
        max_plan_items: int = MAX_WORKFLOW_PLAN_ITEMS,
    ) -> CompilationResult:
        step: SingleChildWrapperCollapseStep = definition.steps[0]  # type: ignore
        selected = self._require_utility_scope(utility_directory) if utility_directory is not None else None
        authoritative_root, scope_path = self._utility_scope(step, selected, revision_created_at, utility_index)
        try:
            decisions = discover_single_child_wrappers(
                scope_path,
                authoritative_root,
                limit=max_candidates,
            )
        except NoreplaceProbeCleanupError as exc:
            raise WorkflowValidationError(
                "Utility capability probe cleanup failed",
                code="UTILITY_CAPABILITY_PROBE_SAFETY_ERROR",
                details={
                    "reason": "probe_cleanup_failed",
                    "scope_path": scope_path,
                },
                status_code=422,
            ) from exc
        except BatchUtilityError as exc:
            if utility_directory is None:
                raise
            raise WorkflowValidationError(
                exc.message, code=exc.code, details=exc.details, status_code=exc.status_code,
            ) from exc

        decision_by_id = {decision.candidate_id: decision for decision in decisions}
        default_selected_ids = [
            decision.candidate_id for decision in decisions if decision.selectable
        ]

        if selected_candidate_ids is None:
            selected_ids = default_selected_ids
        else:
            unknown_ids = [
                candidate_id
                for candidate_id in selected_candidate_ids
                if candidate_id not in decision_by_id
            ]
            if unknown_ids:
                raise WorkflowDigestMismatchError(
                    "Selected utility candidate does not belong to the current Preview",
                    details={
                        "reason": "candidate_not_in_current_preview",
                        "candidate_ids": unknown_ids,
                    },
                )
            unsupported_ids = [
                candidate_id
                for candidate_id in selected_candidate_ids
                if decision_by_id[candidate_id].capability_reason
                == "UTILITY_MOVE_UNSUPPORTED_FILESYSTEM"
            ]
            if unsupported_ids:
                raise WorkflowValidationError(
                    "Utility MOVE is unsupported on this filesystem",
                    code="UTILITY_MOVE_UNSUPPORTED_FILESYSTEM",
                    details={"candidate_ids": unsupported_ids},
                    status_code=422,
                )
            not_ready_ids = [
                candidate_id
                for candidate_id in selected_candidate_ids
                if not decision_by_id[candidate_id].selectable
            ]
            if not_ready_ids:
                raise WorkflowDigestMismatchError(
                    "Selected utility candidate is no longer READY",
                    details={
                        "reason": "candidate_not_ready",
                        "candidate_ids": not_ready_ids,
                    },
                )
            selected_ids = list(selected_candidate_ids)

        selected_set = set(selected_ids)
        candidate_rows: list[dict[str, Any]] = []
        identity_rows: list[dict[str, Any]] = []
        for decision in decisions:
            observed = {
                "candidate_id": decision.candidate_id,
                "wrapper_path": decision.wrapper_path,
                "child_path": decision.child_path,
                "target_path": decision.target_path,
                "state": decision.state,
                "selectable": decision.selectable,
                "capability_reason": decision.capability_reason,
                "wrapper_device": decision.wrapper_device,
                "wrapper_inode": decision.wrapper_inode,
                "child_device": decision.child_device,
                "child_inode": decision.child_inode,
                "child_object_type": decision.child_object_type,
            }
            identity_rows.append(observed)
            candidate_rows.append({
                **observed,
                "selected": decision.candidate_id in selected_set,
            })

        planned_operations: list[dict[str, Any]] = []
        sequence = 1
        for decision in decisions:
            if decision.candidate_id not in selected_set:
                continue
            if decision.child_path is None or decision.target_path is None:
                raise WorkflowDigestMismatchError(
                    "Selected utility candidate no longer has a valid child/target pair",
                    details={
                        "reason": "candidate_shape_changed",
                        "candidate_id": decision.candidate_id,
                    },
                )

            metadata = {
                "candidate_id": decision.candidate_id,
                "utility_action": "single_child_wrapper_collapse",
                "wrapper_path": decision.wrapper_path,
                "wrapper_device": decision.wrapper_device,
                "wrapper_inode": decision.wrapper_inode,
                "child_path": decision.child_path,
                "child_device": decision.child_device,
                "child_inode": decision.child_inode,
                "child_object_type": decision.child_object_type,
                "capability_reason": decision.capability_reason,
                "target_path": decision.target_path,
            }
            planned_operations.append({
                "sequence": sequence,
                "operation": "move",
                "source": decision.child_path,
                "target": decision.target_path,
                **metadata,
            })
            sequence += 1
            planned_operations.append({
                "sequence": sequence,
                "operation": "rmdir_empty",
                "source": decision.wrapper_path,
                "target": None,
                **metadata,
            })
            sequence += 1

        if len(planned_operations) > max_plan_items:
            raise WorkflowSafetyLimitExceededError(
                f"Planned operations count ({len(planned_operations)}) exceeds safety limit ({max_plan_items})",
                details={
                    "planned_operations_count": len(planned_operations),
                    "limit": max_plan_items,
                },
            )

        runtime_inputs = {
            "root_id": step.root_id,
            "subpath": step.subpath,
        }
        if utility_directory is not None:
            runtime_inputs["directory"] = scope_path
        if utility_index is not None:
            runtime_inputs["utility_index_job_id"] = utility_index[0]
        digest_payload = {
            "workflow_id": workflow_id,
            "workflow_revision": workflow_revision,
            "definition_sha256": definition_sha256 or compute_definition_sha256(definition.model_dump()),
            "utility_action": "single_child_wrapper_collapse",
            "authoritative_root": authoritative_root,
            "scope_path": scope_path,
            "runtime_inputs": runtime_inputs,
            "candidates": identity_rows,
            "default_selected_candidate_ids": default_selected_ids,
        }
        digest = compute_definition_sha256(digest_payload)

        return CompilationResult(
            matched_count=len(decisions),
            matched_bytes=0,
            planned_operations=planned_operations,
            compile_digest=digest,
            runtime_inputs=runtime_inputs,
            compile_context={
                "utility_action": "single_child_wrapper_collapse",
                "authoritative_root": authoritative_root,
                "scope_path": scope_path,
                "utility_candidates": candidate_rows,
                "selected_candidate_ids": selected_ids,
            },
        )

    def _compile_dedupe_workflow(
        self,
        definition: WorkflowDefinition,
        *,
        workflow_id: int | None = None,
        workflow_revision: int | None = None,
        definition_sha256: str | None = None,
        scan_job_id: int | None = None,
        max_plan_items: int = MAX_WORKFLOW_PLAN_ITEMS,
    ) -> CompilationResult:
        if scan_job_id is None:
            raise WorkflowValidationError(
                "runtime_inputs.scan_job_id is required for dedupe workflow",
                code="SCAN_JOB_ID_REQUIRED",
                status_code=422,
            )

        scan = self.session.get(ScanJob, scan_job_id)
        if not scan:
            raise DedupeScanNotFoundError(
                f"ScanJob #{scan_job_id} not found",
            )
        if scan.status != "completed":
            raise DedupeScanNotCompletedError(
                f"Scan job #{scan_job_id} status is '{scan.status}', expected 'completed'",
                details={"scan_job_id": scan_job_id, "status": scan.status},
            )

        if self.safety_snapshot is not None:
            allowed_roots = self.safety_snapshot.allowed_roots
            quarantine_root = self.safety_snapshot.quarantine_root
            protect_last_file = self.safety_snapshot.protect_last_file
            effective_safety_policy = self.safety_snapshot.effective_policy
            safety_snapshot = self.safety_snapshot
        else:
            allowed_roots = tuple(
                Path(canonicalize_safety_path(root))
                for root in self.allowed_roots
                if str(root).strip()
            )
            quarantine_root = (
                Path(canonicalize_safety_path(self.quarantine_root))
                if self.quarantine_root and str(self.quarantine_root).strip()
                else None
            )
            protect_last_file = self.protect_last_file
            effective_safety_policy = canonicalize_effective_safety_policy(
                protect_last_file=protect_last_file,
                allowed_roots=allowed_roots,
                quarantine_root=quarantine_root,
            )
            safety_snapshot = DedupeWorkflowSafetySnapshot(
                protect_last_file=protect_last_file,
                allowed_roots=allowed_roots,
                quarantine_root=quarantine_root,
                effective_policy=effective_safety_policy,
            )

        dedupe_step: DedupeStep = definition.steps[0]  # type: ignore
        compilation = compile_advanced_dedupe_preview(
            session=self.session,
            scan_job_id=scan_job_id,
            config=dedupe_step.scorer_config,
            protect_last_file=protect_last_file,
            allowed_roots=allowed_roots,
            quarantine_root=quarantine_root,
        )

        actual_preview_digest = compute_preview_digest(
            scan_job_id=compilation.scan_job_id,
            scorer_config_digest=compilation.scorer_config_digest,
            source_snapshot_digest=compilation.source_snapshot_digest,
            decision_digest=compilation.decision_digest,
            effective_safety_policy=effective_safety_policy,
        )

        intents = build_advanced_dedupe_draft_intents(
            compilation,
            protect_last_file=protect_last_file,
        )

        if len(intents) > max_plan_items:
            raise WorkflowSafetyLimitExceededError(
                f"Planned operations count ({len(intents)}) exceeds safety limit ({max_plan_items})",
                details={"planned_operations_count": len(intents), "limit": max_plan_items},
            )

        quarantine_operations = []
        for it in intents:
            meta = json.loads(it.metadata_json) if it.metadata_json else {}
            quarantine_operations.append({
                "sequence": it.sequence,
                "operation": it.operation,
                "source": it.source_path,
                "target": None,
                "keep_path": it.keep_path,
                "expected_size": it.expected_size,
                "group_provenance_id": meta.get("group_provenance_id"),
                "group_decision_fingerprint": meta.get("group_decision_fingerprint"),
            })

        compile_payload = {
            "workflow_id": workflow_id,
            "workflow_revision": workflow_revision,
            "definition_sha256": definition_sha256 or compute_definition_sha256(definition.model_dump()),
            "runtime_inputs": {
                "scan_job_id": scan_job_id,
            },
            "preview_digest": actual_preview_digest,
            "planned_operations": quarantine_operations,
        }
        digest = compute_definition_sha256(compile_payload)

        recursive_mode = compilation.scorer_config.selection_mode == "recursive_directory_balanced_by_bytes"
        all_rows = []
        for g in compilation.groups:
            g_prov_id = g.group_provenance_id
            g_status = g.status
            g_skip_reason = g.skip_reason
            g_file_size = g.file_size
            g_quarantine_set = set(g.quarantine_candidates)
            keeper_m = next((mem for mem in g.members if mem.recommended_keep), None)
            if g.status == "actionable":
                g_recommended_keep_path = g.recommended_keep.absolute_path if g.recommended_keep else None
                g_reclaimable_bytes = g.reclaimable_bytes
                g_selection_reason = keeper_m.selection_reason if keeper_m else "winner"
                g_balance_info = keeper_m.balance_info if keeper_m else None
            else:
                g_recommended_keep_path = None
                g_reclaimable_bytes = 0
                g_selection_reason = g.skip_reason or "skipped"
                g_balance_info = None

            for m in g.members:
                if g_status == "skipped":
                    member_decision = "SKIPPED"
                    op = "skipped"
                    changed = False
                elif m.recommended_keep:
                    member_decision = "KEEP"
                    op = "keep"
                    changed = False
                elif m.absolute_path in g_quarantine_set:
                    member_decision = "QUARANTINE"
                    op = "quarantine"
                    changed = True
                else:
                    member_decision = "SKIPPED"
                    op = "skipped"
                    changed = False

                contrib_list = [
                    {
                        "factor": c.factor,
                        "configured_weight": c.configured_weight,
                        "actual_contribution": c.actual_contribution,
                        "reason": c.reason,
                    }
                    for c in m.contributions
                ]

                candidate_balance_bucket: str | None = None
                if recursive_mode and isinstance(g_balance_info, dict):
                    lca = g_balance_info.get("lca")
                    selected_root_index = g_balance_info.get("selected_scan_root_index")
                    if isinstance(lca, str) and (
                        selected_root_index is None or selected_root_index == m.scan_root_index
                    ):
                        try:
                            parent = normalize_dedupe_path(
                                os.path.dirname(normalize_dedupe_path(m.absolute_path))
                            )
                            candidate_balance_bucket = derive_recursive_balance_bucket(parent, lca)
                        except ValueError:
                            candidate_balance_bucket = None

                recursive_last_file_protection_reason = (
                    "RECURSIVE_PROTECT_LAST_FILE"
                    if "RECURSIVE_PROTECT_LAST_FILE" in m.safety_reasons
                    else None
                )

                all_rows.append({
                    "source": m.absolute_path,
                    "target": None,
                    "operation": op,
                    "mtime_ns": None,
                    "changed": changed,
                    "group_provenance_id": g_prov_id,
                    "group_status": g_status,
                    "group_skip_reason": g_skip_reason,
                    "group_file_size": g_file_size,
                    "group_recommended_keep_path": g_recommended_keep_path,
                    "group_reclaimable_bytes": g_reclaimable_bytes,
                    "group_selection_reason": g_selection_reason,
                    "group_balance_info": g_balance_info,
                    "absolute_path": m.absolute_path,
                    "relative_path": m.relative_path,
                    "scan_root_index": m.scan_root_index,
                    "scan_root_path": m.scan_root_path,
                    "eligible_as_keep": m.eligible_as_keep,
                    "safety_reasons": list(m.safety_reasons),
                    "total_score": m.total_score,
                    "contributions": contrib_list,
                    "is_top_candidate": m.is_top_candidate,
                    "recommended_keep": m.recommended_keep,
                    "member_decision": member_decision,
                    "selection_reason": m.selection_reason,
                    "balance_info": m.balance_info,
                    "candidate_balance_bucket": candidate_balance_bucket,
                    "recursive_last_file_protection_reason": recursive_last_file_protection_reason,
                    "keep_path": g_recommended_keep_path,
                })

        matched_count = sum(len(g.members) for g in compilation.groups)
        matched_bytes = sum(g.file_size * len(g.members) for g in compilation.groups)

        return CompilationResult(
            matched_count=matched_count,
            matched_bytes=matched_bytes,
            planned_operations=quarantine_operations,
            compile_digest=digest,
            runtime_inputs={"scan_job_id": scan_job_id},
            compile_context={
                "compilation": compilation,
                "intents": intents,
                "preview_digest": actual_preview_digest,
                "effective_safety_policy": effective_safety_policy,
                "safety_snapshot": safety_snapshot,
                "all_rows": all_rows,
            },
        )

    def _compile_organizer_workflow(
        self,
        definition: WorkflowDefinition,
        *,
        workflow_id: int | None = None,
        workflow_revision: int | None = None,
        definition_sha256: str | None = None,
        override_root_ids: list[int] | None = None,
        max_candidates: int = MAX_WORKFLOW_CANDIDATES,
        max_plan_items: int = MAX_WORKFLOW_PLAN_ITEMS,
    ) -> CompilationResult:
        scan_step: ScanStep = definition.steps[0]  # type: ignore
        organize_step: OrganizeStep = definition.steps[1]  # type: ignore
        snapshot_raw = organize_step.profile_snapshot
        snapshot = snapshot_raw.model_dump() if hasattr(snapshot_raw, "model_dump") else (snapshot_raw if isinstance(snapshot_raw, dict) else {})

        effective_root_ids = override_root_ids if override_root_ids is not None else scan_step.root_ids
        target_root_str: str | None = None

        if effective_root_ids is not None:
            if len(effective_root_ids) != 1:
                raise WorkflowValidationError(
                    f"Organizer workflow requires exactly one root, got {len(effective_root_ids)}",
                    code="ORGANIZER_SINGLE_ROOT_REQUIRED" if len(effective_root_ids) > 1 else "ROOT_REQUIRED",
                )
            first_root_id = effective_root_ids[0]
            root_record = self.session.scalar(select(IndexRoot.root).where(IndexRoot.id == first_root_id))
            if not root_record:
                raise WorkflowValidationError(
                    f"Index root {first_root_id} not found",
                    code="INDEX_ROOT_NOT_FOUND",
                )
            target_root_str = root_record
        elif snapshot.get("root"):
            target_root_str = snapshot.get("root")

        if not target_root_str or not str(target_root_str).strip():
            raise WorkflowValidationError("No target root found for organizer workflow", code="ROOT_REQUIRED")

        try:
            safe_root = require_unreserved_path(
                require_allowed_path(str(target_root_str).strip(), self.allowed_roots),
                self.quarantine_root,
            )
        except Exception as e:
            raise WorkflowValidationError(str(e), code="INDEX_ROOT_NOT_FOUND")

        image_extensions = snapshot.get("image_extensions") or []
        video_extensions = snapshot.get("video_extensions") or []
        preserve_tags = snapshot.get("preserve_tags") or []
        cleanup_patterns = snapshot.get("cleanup_patterns") or []

        # Read global exclusion policy
        policy = self.session.get(FilterPolicy, 1)
        excludes: list[str] = []
        if policy and policy.exclude_dir_names_json:
            try:
                excludes = json.loads(policy.exclude_dir_names_json)
            except Exception:
                excludes = list(DEFAULT_EXCLUDE_DIR_NAMES)
        else:
            excludes = list(DEFAULT_EXCLUDE_DIR_NAMES)

        quarantine_ex = [self.quarantine_root] if self.quarantine_root else None
        num_start = snapshot.get("numbering_start")
        if num_start is None:
            num_start = 1
        num_pad = snapshot.get("numbering_padding")
        if num_pad is None:
            num_pad = 3
        m_delay = snapshot.get("mtime_delay_seconds")
        if m_delay is None:
            m_delay = 2.0

        compilation = compile_organizer_preview(
            safe_root,
            allowed_roots=self.allowed_roots,
            quarantine_root=self.quarantine_root,
            image_extensions=image_extensions,
            video_extensions=video_extensions,
            rename_template=snapshot.get("rename_template") or DEFAULT_ORGANIZER_RENAME_TEMPLATE,
            statistics_template=snapshot.get("statistics_template") or DEFAULT_ORGANIZER_STATISTICS_TEMPLATE,
            preserve_tags=preserve_tags,
            cleanup_patterns=cleanup_patterns,
            numbering_mode=snapshot.get("numbering_mode") or "none",
            numbering_start=num_start,
            numbering_padding=num_pad,
            mtime_mode=snapshot.get("mtime_mode") or "none",
            mtime_delay_seconds=float(m_delay),
            recursive=bool(snapshot.get("recursive", False)),
            advanced_rules=snapshot.get("advanced_rules"),
            excluded_roots=quarantine_ex,
            exclude_dir_names=excludes,
            max_proposals=max_candidates,
        )

        proposals = list(compilation.proposals)
        summary = compilation.summary

        if not compilation.advanced_enabled and summary.get("conflicts", 0) > 0:
            conflict_reasons = [p.conflict_reason for p in proposals if p.conflict and p.conflict_reason]
            raise VirtualGraphCollisionError(
                f"Organizer proposals contain {summary['conflicts']} conflicts",
                details={"conflicts": conflict_reasons[:5]},
            )

        items = list(compilation.preview_operations)
        if len(items) > max_plan_items:
            raise WorkflowSafetyLimitExceededError(
                f"Planned operations count ({len(items)}) exceeds safety limit ({max_plan_items})",
                details={"planned_operations_count": len(items), "limit": max_plan_items},
            )

        runtime_inputs = {
            "root_ids": sorted(effective_root_ids) if effective_root_ids is not None else [],
        }

        compile_context = {
            "effective_exclude_dir_names": sorted(list(set(excludes))),
            "filter_policy_updated_at": policy.updated_at.isoformat() if policy and policy.updated_at else None,
            "organizer_root": str(safe_root),
            "organizer_preview_digest": compilation.preview_digest,
            "organizer_source_snapshot_digest": compilation.source_snapshot_digest,
            "organizer_config_digest": compilation.config_digest,
            "organizer_summary": summary,
            "organizer_advanced_readonly": compilation.advanced_enabled,
            "organizer_structural_required": compilation.structural_required,
            "organizer_wrapper_proposals": [
                proposal.to_dict()
                for proposal in compilation.proposals
                if proposal.proposal_type == "wrapper_collapse"
            ],
        }

        digest_payload = {
            "workflow_id": workflow_id,
            "workflow_revision": workflow_revision,
            "definition_sha256": definition_sha256 or compute_definition_sha256(definition.model_dump()),
            "runtime_inputs": runtime_inputs,
            "compile_context": compile_context,
            "planned_operations": items,
        }
        digest = compute_definition_sha256(digest_payload)

        return CompilationResult(
            matched_count=len(proposals),
            matched_bytes=summary.get("total_bytes", 0),
            planned_operations=items,
            compile_digest=digest,
            runtime_inputs=runtime_inputs,
            compile_context=compile_context,
        )

    def _compile_file_workflow(
        self,
        definition: WorkflowDefinition,
        *,
        workflow_id: int | None = None,
        workflow_revision: int | None = None,
        definition_sha256: str | None = None,
        override_root_ids: list[int] | None = None,
        runtime_directory: str | None = None,
        max_candidates: int = MAX_WORKFLOW_CANDIDATES,
        max_plan_items: int = MAX_WORKFLOW_PLAN_ITEMS,
    ) -> CompilationResult:
        scan_step: ScanStep = definition.steps[0]  # type: ignore
        effective_root_ids = override_root_ids if override_root_ids is not None else scan_step.root_ids

        # Root filtering
        all_roots = self.session.scalars(select(IndexRoot)).all()
        root_map = {r.id: r.root for r in all_roots}
        root_key_to_id = {r.root: r.id for r in all_roots}

        # The same exclusion policy governs both choosing a scope and finding its files.
        policy = self.session.get(FilterPolicy, 1)
        excludes = list(DEFAULT_EXCLUDE_DIR_NAMES)
        if policy and policy.exclude_dir_names_json:
            try:
                excludes = json.loads(policy.exclude_dir_names_json)
            except (TypeError, ValueError):
                pass

        scope = None
        if runtime_directory is not None:
            protected = self.protected_roots + ((self.quarantine_root,) if self.quarantine_root else ())
            scope = resolve_file_run_scope(
                self.session,
                runtime_directory,
                roots=all_roots,
                allowed_roots=self.allowed_roots,
                protected_roots=protected,
                excluded_names=(*DEFAULT_EXCLUDE_DIR_NAMES, *excludes),
                pinned_root_ids=override_root_ids,
            )
            effective_root_ids = [scope.index_root.id]

        if not effective_root_ids:
            raise WorkflowValidationError("At least one root is required", code="ROOT_REQUIRED")

        if len(effective_root_ids) > 16:
            raise WorkflowValidationError(
                f"Cannot scan more than 16 roots, got {len(effective_root_ids)}",
                code="ROOT_LIMIT_EXCEEDED",
            )

        for rid in effective_root_ids:
            if rid not in root_map:
                raise WorkflowValidationError(f"Index root {rid} not found", code="INDEX_ROOT_NOT_FOUND")
            try:
                require_allowed_path(root_map[rid], self.allowed_roots)
            except Exception:
                raise WorkflowValidationError(f"Index root {rid} is outside allowed roots", code="INDEX_ROOT_NOT_FOUND")

        target_roots = [root_map[rid] for rid in effective_root_ids]

        # Step 1: Candidate query on IndexedPath
        where_clauses = [
            IndexedPath.is_dir.is_(False),
            IndexedPath.root_key.in_(target_roots),
        ]

        if scope is not None:
            if scope.relative_path:
                where_clauses.append(descendants(IndexedPath.relative_path, scope.relative_path))
            where_clauses.append(descendants(IndexedPath.absolute_path, runtime_directory))
            for path in self.protected_roots:
                canonical = str(Path(path).resolve())
                where_clauses.append(~((IndexedPath.absolute_path == canonical) |
                                       descendants(IndexedPath.absolute_path, canonical)))
            folded_relative = func.lower(IndexedPath.relative_path)
            where_clauses.extend((~folded_relative.like(".nfc-%"), ~folded_relative.like("%/.nfc-%")))
        elif scan_step.subpath:
            sub = scan_step.subpath.strip().lstrip("/\\")
            if sub:
                esc_sub = sub.replace("!", "!!").replace("%", "!%").replace("_", "!_")
                where_clauses.append(
                    IndexedPath.relative_path.like(f"{esc_sub}/%", escape="!")
                    | (IndexedPath.relative_path == sub)
                )

        where_clauses.append(
            build_exclude_predicates(
                tuple(dict.fromkeys((*DEFAULT_EXCLUDE_DIR_NAMES, *excludes))) if scope is not None else excludes,
                quarantine_root=self.quarantine_root,
            )
        )

        # Filter steps
        for step in definition.steps:
            if isinstance(step, FilterStep):
                validated_node = validate_filter_ast(step.filter)
                where_clauses.append(compile_filter_to_sql(validated_node))

        combined_where = and_(*where_clauses)

        # Check candidate counts
        count_stmt = select(func.count(IndexedPath.id)).where(combined_where)
        sum_stmt = select(func.coalesce(func.sum(IndexedPath.size), 0)).where(combined_where)

        matched_count = self.session.scalar(count_stmt) or 0
        matched_bytes = self.session.scalar(sum_stmt) or 0

        if matched_count > max_candidates:
            raise WorkflowSafetyLimitExceededError(
                f"Candidate count ({matched_count}) exceeds safety limit ({max_candidates})",
                details={"matched_count": matched_count, "limit": max_candidates},
            )

        # Fetch candidates
        candidate_stmt = (
            select(IndexedPath)
            .where(combined_where)
            .order_by(IndexedPath.relative_path.asc(), IndexedPath.id.asc())
        )
        candidates = self.session.scalars(candidate_stmt).all()
        if scope is not None:
            require_current_source_parents((candidate.absolute_path for candidate in candidates), scope)

        # Step 2: Virtual Simulation
        graph = VirtualPathGraph(
            allowed_roots=self.allowed_roots,
            quarantine_root=self.quarantine_root,
        )

        for c in candidates:
            rid = root_key_to_id.get(c.root_key, 0)
            graph.add_candidate(
                VirtualCandidate(
                    id=c.id,
                    original_path=c.absolute_path,
                    original_root_id=rid,
                    current_path=c.absolute_path,
                    current_root_id=rid,
                    size=c.size,
                    mtime_ns=c.mtime_ns,
                )
            )

        # Execute action steps with step index
        for idx, step in enumerate(definition.steps):
            if isinstance(step, RenameStep):
                graph.apply_rename(step, step_index=idx)
            elif isinstance(step, MoveStep):
                dest_root_rec = self.session.get(IndexRoot, step.destination_root_id)
                if not dest_root_rec:
                    raise WorkflowValidationError(
                        f"Destination root {step.destination_root_id} not found",
                        code="INDEX_ROOT_NOT_FOUND",
                    )
                graph.apply_move(step, dest_root_rec.root, step_index=idx)
            elif isinstance(step, TouchStep):
                graph.apply_touch(step, step_index=idx)
            elif isinstance(step, QuarantineStep):
                graph.apply_quarantine(step, step_index=idx)

        planned_ops = graph.resolve_ordered_operations()

        if len(planned_ops) > max_plan_items:
            raise WorkflowSafetyLimitExceededError(
                f"Planned operations count ({len(planned_ops)}) exceeds safety limit ({max_plan_items})",
                details={"planned_operations_count": len(planned_ops), "limit": max_plan_items},
            )

        runtime_inputs = {
            "root_ids": sorted(effective_root_ids) if effective_root_ids is not None else [],
        }

        compile_context = {
            "effective_exclude_dir_names": sorted(excludes),
            "filter_policy_updated_at": policy.updated_at.isoformat() if policy and policy.updated_at else None,
        }
        directory_sources = {}
        if scope is not None:
            runtime_inputs["directory"] = str(scope.directory)
            compile_context["directory_identity"] = [scope.device, scope.inode]
            compile_context["directory_index_time"] = scope.index_root.last_indexed_at.isoformat()
            compile_context["directory_source_digest"] = compute_definition_sha256([
                [item.absolute_path, item.device, item.inode, item.size, item.mtime_ns]
                for item in candidates
            ])
            directory_sources = {
                item.id: {"expected_device": item.device, "expected_inode": item.inode,
                          "expected_size": item.size, "expected_mtime_ns": item.mtime_ns}
                for item in candidates
            }

        digest_payload = {
            "workflow_id": workflow_id,
            "workflow_revision": workflow_revision,
            "definition_sha256": definition_sha256 or compute_definition_sha256(definition.model_dump()),
            "runtime_inputs": runtime_inputs,
            "compile_context": compile_context,
            "planned_operations": planned_ops,
        }
        digest = compute_definition_sha256(digest_payload)

        return CompilationResult(
            matched_count=matched_count,
            matched_bytes=matched_bytes,
            planned_operations=planned_ops,
            compile_digest=digest,
            runtime_inputs=runtime_inputs,
            compile_context=compile_context,
            directory_sources=directory_sources,
        )
