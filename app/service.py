from __future__ import annotations

from datetime import datetime, timezone, timedelta
import errno
import hashlib
import heapq
import json
import math
import os
from pathlib import Path
import re
import stat
import threading
import time
from uuid import uuid4
from typing import Callable, Literal


from app.utils.sorting import _MaxHeapCandidate, natural_sort_key

from sqlalchemy import Integer, and_, case, delete, func, or_, select, text, update
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.engine import Engine
from sqlalchemy.orm import Session, sessionmaker

from app.batch.plans import OperationItem
from app.batch.rename import (
    RenameCollisionError, RenameRule, _matches_source_extension, _new_name, build_rename_plan,
    file_selection_revision, read_selected_file_revision,
)
from app.batch.stats import collect_tree_stats
from app.config import Settings
from app.db import create_engine_and_session, init_db
from app.execution.executor import execute_item
from app.execution.luolcy_assignment import LUOLCY_ASSIGNMENT_KIND
from app.execution.verifier import verify_duplicate_pair
from app.indexing.indexer import IndexedEntry, iter_root
from app.indexing.matcher import match_entries
from app.job_queue import enqueue_index_work, enqueue_scan_work
from app.maintenance.task_journal_cleanup import JOURNAL_WATERMARK, purge_released_task_journals
from app.media_dedupe import MEDIA_TASKS
from app.models import (
    AuditEvent,
    BatchPlan,
    BatchPlanItem,
    DataLifecyclePolicy,
    DuplicateFile,
    DuplicateGroup,
    FavoritePath,
    FilterPolicy,
    IndexRoot,
    IndexedPath,
    OperationJournal,
    OrganizerProfile,
    Plan,
    PlanItem,
    QuarantineEntry,
    RecentPath,
    ScanJob,
    TaskEvent,
    WorkJob,
    Workflow,
    WorkflowRevision,
    ResourcePolicy,
    utcnow,
)
from app.resource_control import (
    ResourcePolicySnapshot,
    validate_resource_policy_snapshot,
    evaluate_resource_policy,
)
from app.workflows.errors import (
    DedupeRescanRequiredError,
    RecipeRevisionNotFoundError,
    WorkflowArchivedError,
    WorkflowDigestMismatchError,
    WorkflowError,
    WorkflowNotFoundError,
)
from app.planning.dedupe_config import canonical_config_dict
from app.storage_optimization.capability import (
    StorageOptimizationCapability,
    probe_hardlink_between,
    probe_hardlink_capability,
    probe_reflink_between,
)
from app.storage_optimization.metadata import (
    FrozenFileMetadata,
    StorageMetadataError,
    capture_file_metadata,
    hardlink_metadata_compatibility,
    ownership_can_be_preserved,
)
from app.storage_optimization.planning import (
    actionable_storage_paths,
    build_storage_action_snapshot,
    storage_action_reclaim_bytes,
    storage_action_released_bytes_by_scan_root,
    storage_action_snapshot_digest,
)
from app.planning.dedupe_generate import DedupeDraftIntent, build_advanced_dedupe_draft_intents
from app.planning.dedupe_preview import (
    DedupeEmptyPlanError,
    DedupeError,
    DedupeFactorUnavailableError,
    DedupeInvalidConfigError,
    DedupeLimitExceededError,
    DedupePreviewChangedError,
    DedupeScanNotCompletedError,
    DedupeScanNotFoundError,
    build_preview_response,
    canonicalize_effective_safety_policy,
    canonicalize_safety_path,
    compile_advanced_dedupe_preview,
    compute_current_dedupe_db_lineage_digest,
    compute_preview_digest,
    normalize_storage_action,
)
from app.workflows.schema import WorkflowDefinition
from app.workflows.validation import validate_raw_steps_types
from app.exceptions import PlanStaleError, RestoreRequiresPlanError, StateConflictError
from app.planning.stale import capture_source_snapshot, verify_item_freshness, StaleItemDetail, resolve_origin_path
from app.quarantine.paths import (
    build_quarantine_target_path,
    build_restore_rename_path,
    safe_quarantine_hash,
)
from app.quarantine.restored_cleanup import (
    RestoredCleanupPlan,
    build_restored_cleanup_plan,
    execute_restored_cleanup_plan,
)
from app.batch_utilities.empty_dir_quarantine import safe_open_parent_fd
from app.quarantine.restore import (
    validate_quarantine_for_restore,
    validate_restore_destination_intent,
    verify_quarantine_source_integrity,
    assert_source_unmodified,
)
from app.path_safety import (
    UnsafePathError,
    is_reserved_quarantine_path,
    require_allowed_path,
    require_unreserved_path,
    validate_mutation_destination,
)
from app.filters.excludes import DEFAULT_EXCLUDE_DIR_NAMES, validate_exclude_rules, build_exclude_predicates
from app.filters.compiler import compile_filter_to_sql
from app.filters.media_types import get_media_type, normalize_extension
from app.filters.validation import validate_filter_ast
from app.batch_utilities.schema import (
    QuarantineFilteredAction,
    SuffixTransformAction,
    FlattenOneLevelAction,
    RemoveEmptyDirsAction,
)
from app.batch_utilities.compiler import (
    compile_quarantine_filtered_preview,
    compile_suffix_transform_preview,
    compile_batch_utility_preview,
    compute_current_quarantine_filtered_db_lineage_digest,
    compute_current_suffix_transform_db_lineage_digest,
    BatchUtilitySafetySnapshot,
    BatchUtilityCompilation,
)
from app.batch_utilities.service import (
    capture_batch_utility_safety_snapshot,
    build_batch_utility_preview_response,
    compute_preview_digest_from_compilation,
)
from app.batch_utilities.errors import (
    BatchUtilityPreviewChangedError,
    BatchUtilityEmptyPlanError,
    BatchUtilityConflictError,
    BatchUtilitySymlinkBlockedError,
    BatchUtilityCrossRootError,
    BatchUtilityNameTooLongError,
    BatchUtilityCaseCollisionError,
    BatchUtilityCollisionError,
)


from app.batch_utilities.single_child_wrapper import matches_single_child_wrapper_candidate_id


PLAN_SINGLE_DELETE_ALLOWED = {
    "draft",
    "frozen",
    "ready",
    "partial",
    "completed",
    "failed",
    "stale",
    "expired",
}

PLAN_DELETE_BLOCKED_ACTIVE = {
    "validating",
    "executing",
}

PLAN_HISTORY_STATES = {
    "completed",
    "failed",
}


# Synchronous filesystem Preview endpoints run inside the API process rather
# than the background Worker. Keep their candidate set bounded so a very large
# NAS tree fails explicitly instead of exhausting API memory.
MAX_SYNC_PREVIEW_FILE_CANDIDATES = 50_000

from app.organizers.advanced_rules import advanced_rules_enabled, normalize_advanced_rules
from app.organizers.compiler import compile_organizer_preview
from app.organizers.engine import generate_organizer_proposals
from app.organizers.planner import plan_organizer_operations
from app.organizers.structural import (
    STRUCTURAL_ACTION as ORGANIZER_STRUCTURAL_ACTION,
    compile_organizer_structural_stage,
)
from app.organizers.profile_validation import (
    normalize_preserve_tags,
    validate_and_normalize_image_extensions,
    validate_and_normalize_video_extensions,
    validate_profile_cleanup_patterns,
    validate_profile_name,
    validate_rename_template,
    validate_statistics_template,
)
from app.organizers.templates import (
    ALLOWED_RENAME_VARS,
    ALLOWED_STATISTICS_VARS,
    sanitize_extensions,
    validate_and_normalize_extensions,
    validate_cleanup_patterns,
    validate_template,
)
from app.planning.engine import CandidateFile, CandidateGroup, generate_plan
from app.tasks.service import TaskService, pending_recycle_intent_filter, public_task_id
from app.workflows.service import WorkflowService


def _index_job_root(job: WorkJob) -> str | None:
    raw = job.state_json
    if not raw:
        return None

    try:
        payload = json.loads(raw)
    except (json.JSONDecodeError, TypeError, UnicodeDecodeError):
        return None

    if not isinstance(payload, dict):
        return None

    root = payload.get("root")
    if not isinstance(root, str):
        return None

    root = root.strip()
    if not root:
        return None

    return root




ACTIVE_EXECUTION_JOB_STATUSES: tuple[str, ...] = ("queued", "running", "paused", "cancel_requested")


def _active_plan_execution_filter():
    return (WorkJob.kind == "batch-plan-execute") & or_(
        WorkJob.status.in_(ACTIVE_EXECUTION_JOB_STATUSES), pending_recycle_intent_filter(),
    )


def _get_active_execution_job(session, plan_id: int) -> WorkJob | None:
    return session.scalars(
        select(WorkJob)
        .where(
            _active_plan_execution_filter(),
            func.cast(func.json_extract(WorkJob.state_json, "$.plan_id"), Integer) == plan_id,
        )
        .order_by(WorkJob.id.desc())
    ).first()


def _native_recycle_journal():
    after = case((func.json_valid(OperationJournal.after_json), OperationJournal.after_json), else_="{}")
    return func.coalesce(func.json_extract(after, "$.recycle_destination"), "") == "native"


def _recycle_plan_rows(
    session: Session, plan: BatchPlan, rows: list[BatchPlanItem], settings: Settings,
) -> list[BatchPlanItem]:
    from app.execution.recycle_policy import uses_recycle_destination

    if not settings.allow_mutation:
        return []
    return [
        row for row in rows
        if row.state not in {"completed", "skipped", "failed"}
        and (row.operation != "rmdir_empty" or settings.allow_delete)
        and uses_recycle_destination(row, plan, session)
    ]


def _require_unprotected_recycle_rows(rows: list[BatchPlanItem], settings: Settings) -> None:
    from app.execution.recycle_policy import protected_recycle_source

    if any(protected_recycle_source(row.source_path, settings) for row in rows):
        raise StateConflictError("计划包含受保护的路径，无法回收或移入隔离区")


def _recycle_scope(rows: list[BatchPlanItem]) -> list[tuple[int, str, str]]:
    return [(row.id, row.operation, row.source_path) for row in rows]


def _recycle_row_is_directory(row: BatchPlanItem) -> bool:
    if row.operation == "rmdir_empty":
        return True
    metadata = json.loads(row.metadata_json or "{}")
    snapshot = metadata.get("snapshot") if isinstance(metadata, dict) else None
    if isinstance(snapshot, dict) and snapshot.get("object_type"):
        return snapshot.get("object_type") == "directory"
    return Path(row.source_path).is_dir()


def _check_recycle_scope(
    session: Session, plan: BatchPlan, scope: list[tuple[int, str, str]], settings: Settings,
) -> None:
    rows = list(session.scalars(select(BatchPlanItem).where(
        BatchPlanItem.plan_id == plan.id,
        BatchPlanItem.operation.in_(("quarantine", "rmdir_empty")),
    ).order_by(BatchPlanItem.sequence, BatchPlanItem.id)))
    if _recycle_scope(_recycle_plan_rows(session, plan, rows, settings)) != scope:
        raise StateConflictError("本次回收范围已变化，请重新核对执行计划")


def _is_restart_recovered_execution_job(session, work_job_id: int) -> bool:
    return session.scalar(
        select(TaskEvent.id)
        .where(
            TaskEvent.job_id == work_job_id,
            TaskEvent.event_type == "recovered_after_worker_restart",
        )
        .limit(1)
    ) is not None


def _descriptor_sha256(fd: int) -> str:
    h = hashlib.sha256()
    os.lseek(fd, 0, os.SEEK_SET)
    while True:
        chunk = os.read(fd, 1024 * 1024)
        if not chunk:
            break
        h.update(chunk)
    return h.hexdigest()


def _freeze_capture_stable_quarantine_hash(
    src_p: Path,
    snap: dict[str, Any],
    allowed_roots: Iterable[Path | str] | None = None,
) -> str:
    """
    G7 Hotfix4-fix1: Capture an authoritative and identity-stable SHA256 for a generic
    regular-file quarantine item during freeze_plan().

    Protocol:
    A. Descriptor-bound open: open parent directory descriptor via safe_open_parent_fd
       (or safe fallback) and open leaf file descriptor with O_RDONLY | O_NOFOLLOW.
    B. Pre-hash descriptor verification: verify fstat(fd) matches snapshot (dev, ino,
       size, mtime_ns, ctime_ns) and confirms regular file.
    C. Descriptor-bound hash: compute SHA256 directly from the open file descriptor.
    D. Post-hash descriptor verification: verify fstat(fd) matches pre-hash facts.
    E. Post-hash pathname check: verify os.lstat(src_p) matches pre-hash dev/ino and
       remains a regular file (detects ABA pathname replacement).
    F. Fail closed (raise StateConflictError) on any mismatch, I/O error, or mutation.
    G. Always close file descriptor in finally block.
    """
    file_fd: int | None = None
    flags = os.O_RDONLY
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW

    try:
        try:
            if allowed_roots is not None:
                with safe_open_parent_fd(src_p, allowed_roots) as (parent_fd, leaf_name):
                    file_fd = os.open(leaf_name, flags, dir_fd=parent_fd)
            else:
                p_fd = os.open(str(src_p.parent), os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
                try:
                    file_fd = os.open(src_p.name, flags, dir_fd=p_fd)
                finally:
                    os.close(p_fd)
        except Exception as exc:
            raise StateConflictError(
                f"Failed to open quarantine source safely '{src_p}': {exc}"
            ) from exc

        # B. Pre-hash fstat(file_fd)
        try:
            st_b = os.fstat(file_fd)
        except Exception as exc:
            raise StateConflictError(
                f"Failed to inspect quarantine source descriptor before hashing '{src_p}': {exc}"
            ) from exc

        if not stat.S_ISREG(st_b.st_mode):
            raise StateConflictError(
                f"Quarantine source is not a regular file prior to hashing: {src_p}"
            )

        b_dev = int(st_b.st_dev)
        b_ino = int(st_b.st_ino)
        b_size = int(st_b.st_size)
        b_mtime = int(getattr(st_b, "st_mtime_ns", st_b.st_mtime * 1e9))
        b_ctime = int(getattr(st_b, "st_ctime_ns", st_b.st_ctime * 1e9))
        b_obj_type = "file"

        if (
            b_dev != snap.get("device")
            or b_ino != snap.get("inode")
            or b_size != snap.get("size")
            or b_mtime != snap.get("mtime_ns")
            or b_ctime != snap.get("ctime_ns")
            or b_obj_type != snap.get("object_type")
        ):
            raise StateConflictError(
                f"Quarantine source identity mutated before hash capture for '{src_p}'"
            )

        # C. Compute SHA256 directly from file descriptor
        try:
            content_hash = _descriptor_sha256(file_fd)
        except Exception as exc:
            raise StateConflictError(
                f"Failed to compute SHA256 for quarantine source '{src_p}': {exc}"
            ) from exc

        if not isinstance(content_hash, str) or len(content_hash) != 64:
            raise StateConflictError(
                f"Invalid SHA256 computed for quarantine source '{src_p}': {content_hash!r}"
            )

        # D. Post-hash fstat(file_fd)
        try:
            st_a = os.fstat(file_fd)
        except Exception as exc:
            raise StateConflictError(
                f"Failed to inspect quarantine source descriptor after hashing '{src_p}': {exc}"
            ) from exc

        if not stat.S_ISREG(st_a.st_mode):
            raise StateConflictError(
                f"Quarantine source is no longer a regular file after hashing: {src_p}"
            )

        a_dev = int(st_a.st_dev)
        a_ino = int(st_a.st_ino)
        a_size = int(st_a.st_size)
        a_mtime = int(getattr(st_a, "st_mtime_ns", st_a.st_mtime * 1e9))
        a_ctime = int(getattr(st_a, "st_ctime_ns", st_a.st_ctime * 1e9))

        if (
            a_dev != b_dev
            or a_ino != b_ino
            or a_size != b_size
            or a_mtime != b_mtime
        ):
            raise StateConflictError(
                f"Quarantine source mutated during hash capture for '{src_p}': "
                f"pre=(dev={b_dev}, ino={b_ino}, size={b_size}, mtime={b_mtime}, ctime={b_ctime}) "
                f"post=(dev={a_dev}, ino={a_ino}, size={a_size}, mtime={a_mtime}, ctime={a_ctime})"
            )

        # E. Post-hash pathname check: verify path still references same dev/ino and not replaced/symlinked
        try:
            st_path = os.lstat(src_p)
        except Exception as exc:
            raise StateConflictError(
                f"Failed to inspect quarantine source path after hashing '{src_p}': {exc}"
            ) from exc

        if not stat.S_ISREG(st_path.st_mode) or os.path.islink(src_p):
            raise StateConflictError(
                f"Quarantine source path no longer references a regular file after hashing: {src_p}"
            )
        if int(st_path.st_dev) != b_dev or int(st_path.st_ino) != b_ino:
            raise StateConflictError(
                f"Quarantine source path ABA replacement detected for '{src_p}': "
                f"fd=(dev={b_dev}, ino={b_ino}) path=(dev={int(st_path.st_dev)}, ino={int(st_path.st_ino)})"
            )

        return content_hash
    finally:
        if file_fd is not None and file_fd >= 0:
            try:
                os.close(file_fd)
            except OSError:
                pass


class FileCenterService:
    def __init__(self, settings: Settings, *, worker_database: tuple[Engine, sessionmaker] | None = None):
        self.settings = settings
        self._quarantine_service_started_at = utcnow()
        if worker_database is None:
            for directory in (settings.config_dir, settings.reports_dir, settings.backups_dir, settings.logs_dir, settings.fclones_home):
                directory.mkdir(parents=True, exist_ok=True)
            self.engine, self.SessionLocal = create_engine_and_session(settings.database_path)
            init_db(
                self.engine,
                db_path=settings.database_path,
                backups_dir=settings.backups_dir,
                initial_admin_username=settings.initial_admin_username,
                initial_admin_password=settings.initial_admin_password,
            )
        else:
            # The worker already owns its database and has run startup recovery.
            self.engine, self.SessionLocal = worker_database
        self.task_service = TaskService(self.SessionLocal, report_settings=settings)
        self.workflow_service = WorkflowService(self.SessionLocal, self.settings)
        self._preview_snapshots: dict[str, dict[str, Any]] = {}
        # Request threads share this cache; guard it and cap its size.
        self._preview_snapshots_lock = threading.Lock()
        if worker_database is None:
            self.reconcile_startup_entries()

    def _check_scan_has_dependent_plan(self, session: Session, scan_job_id: int) -> bool:
        legacy_count = session.scalar(
            select(func.count(Plan.id)).where(Plan.scan_job_id == scan_job_id)
        ) or 0
        if legacy_count > 0:
            return True

        batch_count = session.scalar(
            select(func.count(BatchPlan.id)).where(
                func.json_extract(BatchPlan.metadata_json, "$.scan_job_id") == scan_job_id
            )
        ) or 0
        return batch_count > 0

    def dashboard_summary(self) -> dict:
        with self.SessionLocal() as session:
            latest_completed = session.scalar(
                select(ScanJob).where(ScanJob.status == "completed").order_by(ScanJob.id.desc()).limit(1)
            )
            return {
                "indexed_files": session.scalar(select(func.count(IndexedPath.id)).where(IndexedPath.is_dir.is_(False))) or 0,
                "indexed_folders": session.scalar(select(func.count(IndexedPath.id)).where(IndexedPath.is_dir.is_(True))) or 0,
                "scan_count": session.scalar(select(func.count(ScanJob.id))) or 0,
                "plan_count": session.scalar(select(func.count(BatchPlan.id))) or 0,
                "duplicate_group_count": latest_completed.total_groups if latest_completed else 0,
                "latest_reclaimable_bytes": latest_completed.reclaimable_bytes if latest_completed else 0,
                "latest_scan_id": latest_completed.id if latest_completed else None,
                "latest_scan_name": latest_completed.name if latest_completed else None,
                "latest_scan_finished_at": (
                    latest_completed.finished_at.isoformat()
                    if latest_completed and latest_completed.finished_at
                    else None
                ),
                "queued_or_running_jobs": session.scalar(
                    select(func.count(WorkJob.id)).where(WorkJob.status.in_(["queued", "running"]))
                ) or 0,
            }

    def list_scans(self, *, page: int = 1, page_size: int = 20, limit: int | None = None) -> dict:
        if limit is not None:
            page_size = limit
        page = max(1, int(page))
        page_size = max(1, min(int(page_size), 500))
        offset = (page - 1) * page_size
        with self.SessionLocal() as session:
            total = session.scalar(select(func.count(ScanJob.id))) or 0
            rows = list(session.scalars(select(ScanJob).order_by(ScanJob.id.desc()).limit(page_size).offset(offset)))

            scan_ids = [row.id for row in rows]
            all_dep_ids: set[int] = set()
            if scan_ids:
                legacy_dep = set(session.scalars(
                    select(Plan.scan_job_id).where(Plan.scan_job_id.in_(scan_ids))
                ))
                batch_dep_raw = set(session.scalars(
                    select(func.json_extract(BatchPlan.metadata_json, "$.scan_job_id"))
                    .where(func.json_extract(BatchPlan.metadata_json, "$.scan_job_id").in_(scan_ids))
                ))
                for x in legacy_dep | batch_dep_raw:
                    if x is not None:
                        try:
                            all_dep_ids.add(int(x))
                        except (ValueError, TypeError):
                            pass

            items = [{
                "id": row.id,
                "name": row.name,
                "mode": row.mode,
                "roots": json.loads(row.roots_json or "[]"),
                "status": row.status,
                "total_groups": row.total_groups,
                "total_files_in_groups": row.total_files_in_groups,
                "reclaimable_bytes": row.reclaimable_bytes,
                "has_dependent_plan": row.id in all_dep_ids,
                "error": row.error_text,
                "created_at": row.created_at,
                "started_at": row.started_at,
                "finished_at": row.finished_at,
            } for row in rows]
            return {"items": items, "total": total, "page": page, "page_size": page_size}

    def scan_groups(self, scan_job_id: int, *, page: int = 1, page_size: int = 20, limit: int | None = None) -> dict:
        if limit is not None:
            page_size = limit
        page = max(1, int(page))
        page_size = max(1, min(int(page_size), 500))
        offset = (page - 1) * page_size
        with self.SessionLocal() as session:
            if session.get(ScanJob, scan_job_id) is None:
                raise KeyError(scan_job_id)
            total = session.scalar(select(func.count(DuplicateGroup.id)).where(DuplicateGroup.scan_job_id == scan_job_id)) or 0
            groups = list(session.scalars(
                select(DuplicateGroup)
                .where(DuplicateGroup.scan_job_id == scan_job_id)
                .order_by(DuplicateGroup.file_size.desc(), DuplicateGroup.id)
                .limit(page_size)
                .offset(offset)
            ))
            items = []
            for group in groups:
                files = list(session.scalars(
                    select(DuplicateFile).where(DuplicateFile.group_id == group.id).order_by(DuplicateFile.root_id, DuplicateFile.relative_path)
                ))
                items.append({
                    "id": group.id,
                    "content_hash": group.content_hash,
                    "file_size": group.file_size,
                    "member_count": group.member_count,
                    "reclaimable_bytes": group.file_size * max(group.member_count - 1, 0),
                    "members": [{
                        "id": file.id,
                        "root_id": file.root_id,
                        "path": file.absolute_path,
                        "relative_path": file.relative_path,
                        "top_level_dir": file.top_level_dir,
                        "size": file.size,
                        "mtime_ns": file.mtime_ns,
                    } for file in files],
                })
            return {"items": items, "total": total, "page": page, "page_size": page_size}

    def list_plans(self, *, page: int = 1, page_size: int = 20, limit: int | None = None) -> dict:
        if limit is not None:
            page_size = limit
        page = max(1, int(page))
        page_size = max(1, min(int(page_size), 500))
        offset = (page - 1) * page_size
        with self.SessionLocal() as session:
            # Staged media-sort Plans must not appear as user-executable drafts.
            total = session.scalar(select(func.count(BatchPlan.id)).where(
                BatchPlan.status != "building",
            )) or 0
            rows = list(session.scalars(
                select(BatchPlan).where(BatchPlan.status != "building")
                .order_by(BatchPlan.id.desc()).limit(page_size).offset(offset)
            ))
            plan_ids = [row.id for row in rows]
            active_jobs_map: dict[int, WorkJob] = {}
            if plan_ids:
                active_jobs = session.scalars(
                    select(WorkJob)
                    .where(
                        _active_plan_execution_filter(),
                        func.cast(func.json_extract(WorkJob.state_json, "$.plan_id"), Integer).in_(plan_ids),
                    )
                    .order_by(WorkJob.id.desc())
                ).all()
                for aj in active_jobs:
                    try:
                        st = json.loads(aj.state_json or "{}")
                        pid = st.get("plan_id")
                        if pid is not None and int(pid) not in active_jobs_map:
                            active_jobs_map[int(pid)] = aj
                    except Exception:
                        pass

            recovered_active_job_ids = {
                int(job.id)
                for job in active_jobs_map.values()
                if _is_restart_recovered_execution_job(session, int(job.id))
            }

            items = [{
                "id": row.id,
                "name": row.name,
                "kind": row.kind,
                "status": row.status,
                "active_work_job_id": active_jobs_map[row.id].id if row.id in active_jobs_map else None,
                "active_work_job_status": active_jobs_map[row.id].status if row.id in active_jobs_map else None,
                "active_work_job_recovered_after_restart": (
                    int(active_jobs_map[row.id].id) in recovered_active_job_ids
                    if row.id in active_jobs_map else False
                ),
                "expected_changes": row.expected_changes,
                "expected_reclaim_bytes": row.expected_reclaim_bytes,
                "metadata": json.loads(row.metadata_json or "{}"),
                "created_at": row.created_at,
                "frozen_at": row.frozen_at,
            } for row in rows]
            return {"items": items, "total": total, "page": page, "page_size": page_size}

    def list_work_jobs(self, *, page: int = 1, page_size: int = 20, limit: int | None = None) -> dict:
        if limit is not None:
            page_size = limit
        page = max(1, int(page))
        page_size = max(1, min(int(page_size), 500))
        offset = (page - 1) * page_size
        with self.SessionLocal() as session:
            # Match Task Center visibility: failed MediaPackage execution
            # records remain in SQLite for recovery after being dismissed.
            # The legacy interface returns raw state and cannot redact media confirmations.
            visible = and_(WorkJob.kind.not_in(MEDIA_TASKS),
                           func.coalesce(func.json_extract(WorkJob.checkpoint_json, "$._task_queue_dismissed"), 0) != 1)
            total = session.scalar(select(func.count(WorkJob.id)).where(visible)) or 0
            rows = list(session.scalars(
                select(WorkJob).where(visible).order_by(WorkJob.id.desc()).limit(page_size).offset(offset)
            ))
            items = [{
                "id": row.id,
                "kind": row.kind,
                "status": row.status,
                "progress_current": row.progress_current,
                "progress_total": row.progress_total,
                "state": json.loads(row.state_json or "{}"),
                "error": row.error_text,
                "created_at": row.created_at,
                "started_at": row.started_at,
                "finished_at": row.finished_at,
            } for row in rows]
            return {"items": items, "total": total, "page": page, "page_size": page_size}

    def list_tasks(
        self,
        *,
        page: int = 1,
        page_size: int = 50,
        status: str | None = None,
        job_type: str | None = None,
        keyword: str | None = None,
        include_organizer_results: bool = False,
    ) -> dict:
        return self.task_service.list_tasks(
            page=page, page_size=page_size, status=status, job_type=job_type,
            keyword=keyword, include_organizer_results=include_organizer_results,
        )

    def get_task_detail(self, task_id: int) -> dict:
        return self.task_service.get_task_detail(task_id)

    def pause_task(self, task_id: int) -> dict:
        return self.task_service.pause_task(task_id)

    def resume_task(self, task_id: int) -> dict:
        return self.task_service.resume_task(task_id)

    def cancel_task(self, task_id: int) -> dict:
        return self.task_service.cancel_task(task_id)

    def retry_task(self, task_id: int, user_id: int | None = None) -> dict:
        return self.task_service.retry_task(task_id, user_id=user_id)

    def delete_task(self, task_id: int, *, reclaim_reports: bool = True,
                    clear_media_cache: bool = False, clear_media_ignores: bool = False) -> dict:
        return self.task_service.delete_task(
            task_id, reclaim_reports=reclaim_reports,
            clear_media_cache=clear_media_cache, clear_media_ignores=clear_media_ignores,
        )

    def clear_task_history(self, statuses: list[str] | None = None, *, reclaim_reports: bool = True,
                           clear_media_cache: bool = False, clear_media_ignores: bool = False) -> dict:
        return self.task_service.clear_task_history(
            statuses, reclaim_reports=reclaim_reports,
            clear_media_cache=clear_media_cache, clear_media_ignores=clear_media_ignores,
        )

    def get_task_logs(
        self,
        task_id: int,
        *,
        page: int = 1,
        page_size: int = 50,
        level: str | None = None,
    ) -> dict:
        return self.task_service.get_task_logs(task_id, page=page, page_size=page_size, level=level)

    def get_worker_status(self) -> dict:
        return self.task_service.get_worker_status()

    def list_audit_events(self, *, page: int = 1, page_size: int = 20, limit: int | None = None, query: str | None = None, operation: str | None = None) -> dict:
        if limit is not None:
            page_size = limit
        page = max(1, int(page))
        page_size = max(1, min(int(page_size), 500))
        offset = (page - 1) * page_size
        with self.SessionLocal() as session:
            stmt = select(AuditEvent)
            count_stmt = select(func.count(AuditEvent.id))
            if operation:
                stmt = stmt.where(AuditEvent.operation == operation.strip())
                count_stmt = count_stmt.where(AuditEvent.operation == operation.strip())
            if query:
                pattern = f"%{query.strip()}%"
                stmt = stmt.where(AuditEvent.path.like(pattern) | AuditEvent.operation.like(pattern) | AuditEvent.result.like(pattern))
                count_stmt = count_stmt.where(AuditEvent.path.like(pattern) | AuditEvent.operation.like(pattern) | AuditEvent.result.like(pattern))

            total = session.scalar(count_stmt) or 0
            rows = list(session.scalars(stmt.order_by(AuditEvent.id.desc()).limit(page_size).offset(offset)))
            items = []
            for row in rows:
                try:
                    details = json.loads(row.details_json or "{}")
                except json.JSONDecodeError:
                    details = {"raw": row.details_json}
                items.append({
                    "id": row.id,
                    "timestamp": row.timestamp,
                    "operation": row.operation,
                    "path": row.path,
                    "result": row.result,
                    "details": details,
                })
            return {"items": items, "total": total, "page": page, "page_size": page_size}

    def get_data_lifecycle_policy(self) -> dict:
        with self.SessionLocal() as session:
            policy = session.get(DataLifecyclePolicy, 1)
            if policy is None:
                policy = DataLifecyclePolicy(id=1, audit_retention_days=0, updated_at=utcnow())
                session.add(policy)
                session.commit()
            return {
                "audit_retention_days": policy.audit_retention_days,
                "updated_at": policy.updated_at.isoformat() if policy.updated_at else None,
            }

    def update_data_lifecycle_policy(self, audit_retention_days: int) -> dict:
        if isinstance(audit_retention_days, bool) or not isinstance(audit_retention_days, int):
            raise ValueError("audit_retention_days must be an integer between 0 and 3650")
        if audit_retention_days < 0 or audit_retention_days > 3650:
            raise ValueError("audit_retention_days must be an integer between 0 and 3650")

        with self.SessionLocal() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            policy = session.get(DataLifecyclePolicy, 1)
            now = utcnow()
            if policy is None:
                policy = DataLifecyclePolicy(id=1, audit_retention_days=audit_retention_days, updated_at=now)
                session.add(policy)
            else:
                policy.audit_retention_days = audit_retention_days
                policy.updated_at = now
            session.commit()
            return {
                "audit_retention_days": policy.audit_retention_days,
                "updated_at": policy.updated_at.isoformat() if policy.updated_at else None,
            }

    def get_filter_policy(self) -> dict:
        with self.SessionLocal() as session:
            policy = session.get(FilterPolicy, 1)
            if policy is None:
                return {
                    "id": 1,
                    "exclude_dir_names": list(DEFAULT_EXCLUDE_DIR_NAMES),
                    "updated_at": utcnow().isoformat(),
                }
            try:
                excludes = json.loads(policy.exclude_dir_names_json or "[]")
            except Exception:
                excludes = list(DEFAULT_EXCLUDE_DIR_NAMES)
            return {
                "id": policy.id,
                "exclude_dir_names": excludes,
                "updated_at": policy.updated_at.isoformat() if policy.updated_at else None,
            }

    def update_filter_policy(self, exclude_dir_names: list[str]) -> dict:
        valid_rules = validate_exclude_rules(exclude_dir_names)
        with self.SessionLocal() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            policy = session.get(FilterPolicy, 1)
            now = utcnow()
            if policy is None:
                policy = FilterPolicy(
                    id=1,
                    exclude_dir_names_json=json.dumps(valid_rules),
                    updated_at=now,
                )
                session.add(policy)
            else:
                policy.exclude_dir_names_json = json.dumps(valid_rules)
                policy.updated_at = now
            session.commit()
            return {
                "id": policy.id,
                "exclude_dir_names": valid_rules,
                "updated_at": policy.updated_at.isoformat() if policy.updated_at else None,
            }

    def get_resource_policy(self) -> dict:
        with self.SessionLocal() as session:
            row = session.get(ResourcePolicy, 1)
            if row is None:
                raise RuntimeError("ResourcePolicy singleton missing")
            snapshot = ResourcePolicySnapshot(
                scan_threads=row.scan_threads,
                hash_threads=row.hash_threads,
                io_limit=row.io_limit,
                job_priority=row.job_priority,
                active_window_enabled=row.active_window_enabled,
                active_window_start=row.active_window_start,
                active_window_end=row.active_window_end,
                active_window_timezone=row.active_window_timezone,
                outside_window_mode=row.outside_window_mode,
                revision=row.revision,
            )
            validate_resource_policy_snapshot(snapshot)
            eff = evaluate_resource_policy(snapshot, now_utc=utcnow())
            data = {
                "id": row.id,
                "scan_threads": row.scan_threads,
                "hash_threads": row.hash_threads,
                "io_limit": row.io_limit,
                "job_priority": row.job_priority,
                "active_window_enabled": row.active_window_enabled,
                "active_window_start": row.active_window_start,
                "active_window_end": row.active_window_end,
                "active_window_timezone": row.active_window_timezone,
                "outside_window_mode": row.outside_window_mode,
                "revision": row.revision,
                "updated_at": row.updated_at.isoformat() if row.updated_at else None,
                "effective_now": {
                    "profile": eff.profile,
                    "inside_active_window": eff.inside_active_window,
                    "resource_jobs_admitted": eff.resource_jobs_admitted,
                    "effective_thread_cap": eff.effective_thread_cap,
                },
            }
            return data

    def update_resource_policy(self, payload: dict) -> dict:
        # Phase A: Outside DB write transaction
        temp_snapshot = ResourcePolicySnapshot(
            scan_threads=payload["scan_threads"],
            hash_threads=payload["hash_threads"],
            io_limit=payload["io_limit"],
            job_priority=payload["job_priority"],
            active_window_enabled=payload["active_window_enabled"],
            active_window_start=payload.get("active_window_start"),
            active_window_end=payload.get("active_window_end"),
            active_window_timezone=payload.get("active_window_timezone"),
            outside_window_mode=payload["outside_window_mode"],
            revision=1,
        )
        validate_resource_policy_snapshot(temp_snapshot)

        # Phase B: Short SQLite BEGIN IMMEDIATE write transaction (Zero ZoneInfo file I/O)
        with self.SessionLocal() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            row = session.get(ResourcePolicy, 1)
            if row is None:
                session.rollback()
                raise RuntimeError("ResourcePolicy singleton missing")
            row.scan_threads = temp_snapshot.scan_threads
            row.hash_threads = temp_snapshot.hash_threads
            row.io_limit = temp_snapshot.io_limit
            row.job_priority = temp_snapshot.job_priority
            row.active_window_enabled = temp_snapshot.active_window_enabled
            row.active_window_start = temp_snapshot.active_window_start
            row.active_window_end = temp_snapshot.active_window_end
            row.active_window_timezone = temp_snapshot.active_window_timezone
            row.outside_window_mode = temp_snapshot.outside_window_mode
            row.revision = row.revision + 1
            row.updated_at = utcnow()
            session.commit()

        return self.get_resource_policy()

    def preview_filter(
        self,
        *,
        roots: list[str],
        filter_node: FilterNode | None = None,
        page: int = 1,
        page_size: int = 50,
        sort_by: str = "size",
        sort_order: str = "desc",
    ) -> dict:
        if not roots or len(roots) > 16:
            raise ValueError("roots count must be between 1 and 16")
        if page < 1:
            raise ValueError("page must be >= 1")
        if page_size < 1 or page_size > 200:
            raise ValueError("page_size must be between 1 and 200")

        clean_roots = []
        for r in roots:
            safe_root = str(require_allowed_path(r, self.settings.allowed_roots))
            clean_roots.append(safe_root)

        with self.SessionLocal() as session:
            db_roots = session.scalars(
                select(IndexRoot).where(IndexRoot.root.in_(clean_roots))
            ).all()
            found_root_paths = {r.root for r in db_roots}
            for cr in clean_roots:
                if cr not in found_root_paths:
                    raise KeyError(f"Root is not indexed: {cr}")

            roots_meta = [
                {
                    "root": r.root,
                    "last_indexed_at": r.last_indexed_at.isoformat() if r.last_indexed_at else None,
                }
                for r in db_roots
            ]

            where_clauses = [
                IndexedPath.is_dir == False,
                IndexedPath.root_key.in_(clean_roots),
            ]

            if filter_node is not None:
                validated_ast = validate_filter_ast(filter_node)
                where_clauses.append(compile_filter_to_sql(validated_ast))

            policy = session.get(FilterPolicy, 1)
            excludes = []
            if policy and policy.exclude_dir_names_json:
                try:
                    excludes = json.loads(policy.exclude_dir_names_json)
                except Exception:
                    excludes = list(DEFAULT_EXCLUDE_DIR_NAMES)
            else:
                excludes = list(DEFAULT_EXCLUDE_DIR_NAMES)

            quarantine_root = getattr(self.settings, "quarantine_root", None)
            where_clauses.append(
                build_exclude_predicates(
                    excludes,
                    quarantine_root=str(quarantine_root) if quarantine_root else None,
                )
            )

            combined_where = and_(*where_clauses)

            count_stmt = select(func.count(IndexedPath.id)).where(combined_where)
            sum_stmt = select(func.coalesce(func.sum(IndexedPath.size), 0)).where(combined_where)

            matched_count = session.scalar(count_stmt) or 0
            matched_bytes = session.scalar(sum_stmt) or 0

            sort_field = sort_by.strip().lower()
            sort_dir = sort_order.strip().lower()

            col_map = {
                "size": IndexedPath.size,
                "mtime": IndexedPath.mtime_ns,
                "name": IndexedPath.basename,
                "path": IndexedPath.relative_path,
            }
            primary_col = col_map.get(sort_field, IndexedPath.size)
            if sort_dir == "asc":
                order_by_clause = [primary_col.asc(), IndexedPath.id.asc()]
            else:
                order_by_clause = [primary_col.desc(), IndexedPath.id.desc()]

            total_pages = (matched_count + page_size - 1) // page_size if matched_count > 0 else 1
            offset = (page - 1) * page_size

            items_stmt = (
                select(IndexedPath)
                .where(combined_where)
                .order_by(*order_by_clause)
                .limit(page_size)
                .offset(offset)
            )
            rows = session.scalars(items_stmt).all()

            items = [
                {
                    "path": row.absolute_path,
                    "relative_path": row.relative_path,
                    "name": row.basename,
                    "extension": normalize_extension(row.suffix),
                    "size": row.size,
                    "mtime_ns": row.mtime_ns,
                    "media_type": get_media_type(row.suffix),
                }
                for row in rows
            ]

            return {
                "preview_source": "index",
                "live_filesystem_verified": False,
                "matched_count": matched_count,
                "matched_bytes": matched_bytes,
                "page": page,
                "page_size": page_size,
                "total_pages": total_pages,
                "roots": roots_meta,
                "items": items,
            }

    def preview_audit_retention(self, *, now: datetime | None = None) -> dict:
        with self.SessionLocal() as session:
            policy = session.get(DataLifecyclePolicy, 1)
            retention_days = policy.audit_retention_days if policy else 0

            total_count = session.scalar(select(func.count(AuditEvent.id))) or 0
            oldest_ts = session.scalar(select(func.min(AuditEvent.timestamp)))
            newest_ts = session.scalar(select(func.max(AuditEvent.timestamp)))

            if retention_days <= 0:
                return {
                    "retention_days": 0,
                    "enabled": False,
                    "cutoff": None,
                    "total_count": total_count,
                    "delete_count": 0,
                    "keep_count": total_count,
                    "oldest_timestamp": oldest_ts.isoformat() if oldest_ts else None,
                    "newest_timestamp": newest_ts.isoformat() if newest_ts else None,
                }

            if now is None:
                now = utcnow()
            cutoff = now - timedelta(days=retention_days)

            delete_count = session.scalar(
                select(func.count(AuditEvent.id)).where(AuditEvent.timestamp < cutoff)
            ) or 0
            keep_count = max(0, total_count - delete_count)

            return {
                "retention_days": retention_days,
                "enabled": True,
                "cutoff": cutoff.isoformat(),
                "total_count": total_count,
                "delete_count": delete_count,
                "keep_count": keep_count,
                "oldest_timestamp": oldest_ts.isoformat() if oldest_ts else None,
                "newest_timestamp": newest_ts.isoformat() if newest_ts else None,
            }

    def apply_audit_retention(self, *, transaction_guard: Any | None = None, now: datetime | None = None) -> dict:
        with self.SessionLocal() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            policy = session.get(DataLifecyclePolicy, 1)
            retention_days = policy.audit_retention_days if policy else 0

            if retention_days <= 0:
                raise ValueError("Cannot apply retention cleanup when audit_retention_days is 0 (permanent retention)")

            if now is None:
                now = utcnow()
            cutoff = now - timedelta(days=retention_days)

            # Strictly delete timestamp < cutoff (equality is preserved)
            del_stmt = delete(AuditEvent).where(AuditEvent.timestamp < cutoff)
            del_res = session.execute(del_stmt)
            deleted_count = del_res.rowcount or 0

            # Single self-audit event
            self_audit = AuditEvent(
                timestamp=now,
                operation="audit.retention",
                path=None,
                result="success",
                details_json=json.dumps({
                    "retention_days": retention_days,
                    "cutoff": cutoff.isoformat(),
                    "deleted_count": deleted_count,
                }, ensure_ascii=False),
            )
            session.add(self_audit)
            session.flush()

            if transaction_guard is not None:
                transaction_guard(session)

            session.commit()

            # remaining_count including the newly inserted self-audit
            remaining_count = session.scalar(select(func.count(AuditEvent.id))) or 0

            return {
                "retention_days": retention_days,
                "cutoff": cutoff.isoformat(),
                "deleted_count": deleted_count,
                "remaining_count": remaining_count,
            }

    def clear_audit_history(self, *, confirmation: str) -> dict:
        if confirmation != "CLEAR":
            raise ValueError("Audit history clear requires confirmation token 'CLEAR'")

        with self.SessionLocal() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            total_count = session.scalar(select(func.count(AuditEvent.id))) or 0
            session.execute(delete(AuditEvent))
            now = utcnow()
            session.add(
                AuditEvent(
                    timestamp=now,
                    operation="audit.clear",
                    path=None,
                    result="success",
                    details_json=json.dumps(
                        {
                            "deleted_count": int(total_count),
                            "self_audit_preserved": True,
                        },
                        ensure_ascii=False,
                    ),
                )
            )
            session.flush()
            remaining_count = session.scalar(select(func.count(AuditEvent.id))) or 0
            session.commit()
            return {
                "deleted_count": int(total_count),
                "remaining_count": int(remaining_count),
            }

    def list_index_roots(self, *, page: int = 1, page_size: int = 20, limit: int | None = None) -> dict:
        if limit is not None:
            page_size = limit
        page = max(1, int(page))
        page_size = max(1, min(int(page_size), 500))
        offset = (page - 1) * page_size
        with self.SessionLocal() as session:
            total = session.scalar(select(func.count(IndexRoot.id))) or 0
            roots = session.scalars(
                select(IndexRoot)
                .order_by(IndexRoot.root)
                .limit(page_size)
                .offset(offset)
            ).all()

            if not roots:
                return {"items": [], "total": total, "page": page, "page_size": page_size}

            page_root_strings = [r.root for r in roots]

            # Query 2: Aggregate IndexedPath counts for only this page's roots
            stats_rows = session.execute(
                select(
                    IndexedPath.root_key,
                    func.sum(func.iif(IndexedPath.is_dir.is_(False), 1, 0)).label("files"),
                    func.sum(func.iif(IndexedPath.is_dir.is_(True), 1, 0)).label("folders"),
                )
                .where(IndexedPath.root_key.in_(page_root_strings))
                .group_by(IndexedPath.root_key)
            ).all()
            stats_map = {row.root_key: (int(row.files or 0), int(row.folders or 0)) for row in stats_rows}

            # Query 3: Find active index-root WorkJobs (non-terminal)
            terminal_states = {"completed", "failed", "cancelled"}
            active_jobs = session.scalars(
                select(WorkJob)
                .where(
                    WorkJob.kind == "index-root",
                    WorkJob.status.not_in(terminal_states),
                )
            ).all()

            active_job_map: dict[str, WorkJob] = {}
            for job in active_jobs:
                job_root = _index_job_root(job)
                if job_root and job_root not in active_job_map:
                    active_job_map[job_root] = job

            items = []
            for r in roots:
                files_count, folders_count = stats_map.get(r.root, (0, 0))
                active_job = active_job_map.get(r.root)
                has_active_job = active_job is not None
                active_job_id = active_job.id if active_job else None
                active_job_status = active_job.status if active_job else None
                can_remove = not has_active_job

                exists = False
                try:
                    safe_path = require_allowed_path(r.root, self.settings.allowed_roots)
                    if safe_path.is_dir():
                        path_state = "available"
                        exists = True
                    else:
                        path_state = "missing"
                        exists = False
                except ValueError:
                    path_state = "blocked"
                    exists = False
                except Exception:
                    path_state = "missing"
                    exists = False

                items.append({
                    "id": r.id,
                    "root": r.root,
                    "files": files_count,
                    "folders": folders_count,
                    "created_at": r.created_at,
                    "last_indexed_at": r.last_indexed_at,
                    "last_seen_at": r.last_indexed_at,
                    "exists": exists,
                    "path_state": path_state,
                    "has_active_job": has_active_job,
                    "active_job_id": active_job_id,
                    "active_job_status": active_job_status,
                    "can_remove": can_remove,
                })

            return {"items": items, "total": total, "page": page, "page_size": page_size}

    def reindex_root(
        self,
        root: str,
        *,
        batch_size: int = 1000,
        transaction_guard: Any | None = None,
        checkpoint_callback: Any | None = None,
    ) -> dict:
        safe_root = require_allowed_path(root, self.settings.allowed_roots)
        if not safe_root.is_dir():
            raise ValueError(f"Not a directory: {safe_root}")
        root_key = str(safe_root)
        generation = uuid4().hex
        files = folders = 0
        batch: list[dict] = []

        def flush():
            nonlocal batch
            if not batch:
                return
            with self.SessionLocal() as session:
                session.execute(text("BEGIN IMMEDIATE"))
                if transaction_guard is not None:
                    transaction_guard(session)
                stmt = sqlite_insert(IndexedPath).values(batch)
                excluded = stmt.excluded
                stmt = stmt.on_conflict_do_update(
                    index_elements=[IndexedPath.absolute_path],
                    set_={
                        "root_key": excluded.root_key,
                        "relative_path": excluded.relative_path,
                        "basename": excluded.basename,
                        "stem": excluded.stem,
                        "suffix": excluded.suffix,
                        "size": excluded.size,
                        "mtime_ns": excluded.mtime_ns,
                        "device": excluded.device,
                        "inode": excluded.inode,
                        "is_dir": excluded.is_dir,
                        "last_seen_at": excluded.last_seen_at,
                        "scan_generation": excluded.scan_generation,
                    },
                )
                session.execute(stmt)
                session.commit()
            batch = []
            if checkpoint_callback is not None:
                checkpoint_callback(files + folders, None)

        quarantine_ex = [self.settings.quarantine_root] if getattr(self.settings, "quarantine_root", None) else None
        for entry in iter_root(safe_root, self.settings.allowed_roots, root_key=root_key, excluded_roots=quarantine_ex):
            now = utcnow()
            if entry.is_dir:
                folders += 1
            else:
                files += 1
            batch.append({
                "root_key": root_key,
                "absolute_path": str(entry.absolute_path),
                "relative_path": entry.relative_path,
                "basename": entry.basename,
                "stem": entry.stem,
                "suffix": entry.suffix,
                "size": entry.size,
                "mtime_ns": entry.mtime_ns,
                "device": entry.device,
                "inode": entry.inode,
                "is_dir": entry.is_dir,
                "first_seen_at": now,
                "last_seen_at": now,
                "scan_generation": generation,
            })
            if len(batch) >= batch_size:
                flush()
        flush()

        with self.SessionLocal() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            if transaction_guard is not None:
                transaction_guard(session)
            session.execute(delete(IndexedPath).where(IndexedPath.root_key == root_key, IndexedPath.scan_generation != generation))
            now = utcnow()
            idx_root = session.scalar(select(IndexRoot).where(IndexRoot.root == root_key))
            if idx_root is None:
                idx_root = IndexRoot(root=root_key, created_at=now, last_indexed_at=now)
                session.add(idx_root)
            else:
                idx_root.last_indexed_at = now
            session.commit()

        return {"root": root_key, "generation": generation, "files": files, "folders": folders}

    def index_match_preview(
        self,
        root_keys: list[str],
        *,
        mode: str,
        normalize_pattern: str | None = None,
        normalize_replacement: str = "",
    ) -> list[dict]:
        normalized_roots = [str(require_allowed_path(root, self.settings.allowed_roots)) for root in root_keys]
        with self.SessionLocal() as session:
            if mode in {"relative-path", "basename", "stem"}:
                column = {
                    "relative-path": IndexedPath.relative_path,
                    "basename": IndexedPath.basename,
                    "stem": IndexedPath.stem,
                }[mode]
                duplicate_keys = list(session.scalars(
                    select(column)
                    .where(IndexedPath.root_key.in_(normalized_roots), IndexedPath.is_dir.is_(False))
                    .group_by(column)
                    .having(func.count(IndexedPath.id) >= 2)
                    .order_by(column)
                ))
                if not duplicate_keys:
                    rows = []
                else:
                    rows = list(session.scalars(
                        select(IndexedPath)
                        .where(IndexedPath.root_key.in_(normalized_roots), IndexedPath.is_dir.is_(False), column.in_(duplicate_keys))
                        .order_by(column, IndexedPath.root_key, IndexedPath.relative_path)
                    ))
            else:
                rows = list(session.scalars(
                    select(IndexedPath)
                    .where(IndexedPath.root_key.in_(normalized_roots), IndexedPath.is_dir.is_(False))
                    .order_by(IndexedPath.root_key, IndexedPath.relative_path)
                ))
        entries = [IndexedEntry(
            root_key=row.root_key,
            absolute_path=Path(row.absolute_path),
            relative_path=row.relative_path,
            basename=row.basename,
            stem=row.stem,
            suffix=row.suffix,
            size=row.size,
            mtime_ns=row.mtime_ns,
            device=row.device,
            inode=row.inode,
            is_dir=row.is_dir,
        ) for row in rows]
        groups = match_entries(
            entries,
            mode=mode,
            normalize_pattern=normalize_pattern,
            normalize_replacement=normalize_replacement,
        )
        return [
            {"key": key, "members": [
                {"root": e.root_key, "path": str(e.absolute_path), "relative_path": e.relative_path, "size": e.size, "mtime_ns": e.mtime_ns}
                for e in members
            ]}
            for key, members in groups.items()
        ]


    def enqueue_index(self, root: str) -> dict:
        with self.SessionLocal() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            queued = enqueue_index_work(
                session,
                self.settings,
                root=root,
                allow_create_index_root=True,
            )
            session.commit()
            idx_root = queued.index_root
            work = queued.work_job
            return {
                "index_root_id": idx_root.id if idx_root is not None else None,
                "work_job_id": work.id,
                "status": work.status,
                "root": queued.normalized_roots[0],
                "created": queued.index_root_created,
            }

    def delete_index_root(self, index_root_id: int) -> dict:
        with self.SessionLocal() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            idx_root = session.get(IndexRoot, index_root_id)
            if idx_root is None:
                raise KeyError(index_root_id)

            root_str = idx_root.root

            # Check active index-root WorkJobs for exact root
            terminal_states = {"completed", "failed", "cancelled"}
            active_jobs = session.scalars(
                select(WorkJob)
                .where(
                    WorkJob.kind == "index-root",
                    WorkJob.status.not_in(terminal_states),
                )
            ).all()

            for job in active_jobs:
                job_root = _index_job_root(job)
                if job_root == root_str:
                    raise ValueError(
                        f"Cannot remove index root '{root_str}' while index task #{job.id} is active ({job.status})"
                    )

            del_res = session.execute(
                delete(IndexedPath).where(IndexedPath.root_key == root_str)
            )
            deleted_paths = del_res.rowcount or 0

            session.delete(idx_root)
            session.commit()

            return {
                "deleted": True,
                "id": index_root_id,
                "root": root_str,
                "deleted_indexed_paths": deleted_paths,
            }

    def work_job_detail(self, work_job_id: int) -> dict:
        with self.SessionLocal() as session:
            work = session.get(WorkJob, work_job_id)
            if work is None or work.kind in MEDIA_TASKS:
                raise KeyError(work_job_id)
            return {
                "id": work.id,
                "kind": work.kind,
                "status": work.status,
                "progress_current": work.progress_current,
                "progress_total": work.progress_total,
                "state": json.loads(work.state_json or "{}"),
                "error": work.error_text,
                "created_at": work.created_at,
                "started_at": work.started_at,
                "finished_at": work.finished_at,
            }

    def enqueue_scan(
        self,
        *,
        name: str,
        roots: list[str],
        isolate: bool = False,
        min_size: str | None = None,
        name_patterns: list[str] | None = None,
        exclude_patterns: list[str] | None = None,
    ) -> dict:
        with self.SessionLocal() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            queued = enqueue_scan_work(
                session,
                self.settings,
                name=name,
                roots=roots,
                isolate=isolate,
                min_size=min_size,
                name_patterns=name_patterns,
                exclude_patterns=exclude_patterns,
            )
            session.commit()
            scan = queued.scan_job
            work = queued.work_job
            return {
                "scan_job_id": scan.id if scan is not None else None,
                "work_job_id": work.id,
                "status": "queued",
            }

    def scan_detail(self, scan_job_id: int) -> dict:
        with self.SessionLocal() as session:
            scan = session.get(ScanJob, scan_job_id)
            if scan is None:
                raise KeyError(scan_job_id)
            return {
                "id": scan.id,
                "name": scan.name,
                "mode": scan.mode,
                "roots": json.loads(scan.roots_json),
                "status": scan.status,
                "total_groups": scan.total_groups,
                "total_files_in_groups": scan.total_files_in_groups,
                "reclaimable_bytes": scan.reclaimable_bytes,
                "raw_report_path": scan.raw_report_path,
                "has_dependent_plan": self._check_scan_has_dependent_plan(session, scan.id),
                "error": scan.error_text,
                "created_at": scan.created_at,
                "started_at": scan.started_at,
                "finished_at": scan.finished_at,
            }

    def delete_scan(self, scan_job_id: int) -> dict:
        terminal_states = {"completed", "failed", "cancelled"}
        with self.SessionLocal() as session:
            scan = session.get(ScanJob, scan_job_id)
            if scan is None:
                raise KeyError(scan_job_id)

            if scan.status not in terminal_states:
                raise ValueError(f"Only terminal scans can be deleted (current status is '{scan.status}')")

            if self._check_scan_has_dependent_plan(session, scan_job_id):
                raise ValueError("该扫描已生成关联计划，请先处理相关计划后再删除扫描记录。")

            group_ids_subq = select(DuplicateGroup.id).where(DuplicateGroup.scan_job_id == scan_job_id)
            session.execute(delete(DuplicateFile).where(DuplicateFile.group_id.in_(group_ids_subq)))
            session.execute(delete(DuplicateGroup).where(DuplicateGroup.scan_job_id == scan_job_id))
            session.delete(scan)
            session.commit()
            return {"deleted": True, "id": scan_job_id}

    def create_dedupe_plan(
        self,
        scan_job_id: int,
        *,
        policy: str,
        path_priority_patterns: list[str] | None = None,
        relative_path_priority_patterns: list[str] | None = None,
    ) -> dict:
        with self.SessionLocal() as session:
            scan = session.get(ScanJob, scan_job_id)
            if scan is None:
                raise KeyError(scan_job_id)
            if scan.status != "completed":
                raise ValueError("Scan must be completed")
            db_groups = list(session.scalars(select(DuplicateGroup).where(DuplicateGroup.scan_job_id == scan_job_id).order_by(DuplicateGroup.id)))
            candidates: list[CandidateGroup] = []
            top_dirs: set[str] = set()
            root_ids: set[int] = set()
            for db_group in db_groups:
                files = list(session.scalars(select(DuplicateFile).where(DuplicateFile.group_id == db_group.id).order_by(DuplicateFile.absolute_path)))
                cfiles = []
                for file in files:
                    root_ids.add(file.root_id); top_dirs.add(file.top_level_dir)
                    cfiles.append(CandidateFile(
                        path=Path(file.absolute_path),
                        root_id=file.root_id,
                        top_level_dir=file.top_level_dir,
                        size=file.size,
                        mtime_ns=file.mtime_ns,
                        device=file.device,
                        inode=file.inode,
                        relative_path=file.relative_path,
                    ))
                candidates.append(CandidateGroup(db_group.content_hash, db_group.file_size, tuple(cfiles)))

        directory_counts = None
        if self.settings.protect_last_file:
            directory_counts = {}
            for directory in top_dirs:
                count = 0
                path = Path(directory)
                if path.is_dir():
                    for p in path.rglob("*"):
                        if p.is_file() and not p.is_symlink():
                            count += 1
                directory_counts[directory] = count
        generated = generate_plan(
            candidates,
            policy=policy,
            root_order=sorted(root_ids),
            directory_file_counts=directory_counts,
            protect_last_file=self.settings.protect_last_file,
            path_priority_patterns=path_priority_patterns,
            relative_path_priority_patterns=relative_path_priority_patterns,
        )
        raw_items = []
        for item in generated.items:
            raw_items.append({
                "operation": "quarantine",
                "source": str(item.delete.path),
                "keep": str(item.keep.path),
                "expected_size": item.file_size,
                "protected_dir": item.delete.top_level_dir if self.settings.protect_last_file else None,
            })
        plan = self.create_plan(name=f"scan-{scan_job_id}-{policy}", kind="dedupe", items=raw_items)
        with self.SessionLocal() as session:
            db_plan = session.get(BatchPlan, plan.id)
            db_plan.metadata_json = json.dumps({"scan_job_id": scan_job_id, "policy": policy, "delete_counts": generated.delete_counts}, ensure_ascii=False)
            db_plan.expected_reclaim_bytes = sum(item.file_size for item in generated.items)
            session.commit()
        return {"id": plan.id, "status": plan.status, "items": len(generated.items), "delete_counts": generated.delete_counts}

    def validate_plan(
        self,
        plan_id: int,
        *,
        progress_callback: Callable[[int, int], None] | None = None,
        verify_writer: Callable[[Session, BatchPlan], None] | None = None,
    ) -> dict:
        with self.SessionLocal() as session:
            plan = session.get(BatchPlan, plan_id)
            if plan is None:
                raise KeyError(plan_id)
            active_job = _get_active_execution_job(session, plan_id)
            if active_job is not None:
                raise StateConflictError(
                    f"Cannot validate plan #{plan_id}: active execution task #{active_job.id} (status: {active_job.status})"
                )
            if plan.status not in {"frozen", "partial", "ready", "stale"}:
                raise StateConflictError(f"Plan must be frozen before validation, current status={plan.status}")
            was_already_stale = (plan.status == "stale")
            plan_kind = plan.kind
            plan_metadata = json.loads(plan.metadata_json or "{}")
            if not isinstance(plan_metadata, dict):
                raise StateConflictError(f"Plan #{plan_id} metadata is not an object")
            rows = list(session.scalars(select(BatchPlanItem).where(BatchPlanItem.plan_id == plan_id).order_by(BatchPlanItem.sequence)))
            # Snapshot to detect an execution that started and finished while
            # we hashed without a lock (it can end as 'partial' or 'stale').
            initial_plan_status = plan.status
            initial_item_states = {row.id: row.state for row in rows}

        # Validate items outside DB write lock
        stale_items = []
        item_validations: dict[int, tuple[str, str, str | None]] = {}
        has_error = False
        planned_mkdir_targets: set[Path] = set()
        recursive_protection_snapshot_cache: dict[str, Any] = {}

        for item_number, row in enumerate(rows, 1):
            if progress_callback is not None:
                progress_callback(item_number, len(rows))
            if row.state == "completed":
                continue

            if plan_kind in {"quarantine-bulk-restore", "quarantine-bulk-purge"}:
                from app.quarantine.bulk_lifecycle import validate_bulk_plan_item
                bulk_validation = validate_bulk_plan_item(
                    self,
                    plan_kind=plan_kind,
                    item=row,
                    plan_metadata=plan_metadata,
                )
                if bulk_validation is not None:
                    bulk_state = str(bulk_validation["state"])
                    bulk_reason = str(bulk_validation["reason"])
                    if bulk_state == "stale":
                        stale_detail = StaleItemDetail(
                            item_id=row.id,
                            source_path=row.source_path,
                            reason=bulk_reason,
                            expected={
                                "device": row.expected_device,
                                "inode": row.expected_inode,
                                "size": row.expected_size,
                                "mtime_ns": row.expected_mtime_ns,
                                "hash": row.expected_hash,
                                "target_path": row.target_path,
                            },
                            actual=bulk_validation.get("actual"),
                        )
                        stale_items.append(stale_detail)
                        item_validations[row.id] = ("stale", bulk_reason, None)
                    else:
                        item_validations[row.id] = ("validated", bulk_reason, None)
                    continue

            if row.operation == "move":
                try:
                    structural_meta = json.loads(row.metadata_json or "{}")
                except Exception:
                    structural_meta = {}
                if (
                    isinstance(structural_meta, dict)
                    and structural_meta.get("utility_action") == "single_child_wrapper_collapse"
                    and structural_meta.get("organizer_structural") is True
                ):
                    candidate_id = structural_meta.get("candidate_id")
                    wrapper_path = structural_meta.get("wrapper_path")
                    child_path = structural_meta.get("child_path")
                    target_path = structural_meta.get("target_path")
                    binding_ok = all(
                        isinstance(value, str) and value.strip()
                        for value in (candidate_id, wrapper_path, child_path, target_path)
                    )
                    if binding_ok:
                        try:
                            binding_ok = matches_single_child_wrapper_candidate_id(
                                candidate_id=candidate_id,
                                wrapper_path=wrapper_path,
                                wrapper_device=int(structural_meta.get("wrapper_device") or 0),
                                wrapper_inode=int(structural_meta.get("wrapper_inode") or 0),
                                child_path=child_path,
                                child_device=int(structural_meta.get("child_device") or 0),
                                child_inode=int(structural_meta.get("child_inode") or 0),
                                child_object_type=structural_meta.get("child_object_type"),
                                target_path=target_path,
                                capability_reason=structural_meta.get("capability_reason"),
                            )
                        except (TypeError, ValueError):
                            binding_ok = False
                    if not binding_ok:
                        detail = StaleItemDetail(
                            item_id=row.id,
                            source_path=row.source_path,
                            reason="candidate_digest_mismatch",
                            expected={"candidate_id": candidate_id},
                            actual=None,
                        )
                        stale_items.append(detail)
                        item_validations[row.id] = ("stale", detail.reason, None)
                        continue

                    from app.execution.utility_wrapper_pair import open_utility_wrapper_live_guard

                    try:
                        with open_utility_wrapper_live_guard(
                            wrapper_path=wrapper_path,
                            child_path=child_path,
                            allowed_roots=self.settings.allowed_roots,
                            quarantine_root=self.settings.quarantine_root,
                        ):
                            pass
                    except Exception:
                        detail = StaleItemDetail(
                            item_id=row.id,
                            source_path=row.source_path,
                            reason="wrapper_shape_changed",
                            expected={
                                "wrapper_path": wrapper_path,
                                "child_path": child_path,
                                "candidate_id": candidate_id,
                            },
                            actual=None,
                        )
                        stale_items.append(detail)
                        item_validations[row.id] = ("stale", detail.reason, None)
                        continue

            if row.operation == "restore":
                meta = json.loads(row.metadata_json or "{}")
                qid = meta.get("quarantine_entry_id") or meta.get("undo", {}).get("quarantine_entry_id")
                with self.SessionLocal() as s_read:
                    q_entry = s_read.get(QuarantineEntry, int(qid)) if qid else None
                if not q_entry or q_entry.state != "active":
                    has_error = True
                    item_validations[row.id] = ("skipped", f"Quarantine entry #{qid} is invalid or not active", None)
                else:
                    is_tx = (q_entry.tx_phase not in (None, "legacy")) or (q_entry.authoritative_anchor_path is not None)
                    if is_tx:
                        if not q_entry.authoritative_anchor_path or not Path(q_entry.authoritative_anchor_path).exists():
                            has_error = True
                            item_validations[row.id] = ("skipped", f"Authoritative anchor does not exist: {q_entry.authoritative_anchor_path}", None)
                        else:
                            item_validations[row.id] = ("validated", "quarantine restore validated", None)
                    elif not Path(row.source_path).exists():
                        has_error = True
                        item_validations[row.id] = ("skipped", f"Quarantine file does not exist: {row.source_path}", None)
                    else:
                        item_validations[row.id] = ("validated", "quarantine restore validated", None)
                continue

            if row.operation == "rmdir_empty":
                if self.settings.quarantine_root and is_reserved_quarantine_path(Path(row.source_path), self.settings.quarantine_root):
                    stale_items.append(StaleItemDetail(
                        item_id=row.id,
                        source_path=row.source_path,
                        reason="quarantine_path_blocked",
                        expected={"device": row.expected_device, "inode": row.expected_inode},
                        actual=None,
                    ))
                    item_validations[row.id] = ("stale", "quarantine_path_blocked", None)
                    continue

                is_fresh, stale_detail = verify_item_freshness(
                    item_id=row.id,
                    source_path=row.source_path,
                    operation=row.operation,
                    expected_device=row.expected_device,
                    expected_inode=row.expected_inode,
                    expected_size=row.expected_size,
                    expected_mtime_ns=row.expected_mtime_ns,
                    expected_hash=row.expected_hash,
                    metadata_json=row.metadata_json,
                    allowed_roots=self.settings.allowed_roots,
                    quarantine_root=None,
                    check_hash=False,
                )
                if not is_fresh and stale_detail:
                    stale_items.append(stale_detail)
                    item_validations[row.id] = ("stale", stale_detail.reason, None)
                    continue

                item_validations[row.id] = ("validated", "empty directory deletion validated", None)
                continue

            if row.operation == "restore_empty_dir":
                if not self.settings.quarantine_root or not is_reserved_quarantine_path(Path(row.source_path), self.settings.quarantine_root):
                    stale_items.append(StaleItemDetail(
                        item_id=row.id,
                        source_path=row.source_path,
                        reason="source_not_in_quarantine",
                        expected={"device": row.expected_device, "inode": row.expected_inode},
                        actual=None,
                    ))
                    item_validations[row.id] = ("stale", "source_not_in_quarantine", None)
                    continue

                is_fresh, stale_detail = verify_item_freshness(
                    item_id=row.id,
                    source_path=row.source_path,
                    operation=row.operation,
                    expected_device=row.expected_device,
                    expected_inode=row.expected_inode,
                    expected_size=row.expected_size,
                    expected_mtime_ns=row.expected_mtime_ns,
                    expected_hash=row.expected_hash,
                    metadata_json=row.metadata_json,
                    allowed_roots=[self.settings.quarantine_root],
                    quarantine_root=self.settings.quarantine_root,
                    check_hash=False,
                )
                if not is_fresh and stale_detail:
                    stale_items.append(stale_detail)
                    item_validations[row.id] = ("stale", stale_detail.reason, None)
                    continue

                target = Path(row.target_path or "")
                if not row.target_path:
                    has_error = True
                    item_validations[row.id] = ("skipped", "Missing target path for restore_empty_dir", None)
                    continue

                if self.settings.quarantine_root and is_reserved_quarantine_path(target, self.settings.quarantine_root):
                    has_error = True
                    item_validations[row.id] = ("skipped", "Target path is inside reserved quarantine storage", None)
                    continue

                if target in planned_mkdir_targets or target.is_symlink() or os.path.lexists(target):
                    has_error = True
                    item_validations[row.id] = ("skipped", "Target path already exists", None)
                    continue

                parent = target.parent
                if parent not in planned_mkdir_targets:
                    if parent.is_symlink() or not parent.exists() or not parent.is_dir():
                        has_error = True
                        item_validations[row.id] = ("skipped", "Target parent directory is missing or not a directory", None)
                        continue

                try:
                    require_allowed_path(target, self.settings.allowed_roots)
                    if parent not in planned_mkdir_targets:
                        require_allowed_path(parent, self.settings.allowed_roots)
                except UnsafePathError:
                    has_error = True
                    item_validations[row.id] = ("skipped", "Target path is outside allowed roots", None)
                    continue

                planned_mkdir_targets.add(target)
                item_validations[row.id] = ("validated", "restore_empty_dir destination validated", None)
                continue

            if row.operation == "mkdir_empty":
                is_fresh, stale_detail = verify_item_freshness(
                    item_id=row.id,
                    source_path=row.source_path,
                    operation=row.operation,
                    expected_device=row.expected_device,
                    expected_inode=row.expected_inode,
                    expected_size=row.expected_size,
                    expected_mtime_ns=row.expected_mtime_ns,
                    expected_hash=row.expected_hash,
                    metadata_json=row.metadata_json,
                    allowed_roots=self.settings.allowed_roots,
                    quarantine_root=None,
                    check_hash=False,
                )
                if not is_fresh and stale_detail:
                    stale_items.append(stale_detail)
                    item_validations[row.id] = ("stale", stale_detail.reason, None)
                    continue

                # Destination validation
                anchor = Path(row.source_path)
                target = Path(row.target_path or "")
                try:
                    rel = target.relative_to(anchor)
                    if str(rel) in ("", "."):
                        has_error = True
                        item_validations[row.id] = ("skipped", "Target must be strict descendant of anchor", None)
                        continue
                except Exception:
                    has_error = True
                    item_validations[row.id] = ("skipped", "Target is not descendant of anchor", None)
                    continue

                if target in planned_mkdir_targets or target.is_symlink() or os.path.lexists(target):
                    has_error = True
                    item_validations[row.id] = ("skipped", "Target path already exists", None)
                    continue

                parent = target.parent
                if parent not in planned_mkdir_targets:
                    if parent.is_symlink() or not parent.exists() or not parent.is_dir():
                        has_error = True
                        item_validations[row.id] = ("skipped", "Target parent directory is missing or not a directory", None)
                        continue

                if self.settings.quarantine_root:
                    q_root = Path(self.settings.quarantine_root)
                    if (
                        is_reserved_quarantine_path(anchor, q_root)
                        or is_reserved_quarantine_path(target, q_root)
                        or is_reserved_quarantine_path(parent, q_root)
                    ):
                        has_error = True
                        item_validations[row.id] = ("skipped", "Path is inside reserved quarantine storage", None)
                        continue

                try:
                    require_allowed_path(anchor, self.settings.allowed_roots)
                    require_allowed_path(target, self.settings.allowed_roots)
                    require_allowed_path(parent, self.settings.allowed_roots)
                except UnsafePathError:
                    has_error = True
                    item_validations[row.id] = ("skipped", "Path is outside allowed roots", None)
                    continue

                planned_mkdir_targets.add(target)
                item_validations[row.id] = ("validated", "mkdir_empty destination validated", None)
                continue

            if plan_kind == "media-corrupt-delete":
                if row.operation != "media_corrupt_unlink_delete":
                    media_reason = "MEDIA_CORRUPT_DELETE_AUTHORITY_CHANGED: unexpected operation"
                    stale_items.append(StaleItemDetail(
                        item_id=row.id,
                        source_path=row.source_path,
                        reason=media_reason,
                        expected={
                            "device": row.expected_device,
                            "inode": row.expected_inode,
                            "size": row.expected_size,
                            "mtime_ns": row.expected_mtime_ns,
                            "hash": row.expected_hash,
                        },
                        actual=None,
                    ))
                    item_validations[row.id] = ("stale", media_reason, None)
                    continue
                try:
                    from app.media.corrupt_delete import (
                        assert_corrupt_delete_frozen_evidence_current,
                    )
                    assert_corrupt_delete_frozen_evidence_current(
                        self.SessionLocal,
                        self.settings,
                        plan_id=plan_id,
                        item_id=int(row.id),
                    )
                except Exception as exc:
                    media_reason = str(exc)
                    stale_items.append(StaleItemDetail(
                        item_id=row.id,
                        source_path=row.source_path,
                        reason=media_reason,
                        expected={
                            "device": row.expected_device,
                            "inode": row.expected_inode,
                            "size": row.expected_size,
                            "mtime_ns": row.expected_mtime_ns,
                            "hash": row.expected_hash,
                        },
                        actual=None,
                    ))
                    item_validations[row.id] = ("stale", media_reason, None)
                    continue

            is_fresh, stale_detail = verify_item_freshness(
                item_id=row.id,
                source_path=row.source_path,
                operation=row.operation,
                expected_device=row.expected_device,
                expected_inode=row.expected_inode,
                expected_size=row.expected_size,
                expected_mtime_ns=row.expected_mtime_ns,
                expected_hash=row.expected_hash,
                metadata_json=row.metadata_json,
                allowed_roots=self.settings.allowed_roots,
                quarantine_root=self.settings.quarantine_root,
                check_hash=True,
                allow_deferred_chained_missing=True,
            )
            if not is_fresh and stale_detail:
                stale_items.append(stale_detail)
                item_validations[row.id] = ("stale", stale_detail.reason, None)
                continue

            row_meta_for_recursive = json.loads(row.metadata_json or "{}")
            has_recursive_authority = (
                isinstance(row_meta_for_recursive, dict)
                and (
                    "recursive_protection" in row_meta_for_recursive
                    or "frozen_recursive_protection" in row_meta_for_recursive
                )
            )
            if (
                row.operation == "quarantine"
                and (
                    plan_metadata.get("selection_mode") == "recursive_directory_balanced_by_bytes"
                    or has_recursive_authority
                )
            ):
                from app.planning.recursive_protection_authority import (
                    evaluate_live_recursive_protection,
                )

                recursive_evaluation = evaluate_live_recursive_protection(
                    row.metadata_json or "{}",
                    expected_source_path=row.source_path,
                    allowed_roots=self.settings.allowed_roots,
                    quarantine_root=self.settings.quarantine_root,
                    snapshot_cache=recursive_protection_snapshot_cache,
                )
                if not recursive_evaluation.safe:
                    recursive_reason = (
                        recursive_evaluation.reason
                        or "RECURSIVE_PROTECTION_UNSTABLE"
                    )
                    recursive_stale = StaleItemDetail(
                        item_id=row.id,
                        source_path=row.source_path,
                        reason=recursive_reason,
                        expected={
                            "device": row.expected_device,
                            "inode": row.expected_inode,
                            "size": row.expected_size,
                            "mtime_ns": row.expected_mtime_ns,
                            "hash": row.expected_hash,
                        },
                        actual=None,
                    )
                    stale_items.append(recursive_stale)
                    item_validations[row.id] = ("stale", recursive_reason, None)
                    continue

            if row.keep_path:
                result = verify_duplicate_pair(
                    row.keep_path,
                    row.source_path,
                    allowed_roots=self.settings.allowed_roots,
                    expected_size=row.expected_size,
                    expected_hash=row.expected_hash,
                )
                if result.ok and row.operation in {"hardlink_optimize", "reflink_optimize"}:
                    if not self.settings.allow_mutation:
                        has_error = True
                        item_validations[row.id] = (
                            "skipped",
                            "STORAGE_OPTIMIZATION_MUTATION_DISABLED",
                            None,
                        )
                        continue

                    try:
                        optimization_meta = json.loads(row.metadata_json or "{}")
                        frozen_opt = optimization_meta.get("storage_optimization")
                        if not isinstance(frozen_opt, dict):
                            raise StorageMetadataError(
                                "frozen storage optimization metadata missing"
                            )
                        transaction_id = frozen_opt.get("transaction_id")
                        if not isinstance(transaction_id, str) or not transaction_id.strip():
                            raise StorageMetadataError("transaction id missing")
                        frozen_source_metadata = FrozenFileMetadata.from_json_dict(
                            frozen_opt["frozen_source_metadata"]
                        )
                        frozen_keep_metadata = FrozenFileMetadata.from_json_dict(
                            frozen_opt["frozen_keep_metadata"]
                        )
                        live_source_metadata = capture_file_metadata(row.source_path)
                        live_keep_metadata = capture_file_metadata(row.keep_path)
                    except (KeyError, TypeError, StorageMetadataError) as exc:
                        has_error = True
                        item_validations[row.id] = (
                            "skipped",
                            f"STORAGE_OPTIMIZATION_METADATA_UNAVAILABLE:{exc}",
                            None,
                        )
                        continue

                    def _stable_metadata_tuple(metadata: FrozenFileMetadata):
                        return (
                            metadata.mode,
                            metadata.uid,
                            metadata.gid,
                            metadata.size,
                            metadata.link_count,
                            metadata.mtime_ns,
                            metadata.xattrs,
                        )

                    if (
                        _stable_metadata_tuple(live_source_metadata)
                        != _stable_metadata_tuple(frozen_source_metadata)
                        or _stable_metadata_tuple(live_keep_metadata)
                        != _stable_metadata_tuple(frozen_keep_metadata)
                    ):
                        metadata_stale = StaleItemDetail(
                            item_id=row.id,
                            source_path=row.source_path,
                            reason="STORAGE_OPTIMIZATION_METADATA_CHANGED",
                            expected={
                                "source_metadata": frozen_source_metadata.to_json_dict(),
                                "keep_metadata": frozen_keep_metadata.to_json_dict(),
                            },
                            actual={
                                "source_metadata": live_source_metadata.to_json_dict(),
                                "keep_metadata": live_keep_metadata.to_json_dict(),
                            },
                        )
                        stale_items.append(metadata_stale)
                        item_validations[row.id] = (
                            "stale",
                            metadata_stale.reason,
                            None,
                        )
                        continue

                    if row.operation == "hardlink_optimize":
                        try:
                            compatible, metadata_reason, _, _ = hardlink_metadata_compatibility(
                                row.keep_path,
                                row.source_path,
                            )
                        except StorageMetadataError as exc:
                            compatible = False
                            metadata_reason = f"HARDLINK_METADATA_UNAVAILABLE:{exc}"
                        if not compatible:
                            has_error = True
                            item_validations[row.id] = (
                                "skipped",
                                metadata_reason,
                                None,
                            )
                            continue
                        capability = probe_hardlink_between(
                            Path(row.keep_path).parent,
                            Path(row.source_path).parent,
                            self.settings.allowed_roots,
                        )
                    else:
                        if not ownership_can_be_preserved(live_source_metadata):
                            has_error = True
                            item_validations[row.id] = (
                                "skipped",
                                "REFLINK_OWNERSHIP_UNPRESERVABLE",
                                None,
                            )
                            continue
                        capability = probe_reflink_between(
                            Path(row.keep_path).parent,
                            Path(row.source_path).parent,
                            self.settings.allowed_roots,
                        )

                    if capability.capability is not StorageOptimizationCapability.SUPPORTED:
                        has_error = True
                        item_validations[row.id] = (
                            "skipped",
                            f"STORAGE_OPTIMIZATION_CAPABILITY_{capability.capability.value.upper()}:{capability.reason}",
                            None,
                        )
                        continue

                    # H3 publication/capture uses atomic local hard-link
                    # no-clobber anchors in the SOURCE parent even for Reflink.
                    local_publish_capability = probe_hardlink_capability(
                        Path(row.source_path).parent,
                        self.settings.allowed_roots,
                    )
                    if (
                        local_publish_capability.capability
                        is not StorageOptimizationCapability.SUPPORTED
                    ):
                        has_error = True
                        item_validations[row.id] = (
                            "skipped",
                            "STORAGE_OPTIMIZATION_LOCAL_PUBLISH_"
                            f"{local_publish_capability.capability.value.upper()}:"
                            f"{local_publish_capability.reason}",
                            None,
                        )
                        continue

                    item_validations[row.id] = (
                        "validated",
                        f"SHA256 verified; {row.operation} capability verified",
                        result.sha256,
                    )
                elif result.ok:
                    item_validations[row.id] = ("validated", "SHA256 verified", result.sha256)
                else:
                    has_error = True
                    item_validations[row.id] = ("skipped", result.reason, None)
            else:
                row_meta = json.loads(row.metadata_json or "{}")
                val_msg = "chained item validated" if row_meta.get("chained_target") else "snapshot verified"
                item_validations[row.id] = ("validated", val_msg, None)

        with self.SessionLocal() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            plan = session.get(BatchPlan, plan_id)
            if plan is None:
                raise KeyError(plan_id)
            if verify_writer is not None:
                verify_writer(session, plan)
            # Hashing above ran without any lock and can take minutes. Re-check
            # under the write lock that nobody started executing (or deleted,
            # or otherwise moved) the plan meanwhile; writing validation
            # results now would push an executing plan back to "ready".
            active_job = _get_active_execution_job(session, plan_id)
            if active_job is not None:
                session.rollback()
                raise StateConflictError(
                    f"Plan #{plan_id} started executing (task #{active_job.id}) while it was being "
                    "validated; validation result discarded"
                )
            if plan.status not in {"frozen", "partial", "ready", "stale"}:
                session.rollback()
                raise StateConflictError(
                    f"Plan #{plan_id} changed to status={plan.status} during validation; result discarded"
                )
            rows = list(session.scalars(select(BatchPlanItem).where(BatchPlanItem.plan_id == plan_id).order_by(BatchPlanItem.sequence)))
            current_item_states = {row.id: row.state for row in rows}
            if plan.status != initial_plan_status or current_item_states != initial_item_states:
                session.rollback()
                raise StateConflictError(
                    f"Plan #{plan_id} changed while it was being validated; validation result discarded"
                )
            for row in rows:
                if row.id in item_validations:
                    new_state, new_reason, new_hash = item_validations[row.id]
                    row.state = new_state
                    row.reason = new_reason
                    session.add(AuditEvent(
                        operation="validate",
                        path=row.source_path,
                        result=row.state,
                        details_json=json.dumps({"plan_id": plan_id, "item_id": row.id, "reason": row.reason}, ensure_ascii=False),
                    ))

            if was_already_stale or len(stale_items) > 0:
                plan.status = "stale"
            elif has_error:
                plan.status = "partial"
            else:
                plan.status = "ready"
            session.commit()
        return self.plan_detail(plan_id)

    def path_match_preview(self, roots: list[str], *, mode: str, normalize_pattern: str | None = None, normalize_replacement: str = ""):
        quarantine_ex = [self.settings.quarantine_root] if getattr(self.settings, "quarantine_root", None) else None

        def candidates():
            seen_files = 0
            for index, root in enumerate(roots):
                for entry in iter_root(
                    root,
                    self.settings.allowed_roots,
                    root_key=f"root-{index}",
                    excluded_roots=quarantine_ex,
                ):
                    if entry.is_dir:
                        continue
                    seen_files += 1
                    if seen_files > MAX_SYNC_PREVIEW_FILE_CANDIDATES:
                        raise ValueError(
                            "Preview candidate limit exceeded "
                            f"({MAX_SYNC_PREVIEW_FILE_CANDIDATES}); "
                            "narrow the selected roots or filters"
                        )
                    yield entry

        groups = match_entries(
            candidates(),
            mode=mode,
            normalize_pattern=normalize_pattern,
            normalize_replacement=normalize_replacement,
        )
        return [
            {
                "key": key,
                "members": [
                    {
                        "root": entry.root_key,
                        "path": str(entry.absolute_path),
                        "relative_path": entry.relative_path,
                        "size": entry.size,
                        "mtime_ns": entry.mtime_ns,
                    }
                    for entry in members
                ],
            }
            for key, members in groups.items()
        ]


    def rename_preview(self, paths: list[str], rule: RenameRule, *, selected_files_only: bool = False) -> list[dict]:
        sources: list[Path] = []
        seen_sources: set[Path] = set()
        selected_revisions: dict[Path, str] = {}

        def add_candidate(candidate: Path) -> None:
            if candidate in seen_sources or not _matches_source_extension(candidate, rule):
                return
            if len(sources) >= MAX_SYNC_PREVIEW_FILE_CANDIDATES:
                raise ValueError(
                    "Preview candidate limit exceeded "
                    f"({MAX_SYNC_PREVIEW_FILE_CANDIDATES}); "
                    "narrow the selected roots or filters"
                )
            seen_sources.add(candidate)
            sources.append(candidate)

        for path in paths:
            if selected_files_only:
                source = Path(path)
                revision = read_selected_file_revision(source, self.settings.allowed_roots, self.settings.quarantine_root)
                add_candidate(source)
                if source in seen_sources:
                    selected_revisions[source] = revision
                continue
            requested_source = require_allowed_path(path, self.settings.allowed_roots)
            if requested_source.is_dir() and not requested_source.is_symlink():
                for current, dirnames, filenames in os.walk(requested_source, followlinks=False):
                    current_path = Path(current)
                    dirnames[:] = sorted(
                        name for name in dirnames
                        if not (current_path / name).is_symlink()
                    )
                    for name in sorted(filenames):
                        candidate = current_path / name
                        if candidate.is_symlink() or not candidate.is_file():
                            continue
                        safe_candidate = require_allowed_path(candidate, self.settings.allowed_roots)
                        add_candidate(safe_candidate)
                continue

            add_candidate(requested_source)
        sources.sort(key=str)
        source_set = set(sources)
        results = []
        targets: set[Path] = set()

        for index, source in enumerate(sources):
            if not source.exists():
                results.append({
                    "source": str(source),
                    "target": str(source),
                    "conflict": True,
                    "conflict_reason": "源文件不存在",
                })
                continue
            if source.is_symlink():
                results.append({
                    "source": str(source),
                    "target": str(source),
                    "conflict": True,
                    "conflict_reason": "符号链接不允许重命名",
                })
                continue
            try:
                new_file_name = _new_name(source, rule, index)
                target = source.with_name(new_file_name)
                require_allowed_path(target, self.settings.allowed_roots)

                conflict = False
                conflict_reason = None
                if target in targets:
                    conflict = True
                    conflict_reason = "多个源文件映射到同一个目标路径"
                elif target.exists() and target not in source_set and target != source:
                    conflict = True
                    conflict_reason = "目标文件已存在"
                targets.add(target)

                results.append({
                    "source": str(source),
                    "target": str(target),
                    "conflict": conflict,
                    "conflict_reason": conflict_reason,
                    **({"selected_file_revision": selected_revisions[source]} if selected_files_only else {}),
                })
            except Exception as e:
                results.append({
                    "source": str(source),
                    "target": str(source),
                    "conflict": True,
                    "conflict_reason": str(e),
                })
        return results

    def create_plan(self, *, name: str, kind: str, items: list[dict], metadata: dict | None = None) -> BatchPlan:
        with self.SessionLocal() as session:
            assignment = (metadata or {}).get("luolcy_assignment")
            if isinstance(assignment, dict) and (preview_id := assignment.get("preview_job_id")) is not None:
                from app.batch.organizer_report_cleanup import preview_unavailable

                session.execute(text("BEGIN IMMEDIATE"))
                preview = session.get(WorkJob, preview_id)
                if preview is not None and preview_unavailable(preview):
                    raise ValueError("预览已安排报告回收，请重新扫描")
            plan = BatchPlan(
                name=name,
                kind=kind,
                status="draft",
                expected_changes=len(items),
                metadata_json=json.dumps(metadata or {}, ensure_ascii=False),
            )
            session.add(plan)
            session.flush()

            # Track planned target paths from renames/moves within this plan
            planned_targets: set[str] = {
                str(validate_mutation_destination(
                    raw["target"], self.settings.allowed_roots,
                    quarantine_root=self.settings.quarantine_root,
                    **({"existing_media_source": raw.get("source")}
                       if kind == "media-sort" and raw.get("operation") == "move" else {}),
                ))
                for raw in items
                if raw.get("operation") in {"rename", "move"} and raw.get("target")
            }

            for sequence, raw in enumerate(items, 1):
                operation = raw.get("operation")
                if operation == "unlink":
                    raise ValueError("Operation 'unlink' is deprecated and cannot be used in new plans. Use 'quarantine' instead.")
                if operation == "restore":
                    raise ValueError("Operation 'restore' is reserved for system undo plans")
                if operation == "media_corrupt_unlink_delete":
                    raise ValueError(
                        "Operation 'media_corrupt_unlink_delete' is reserved for the Gate6-D media evidence API"
                    )

                source = require_unreserved_path(
                    require_allowed_path(raw["source"], self.settings.allowed_roots),
                    self.settings.quarantine_root,
                )
                is_valid_source = (
                    source.exists()
                    or str(source) in planned_targets
                    or any(source.is_relative_to(Path(t)) for t in planned_targets)
                )
                if not is_valid_source:
                    raise ValueError(f"Source does not exist: {source}")
                target = raw.get("target")
                keep = raw.get("keep")
                protected_dir = raw.get("protected_dir")
                if target and operation in {"rename", "move"}:
                    target_path = str(validate_mutation_destination(
                        target, self.settings.allowed_roots,
                        quarantine_root=self.settings.quarantine_root,
                        **({"existing_media_source": source}
                           if kind == "media-sort" and operation == "move" else {}),
                    ))
                elif target:
                    target_path = str(require_unreserved_path(require_allowed_path(target, self.settings.allowed_roots), self.settings.quarantine_root))
                else:
                    target_path = None
                keep_path = (
                    str(require_unreserved_path(require_allowed_path(keep, self.settings.allowed_roots), self.settings.quarantine_root))
                    if keep
                    else None
                )
                item_metadata = (
                    {"protected_dir": str(require_unreserved_path(require_allowed_path(protected_dir, self.settings.allowed_roots), self.settings.quarantine_root))}
                    if protected_dir
                    else {}
                )
                if revision := raw.get("selected_file_revision"):
                    if (kind != "rename" or operation != "rename" or not target_path
                            or Path(target_path).parent != source.parent
                            or revision != read_selected_file_revision(
                                Path(raw["source"]), self.settings.allowed_roots, self.settings.quarantine_root)):
                        raise ValueError(f"所选文件已变化，请重新预览：{source}")
                    item_metadata["selected_file_revision"] = revision
                session.add(BatchPlanItem(
                    plan_id=plan.id,
                    sequence=raw.get("sequence", sequence),
                    operation=raw["operation"],
                    source_path=str(source),
                    target_path=target_path,
                    keep_path=keep_path,
                    expected_size=int(raw.get("expected_size", 0) or 0),
                    expected_hash=raw.get("expected_hash"),
                    expected_mtime_ns=int(raw.get("expected_mtime_ns", 0) or 0),
                    expected_device=int(raw.get("expected_device", 0) or 0),
                    expected_inode=int(raw.get("expected_inode", 0) or 0),
                    state="planned",
                    metadata_json=json.dumps(item_metadata, ensure_ascii=False),
                ))
            session.commit()
            session.refresh(plan)
            return plan

    def freeze_plan(
        self,
        plan_id: int,
        *,
        progress_callback: Callable[[int, int], None] | None = None,
        verify_writer: Callable[[Session, BatchPlan], None] | None = None,
    ) -> BatchPlan:
        with self.SessionLocal() as session:
            plan = session.get(BatchPlan, plan_id)
            if plan is None:
                raise KeyError(plan_id)
            if plan.status != "draft":
                raise ValueError(f"Only draft plans can be frozen, current status={plan.status}")
            plan_kind = plan.kind
            plan_metadata = json.loads(plan.metadata_json or "{}")
            if not isinstance(plan_metadata, dict):
                raise StateConflictError(f"Plan #{plan_id} metadata is not an object")

            items_data = [
                {
                    "id": it.id,
                    "operation": it.operation,
                    "source_path": it.source_path,
                    "target_path": it.target_path,
                    "keep_path": it.keep_path,
                    "expected_device": it.expected_device,
                    "expected_inode": it.expected_inode,
                    "expected_size": it.expected_size,
                    "expected_mtime_ns": it.expected_mtime_ns,
                    "expected_hash": it.expected_hash,
                    "metadata_json": it.metadata_json,
                }
                for it in session.scalars(select(BatchPlanItem).where(BatchPlanItem.plan_id == plan_id).order_by(BatchPlanItem.sequence))
            ]

        planned_producers: list[dict[str, Any]] = []
        item_updates: dict[int, dict[str, Any]] = {}
        recursive_protection_snapshot_cache: dict[str, Any] = {}
        for item_number, it in enumerate(items_data, 1):
            if progress_callback is not None:
                progress_callback(item_number, len(items_data))
            item_id = it["id"]
            src_p = Path(it["source_path"])
            upd: dict[str, Any] = {}

            if (
                plan_metadata.get("selection_mode") == "recursive_directory_balanced_by_bytes"
                and it["operation"] == "quarantine"
            ):
                from app.planning.recursive_protection_authority import (
                    RecursiveProtectionAuthorityError,
                    build_frozen_recursive_protection,
                )

                try:
                    frozen_recursive_protection = build_frozen_recursive_protection(
                        it["metadata_json"] or "{}",
                        expected_source_path=it["source_path"],
                        allowed_roots=self.settings.allowed_roots,
                        quarantine_root=self.settings.quarantine_root,
                        snapshot_cache=recursive_protection_snapshot_cache,
                    )
                except RecursiveProtectionAuthorityError as exc:
                    raise StateConflictError(str(exc)) from exc

                if frozen_recursive_protection is None:
                    raise StateConflictError(
                        "RECURSIVE_PROTECTION_AUTHORITY_MISSING: "
                        "recursive dedupe quarantine item has no recursive_protection authority"
                    )

                recursive_meta = json.loads(it["metadata_json"] or "{}")
                recursive_meta["frozen_recursive_protection"] = frozen_recursive_protection
                it["metadata_json"] = json.dumps(
                    recursive_meta,
                    ensure_ascii=False,
                )

            if plan_kind in {"quarantine-bulk-restore", "quarantine-bulk-purge"}:
                from app.quarantine.bulk_lifecycle import freeze_bulk_plan_item
                bulk_update = freeze_bulk_plan_item(
                    self,
                    plan_kind=plan_kind,
                    item=it,
                    plan_metadata=plan_metadata,
                )
                if bulk_update is not None:
                    item_updates[item_id] = bulk_update
                    continue

            structural_meta = json.loads(it["metadata_json"] or "{}")
            if structural_meta.get("utility_action") == "single_child_wrapper_collapse":
                wrapper_path = structural_meta.get("wrapper_path")
                child_path = structural_meta.get("child_path")
                target_path = structural_meta.get("target_path")
                candidate_id = structural_meta.get("candidate_id")
                if not all(
                    isinstance(value, str) and value.strip()
                    for value in (wrapper_path, child_path, target_path, candidate_id)
                ):
                    raise StateConflictError(
                        "STRUCTURAL_CANDIDATE_BINDING_MISSING: incomplete single-child wrapper metadata"
                    )

                try:
                    wrapper_device = int(structural_meta.get("wrapper_device") or 0)
                    wrapper_inode = int(structural_meta.get("wrapper_inode") or 0)
                    child_device = int(structural_meta.get("child_device") or 0)
                    child_inode = int(structural_meta.get("child_inode") or 0)
                except (TypeError, ValueError) as exc:
                    raise StateConflictError(
                        "STRUCTURAL_CANDIDATE_BINDING_MISSING: invalid single-child wrapper identity metadata"
                    ) from exc

                is_organizer_structural = structural_meta.get("organizer_structural") is True
                if is_organizer_structural and not matches_single_child_wrapper_candidate_id(
                    candidate_id=candidate_id,
                    wrapper_path=wrapper_path,
                    wrapper_device=wrapper_device,
                    wrapper_inode=wrapper_inode,
                    child_path=child_path,
                    child_device=child_device,
                    child_inode=child_inode,
                    child_object_type=structural_meta.get("child_object_type"),
                    target_path=target_path,
                    capability_reason=structural_meta.get("capability_reason"),
                ):
                    raise StateConflictError(
                        "STRUCTURAL_CANDIDATE_DIGEST_MISMATCH: single-child wrapper candidate facts do not match candidate_id"
                    )

                if is_organizer_structural and it["operation"] == "move":
                    from app.execution.utility_wrapper_pair import open_utility_wrapper_live_guard

                    try:
                        with open_utility_wrapper_live_guard(
                            wrapper_path=wrapper_path,
                            child_path=child_path,
                            allowed_roots=self.settings.allowed_roots,
                            quarantine_root=self.settings.quarantine_root,
                        ):
                            pass
                    except Exception as exc:
                        raise StateConflictError(
                            "WRAPPER_SHAPE_CHANGED: wrapper no longer contains exactly the bound child"
                        ) from exc

                wrapper_snap = capture_source_snapshot(
                    wrapper_path,
                    allowed_roots=self.settings.allowed_roots,
                    quarantine_root=None,
                )
                expected_wrapper = (wrapper_device, wrapper_inode)
                if (
                    wrapper_snap["object_type"] != "directory"
                    or expected_wrapper[0] <= 0
                    or expected_wrapper[1] <= 0
                    or (wrapper_snap["device"], wrapper_snap["inode"]) != expected_wrapper
                ):
                    raise StateConflictError(
                        f"WRAPPER_IDENTITY_CHANGED: {wrapper_path} changed after Generate"
                    )

                if it["operation"] == "move":
                    if os.path.normpath(it["source_path"]) != os.path.normpath(child_path):
                        raise StateConflictError("STRUCTURAL_CHILD_BINDING_CHANGED: MOVE source does not match candidate")
                    if not it["target_path"] or os.path.normpath(it["target_path"]) != os.path.normpath(target_path):
                        raise StateConflictError("STRUCTURAL_TARGET_BINDING_CHANGED: MOVE target does not match candidate")
                    child_snap = capture_source_snapshot(
                        child_path,
                        allowed_roots=self.settings.allowed_roots,
                        quarantine_root=None,
                    )
                    expected_child = (child_device, child_inode)
                    expected_child_type = structural_meta.get("child_object_type")
                    if expected_child_type not in {"file", "directory"}:
                        raise StateConflictError(
                            "STRUCTURAL_CHILD_TYPE_MISSING: candidate child type is invalid"
                        )
                    if (
                        structural_meta.get("organizer_structural") is True
                        and expected_child_type != "directory"
                    ):
                        raise StateConflictError(
                            "ORGANIZER_STRUCTURAL_CHILD_TYPE_CHANGED: Organizer wrapper child must be a directory"
                        )
                    if (
                        child_snap["object_type"] != expected_child_type
                        or expected_child[0] <= 0
                        or expected_child[1] <= 0
                        or (child_snap["device"], child_snap["inode"]) != expected_child
                    ):
                        raise StateConflictError(
                            f"WRAPPER_CHILD_IDENTITY_CHANGED: {child_path} changed after Generate"
                        )
                    if os.path.lexists(target_path):
                        raise StateConflictError(
                            f"WRAPPER_TARGET_EXISTS: structural target appeared before Freeze: {target_path}"
                        )

                if it["operation"] == "rmdir_empty":
                    if os.path.normpath(it["source_path"]) != os.path.normpath(wrapper_path):
                        raise StateConflictError("STRUCTURAL_WRAPPER_BINDING_CHANGED: rmdir source does not match candidate")

            if it["operation"] == "rmdir_empty":
                if self.settings.quarantine_root and is_reserved_quarantine_path(src_p, self.settings.quarantine_root):
                    raise ValueError(f"Source path is in reserved quarantine storage: {src_p}")
                snap = capture_source_snapshot(
                    src_p,
                    allowed_roots=self.settings.allowed_roots,
                    quarantine_root=None,
                )
                if snap["object_type"] != "directory":
                    raise ValueError(f"Source path for rmdir_empty is not a directory: {src_p}")

                exp_dev = snap["device"]
                exp_ino = snap["inode"]
                upd["expected_device"] = exp_dev
                upd["expected_inode"] = exp_ino
                upd["expected_size"] = 0
                upd["expected_mtime_ns"] = 0

                meta = json.loads(it["metadata_json"] or "{}")
                meta["snapshot"] = {
                    "device": exp_dev,
                    "inode": exp_ino,
                    "size": 0,
                    "mtime_ns": snap["mtime_ns"],
                    "ctime_ns": snap["ctime_ns"],
                    "object_type": "directory",
                }
                upd["metadata_json"] = json.dumps(meta, ensure_ascii=False)
                item_updates[item_id] = upd
                continue

            if it["operation"] == "restore_empty_dir":
                if not self.settings.quarantine_root or not is_reserved_quarantine_path(src_p, self.settings.quarantine_root):
                    raise ValueError(f"Source path for restore_empty_dir must be in quarantine storage: {src_p}")
                snap = capture_source_snapshot(
                    src_p,
                    allowed_roots=[self.settings.quarantine_root],
                    quarantine_root=self.settings.quarantine_root,
                )
                if snap["object_type"] != "directory":
                    raise ValueError(f"Source path for restore_empty_dir is not a directory: {src_p}")

                exp_dev = snap["device"]
                exp_ino = snap["inode"]
                upd["expected_device"] = exp_dev
                upd["expected_inode"] = exp_ino
                upd["expected_size"] = 0
                upd["expected_mtime_ns"] = 0

                meta = json.loads(it["metadata_json"] or "{}")
                meta["snapshot"] = {
                    "device": exp_dev,
                    "inode": exp_ino,
                    "size": 0,
                    "mtime_ns": snap["mtime_ns"],
                    "ctime_ns": snap["ctime_ns"],
                    "object_type": "directory",
                }
                upd["metadata_json"] = json.dumps(meta, ensure_ascii=False)
                item_updates[item_id] = upd
                continue

            if it["operation"] == "mkdir_empty":
                snap = capture_source_snapshot(
                    src_p,
                    allowed_roots=self.settings.allowed_roots,
                    quarantine_root=None,
                )
                if snap["object_type"] != "directory":
                    raise ValueError(f"Anchor path for mkdir_empty is not a directory: {src_p}")

                exp_dev = snap["device"]
                exp_ino = snap["inode"]
                upd["expected_device"] = exp_dev
                upd["expected_inode"] = exp_ino
                upd["expected_size"] = 0
                upd["expected_mtime_ns"] = 0

                meta = json.loads(it["metadata_json"] or "{}")
                meta["snapshot"] = {
                    "device": exp_dev,
                    "inode": exp_ino,
                    "size": 0,
                    "mtime_ns": snap["mtime_ns"],
                    "ctime_ns": snap["ctime_ns"],
                    "object_type": "directory",
                }
                upd["metadata_json"] = json.dumps(meta, ensure_ascii=False)
                item_updates[item_id] = upd
                continue

            if it["operation"] != "restore":
                is_chained = False
                producer_match: dict[str, Any] | None = None
                matched_origin: Path | None = None

                if not src_p.exists():
                    matched_origin, producer_match = resolve_origin_path(src_p, planned_producers)
                    if matched_origin is not None and producer_match is not None:
                        is_chained = True

                meta = json.loads(it["metadata_json"] or "{}")

                generated_snapshot = meta.get("organizer_generated_snapshot")
                if (
                    it["operation"] == "rename"
                    and meta.get("organizer_advanced") is True
                    and isinstance(generated_snapshot, dict)
                ):
                    current_generated_source = capture_source_snapshot(
                        src_p,
                        allowed_roots=self.settings.allowed_roots,
                        quarantine_root=self.settings.quarantine_root,
                    )
                    generated_keys = ("device", "inode", "size", "mtime_ns", "object_type")
                    if any(
                        current_generated_source.get(key) != generated_snapshot.get(key)
                        for key in generated_keys
                    ):
                        raise StateConflictError(
                            "ORGANIZER_SOURCE_CHANGED_SINCE_GENERATE: "
                            f"{src_p} changed after the digest-bound Organizer Plan was generated"
                        )

                if is_chained and producer_match is not None and matched_origin is not None:
                    if meta.get("selected_file_revision"):
                        raise StateConflictError(f"所选文件已变化，请重新预览：{src_p}")
                    snap = capture_source_snapshot(
                        matched_origin,
                        allowed_roots=self.settings.allowed_roots,
                        quarantine_root=self.settings.quarantine_root,
                    )
                    exp_dev = it["expected_device"] or snap["device"]
                    exp_ino = it["expected_inode"] or snap["inode"]
                    exp_size = it["expected_size"] or snap["size"]
                    exp_mtime = it["expected_mtime_ns"]
                    if it["operation"] != "touch" and exp_mtime == 0:
                        exp_mtime = snap["mtime_ns"]

                    upd["expected_device"] = exp_dev
                    upd["expected_inode"] = exp_ino
                    upd["expected_size"] = exp_size
                    upd["expected_mtime_ns"] = exp_mtime

                    meta["chained_target"] = True
                    meta["chain"] = {
                        "producer_item_id": producer_match["item_id"],
                        "origin_path": str(matched_origin),
                    }
                    meta["snapshot"] = {
                        "device": exp_dev,
                        "inode": exp_ino,
                        "size": exp_size,
                        "mtime_ns": snap["mtime_ns"],
                        "ctime_ns": snap["ctime_ns"],
                        "object_type": snap["object_type"],
                    }

                    computed_hash = it["expected_hash"]
                    if (
                        it["operation"] == "quarantine"
                        and it.get("keep_path") is None
                        and snap["object_type"] == "file"
                        and not computed_hash
                    ):
                        computed_hash = _freeze_capture_stable_quarantine_hash(
                            matched_origin,
                            snap,
                            allowed_roots=self.settings.allowed_roots,
                        )
                    if computed_hash:
                        upd["expected_hash"] = computed_hash
                        meta["snapshot"]["hash"] = computed_hash

                    upd["metadata_json"] = json.dumps(meta, ensure_ascii=False)

                    if it["target_path"]:
                        planned_producers.append({
                            "item_id": item_id,
                            "source_path": src_p,
                            "target_path": Path(it["target_path"]),
                            "origin_path": matched_origin,
                        })
                    item_updates[item_id] = upd
                    continue

                snap = capture_source_snapshot(
                    src_p,
                    allowed_roots=self.settings.allowed_roots,
                    quarantine_root=self.settings.quarantine_root,
                )
                if (revision := meta.get("selected_file_revision")) and revision != file_selection_revision(src_p, snap):
                    raise StateConflictError(f"所选文件已变化，请重新预览：{src_p}")
                exp_dev = it["expected_device"] or snap["device"]
                exp_ino = it["expected_inode"] or snap["inode"]
                exp_size = it["expected_size"] or snap["size"]
                exp_mtime = it["expected_mtime_ns"]
                if it["operation"] != "touch" and exp_mtime == 0:
                    exp_mtime = snap["mtime_ns"]

                upd["expected_device"] = exp_dev
                upd["expected_inode"] = exp_ino
                upd["expected_size"] = exp_size
                upd["expected_mtime_ns"] = exp_mtime

                computed_hash = it["expected_hash"]
                if it["keep_path"] and not computed_hash:
                    # Dedupe item without hash: compute hash securely with stat_before -> hash -> stat_after
                    try:
                        st_b = os.lstat(src_p)
                        if stat.S_ISREG(st_b.st_mode):
                            h = hashlib.sha256()
                            with open(src_p, "rb") as f:
                                while chunk := f.read(1024 * 1024):
                                    h.update(chunk)
                            st_a = os.lstat(src_p)
                            if (
                                getattr(st_b, "st_dev", 0) == getattr(st_a, "st_dev", 0)
                                and getattr(st_b, "st_ino", 0) == getattr(st_a, "st_ino", 0)
                                and getattr(st_b, "st_size", 0) == getattr(st_a, "st_size", 0)
                                and getattr(st_b, "st_mtime_ns", 0) == getattr(st_a, "st_mtime_ns", 0)
                                and getattr(st_b, "st_ctime_ns", 0) == getattr(st_a, "st_ctime_ns", 0)
                            ):
                                computed_hash = h.hexdigest()
                    except Exception:
                        pass

                if (
                    it["operation"] == "quarantine"
                    and it.get("keep_path") is None
                    and snap["object_type"] == "file"
                    and not computed_hash
                ):
                    computed_hash = _freeze_capture_stable_quarantine_hash(
                        src_p,
                        snap,
                        allowed_roots=self.settings.allowed_roots,
                    )

                if computed_hash:
                    upd["expected_hash"] = computed_hash

                meta["snapshot"] = {
                    "device": exp_dev,
                    "inode": exp_ino,
                    "size": exp_size,
                    "mtime_ns": snap["mtime_ns"],
                    "ctime_ns": snap["ctime_ns"],
                    "object_type": snap["object_type"],
                }
                if computed_hash:
                    meta["snapshot"]["hash"] = computed_hash

                if it["keep_path"]:
                    try:
                        snap_k = capture_source_snapshot(it["keep_path"], allowed_roots=self.settings.allowed_roots)
                        if computed_hash:
                            snap_k["hash"] = computed_hash
                        meta["keep_snapshot"] = snap_k
                    except Exception:
                        pass

                if it["operation"] in {"hardlink_optimize", "reflink_optimize"}:
                    if not it["keep_path"]:
                        raise StateConflictError(
                            "STORAGE_OPTIMIZATION_KEEP_MISSING: optimization item requires KEEP"
                        )
                    if not computed_hash:
                        raise StateConflictError(
                            "STORAGE_OPTIMIZATION_HASH_MISSING: optimization item requires frozen SHA256"
                        )
                    try:
                        source_metadata = capture_file_metadata(src_p)
                        keep_metadata = capture_file_metadata(it["keep_path"])
                    except StorageMetadataError as exc:
                        raise StateConflictError(
                            f"STORAGE_OPTIMIZATION_METADATA_UNAVAILABLE: {exc}"
                        ) from exc

                    if source_metadata.link_count != 1:
                        raise StateConflictError(
                            "SOURCE_HAS_MULTIPLE_HARDLINKS: optimization requires a singly-linked SOURCE inode"
                        )

                    if it["operation"] == "hardlink_optimize":
                        compatible, metadata_reason, keep_metadata, source_metadata = (
                            hardlink_metadata_compatibility(it["keep_path"], src_p)
                        )
                        if not compatible:
                            raise StateConflictError(metadata_reason)
                    else:
                        metadata_reason = "REFLINK_SOURCE_METADATA_FROZEN"
                        if not ownership_can_be_preserved(source_metadata):
                            raise StateConflictError(
                                "REFLINK_OWNERSHIP_UNPRESERVABLE: current runtime cannot preserve source uid/gid"
                            )

                    tx_id = meta.get("storage_optimization_transaction_id")
                    if not isinstance(tx_id, str) or not tx_id.strip():
                        tx_id = str(uuid4())
                    meta["storage_optimization_transaction_id"] = tx_id
                    meta["storage_optimization"] = {
                        "schema_version": 1,
                        "transaction_id": tx_id,
                        "operation": it["operation"],
                        "frozen_source_metadata": source_metadata.to_json_dict(),
                        "frozen_keep_metadata": keep_metadata.to_json_dict(),
                        "metadata_reason": metadata_reason,
                    }

                upd["metadata_json"] = json.dumps(meta, ensure_ascii=False)

                if it["target_path"]:
                    planned_producers.append({
                        "item_id": item_id,
                        "source_path": src_p,
                        "target_path": Path(it["target_path"]),
                        "origin_path": src_p,
                    })

            item_updates[item_id] = upd

        with self.SessionLocal() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            plan = session.get(BatchPlan, plan_id)
            if plan is None:
                raise KeyError(plan_id)
            if plan.status != "draft":
                raise ValueError(f"Only draft plans can be frozen, current status={plan.status}")
            if verify_writer is not None:
                verify_writer(session, plan)
            rows = list(session.scalars(select(BatchPlanItem).where(BatchPlanItem.plan_id == plan_id)))
            for row in rows:
                if row.id in item_updates:
                    for k, v in item_updates[row.id].items():
                        setattr(row, k, v)
            plan.status = "frozen"
            plan.frozen_at = datetime.now(timezone.utc)
            session.commit()
            session.refresh(plan)
            return plan

    def _recycle_preflight_for_rows(self, rows: list[BatchPlanItem]) -> dict:
        from app.execution.native_recycle import RecycleUnavailable, native_client, probe_native

        _require_unprotected_recycle_rows(rows, self.settings)
        scope = {
            "count": len(rows),
            "directory_count": sum(_recycle_row_is_directory(row) for row in rows),
        }
        if not rows:
            return {"status": "not_applicable", **scope}
        try:
            client = native_client(self.settings)
            for row in rows:
                client.remote_path(Path(row.source_path))
            probe_native(client)
        except ValueError:
            return {"status": "unavailable", **scope, "reason": "计划中的路径无法映射到极空间"}
        except RecycleUnavailable as exc:
            return {"status": "unavailable", **scope, "reason": str(exc)}
        return {"status": "available", **scope}

    def plan_recycle_preflight(self, plan_id: int) -> dict:
        """Resolve the offered destination across all executable recycle rows."""
        with self.SessionLocal() as session:
            plan = session.get(BatchPlan, plan_id)
            if plan is None:
                raise KeyError(plan_id)
            if plan.status not in {"ready", "partial"} or _get_active_execution_job(session, plan_id):
                raise StateConflictError("计划当前无法执行，请刷新状态后重试")
            rows = list(session.scalars(select(BatchPlanItem).where(
                BatchPlanItem.plan_id == plan_id,
                BatchPlanItem.operation.in_(("quarantine", "rmdir_empty")),
            )))
            recycle_rows = _recycle_plan_rows(session, plan, rows, self.settings)
        return self._recycle_preflight_for_rows(recycle_rows)

    def _require_quarantine_fallback(self, rows: list[BatchPlanItem]) -> None:
        preflight = self._recycle_preflight_for_rows(rows)
        if preflight["status"] != "unavailable":
            raise StateConflictError(
                "极空间授权可用，请刷新执行确认并使用极空间回收站"
                if preflight["status"] == "available" else "计划中没有需要选择回收去向的操作"
            )

    def enqueue_plan_execution(
        self,
        plan_id: int,
        user_id: int | None = None,
        *,
        recycle_destination: Literal["native", "quarantine"] | None = None,
        verify_writer: Callable[[Session, BatchPlan], None] | None = None,
        before_commit: Callable[[Session, BatchPlan, WorkJob], None] | None = None,
    ) -> dict:
        if recycle_destination not in (None, "native", "quarantine"):
            raise ValueError("无效的回收去向")
        with self.SessionLocal() as session:
            plan = session.get(BatchPlan, plan_id)
            if plan is None:
                raise KeyError(plan_id)
            if plan.status == "stale":
                rows = list(session.scalars(select(BatchPlanItem).where(BatchPlanItem.plan_id == plan_id).order_by(BatchPlanItem.sequence)))
                stale_list = []
                for r in rows:
                    if r.state == "stale":
                        stale_list.append({
                            "item_id": r.id,
                            "source_path": r.source_path,
                            "reason": r.reason or "filesystem_identity_changed",
                            "expected": {"device": r.expected_device, "inode": r.expected_inode, "size": r.expected_size, "mtime_ns": r.expected_mtime_ns},
                            "actual": None,
                        })
                if not stale_list and rows:
                    r0 = rows[0]
                    stale_list.append({
                        "item_id": r0.id,
                        "source_path": r0.source_path,
                        "reason": r0.reason or "filesystem_identity_changed",
                        "expected": {"device": r0.expected_device, "inode": r0.expected_inode, "size": r0.expected_size, "mtime_ns": r0.expected_mtime_ns},
                        "actual": None,
                    })
                raise PlanStaleError(
                    plan_id=plan_id,
                    message="计划已过期，文件已被修改、删除或替换",
                    stale_items=stale_list,
                )
            if plan.status not in {"ready", "partial"}:
                raise StateConflictError(
                    f"Plan must be validated before execution (status must be 'ready' or 'partial'), current status={plan.status}"
                )
            if plan.kind == "media-sort":
                active_stage = session.scalar(select(WorkJob.id).where(
                    WorkJob.kind == "media-sort-plan-stage",
                    WorkJob.status.in_(("queued", "running", "paused", "cancel_requested")),
                    func.json_extract(WorkJob.state_json, "$.plan_id") == plan_id,
                ).limit(1))
                if active_stage is not None:
                    raise StateConflictError(
                        f"Plan #{plan_id} has active freeze/validation task #{active_stage}"
                    )
            active_job = _get_active_execution_job(session, plan_id)
            if active_job is not None:
                raise StateConflictError(
                    f"Plan #{plan_id} already has an active execution task #{active_job.id} (status: {active_job.status})"
                )
            rows = list(session.scalars(select(BatchPlanItem).where(
                BatchPlanItem.plan_id == plan_id,
            ).order_by(BatchPlanItem.sequence, BatchPlanItem.id)))
            recycle_rows = _recycle_plan_rows(session, plan, rows, self.settings) if recycle_destination else []

        # Preflight freshness check outside write lock
        stale_items = []
        for row in rows:
            if row.state in ("completed", "skipped") or row.operation == "restore":
                continue
            is_fresh, stale_detail = verify_item_freshness(
                item_id=row.id,
                source_path=row.source_path,
                operation=row.operation,
                expected_device=row.expected_device,
                expected_inode=row.expected_inode,
                expected_size=row.expected_size,
                expected_mtime_ns=row.expected_mtime_ns,
                expected_hash=row.expected_hash,
                metadata_json=row.metadata_json,
                allowed_roots=self.settings.allowed_roots,
                quarantine_root=self.settings.quarantine_root,
                check_hash=True,
                allow_deferred_chained_missing=True,
            )
            if not is_fresh and stale_detail:
                stale_items.append(stale_detail.to_dict())
            elif row.keep_path:
                is_k_fresh, k_detail = verify_item_freshness(
                    item_id=row.id,
                    source_path=row.keep_path,
                    allowed_roots=self.settings.allowed_roots,
                    quarantine_root=self.settings.quarantine_root,
                    check_hash=False,
                )
                if not is_k_fresh and k_detail:
                    stale_items.append(k_detail.to_dict())

        if len(stale_items) > 0:
            with self.SessionLocal() as session:
                session.execute(text("BEGIN IMMEDIATE"))
                plan = session.get(BatchPlan, plan_id)
                if verify_writer is not None:
                    if plan is None:
                        raise KeyError(plan_id)
                    verify_writer(session, plan)
                if plan:
                    plan.status = "stale"
                for s in stale_items:
                    row = session.get(BatchPlanItem, s["item_id"])
                    if row:
                        row.state = "stale"
                        row.reason = s["reason"]
                session.commit()
            raise PlanStaleError(
                plan_id=plan_id,
                message="计划已过期，文件已被修改、删除或替换",
                stale_items=stale_items,
            )

        if recycle_destination == "quarantine":
            self._require_quarantine_fallback(recycle_rows)
        elif recycle_destination == "native":
            _require_unprotected_recycle_rows(recycle_rows, self.settings)

        with self.SessionLocal() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            plan = session.get(BatchPlan, plan_id)
            if plan is None:
                raise KeyError(plan_id)
            if plan.status not in {"ready", "partial"}:
                raise StateConflictError(
                    f"Plan must be validated before execution (status must be 'ready' or 'partial'), current status={plan.status}"
                )
            if verify_writer is not None:
                verify_writer(session, plan)
            active_job = _get_active_execution_job(session, plan_id)
            if active_job is not None:
                raise StateConflictError(
                    f"Plan #{plan_id} already has an active execution task #{active_job.id} (status: {active_job.status})"
                )
            if recycle_destination:
                _check_recycle_scope(session, plan, _recycle_scope(recycle_rows), self.settings)

            payload = {
                "plan_id": plan_id,
                "requested_by_user_id": user_id,
            }
            checkpoint = {}
            if recycle_destination is not None:
                payload["recycle_destination"] = recycle_destination
            if recycle_destination == "quarantine":
                checkpoint = {
                    "schema_version": 1,
                    "plan_id": plan_id,
                    "resume_mode": "reconcile_executing_items",
                    "recycle": {
                        "status": "quarantine",
                        "recycled_count": 0,
                        "quarantined_count": 0,
                        "remaining_count": len(recycle_rows),
                        "renamed_directory_count": 0,
                        "staged_recycle_count": 0,
                    },
                }
            job = WorkJob(
                kind="batch-plan-execute",
                status="queued",
                state_json=json.dumps(payload, ensure_ascii=False),
                checkpoint_json=json.dumps(checkpoint, ensure_ascii=False),
                progress_total=len(rows) if checkpoint else 0,
                progress_message="已加入队列" if checkpoint else None,
                created_at=utcnow(),
            )
            session.add(job)
            session.flush()

            session.add(AuditEvent(
                operation="plan_execute_enqueue",
                path=f"plan:{plan_id}",
                result="queued",
                details_json=json.dumps({
                    "plan_id": plan_id,
                    "work_job_id": job.id,
                    "user_id": user_id,
                }, ensure_ascii=False),
            ))
            if before_commit is not None:
                before_commit(session, plan, job)
            session.commit()
            return {
                "plan_id": plan_id,
                "work_job_id": public_task_id(job),
                "status": "queued",
            }

    def execute_plan(self, plan_id: int, *, recycle_destination: Literal["quarantine"] | None = None) -> dict:
        from app.execution.recycle_policy import is_frozen_wrapper_cleanup
        from app.tasks.batch_recycle import pending_recycle_paths, plan_item_overlaps_recycle

        with self.SessionLocal() as session:
            plan = session.get(BatchPlan, plan_id)
            if plan is None:
                raise KeyError(plan_id)
            if plan.status == "stale":
                raise PlanStaleError(plan_id, "计划已过期，文件已被修改、删除或替换", [])
            if plan.status not in {"ready", "partial"}:
                raise ValueError(f"Plan must be validated before execution (status must be 'ready' or 'partial'), current status={plan.status}")
            rows = list(session.scalars(select(BatchPlanItem).where(
                BatchPlanItem.plan_id == plan_id,
            ).order_by(BatchPlanItem.sequence, BatchPlanItem.id)))

            try:
                direct_plan_meta = json.loads(plan.metadata_json or "{}")
            except Exception:
                direct_plan_meta = {}
            recursive_direct_execute = (
                isinstance(direct_plan_meta, dict)
                and direct_plan_meta.get("selection_mode")
                == "recursive_directory_balanced_by_bytes"
            )
            if not recursive_direct_execute:
                for row in rows:
                    try:
                        row_meta = json.loads(row.metadata_json or "{}")
                    except Exception:
                        row_meta = None
                    if (
                        isinstance(row_meta, dict)
                        and (
                            "recursive_protection" in row_meta
                            or "frozen_recursive_protection" in row_meta
                        )
                    ):
                        recursive_direct_execute = True
                        break
            if recursive_direct_execute:
                raise StateConflictError(
                    "recursive directory balance execution requires the Worker live preflight; "
                    "synchronous execute_plan is not an authorized mutation path"
                )
            if plan.kind == LUOLCY_ASSIGNMENT_KIND:
                raise StateConflictError("Luolcy 散件归属需要由 Worker 校验作者及资源包范围后执行")
            if plan.kind == "media-corrupt-delete":
                raise StateConflictError(
                    "corrupt-media permanent deletion requires the Worker durable unlink authority; "
                    "synchronous execute_plan is not an authorized mutation path"
                )
            if (
                isinstance(direct_plan_meta, dict)
                and direct_plan_meta.get("source") == "dedupe"
                and direct_plan_meta.get("storage_action") in {"hardlink", "reflink"}
            ):
                raise StateConflictError(
                    "Hardlink/Reflink optimization requires the Worker journaled transaction authority; "
                    "synchronous execute_plan is not an authorized mutation path"
                )
            recycle_rows = _recycle_plan_rows(session, plan, rows, self.settings)
            recycle_ids = {row.id for row in recycle_rows}
            has_structural_cleanup = any(
                row.operation == "rmdir_empty"
                and row.state not in {"completed", "skipped", "failed"}
                and is_frozen_wrapper_cleanup(row, plan, session, require_completed=False)
                for row in rows
            )

        stale_items = []
        for row in rows:
            if row.state in ("completed", "skipped") or row.operation == "restore":
                continue
            is_fresh, stale_detail = verify_item_freshness(
                item_id=row.id,
                source_path=row.source_path,
                operation=row.operation,
                expected_device=row.expected_device,
                expected_inode=row.expected_inode,
                expected_size=row.expected_size,
                expected_mtime_ns=row.expected_mtime_ns,
                expected_hash=row.expected_hash,
                metadata_json=row.metadata_json,
                allowed_roots=self.settings.allowed_roots,
                quarantine_root=self.settings.quarantine_root,
                check_hash=True,
                allow_deferred_chained_missing=True,
            )
            if not is_fresh and stale_detail:
                stale_items.append(stale_detail.to_dict())

        if len(stale_items) > 0:
            with self.SessionLocal() as session:
                session.execute(text("BEGIN IMMEDIATE"))
                plan = session.get(BatchPlan, plan_id)
                if plan:
                    plan.status = "stale"
                for s in stale_items:
                    row = session.get(BatchPlanItem, s["item_id"])
                    if row:
                        row.state = "stale"
                        row.reason = s["reason"]
                session.commit()
            raise PlanStaleError(
                plan_id=plan_id,
                message="计划已过期，文件已被修改、删除或替换",
                stale_items=stale_items,
            )

        if has_structural_cleanup:
            raise StateConflictError("结构清理需要由 Worker 核对前序移动后执行")
        if recycle_rows:
            if recycle_destination != "quarantine":
                raise StateConflictError("此计划需要由 Worker 执行，或明确选择本次改用隔离区")
            self._require_quarantine_fallback(recycle_rows)

        with self.SessionLocal() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            plan = session.get(BatchPlan, plan_id)
            if plan is None:
                raise KeyError(plan_id)
            if plan.status not in {"ready", "partial"} or _get_active_execution_job(session, plan_id):
                raise StateConflictError("计划当前无法执行，请刷新状态后重试")
            _check_recycle_scope(session, plan, _recycle_scope(recycle_rows), self.settings)
            rows = list(session.scalars(select(BatchPlanItem).where(
                BatchPlanItem.plan_id == plan_id,
            ).order_by(BatchPlanItem.sequence)))
            if self.settings.allow_mutation:
                pending_paths = pending_recycle_paths(session)
                if any(
                    row.state != "completed" and plan_item_overlaps_recycle(row, pending_paths)
                    for row in rows
                ):
                    raise StateConflictError("计划包含等待极空间回收核对的路径")
            plan.status = "executing"
            session.commit()

            plan_meta = json.loads(plan.metadata_json or "{}")
            is_organizer = plan_meta.get("is_organizer", False)
            mtime_delay = float(plan_meta.get("mtime_delay_seconds", 0) or 0)

            output = []
            for row in rows:
                if row.operation in {"quarantine", "rmdir_empty"} and row.state in {"completed", "skipped", "failed"}:
                    output.append({
                        "id": row.id, "sequence": row.sequence, "operation": row.operation, "source": row.source_path,
                        "state": row.state, "reason": row.reason, "result_path": None,
                    })
                    continue
                metadata = json.loads(row.metadata_json or "{}")
                if row.keep_path and not row.expected_hash:
                    row.state = "skipped"
                    row.reason = "duplicate item requires SHA256 validation before execution"
                    session.add(AuditEvent(operation=row.operation, path=row.source_path, result=row.state, details_json=json.dumps({"plan_id": plan_id, "item_id": row.id, "reason": row.reason}, ensure_ascii=False)))
                    session.commit()
                    output.append({"id": row.id, "sequence": row.sequence, "operation": row.operation, "source": row.source_path, "state": row.state, "reason": row.reason, "result_path": None})
                    continue
                q_entry = None
                if row.operation == "quarantine":
                    policy = session.scalar(select(DataLifecyclePolicy).where(DataLifecyclePolicy.id == 1))
                    retention_days = policy.quarantine_retention_days if policy else 0
                    now = utcnow()
                    q_entry = QuarantineEntry(
                        plan_item_id=row.id,
                        original_path=row.source_path,
                        quarantine_path="",
                        state="preparing",
                        created_at=now,
                        updated_at=now,
                    )
                    session.add(q_entry)
                    session.flush()

                    q_target = build_quarantine_target_path(
                        source=Path(row.source_path),
                        allowed_roots=self.settings.allowed_roots,
                        quarantine_root=self.settings.quarantine_root,
                        plan_id=str(plan_id),
                        entry_id=q_entry.id,
                        check_symlink=True,
                    )
                    q_entry.quarantine_path = str(q_target)
                    row.target_path = str(q_target)
                    session.commit()

                target_for_op = Path(row.target_path) if row.target_path else None
                operation = OperationItem(
                    sequence=row.sequence,
                    operation=row.operation,
                    source=Path(row.source_path),
                    target=target_for_op,
                    keep=Path(row.keep_path) if row.keep_path else None,
                    expected_size=row.expected_size,
                    expected_hash=row.expected_hash,
                    state=row.state,
                    protected_dir=Path(metadata["protected_dir"]) if metadata.get("protected_dir") else None,
                    expected_mtime_ns=row.expected_mtime_ns,
                    expected_device=row.expected_device,
                    expected_inode=row.expected_inode,
                )
                result = execute_item(
                    operation,
                    allowed_roots=self.settings.allowed_roots,
                    allow_mutation=self.settings.allow_mutation,
                    allow_delete=self.settings.allow_delete,
                    quarantine_root=self.settings.quarantine_root,
                    plan_id=str(plan_id),
                    allow_app_quarantine=recycle_destination == "quarantine" and row.id in recycle_ids,
                )
                if is_organizer and row.operation == "touch" and result.state == "completed" and mtime_delay > 0:
                    time.sleep(mtime_delay)

                if q_entry is not None:
                    target_p = Path(q_entry.quarantine_path)
                    now = utcnow()
                    if result.state == "completed" and target_p.exists():
                        st = target_p.stat()
                        q_entry.size = st.st_size
                        if target_p.is_dir():
                            q_entry.content_hash = None
                        else:
                            q_entry.content_hash = safe_quarantine_hash(target_p)
                        q_entry.mtime_ns = getattr(st, "st_mtime_ns", int(st.st_mtime * 1e9))
                        q_entry.device = st.st_dev
                        q_entry.inode = st.st_ino
                        q_entry.quarantined_at = now
                        if retention_days > 0:
                            q_entry.expires_at = now + timedelta(days=retention_days)
                        else:
                            q_entry.expires_at = None
                        q_entry.state = "active"
                        q_entry.updated_at = now
                    else:
                        src_p = Path(q_entry.original_path)
                        if src_p.exists():
                            q_entry.state = "abandoned"
                        else:
                            q_entry.state = "inconsistent"
                        q_entry.last_error = result.reason
                        q_entry.updated_at = now
                    session.commit()

                row.state = result.state
                row.reason = result.reason
                if result.result_path is not None:
                    metadata["result_path"] = str(result.result_path)
                    row.metadata_json = json.dumps(metadata, ensure_ascii=False)
                session.add(AuditEvent(
                    operation=row.operation,
                    path=row.source_path,
                    result=result.state,
                    details_json=json.dumps({
                        "plan_id": plan_id,
                        "item_id": row.id,
                        "quarantine_entry_id": q_entry.id if q_entry else None,
                        "reason": result.reason,
                        "target": row.target_path,
                        "keep": row.keep_path,
                        "result_path": str(result.result_path) if result.result_path else None,
                    }, ensure_ascii=False),
                ))
                session.commit()
                output.append({
                    "id": row.id,
                    "sequence": row.sequence,
                    "operation": row.operation,
                    "source": row.source_path,
                    "state": row.state,
                    "reason": row.reason,
                    "result_path": str(result.result_path) if result.result_path else None,
                })

            plan = session.get(BatchPlan, plan_id)
            states = {item["state"] for item in output}
            plan.status = "completed" if states <= {"completed"} else "partial"
            session.commit(); session.refresh(plan)
            return {"id": plan.id, "status": plan.status, "items": output}

    def plan_detail(self, plan_id: int, *, page: int = 1, page_size: int = 50) -> dict:
        page = max(1, int(page))
        page_size = max(1, min(int(page_size), 500))
        offset = (page - 1) * page_size
        with self.SessionLocal() as session:
            plan = session.get(BatchPlan, plan_id)
            if plan is None:
                raise KeyError(plan_id)
            total_items = session.scalar(select(func.count(BatchPlanItem.id)).where(BatchPlanItem.plan_id == plan_id)) or 0
            rows = list(session.scalars(
                select(BatchPlanItem)
                .where(BatchPlanItem.plan_id == plan_id)
                .order_by(BatchPlanItem.sequence)
                .limit(page_size)
                .offset(offset)
            ))
            active_job = _get_active_execution_job(session, plan_id)
            undo_available = (
                session.scalar(select(OperationJournal.id).where(
                    OperationJournal.plan_id == plan_id, _native_recycle_journal(),
                ).limit(1)) is None
                or session.scalar(select(OperationJournal.id).where(
                    OperationJournal.plan_id == plan_id, ~_native_recycle_journal(),
                ).limit(1)) is not None
            ) if plan.status in {"completed", "partial"} else True
            return {
                "id": plan.id,
                "name": plan.name,
                "kind": plan.kind,
                "status": plan.status,
                "active_work_job_id": public_task_id(active_job) if active_job else None,
                "active_work_job_status": active_job.status if active_job else None,
                "undo_available": undo_available,
                "active_work_job_recovered_after_restart": (
                    _is_restart_recovered_execution_job(session, int(active_job.id))
                    if active_job else False
                ),
                "expected_changes": plan.expected_changes,
                "expected_reclaim_bytes": plan.expected_reclaim_bytes,
                "created_at": plan.created_at,
                "frozen_at": plan.frozen_at,
                "metadata": json.loads(plan.metadata_json or "{}"),
                "total_items": total_items,
                "page": page,
                "page_size": page_size,
                "items": [
                    {
                        "id": r.id,
                        "sequence": r.sequence,
                        "operation": r.operation,
                        "source": r.source_path,
                        "target": r.target_path,
                        "keep": r.keep_path,
                        "expected_size": r.expected_size,
                        "expected_hash": r.expected_hash,
                        "state": r.state,
                        "reason": r.reason,
                    }
                    for r in rows
                ],
            }

    def plan_items(self, plan_id: int, *, page: int = 1, page_size: int = 50) -> dict:
        detail = self.plan_detail(plan_id, page=page, page_size=page_size)
        return {
            "items": detail["items"],
            "total": detail["total_items"],
            "page": detail["page"],
            "page_size": detail["page_size"],
        }

    def delete_plan(self, plan_id: int) -> dict:
        """Delete plan metadata without racing an active filesystem execution.

        A queued or paused batch-plan task is not executing filesystem syscalls,
        so it may be cancelled first using the existing TaskService state
        machine. Running/cancel-requested jobs remain fail-closed.
        """
        cancellable_job_id: int | None = None

        with self.SessionLocal() as session:
            plan = session.get(BatchPlan, plan_id)
            if plan is None:
                raise KeyError(plan_id)

            active_job = _get_active_execution_job(session, plan_id)
            if active_job is not None:
                restart_recovered = _is_restart_recovered_execution_job(
                    session,
                    int(active_job.id),
                )
                if active_job.status in {"queued", "paused"} and restart_recovered:
                    cancellable_job_id = int(active_job.id)
                else:
                    raise StateConflictError(
                        f"Cannot delete plan #{plan_id}: active execution task #{active_job.id} "
                        f"(status: {active_job.status})"
                    )

        cancelled_work_job_id: int | None = None
        if cancellable_job_id is not None:
            # TaskService performs queued/paused -> cancelled atomically and
            # synchronizes the linked BatchPlan. If the Worker wins the race and
            # claims the queued job first, cancellation becomes cancel_requested;
            # the second active-job check below then blocks deletion safely.
            cancelled = self.task_service.cancel_task(cancellable_job_id)
            if cancelled.get("status") == "cancelled":
                cancelled_work_job_id = cancellable_job_id

        with self.SessionLocal() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            plan = session.get(BatchPlan, plan_id)
            if plan is None:
                raise KeyError(plan_id)

            active_job = _get_active_execution_job(session, plan_id)
            if active_job is not None:
                raise StateConflictError(
                    f"Cannot delete plan #{plan_id}: active execution task #{active_job.id} "
                    f"(status: {active_job.status})"
                )

            orphaned_executing = plan.status == "executing"
            if (
                not orphaned_executing
                and (
                    plan.status in PLAN_DELETE_BLOCKED_ACTIVE
                    or plan.status not in PLAN_SINGLE_DELETE_ALLOWED
                )
            ):
                raise ValueError(f"Plan with status '{plan.status}' cannot be deleted")

            session.execute(delete(BatchPlanItem).where(BatchPlanItem.plan_id == plan_id))
            session.delete(plan)
            session.flush()
            purge_released_task_journals(session)
            session.commit()
            result = {
                "deleted": True,
                "id": plan_id,
            }
            if cancelled_work_job_id is not None:
                result["cancelled_work_job_id"] = cancelled_work_job_id
            return result

    def clear_plan_history(self, statuses: list[str] | None) -> dict:
        if statuses is None or len(statuses) == 0:
            raise ValueError("At least one terminal status is required")

        for s in statuses:
            if s not in PLAN_HISTORY_STATES:
                raise ValueError(f"Cannot clear non-history status '{s}'")

        target_statuses = set(statuses)
        with self.SessionLocal() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            plan_ids = list(session.scalars(
                select(BatchPlan.id).where(BatchPlan.status.in_(target_statuses))
            ).all())
            if not plan_ids:
                session.commit()
                return {"deleted_count": 0}

            active_plan_ids = {
                int(pid) for pid in session.scalars(
                    select(func.cast(func.json_extract(WorkJob.state_json, "$.plan_id"), Integer))
                    .where(
                        _active_plan_execution_filter(),
                    )
                ).all() if pid is not None
            }
            plan_ids = [pid for pid in plan_ids if pid not in active_plan_ids]
            if not plan_ids:
                session.commit()
                return {"deleted_count": 0}

            session.execute(delete(BatchPlanItem).where(BatchPlanItem.plan_id.in_(plan_ids)))
            session.execute(delete(BatchPlan).where(BatchPlan.id.in_(plan_ids)))
            purge_released_task_journals(session)
            session.commit()
            return {"deleted_count": len(plan_ids)}

    def create_undo_plan(self, plan_id: int, user_id: int | None = None) -> dict:
        with self.SessionLocal() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            plan = session.get(BatchPlan, plan_id)
            if plan is None:
                raise KeyError(f"Plan #{plan_id} not found")

            if plan.status not in {"completed", "partial"}:
                raise StateConflictError(
                    f"Cannot create undo plan: plan #{plan_id} status is '{plan.status}', must be 'completed' or 'partial'"
                )

            active_job = _get_active_execution_job(session, plan_id)
            if active_job is not None:
                raise StateConflictError(
                    f"Cannot create undo plan while plan #{plan_id} has an active execution task #{active_job.id}"
                )

            entries = list(session.scalars(
                select(OperationJournal)
                .where(OperationJournal.plan_id == plan_id, ~_native_recycle_journal())
                .order_by(OperationJournal.sequence.desc(), OperationJournal.id.desc())
            ))
            if not entries:
                if session.scalar(select(OperationJournal.id).where(
                    OperationJournal.plan_id == plan_id, _native_recycle_journal(),
                ).limit(1)) is not None:
                    raise ValueError("文件已移入极空间回收站，需要在极空间恢复")
                raise ValueError(f"Plan #{plan_id} has no completed operations to undo")

            undo_plan = BatchPlan(
                name=f"Undo {plan.name}",
                kind="undo",
                status="draft",
                expected_changes=len(entries),
                metadata_json=json.dumps({
                    "is_undo": True,
                    "undo_of_plan_id": plan_id,
                    "undo_for_plan_id": plan_id,
                    "created_by_user_id": user_id,
                    "source_journal_ids": [e.id for e in entries],
                }, ensure_ascii=False),
                created_at=utcnow(),
            )
            session.add(undo_plan)
            session.flush()

            for seq, entry in enumerate(entries, start=1):
                before = json.loads(entry.before_json or "{}")
                after = json.loads(entry.after_json or "{}")
                meta = {}

                if entry.operation in ("rename", "move"):
                    source_p = after.get("path") or ""
                    target_p = before.get("path") or ""
                    op = entry.operation
                    expected_size = after.get("size") or before.get("size") or 0
                    expected_mtime_ns = 0
                    meta["undo"] = {"source_journal_id": entry.id}
                elif entry.operation == "quarantine":
                    source_p = after.get("quarantine_path") or ""
                    target_p = before.get("path") or ""
                    op = "restore"
                    expected_size = after.get("size") or before.get("size") or 0
                    expected_mtime_ns = 0
                    qid = after.get("quarantine_entry_id")
                    meta["quarantine_entry_id"] = qid
                    meta["source_journal_id"] = entry.id
                    meta["undo"] = {
                        "source_journal_id": entry.id,
                        "quarantine_entry_id": qid,
                    }
                elif entry.operation == "restore":
                    source_p = after.get("restored_path") or before.get("original_path") or ""
                    target_p = None
                    op = "quarantine"
                    expected_size = after.get("size") or before.get("size") or 0
                    expected_mtime_ns = after.get("mtime_ns") or 0
                    meta["undo"] = {
                        "source_journal_id": entry.id,
                        "inverse_of_restore": True,
                    }
                elif entry.operation == "touch":
                    source_p = after.get("path") or before.get("path") or ""
                    target_p = None
                    op = "touch"
                    expected_size = 0
                    expected_mtime_ns = before.get("mtime_ns") or 0
                    meta["undo"] = {"source_journal_id": entry.id}
                elif entry.operation == "rmdir_empty":
                    if after.get("quarantine_path"):
                        source_p = after["quarantine_path"]
                        target_p = before.get("path") or ""
                        op = "restore_empty_dir"
                        expected_size = 0
                        expected_mtime_ns = 0
                        meta["scope_root"] = before.get("scope_root")
                        meta["undo"] = {
                            "source_journal_id": entry.id,
                            "scope_root": before.get("scope_root"),
                        }
                    else:
                        source_p = before.get("scope_root") or ""
                        target_p = before.get("path") or ""
                        op = "mkdir_empty"
                        expected_size = 0
                        expected_mtime_ns = 0
                        meta["scope_root"] = before.get("scope_root")
                        meta["undo"] = {
                            "source_journal_id": entry.id,
                            "structural_only": True,
                            "scope_root": before.get("scope_root"),
                        }
                elif entry.operation == "restore_empty_dir":
                    source_p = after.get("path") or before.get("target_path") or ""
                    target_p = None
                    op = "rmdir_empty"
                    expected_size = 0
                    expected_mtime_ns = 0
                    meta["scope_root"] = before.get("scope_root")
                    meta["undo"] = {"source_journal_id": entry.id}
                elif entry.operation == "mkdir_empty":
                    source_p = after.get("path") or before.get("target_path") or ""
                    target_p = None
                    op = "rmdir_empty"
                    expected_size = 0
                    expected_mtime_ns = 0
                    meta["scope_root"] = before.get("scope_root") or before.get("anchor_path")
                    meta["undo"] = {"source_journal_id": entry.id}
                else:
                    raise ValueError(
                        f"Cannot create undo plan: unsupported operation '{entry.operation}' in journal #{entry.id}"
                    )

                session.add(BatchPlanItem(
                    plan_id=undo_plan.id,
                    sequence=seq,
                    operation=op,
                    source_path=source_p,
                    target_path=target_p,
                    keep_path=None,
                    expected_size=expected_size,
                    expected_mtime_ns=expected_mtime_ns,
                    state="planned",
                    metadata_json=json.dumps(meta, ensure_ascii=False),
                ))

            session.commit()
            return {
                "id": undo_plan.id,
                "name": undo_plan.name,
                "kind": undo_plan.kind,
                "status": undo_plan.status,
                "total_items": len(entries),
            }

    def list_operation_journal(
        self,
        *,
        page: int = 1,
        page_size: int = 50,
        operation: str | None = None,
        plan_id: int | None = None,
        task_id: int | None = None,
    ) -> dict:
        page = max(1, int(page))
        page_size = max(1, min(int(page_size), 500))
        offset = (page - 1) * page_size
        with self.SessionLocal() as session:
            stmt = select(OperationJournal).where(OperationJournal.operation != JOURNAL_WATERMARK)
            if operation:
                stmt = stmt.where(OperationJournal.operation == operation)
            if plan_id is not None:
                stmt = stmt.where(OperationJournal.plan_id == plan_id)
            if task_id is not None:
                stmt = stmt.where(OperationJournal.task_id == task_id)

            total = session.scalar(select(func.count()).select_from(stmt.subquery())) or 0
            rows = list(session.scalars(stmt.order_by(OperationJournal.id.desc()).limit(page_size).offset(offset)))
            items = [
                {
                    "id": r.id,
                    "operation": r.operation,
                    "sequence": r.sequence,
                    "plan_id": r.plan_id,
                    "plan_item_id": r.plan_item_id,
                    "task_id": r.task_id,
                    "user_id": r.user_id,
                    "before": json.loads(r.before_json or "{}"),
                    "after": json.loads(r.after_json or "{}"),
                    "metadata_before": json.loads(r.metadata_before_json or "{}"),
                    "metadata_after": json.loads(r.metadata_after_json or "{}"),
                    "created_at": r.created_at,
                }
                for r in rows
            ]
            return {"items": items, "total": total, "page": page, "page_size": page_size}

    def legacy_plan_summary(self) -> dict:
        with self.SessionLocal() as session:
            plan_count = session.scalar(select(func.count(Plan.id))) or 0
            item_count = session.scalar(select(func.count(PlanItem.id))) or 0
            affected_scan_count = session.scalar(select(func.count(func.distinct(Plan.scan_job_id)))) or 0
            return {
                "plan_count": plan_count,
                "item_count": item_count,
                "affected_scan_count": affected_scan_count,
            }

    def clear_legacy_plans(self) -> dict:
        with self.SessionLocal() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            plan_count = session.scalar(select(func.count(Plan.id))) or 0
            item_count = session.scalar(select(func.count(PlanItem.id))) or 0
            affected_scan_count = session.scalar(select(func.count(func.distinct(Plan.scan_job_id)))) or 0

            session.execute(delete(PlanItem))
            session.execute(delete(Plan))
            session.commit()
            return {
                "deleted_count": plan_count,
                "deleted_item_count": item_count,
                "affected_scan_count": affected_scan_count,
            }

    # ==================== Filesystem Browser API ====================


    def list_directory(
        self,
        path: str | None = None,
        *,
        directories_only: bool = True,
        page: int = 1,
        page_size: int = 100,
        search: str | None = None,
    ) -> dict:
        if not path or not path.strip():
            target_path = self.settings.allowed_roots[0]
        else:
            # An absolute NAS path can end in whitespace that belongs to its basename.
            target_path = Path(path if path.startswith("/") else path.strip())

        safe_path = require_allowed_path(target_path, self.settings.allowed_roots)
        require_unreserved_path(safe_path, self.settings.quarantine_root)

        if not safe_path.exists():
            raise FileNotFoundError(f"Path does not exist: {safe_path}")
        if not safe_path.is_dir():
            raise ValueError(f"Path is not a directory: {safe_path}")

        # Compute parent path if parent is still inside ALLOWED_ROOTS and not identical
        parent_str: str | None = None
        if safe_path.parent != safe_path:
            try:
                parent_safe = require_allowed_path(safe_path.parent, self.settings.allowed_roots)
                if not is_reserved_quarantine_path(parent_safe, self.settings.quarantine_root):
                    # If safe_path was already at one of the allowed roots, do not allow going above it
                    if safe_path not in self.settings.allowed_roots:
                        parent_str = str(parent_safe)
            except ValueError:
                parent_str = None

        search_clean = search.strip().lower() if search and search.strip() else None

        page = max(1, int(page))
        page_size = max(1, min(int(page_size), 500))
        start = (page - 1) * page_size
        end = start + page_size
        limit = end

        heap: list[_MaxHeapCandidate] = []
        total = 0

        try:
            with os.scandir(safe_path) as it:
                for entry in it:
                    if is_reserved_quarantine_path(entry.path, self.settings.quarantine_root):
                        continue
                    name = entry.name
                    if search_clean and search_clean not in name.lower():
                        continue

                    try:
                        is_symlink = entry.is_symlink()
                        if is_symlink:
                            # Symlink destination security check
                            try:
                                resolved = Path(entry.path).resolve()
                                require_allowed_path(resolved, self.settings.allowed_roots)
                            except (ValueError, RuntimeError):
                                continue

                        is_directory = entry.is_dir(follow_symlinks=True)
                    except OSError:
                        continue

                    if directories_only and not is_directory:
                        continue

                    total += 1
                    type_rank = 0 if is_directory else 1
                    # A global search hit must be reachable on the first filtered page,
                    # including names with literal leading/trailing spaces.
                    exact = bool(search and name == search)
                    sort_key = (not exact, type_rank, natural_sort_key(name), name)
                    cand = _MaxHeapCandidate(sort_key, (name, entry.path, is_directory))

                    if len(heap) < limit:
                        heapq.heappush(heap, cand)
                    elif cand.sort_key < heap[0].sort_key:
                        heapq.heapreplace(heap, cand)
        except PermissionError as exc:
            raise PermissionError(f"Permission denied accessing directory: {safe_path}") from exc

        # Sort the bounded top candidates (at most limit items) in ascending natural order
        top_candidates = sorted(heap, key=lambda c: c.sort_key)
        page_candidates = [c.val for c in top_candidates[start:end]]
        has_more = end < total

        # Only construct full item dicts with stat calls for the requested page slice
        items: list[dict] = []
        for name, entry_path, is_dir in page_candidates:
            size: int | None = None
            mtime_ns: int = 0
            try:
                st = os.stat(entry_path, follow_symlinks=False)
                size = st.st_size if not is_dir else None
                mtime_ns = st.st_mtime_ns
            except OSError:
                size = None
                mtime_ns = 0

            items.append({
                "name": name,
                "path": entry_path,
                "type": "directory" if is_dir else "file",
                "size": size,
                "mtime_ns": mtime_ns,
            })

        return {
            "path": str(safe_path),
            "parent": parent_str,
            "items": items,
            "page": page,
            "page_size": page_size,
            "total": total,
            "has_more": has_more,
            "allowed_roots": [str(r) for r in self.settings.allowed_roots],
        }

    # ==================== Favorite Paths API ====================

    def list_favorites(self, user_id: int) -> list[dict]:
        with self.SessionLocal() as session:
            rows = list(
                session.scalars(
                    select(FavoritePath)
                    .where(FavoritePath.user_id == user_id)
                    .order_by(FavoritePath.position.asc(), FavoritePath.created_at.asc())
                )
            )
            results = []
            for r in rows:
                p = Path(r.path)
                try:
                    safe = require_allowed_path(p, self.settings.allowed_roots)
                    exists = safe.exists() and safe.is_dir()
                except ValueError:
                    exists = False

                results.append({
                    "id": r.id,
                    "path": r.path,
                    "label": r.label or p.name,
                    "position": r.position,
                    "exists": exists,
                    "created_at": r.created_at,
                    "updated_at": r.updated_at,
                })
            return results

    def add_favorite(self, user_id: int, path: str, label: str | None = None) -> dict:
        safe = require_allowed_path(path, self.settings.allowed_roots)
        if not safe.exists():
            raise FileNotFoundError(f"Path does not exist: {safe}")
        if not safe.is_dir():
            raise ValueError(f"Path is not a directory: {safe}")

        str_path = str(safe)
        with self.SessionLocal() as session:
            fav = session.scalar(
                select(FavoritePath).where(FavoritePath.user_id == user_id, FavoritePath.path == str_path)
            )
            now = utcnow()
            if fav:
                if label is not None:
                    fav.label = label.strip() or safe.name
                fav.updated_at = now
            else:
                max_pos = session.scalar(
                    select(func.coalesce(func.max(FavoritePath.position), 0)).where(FavoritePath.user_id == user_id)
                ) or 0
                fav = FavoritePath(
                    user_id=user_id,
                    path=str_path,
                    label=(label.strip() if label else None) or safe.name,
                    position=max_pos + 1,
                    created_at=now,
                    updated_at=now,
                )
                session.add(fav)
            session.commit()
            session.refresh(fav)
            return {
                "id": fav.id,
                "path": fav.path,
                "label": fav.label,
                "position": fav.position,
                "exists": True,
                "created_at": fav.created_at,
                "updated_at": fav.updated_at,
            }

    def delete_favorite(self, user_id: int, favorite_id: int) -> bool:
        with self.SessionLocal() as session:
            fav = session.get(FavoritePath, favorite_id)
            if fav is None or fav.user_id != user_id:
                raise KeyError(f"Favorite #{favorite_id} not found")
            session.delete(fav)
            session.commit()
            return True

    # ==================== Recent Paths API ====================

    def list_recent_paths(self, user_id: int, limit: int = 20) -> list[dict]:
        with self.SessionLocal() as session:
            rows = list(
                session.scalars(
                    select(RecentPath)
                    .where(RecentPath.user_id == user_id)
                    .order_by(RecentPath.last_used_at.desc())
                    .limit(limit)
                )
            )
            results = []
            for r in rows:
                p = Path(r.path)
                try:
                    safe = require_allowed_path(p, self.settings.allowed_roots)
                    exists = safe.exists() and safe.is_dir()
                except ValueError:
                    exists = False

                if exists:
                    results.append({
                        "id": r.id,
                        "path": r.path,
                        "last_used_at": r.last_used_at,
                        "exists": True,
                    })
            return results

    def record_recent_paths(self, user_id: int, paths: list[str]) -> list[dict]:
        now = utcnow()
        with self.SessionLocal() as session:
            for raw in paths:
                if not raw or not raw.strip():
                    continue
                try:
                    safe = require_allowed_path(raw if raw.startswith("/") else raw.strip(), self.settings.allowed_roots)
                    if not safe.exists() or not safe.is_dir():
                        continue
                except ValueError:
                    continue

                str_path = str(safe)
                rec = session.scalar(
                    select(RecentPath).where(RecentPath.user_id == user_id, RecentPath.path == str_path)
                )
                if rec:
                    rec.last_used_at = now
                else:
                    session.add(RecentPath(user_id=user_id, path=str_path, last_used_at=now))

            session.commit()

            # Keep only the latest 20 recent paths per user
            all_recent = list(
                session.scalars(
                    select(RecentPath)
                    .where(RecentPath.user_id == user_id)
                    .order_by(RecentPath.last_used_at.desc())
                )
            )
            if len(all_recent) > 20:
                for excess in all_recent[20:]:
                    session.delete(excess)
                session.commit()

        return self.list_recent_paths(user_id, limit=20)

    # =========================================================================
    # Organizer Profiles Service Methods
    # =========================================================================

    @staticmethod
    def _serialize_organizer_profile(profile: OrganizerProfile) -> dict[str, Any]:
        return {
            "id": profile.id,
            "user_id": profile.user_id,
            "slug": profile.slug,
            "builtin_version": profile.builtin_version,
            "name": profile.name,
            "description": profile.description,
            "root": profile.root,
            "recursive": bool(profile.recursive),
            "image_extensions": json.loads(profile.image_extensions or "[]"),
            "video_extensions": json.loads(profile.video_extensions or "[]"),
            "rename_template": profile.rename_template,
            "statistics_template": profile.statistics_template,
            "preserve_tags": json.loads(profile.preserve_tags or "[]"),
            "cleanup_patterns": json.loads(profile.cleanup_patterns or "[]"),
            "numbering_mode": profile.numbering_mode,
            "numbering_start": profile.numbering_start,
            "numbering_padding": profile.numbering_padding,
            "mtime_mode": profile.mtime_mode,
            "mtime_delay_seconds": profile.mtime_delay_seconds,
            "advanced_rules": json.loads(profile.advanced_rules_json or "{}"),
            "is_builtin": bool(profile.is_builtin),
            "created_at": profile.created_at.isoformat() if profile.created_at else None,
            "updated_at": profile.updated_at.isoformat() if profile.updated_at else None,
        }

    def _validate_profile_payload(self, payload: dict[str, Any]) -> dict[str, Any]:
        name = validate_profile_name(payload.get("name"))

        root = payload.get("root")
        if root and str(root).strip():
            safe_root = require_unreserved_path(
                require_allowed_path(str(root).strip(), self.settings.allowed_roots),
                self.settings.quarantine_root,
            )
            clean_root = str(safe_root)
        else:
            clean_root = None

        recursive_raw = payload.get("recursive", False)
        if not isinstance(recursive_raw, bool):
            raise ValueError("recursive 必须为布尔值")
        recursive = recursive_raw

        image_extensions = validate_and_normalize_image_extensions(payload.get("image_extensions"))
        video_extensions = validate_and_normalize_video_extensions(payload.get("video_extensions"))
        rename_template = validate_rename_template(payload.get("rename_template"))
        statistics_template = validate_statistics_template(payload.get("statistics_template"))
        cleanup_patterns = validate_profile_cleanup_patterns(payload.get("cleanup_patterns"))
        clean_tags = normalize_preserve_tags(payload.get("preserve_tags"))

        numbering_mode = str(payload.get("numbering_mode") or "none").strip()
        if numbering_mode not in {"none", "sequential"}:
            raise ValueError("numbering_mode 只支持 'none' 或 'sequential'")

        try:
            numbering_start = max(0, int(payload.get("numbering_start", 1)))
        except (ValueError, TypeError):
            numbering_start = 1

        try:
            numbering_padding = min(10, max(1, int(payload.get("numbering_padding", 3))))
        except (ValueError, TypeError):
            numbering_padding = 3

        mtime_mode = str(payload.get("mtime_mode") or "none").strip()
        if mtime_mode not in {"none", "ordered"}:
            raise ValueError("mtime_mode 只支持 'none' 或 'ordered'")

        raw_mtime_delay = payload.get("mtime_delay_seconds", 2.0)
        if raw_mtime_delay is None:
            raw_mtime_delay = 2.0
        try:
            val = float(raw_mtime_delay)
            if not math.isfinite(val):
                raise ValueError("mtime_delay_seconds 必须为有限数值")
            if val < 0.0 or val > 60.0:
                raise ValueError(f"mtime_delay_seconds 必须在 0 到 60 秒之间，当前值: {val}")
            mtime_delay_seconds = val
        except (ValueError, TypeError) as exc:
            raise ValueError(f"无效的 mtime_delay_seconds (必须在 0 到 60 之间): {exc}") from exc

        advanced_rules = normalize_advanced_rules(
            payload.get("advanced_rules"),
            recursive=recursive,
            mtime_mode=mtime_mode,
        )

        return {
            "name": name,
            "description": str(payload.get("description") or "").strip() or None,
            "root": clean_root,
            "recursive": recursive,
            "image_extensions": json.dumps(image_extensions),
            "video_extensions": json.dumps(video_extensions),
            "rename_template": rename_template,
            "statistics_template": statistics_template,
            "preserve_tags": json.dumps(clean_tags),
            "cleanup_patterns": json.dumps(cleanup_patterns),
            "numbering_mode": numbering_mode,
            "numbering_start": numbering_start,
            "numbering_padding": numbering_padding,
            "mtime_mode": mtime_mode,
            "mtime_delay_seconds": mtime_delay_seconds,
            "advanced_rules_json": json.dumps(advanced_rules, ensure_ascii=False, sort_keys=True),
        }

    def list_organizer_profiles(
        self,
        user_id: int,
        page: int = 1,
        page_size: int = 50,
        search: str | None = None,
    ) -> tuple[list[dict[str, Any]], int]:
        with self.SessionLocal() as session:
            query = select(OrganizerProfile).where(
                (OrganizerProfile.user_id == user_id) | (OrganizerProfile.is_builtin.is_(True))
            )
            if search and search.strip():
                kw = f"%{search.strip()}%"
                query = query.where(
                    OrganizerProfile.name.ilike(kw) | OrganizerProfile.description.ilike(kw)
                )

            total = session.scalar(select(func.count()).select_from(query.subquery())) or 0

            # Sort builtin first, then user profiles by updated_at desc, then name
            query = query.order_by(
                OrganizerProfile.is_builtin.desc(),
                OrganizerProfile.updated_at.desc(),
                OrganizerProfile.name.asc(),
            )
            offset = max(0, (page - 1) * page_size)
            profiles = list(session.scalars(query.offset(offset).limit(page_size)))
            return [self._serialize_organizer_profile(p) for p in profiles], total

    def get_organizer_profile(self, profile_id: int, user_id: int) -> dict[str, Any] | None:
        with self.SessionLocal() as session:
            profile = session.get(OrganizerProfile, profile_id)
            if not profile:
                return None
            if not profile.is_builtin and profile.user_id != user_id:
                raise PermissionError("无权访问其他用户的方案")
            return self._serialize_organizer_profile(profile)

    def create_organizer_profile(self, user_id: int, payload: dict[str, Any]) -> dict[str, Any]:
        validated = self._validate_profile_payload(payload)
        now = utcnow()
        with self.SessionLocal() as session:
            profile = OrganizerProfile(
                user_id=user_id,
                slug=None,
                builtin_version=None,
                is_builtin=False,
                created_at=now,
                updated_at=now,
                **validated,
            )
            session.add(profile)
            session.commit()
            session.refresh(profile)
            return self._serialize_organizer_profile(profile)

    def update_organizer_profile(self, profile_id: int, user_id: int, payload: dict[str, Any]) -> dict[str, Any]:
        with self.SessionLocal() as session:
            profile = session.get(OrganizerProfile, profile_id)
            if not profile:
                raise ValueError(f"方案不存在 (id={profile_id})")
            if profile.is_builtin:
                raise ValueError("系统内置方案禁止直接修改配置，请使用复制功能创建个人副本")
            if profile.user_id != user_id:
                raise PermissionError("无权修改其他用户的方案")

            payload_for_validation = dict(payload)
            if payload_for_validation.get("advanced_rules") is None:
                payload_for_validation["advanced_rules"] = json.loads(profile.advanced_rules_json or "{}")
            validated = self._validate_profile_payload(payload_for_validation)
            for k, v in validated.items():
                setattr(profile, k, v)
            profile.updated_at = utcnow()
            session.commit()
            session.refresh(profile)
            return self._serialize_organizer_profile(profile)

    def delete_organizer_profile(self, profile_id: int, user_id: int) -> None:
        with self.SessionLocal() as session:
            profile = session.get(OrganizerProfile, profile_id)
            if not profile:
                raise ValueError(f"方案不存在 (id={profile_id})")
            if profile.is_builtin:
                raise ValueError("系统内置方案禁止删除")
            if profile.user_id != user_id:
                raise PermissionError("无权删除其他用户的方案")
            session.delete(profile)
            session.commit()

    def clone_organizer_profile(self, profile_id: int, user_id: int) -> dict[str, Any]:
        with self.SessionLocal() as session:
            profile = session.get(OrganizerProfile, profile_id)
            if not profile:
                raise ValueError(f"方案不存在 (id={profile_id})")
            if not profile.is_builtin and profile.user_id != user_id:
                raise PermissionError("无权访问该方案")

            existing_names = set(
                session.scalars(
                    select(OrganizerProfile.name).where(OrganizerProfile.user_id == user_id)
                ).all()
            )

            base_name = profile.name
            clone_name = f"{base_name} - 副本"
            if clone_name in existing_names:
                idx = 2
                while f"{base_name} - 副本 {idx}" in existing_names:
                    idx += 1
                clone_name = f"{base_name} - 副本 {idx}"

            now = utcnow()
            cloned = OrganizerProfile(
                user_id=user_id,
                slug=None,
                builtin_version=None,
                is_builtin=False,
                name=clone_name,
                description=profile.description,
                root=profile.root,
                recursive=profile.recursive,
                image_extensions=profile.image_extensions,
                video_extensions=profile.video_extensions,
                rename_template=profile.rename_template,
                statistics_template=profile.statistics_template,
                preserve_tags=profile.preserve_tags,
                cleanup_patterns=profile.cleanup_patterns,
                numbering_mode=profile.numbering_mode,
                numbering_start=profile.numbering_start,
                numbering_padding=profile.numbering_padding,
                mtime_mode=profile.mtime_mode,
                mtime_delay_seconds=profile.mtime_delay_seconds,
                advanced_rules_json=profile.advanced_rules_json or "{}",
                created_at=now,
                updated_at=now,
            )
            session.add(cloned)
            session.commit()
            session.refresh(cloned)
            return self._serialize_organizer_profile(cloned)

    def export_organizer_profile(self, profile_id: int, user_id: int) -> dict[str, Any]:
        with self.SessionLocal() as session:
            profile = session.get(OrganizerProfile, profile_id)
            if not profile:
                raise ValueError(f"方案不存在 (id={profile_id})")
            if not profile.is_builtin and profile.user_id != user_id:
                raise PermissionError("无权导出该方案")

            return {
                "schema_version": 2,
                "profile": {
                    "name": profile.name,
                    "description": profile.description,
                    "root": profile.root,
                    "recursive": bool(profile.recursive),
                    "image_extensions": json.loads(profile.image_extensions or "[]"),
                    "video_extensions": json.loads(profile.video_extensions or "[]"),
                    "rename_template": profile.rename_template,
                    "statistics_template": profile.statistics_template,
                    "preserve_tags": json.loads(profile.preserve_tags or "[]"),
                    "cleanup_patterns": json.loads(profile.cleanup_patterns or "[]"),
                    "numbering_mode": profile.numbering_mode,
                    "numbering_start": profile.numbering_start,
                    "numbering_padding": profile.numbering_padding,
                    "mtime_mode": profile.mtime_mode,
                    "mtime_delay_seconds": profile.mtime_delay_seconds,
                    "advanced_rules": json.loads(profile.advanced_rules_json or "{}"),
                },
            }

    def import_organizer_profile(self, user_id: int, payload: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(payload, dict):
            raise ValueError("导入格式无效")

        schema_version = payload.get("schema_version")
        if schema_version not in {1, 2}:
            raise ValueError(f"不支持的 Schema 版本: {schema_version}，仅支持版本 1 或 2")

        extra_top_level = set(payload.keys()) - {"schema_version", "profile"}
        if extra_top_level:
            raise ValueError(f"导入数据包含未知顶层字段: {', '.join(sorted(extra_top_level))}")

        p_data = payload.get("profile")
        if not isinstance(p_data, dict):
            raise ValueError("导入缺少有效的 'profile' 对象")

        forbidden_keys = {"id", "user_id", "is_builtin", "slug", "builtin_version", "created_at", "updated_at"}
        found_forbidden = forbidden_keys.intersection(p_data.keys())
        if found_forbidden:
            raise ValueError(f"导入配置包含禁止字段: {', '.join(sorted(found_forbidden))}")

        allowed_keys = {
            "name",
            "description",
            "root",
            "recursive",
            "image_extensions",
            "video_extensions",
            "rename_template",
            "statistics_template",
            "preserve_tags",
            "cleanup_patterns",
            "numbering_mode",
            "numbering_start",
            "numbering_padding",
            "mtime_mode",
            "mtime_delay_seconds",
        }
        if schema_version == 2:
            allowed_keys.add("advanced_rules")
        unknown_keys = set(p_data.keys()) - allowed_keys
        if unknown_keys:
            raise ValueError(f"导入配置包含未知字段: {', '.join(sorted(unknown_keys))}")

        validated = self._validate_profile_payload(p_data)

        # Disambiguate name if already exists
        with self.SessionLocal() as session:
            existing_names = set(
                session.scalars(
                    select(OrganizerProfile.name).where(OrganizerProfile.user_id == user_id)
                ).all()
            )
            name = validated["name"]
            if name in existing_names:
                idx = 2
                while f"{name} - 导入 {idx}" in existing_names:
                    idx += 1
                validated["name"] = f"{name} - 导入 {idx}"

            now = utcnow()
            imported = OrganizerProfile(
                user_id=user_id,
                slug=None,
                builtin_version=None,
                is_builtin=False,
                created_at=now,
                updated_at=now,
                **validated,
            )
            session.add(imported)
            session.commit()
            session.refresh(imported)
            return self._serialize_organizer_profile(imported)

    def preview_organizer_profile(
        self,
        profile_id: int,
        user_id: int,
        root_override: str | None = None,
        page: int = 1,
        page_size: int = 100,
        only_changed: bool = False,
        only_conflicts: bool = False,
        snapshot_id: str | None = None,
    ) -> dict[str, Any]:
        with self.SessionLocal() as session:
            profile = session.get(OrganizerProfile, profile_id)
            if not profile:
                raise ValueError(f"方案不存在 (id={profile_id})")
            if not profile.is_builtin and profile.user_id != user_id:
                raise PermissionError("无权访问该方案")

            target_root = (root_override or profile.root or "").strip()
            if not target_root:
                raise ValueError("未指定整理根目录，请在请求或配置中提供 root")

            safe_root = require_unreserved_path(
                require_allowed_path(target_root, self.settings.allowed_roots),
                self.settings.quarantine_root,
            )

            now = time.time()
            # Clean expired snapshots (> 600s)
            with self._preview_snapshots_lock:
                expired_keys = [
                    k for k, v in list(self._preview_snapshots.items())
                    if now - v.get("created_at", 0) > 600
                ]
                for k in expired_keys:
                    self._preview_snapshots.pop(k, None)
                cached = self._preview_snapshots.get(snapshot_id) if snapshot_id else None

            profile_revision = profile.updated_at.isoformat() if profile.updated_at else None
            if (
                cached
                and cached.get("profile_id") == profile.id
                and cached.get("root") == str(safe_root)
                and cached.get("profile_revision") == profile_revision
            ):
                summary = cached["summary"]
                proposals = cached["proposals"]
                preview_digest = cached["preview_digest"]
                source_snapshot_digest = cached["source_snapshot_digest"]
                advanced_enabled = bool(cached.get("advanced_enabled", False))
                structural_required = bool(cached.get("structural_required", False))
                active_snapshot_id = snapshot_id
            else:
                image_extensions = json.loads(profile.image_extensions or "[]")
                video_extensions = json.loads(profile.video_extensions or "[]")
                preserve_tags = json.loads(profile.preserve_tags or "[]")
                cleanup_patterns = json.loads(profile.cleanup_patterns or "[]")
                advanced_rules = json.loads(profile.advanced_rules_json or "{}")

                policy = session.get(FilterPolicy, 1)
                if policy and policy.exclude_dir_names_json:
                    try:
                        exclude_dir_names = json.loads(policy.exclude_dir_names_json)
                    except Exception:
                        exclude_dir_names = list(DEFAULT_EXCLUDE_DIR_NAMES)
                else:
                    exclude_dir_names = list(DEFAULT_EXCLUDE_DIR_NAMES)

                quarantine_ex = [self.settings.quarantine_root] if getattr(self.settings, "quarantine_root", None) else None
                compilation = compile_organizer_preview(
                    safe_root,
                    allowed_roots=self.settings.allowed_roots,
                    quarantine_root=self.settings.quarantine_root,
                    image_extensions=image_extensions,
                    video_extensions=video_extensions,
                    rename_template=profile.rename_template,
                    statistics_template=profile.statistics_template,
                    preserve_tags=preserve_tags,
                    cleanup_patterns=cleanup_patterns,
                    numbering_mode=profile.numbering_mode,
                    numbering_start=profile.numbering_start,
                    numbering_padding=profile.numbering_padding,
                    mtime_mode=profile.mtime_mode,
                    mtime_delay_seconds=profile.mtime_delay_seconds,
                    recursive=profile.recursive,
                    advanced_rules=advanced_rules,
                    excluded_roots=quarantine_ex,
                    exclude_dir_names=exclude_dir_names,
                )
                summary = compilation.summary
                proposals = list(compilation.proposals)
                preview_digest = compilation.preview_digest
                source_snapshot_digest = compilation.source_snapshot_digest
                advanced_enabled = compilation.advanced_enabled
                structural_required = compilation.structural_required
                active_snapshot_id = uuid4().hex
                with self._preview_snapshots_lock:
                    # Keep at most 32 snapshots; drop the oldest first.
                    while len(self._preview_snapshots) >= 32:
                        oldest = min(
                            self._preview_snapshots,
                            key=lambda key: self._preview_snapshots[key].get("created_at", 0),
                        )
                        self._preview_snapshots.pop(oldest, None)
                    self._preview_snapshots[active_snapshot_id] = {
                        "created_at": now,
                        "profile_id": profile.id,
                        "profile_revision": profile_revision,
                        "root": str(safe_root),
                        "summary": summary,
                        "proposals": proposals,
                        "preview_digest": preview_digest,
                        "source_snapshot_digest": source_snapshot_digest,
                        "advanced_enabled": advanced_enabled,
                        "structural_required": structural_required,
                    }

            # Filtering
            filtered = proposals
            if only_changed:
                filtered = [p for p in filtered if p.changed]
            if only_conflicts:
                filtered = [p for p in filtered if p.conflict]

            total = len(filtered)
            start = max(0, (page - 1) * page_size)
            end = start + page_size
            page_proposals = filtered[start:end]

            return {
                "snapshot_id": active_snapshot_id,
                "profile_id": profile.id,
                "profile_name": profile.name,
                "root": str(safe_root),
                "summary": summary,
                "proposals": [p.to_dict() for p in page_proposals],
                "preview_digest": preview_digest,
                "source_snapshot_digest": source_snapshot_digest,
                "advanced_enabled": advanced_enabled,
                "structural_required": structural_required,
                "page": page,
                "page_size": page_size,
                "total": total,
            }

    def _persist_organizer_advanced_rename_plan(
        self,
        *,
        profile: OrganizerProfile,
        safe_root: Path,
        compilation,
        items: list[dict[str, Any]],
    ) -> BatchPlan:
        plan_kind = f"organizer-advanced-{profile.slug or profile.id}"
        plan_name = f"整理计划 - {profile.name}"
        plan_metadata = {
            "is_organizer": True,
            "organizer_advanced": True,
            "organizer_stage": "rename",
            "organizer_profile_id": profile.id,
            "organizer_profile_name": profile.name,
            "root": str(safe_root),
            "advanced_rules_version": 1,
            "advanced_rules": compilation.advanced_rules,
            "config_digest": compilation.config_digest,
            "source_snapshot_digest": compilation.source_snapshot_digest,
            "preview_digest": compilation.preview_digest,
            "mtime_delay_seconds": profile.mtime_delay_seconds,
        }

        proposal_by_source = {
            proposal.source: proposal
            for proposal in compilation.proposals
            if proposal.proposal_type != "wrapper_collapse"
        }

        with self.SessionLocal() as write_session:
            plan = BatchPlan(
                name=plan_name,
                kind=plan_kind,
                status="draft",
                expected_changes=len(items),
                expected_reclaim_bytes=0,
                metadata_json=json.dumps(plan_metadata, ensure_ascii=False, sort_keys=True),
            )
            write_session.add(plan)
            write_session.flush()

            for sequence, raw in enumerate(items, start=1):
                operation = raw["operation"]
                source = require_unreserved_path(
                    require_allowed_path(raw["source"], self.settings.allowed_roots),
                    self.settings.quarantine_root,
                )
                raw_target = raw.get("target")
                target = (
                    str(
                        validate_mutation_destination(
                            raw_target,
                            self.settings.allowed_roots,
                            quarantine_root=self.settings.quarantine_root,
                        )
                    )
                    if raw_target
                    else None
                )

                proposal = proposal_by_source.get(str(source))
                item_metadata: dict[str, Any] = {
                    "organizer_advanced": True,
                    "organizer_stage": "rename",
                    "preview_digest": compilation.preview_digest,
                    "source_snapshot_digest": compilation.source_snapshot_digest,
                    "proposal_type": proposal.proposal_type if proposal else "touch",
                    "object_type": proposal.object_type if proposal else "directory",
                    "proposal_metadata": proposal.metadata if proposal else {},
                }

                if operation == "rename":
                    generated_snapshot = capture_source_snapshot(
                        source,
                        allowed_roots=self.settings.allowed_roots,
                        quarantine_root=self.settings.quarantine_root,
                    )
                    item_metadata["organizer_generated_snapshot"] = generated_snapshot

                write_session.add(
                    BatchPlanItem(
                        plan_id=plan.id,
                        sequence=int(raw.get("sequence", sequence)),
                        operation=operation,
                        source_path=str(source),
                        target_path=target,
                        keep_path=None,
                        expected_size=0,
                        expected_mtime_ns=0,
                        expected_device=0,
                        expected_inode=0,
                        expected_hash=None,
                        state="planned",
                        metadata_json=json.dumps(item_metadata, ensure_ascii=False, sort_keys=True),
                    )
                )

            write_session.commit()
            write_session.refresh(plan)
            return plan

    def _persist_organizer_advanced_structural_plan(
        self,
        *,
        profile: OrganizerProfile,
        safe_root: Path,
        compilation,
        structural,
    ) -> BatchPlan:
        plan_kind = f"organizer-advanced-structural-{profile.slug or profile.id}"
        plan_name = f"整理结构计划 - {profile.name}"
        plan_metadata = {
            "source": "organizer",
            "is_organizer": True,
            "organizer_advanced": True,
            "organizer_stage": "structural",
            "organizer_structural_action": ORGANIZER_STRUCTURAL_ACTION,
            "organizer_profile_id": profile.id,
            "organizer_profile_name": profile.name,
            "root": str(safe_root),
            "advanced_rules_version": 1,
            "advanced_rules": compilation.advanced_rules,
            "config_digest": compilation.config_digest,
            "source_snapshot_digest": compilation.source_snapshot_digest,
            "preview_digest": compilation.preview_digest,
            "structural_digest": structural.structural_digest,
            "structural_candidates": list(structural.candidate_rows),
        }

        with self.SessionLocal() as write_session:
            plan = BatchPlan(
                name=plan_name,
                kind=plan_kind,
                status="draft",
                expected_changes=len(structural.operations),
                expected_reclaim_bytes=0,
                metadata_json=json.dumps(plan_metadata, ensure_ascii=False, sort_keys=True),
            )
            write_session.add(plan)
            write_session.flush()

            for raw in structural.operations:
                source = require_unreserved_path(
                    require_allowed_path(raw["source"], self.settings.allowed_roots),
                    self.settings.quarantine_root,
                )
                raw_target = raw.get("target")
                target = (
                    str(
                        validate_mutation_destination(
                            raw_target,
                            self.settings.allowed_roots,
                            quarantine_root=self.settings.quarantine_root,
                        )
                    )
                    if raw_target
                    else None
                )
                item_metadata = {
                    key: value
                    for key, value in raw.items()
                    if key not in {"source", "target", "operation", "sequence"}
                }
                item_metadata.update({
                    "organizer_advanced": True,
                    "organizer_stage": "structural",
                    "organizer_structural_action": ORGANIZER_STRUCTURAL_ACTION,
                    "preview_only": False,
                })
                write_session.add(
                    BatchPlanItem(
                        plan_id=plan.id,
                        sequence=int(raw["sequence"]),
                        operation=raw["operation"],
                        source_path=str(source),
                        target_path=target,
                        keep_path=None,
                        expected_size=0,
                        expected_mtime_ns=0,
                        expected_device=0,
                        expected_inode=0,
                        expected_hash=None,
                        state="planned",
                        metadata_json=json.dumps(item_metadata, ensure_ascii=False, sort_keys=True),
                    )
                )

            write_session.commit()
            write_session.refresh(plan)
            return plan

    @staticmethod
    def _load_exclude_dir_names(session) -> list[str]:
        policy = session.get(FilterPolicy, 1)
        if policy and policy.exclude_dir_names_json:
            try:
                return list(json.loads(policy.exclude_dir_names_json))
            except Exception:
                return list(DEFAULT_EXCLUDE_DIR_NAMES)
        return list(DEFAULT_EXCLUDE_DIR_NAMES)

    def create_organizer_plan(
        self,
        profile_id: int,
        user_id: int,
        root_override: str | None = None,
        include_touch: bool = True,
        expected_preview_digest: str | None = None,
    ) -> BatchPlan:
        with self.SessionLocal() as session:
            profile = session.get(OrganizerProfile, profile_id)
            if not profile:
                raise ValueError(f"方案不存在 (id={profile_id})")
            if not profile.is_builtin and profile.user_id != user_id:
                raise PermissionError("无权访问该方案")

            target_root = (root_override or profile.root or "").strip()
            if not target_root:
                raise ValueError("未指定整理根目录，请在请求或配置中提供 root")

            safe_root = require_unreserved_path(
                require_allowed_path(target_root, self.settings.allowed_roots),
                self.settings.quarantine_root,
            )

            image_extensions = json.loads(profile.image_extensions or "[]")
            video_extensions = json.loads(profile.video_extensions or "[]")
            preserve_tags = json.loads(profile.preserve_tags or "[]")
            cleanup_patterns = json.loads(profile.cleanup_patterns or "[]")
            quarantine_ex = [self.settings.quarantine_root] if getattr(self.settings, "quarantine_root", None) else None

            advanced_rules = json.loads(profile.advanced_rules_json or "{}")
            if advanced_rules_enabled(advanced_rules):
                if not expected_preview_digest:
                    raise ValueError("Organizer Advanced Rules 生成计划必须提供 expected_preview_digest")

                exclude_dir_names = self._load_exclude_dir_names(session)

                compilation = compile_organizer_preview(
                    safe_root,
                    allowed_roots=self.settings.allowed_roots,
                    quarantine_root=self.settings.quarantine_root,
                    image_extensions=image_extensions,
                    video_extensions=video_extensions,
                    rename_template=profile.rename_template,
                    statistics_template=profile.statistics_template,
                    preserve_tags=preserve_tags,
                    cleanup_patterns=cleanup_patterns,
                    numbering_mode=profile.numbering_mode,
                    numbering_start=profile.numbering_start,
                    numbering_padding=profile.numbering_padding,
                    mtime_mode=profile.mtime_mode,
                    mtime_delay_seconds=profile.mtime_delay_seconds,
                    recursive=profile.recursive,
                    advanced_rules=advanced_rules,
                    excluded_roots=quarantine_ex,
                    exclude_dir_names=exclude_dir_names,
                )

                if compilation.preview_digest.lower() != expected_preview_digest.lower():
                    raise ValueError(
                        "Organizer Preview 已变化，禁止生成计划；请重新 Preview 后再试"
                    )

                if compilation.summary.get("conflicts", 0) > 0:
                    conflict_reasons = [
                        proposal.conflict_reason
                        for proposal in compilation.proposals
                        if proposal.conflict and proposal.conflict_reason
                    ]
                    raise ValueError(
                        f"存在 {compilation.summary['conflicts']} 个冲突项，禁止生成计划: "
                        f"{'; '.join(conflict_reasons[:3])}"
                    )

                if compilation.structural_required:
                    structural = compile_organizer_structural_stage(
                        safe_root,
                        proposals=compilation.proposals,
                        allowed_roots=self.settings.allowed_roots,
                        quarantine_root=self.settings.quarantine_root,
                        preview_digest=compilation.preview_digest,
                        source_snapshot_digest=compilation.source_snapshot_digest,
                    )
                    if not structural.operations:
                        raise ValueError(
                            "Organizer Stage A 没有可执行的结构操作；请重新 Preview"
                        )
                    return self._persist_organizer_advanced_structural_plan(
                        profile=profile,
                        safe_root=safe_root,
                        compilation=compilation,
                        structural=structural,
                    )

                rename_proposals = [
                    proposal
                    for proposal in compilation.proposals
                    if proposal.proposal_type != "wrapper_collapse"
                ]
                items, cycle_sources = plan_organizer_operations(
                    rename_proposals,
                    include_touch=False,
                    mtime_mode=profile.mtime_mode,
                )
                if cycle_sources:
                    raise ValueError(
                        "检测到循环重命名依赖，禁止生成计划: "
                        + ", ".join(sorted(cycle_sources))
                    )

                if include_touch and profile.mtime_mode == "ordered":
                    directory_proposals = [
                        proposal
                        for proposal in rename_proposals
                        if proposal.object_type == "directory"
                    ]
                    touch_plan, touch_cycles = plan_organizer_operations(
                        directory_proposals,
                        include_touch=True,
                        mtime_mode=profile.mtime_mode,
                    )
                    if touch_cycles:
                        raise ValueError(
                            "检测到目录时间排序循环依赖，禁止生成计划: "
                            + ", ".join(sorted(touch_cycles))
                        )
                    touch_items = [
                        item for item in touch_plan if item.get("operation") == "touch"
                    ]
                    next_sequence = len(items) + 1
                    for item in touch_items:
                        item["sequence"] = next_sequence
                        next_sequence += 1
                    items.extend(touch_items)

                if not items:
                    raise ValueError("当前没有需要执行的操作")

                return self._persist_organizer_advanced_rename_plan(
                    profile=profile,
                    safe_root=safe_root,
                    compilation=compilation,
                    items=items,
                )

            # The preview applies the global excluded directory names
            # (@eaDir, .git, #recycle, ...). The plan must see the same tree,
            # otherwise it can rename things the user never saw in preview.
            exclude_dir_names = self._load_exclude_dir_names(session)
            if expected_preview_digest:
                legacy_compilation = compile_organizer_preview(
                    safe_root,
                    allowed_roots=self.settings.allowed_roots,
                    quarantine_root=self.settings.quarantine_root,
                    image_extensions=image_extensions,
                    video_extensions=video_extensions,
                    rename_template=profile.rename_template,
                    statistics_template=profile.statistics_template,
                    preserve_tags=preserve_tags,
                    cleanup_patterns=cleanup_patterns,
                    numbering_mode=profile.numbering_mode,
                    numbering_start=profile.numbering_start,
                    numbering_padding=profile.numbering_padding,
                    mtime_mode=profile.mtime_mode,
                    mtime_delay_seconds=profile.mtime_delay_seconds,
                    recursive=profile.recursive,
                    advanced_rules=advanced_rules,
                    excluded_roots=quarantine_ex,
                    exclude_dir_names=exclude_dir_names,
                )
                if legacy_compilation.preview_digest.lower() != expected_preview_digest.lower():
                    raise ValueError(
                        "Organizer Preview 已变化，禁止生成计划；请重新 Preview 后再试"
                    )
            summary, proposals = generate_organizer_proposals(
                safe_root,
                allowed_roots=self.settings.allowed_roots,
                image_extensions=image_extensions,
                video_extensions=video_extensions,
                rename_template=profile.rename_template,
                statistics_template=profile.statistics_template,
                preserve_tags=preserve_tags,
                cleanup_patterns=cleanup_patterns,
                numbering_mode=profile.numbering_mode,
                numbering_start=profile.numbering_start,
                numbering_padding=profile.numbering_padding,
                mtime_mode=profile.mtime_mode,
                mtime_delay_seconds=profile.mtime_delay_seconds,
                recursive=profile.recursive,
                excluded_roots=quarantine_ex,
                exclude_dir_names=exclude_dir_names,
            )

            if summary["conflicts"] > 0:
                conflict_reasons = [p.conflict_reason for p in proposals if p.conflict and p.conflict_reason]
                raise ValueError(f"存在 {summary['conflicts']} 个冲突项，禁止生成计划: {'; '.join(conflict_reasons[:3])}")

            items, cycle_sources = plan_organizer_operations(
                proposals,
                include_touch=include_touch,
                mtime_mode=profile.mtime_mode,
            )
            if cycle_sources:
                raise ValueError(f"检测到循环重命名依赖，禁止生成计划: {', '.join(sorted(cycle_sources))}")

            if not items:
                raise ValueError("当前没有需要执行的操作")

            plan_kind = f"organizer-{profile.slug or profile.id}"
            plan_name = f"整理计划 - {profile.name}"
            metadata = {
                "is_organizer": True,
                "organizer_profile_id": profile.id,
                "mtime_delay_seconds": profile.mtime_delay_seconds,
            }
            return self.create_plan(name=plan_name, kind=plan_kind, items=items, metadata=metadata)

    # Quarantine Core Engine
    def reconcile_quarantine_entry(self, entry_id: int) -> dict:
        with self.SessionLocal() as session:
            entry = session.get(QuarantineEntry, entry_id)
            if not entry:
                raise KeyError(f"Quarantine entry #{entry_id} not found")
            if entry.state != "preparing":
                return {
                    "id": entry.id,
                    "state": entry.state,
                    "reconciled": False,
                    "reason": f"Entry in state '{entry.state}', not 'preparing'",
                }
            if entry.tx_phase is not None or entry.authoritative_anchor_path is not None:
                return {
                    "id": entry.id,
                    "state": entry.state,
                    "reconciled": False,
                    "reason": "Deferred transactional entry to worker reconciliation",
                }

            policy = session.scalar(select(DataLifecyclePolicy).where(DataLifecyclePolicy.id == 1))
            retention_days = policy.quarantine_retention_days if policy else 0

            src = Path(entry.original_path)
            tgt = Path(entry.quarantine_path) if entry.quarantine_path else None
            tgt_exists = tgt.exists() if (tgt and str(tgt)) else False
            src_exists = src.exists()
            now = utcnow()

            # Case A: source exists, target missing -> abandoned
            if src_exists and not tgt_exists:
                entry.state = "abandoned"
                entry.updated_at = now
                entry.last_error = "Crash reconciliation: source exists, target missing (move never completed)"
            # Case B: source missing, target exists -> finalize active
            elif not src_exists and tgt_exists:
                st = tgt.stat()
                entry.size = st.st_size
                if tgt.is_dir():
                    entry.content_hash = None
                else:
                    entry.content_hash = safe_quarantine_hash(tgt)
                entry.mtime_ns = getattr(st, "st_mtime_ns", int(st.st_mtime * 1e9))
                entry.device = st.st_dev
                entry.inode = st.st_ino
                entry.quarantined_at = now
                if retention_days > 0:
                    entry.expires_at = now + timedelta(days=retention_days)
                else:
                    entry.expires_at = None
                entry.state = "active"
                entry.updated_at = now
            # Case C: source exists, target exists -> inconsistent
            elif src_exists and tgt_exists:
                entry.state = "inconsistent"
                entry.updated_at = now
                entry.last_error = "Crash reconciliation: both source and target exist"
            # Case D: neither exists -> inconsistent
            else:
                entry.state = "inconsistent"
                entry.updated_at = now
                entry.last_error = "Crash reconciliation: neither source nor target exists"

            session.commit()
            return {
                "id": entry.id,
                "state": entry.state,
                "content_hash": entry.content_hash,
                "reconciled": True,
            }

    def reconcile_all_preparing_entries(self) -> list[dict]:
        with self.SessionLocal() as session:
            preparing_ids = list(
                session.scalars(
                    select(QuarantineEntry.id)
                    .where(QuarantineEntry.state == "preparing")
                    .order_by(QuarantineEntry.id.asc())
                )
            )
        return [self.reconcile_quarantine_entry(eid) for eid in preparing_ids]

    def reconcile_startup_entries(self) -> list[dict]:
        try:
            with self.SessionLocal() as session:
                transitional_ids = list(
                    session.scalars(
                        select(QuarantineEntry.id)
                        .where(QuarantineEntry.state.in_(["preparing", "restoring", "purging"]))
                        .order_by(QuarantineEntry.id.asc())
                    )
                )
        except Exception:
            return []

        results = []
        for eid in transitional_ids:
            try:
                res = self._reconcile_single_transitional_entry(eid)
                results.append(res)
            except Exception as ex:
                results.append({"id": eid, "reconciled": False, "error": str(ex)})
        return results

    def _reconcile_single_transitional_entry(self, entry_id: int) -> dict:
        with self.SessionLocal() as session:
            entry = session.get(QuarantineEntry, entry_id)
            if not entry:
                return {"id": entry_id, "reconciled": False, "reason": "Not found"}
            if entry.tx_phase is not None or entry.authoritative_anchor_path is not None:
                return {
                    "id": entry.id,
                    "state": entry.state,
                    "reconciled": False,
                    "reason": "Deferred transactional entry to worker reconciliation",
                }
            if entry.state == "preparing":
                return self.reconcile_quarantine_entry(entry_id)
            elif entry.state == "restoring":
                tgt = Path(entry.quarantine_path) if entry.quarantine_path else None
                tgt_exists = (tgt.exists() or tgt.is_symlink()) if (tgt and str(tgt)) else False
                now = utcnow()
                if tgt_exists:
                    entry.state = "active"
                    entry.updated_at = now
                    entry.last_error = "Startup reconciliation: restored target still in quarantine; reset to active"
                else:
                    entry.state = "inconsistent"
                    entry.updated_at = now
                    entry.last_error = "Startup reconciliation: target missing during restore"
                session.commit()
                return {"id": entry.id, "state": entry.state, "reconciled": True}
            elif entry.state == "purging":
                tgt = Path(entry.quarantine_path) if entry.quarantine_path else None
                tgt_exists = (tgt.exists() or tgt.is_symlink()) if (tgt and str(tgt)) else False
                now = utcnow()
                if tgt_exists:
                    entry.state = "active"
                    entry.updated_at = now
                    entry.last_error = "Startup reconciliation: purged target still in quarantine; reset to active"
                else:
                    entry.state = "purged"
                    entry.purged_at = entry.purged_at or now
                    entry.updated_at = now
                session.commit()
                return {"id": entry.id, "state": entry.state, "reconciled": True}
            else:
                return {"id": entry.id, "state": entry.state, "reconciled": False, "reason": f"Entry state {entry.state} not transitional"}

    def restore_quarantine_entry(
        self,
        entry_id: int,
        *,
        conflict_policy: str | None = None,
        conflict_strategy: str | None = None,
        custom_target: str | None = None,
        user_id: int | None = None,
        worker_id: str | None = None,
    ) -> dict:
        policy = conflict_policy or conflict_strategy or "skip"
        if policy not in {"skip", "rename", "manual"}:
            raise ValueError(f"Invalid conflict_policy: {policy}. Must be 'skip', 'rename', or 'manual'.")
        conflict_policy = policy

        if not self.settings.allow_mutation:
            raise ValueError("Filesystem mutation is disabled")

        with self.SessionLocal() as session:
            entry = session.get(QuarantineEntry, entry_id)
            if not entry:
                raise KeyError(f"Quarantine entry #{entry_id} not found")

            if entry.tx_phase is not None or entry.authoritative_anchor_path is not None:
                if not worker_id or not str(worker_id).strip():
                    raise RestoreRequiresPlanError("Transactional restore requires valid worker authority / lease; direct unauthenticated API mutation is forbidden")
                if custom_target:
                    from app.path_safety import validate_mutation_destination
                    validate_mutation_destination(
                        custom_target,
                        allowed_roots=self.settings.allowed_roots,
                        quarantine_root=self.settings.quarantine_root,
                    )
                dest_str = custom_target or entry.original_path
                if entry.transaction_mode == "cross_storage_transactional":
                    from app.quarantine.cross_storage import execute_cross_storage_restore
                    execute_cross_storage_restore(
                        self.SessionLocal,
                        entry_id,
                        worker_id,
                        allowed_roots=self.settings.allowed_roots,
                        quarantine_root=self.settings.quarantine_root,
                        destination=dest_str,
                    )
                else:
                    from app.quarantine.restore import execute_transactional_restore
                    execute_transactional_restore(
                        self.SessionLocal,
                        entry_id,
                        worker_id=worker_id,
                        allowed_roots=self.settings.allowed_roots,
                        quarantine_root=self.settings.quarantine_root,
                        custom_target=custom_target,
                    )
                session.refresh(entry)
                return {
                    "id": entry.id,
                    "state": entry.state,
                    "status": "succeeded" if entry.state == "restored" else entry.state,
                    "restored_to_path": dest_str,
                }

            target, dest = validate_restore_destination_intent(
                entry,
                allowed_roots=self.settings.allowed_roots,
                quarantine_root=self.settings.quarantine_root,
                custom_target=custom_target,
                conflict_policy=conflict_policy,
            )
            expected_size = entry.size
            expected_hash = entry.content_hash

            # Check conflict
            if dest.exists() or dest.is_symlink():
                if conflict_policy == "skip":
                    return {
                        "id": entry.id,
                        "state": "skipped",
                        "status": "skipped",
                        "reason": f"Destination already exists: {dest}",
                        "restored_to_path": None,
                    }
                elif conflict_policy == "rename":
                    dest = build_restore_rename_path(dest, entry_id=entry.id)
                elif conflict_policy == "manual":
                    raise ValueError(f"Manual destination already exists: {dest}")

            # Transition state to restoring. Compare-and-set on 'active' so
            # two concurrent requests (double click, two tabs) cannot both
            # claim the entry and overwrite each other's final state.
            self._claim_quarantine_entry(session, entry_id, "restoring")

        # Phase 2: Outside DB write transaction - verify source integrity
        try:
            verified_stat = verify_quarantine_source_integrity(target, expected_size, expected_hash)
        except (StateConflictError, ValueError) as exc:
            with self.SessionLocal() as session:
                entry = session.get(QuarantineEntry, entry_id)
                if entry:
                    entry.state = "inconsistent"
                    entry.last_error = str(exc)
                    entry.updated_at = utcnow()
                    session.commit()
            raise

        # Ensure parent exists
        dest.parent.mkdir(parents=True, exist_ok=True)

        try:
            assert_source_unmodified(target, verified_stat)
            from app.fs_ops import rename_noreplace
            rename_noreplace(target, dest)
        except ValueError as exc:
            with self.SessionLocal() as session:
                entry = session.get(QuarantineEntry, entry_id)
                if entry:
                    entry.state = "inconsistent"
                    entry.last_error = str(exc)
                    entry.updated_at = utcnow()
                    session.commit()
            raise
        except FileExistsError:
            with self.SessionLocal() as session:
                entry = session.get(QuarantineEntry, entry_id)
                if entry:
                    entry.state = "active"
                    entry.last_error = f"Destination already exists: {dest}"
                    entry.updated_at = utcnow()
                    session.commit()
            if conflict_policy == "skip":
                return {
                    "id": entry_id,
                    "state": "skipped",
                    "status": "skipped",
                    "reason": f"Destination already exists: {dest}",
                    "restored_to_path": None,
                }
            raise ValueError(f"Destination already exists: {dest}")
        except OSError as exc:
            with self.SessionLocal() as session:
                entry = session.get(QuarantineEntry, entry_id)
                if entry:
                    entry.state = "active"
                    entry.last_error = str(exc)
                    entry.updated_at = utcnow()
                    session.commit()
            if exc.errno == errno.EXDEV:
                raise RuntimeError("Cross-filesystem restore is not supported")
            raise

        # Transition state to restored
        now = utcnow()
        dest_stat = dest.stat(follow_symlinks=False)
        res_stat = {
            "object_type": "file",
            "size": dest_stat.st_size,
            "mtime_ns": getattr(dest_stat, "st_mtime_ns", int(dest_stat.st_mtime * 1e9)),
            "device": getattr(dest_stat, "st_dev", 0),
            "inode": getattr(dest_stat, "st_ino", 0),
        }

        with self.SessionLocal() as session:
            entry = session.get(QuarantineEntry, entry_id)
            entry.state = "restored"
            entry.restore_target_path = str(dest)
            entry.restore_device = int(dest_stat.st_dev)
            entry.restore_inode = int(dest_stat.st_ino)
            entry.restore_mtime_ns = int(getattr(dest_stat, "st_mtime_ns", dest_stat.st_mtime * 1e9))
            entry.restored_at = now
            entry.updated_at = now

            session.add(OperationJournal(
                operation="restore",
                sequence=1,
                plan_id=None,
                plan_item_id=None,
                task_id=None,
                user_id=user_id,
                before_json=json.dumps({
                    "quarantine_path": str(target),
                    "quarantine_entry_id": entry.id,
                    "original_path": entry.original_path,
                }, ensure_ascii=False),
                after_json=json.dumps({
                    "restored_path": str(dest),
                    "size": dest_stat.st_size,
                    "mtime_ns": getattr(dest_stat, "st_mtime_ns", int(dest_stat.st_mtime * 1e9)),
                }, ensure_ascii=False),
                metadata_before_json=json.dumps(verified_stat, ensure_ascii=False),
                metadata_after_json=json.dumps(res_stat, ensure_ascii=False),
                created_at=now,
            ))
            session.add(AuditEvent(
                operation="quarantine.restore",
                path=str(dest),
                result="restored",
                details_json=json.dumps({
                    "quarantine_entry_id": entry.id,
                    "original_path": entry.original_path,
                    "quarantine_path": entry.quarantine_path,
                    "restored_to_path": str(dest),
                    "conflict_policy": conflict_policy,
                }, ensure_ascii=False),
            ))
            session.commit()
            return {
                "id": entry.id,
                "state": "restored",
                "status": "restored",
                "restored_to_path": str(dest),
                "conflict_policy": conflict_policy,
                "conflict_resolved": (conflict_policy == "rename" and str(dest) != entry.original_path),
            }

    @staticmethod
    def _claim_quarantine_entry(session, entry_id: int, next_state: str) -> None:
        """Move an entry from 'active' to ``next_state`` only if nobody else did first."""
        result = session.execute(
            update(QuarantineEntry)
            .where(QuarantineEntry.id == entry_id, QuarantineEntry.state == "active")
            .values(state=next_state, updated_at=utcnow())
            .execution_options(synchronize_session=False)
        )
        if int(result.rowcount or 0) != 1:
            session.rollback()
            current = session.scalar(
                select(QuarantineEntry.state).where(QuarantineEntry.id == entry_id)
            )
            raise StateConflictError(
                f"Quarantine entry #{entry_id} is already '{current}'; "
                "another restore or purge got there first"
            )
        session.commit()
        entry = session.get(QuarantineEntry, entry_id)
        if entry is not None:
            session.refresh(entry)

    def purge_quarantine_entry(
        self,
        entry_id: int,
        *,
        confirmation: str,
        is_admin: bool = False,
    ) -> dict:
        if not is_admin:
            raise PermissionError("Only administrator can purge quarantine entries")

        if not self.settings.allow_mutation:
            raise ValueError("Filesystem mutation is disabled")
        if not self.settings.allow_delete:
            raise ValueError("Permanent deletion is disabled")

        if confirmation != "DELETE":
            raise ValueError("Confirmation token must be 'DELETE'")

        with self.SessionLocal() as session:
            entry = session.get(QuarantineEntry, entry_id)
            if not entry:
                raise KeyError(f"Quarantine entry #{entry_id} not found")

            if entry.state != "active":
                raise StateConflictError(f"Cannot purge quarantine entry in state '{entry.state}'")

            from app.quarantine.cleanup_gate import safe_quarantine_purge_guard
            safe_quarantine_purge_guard(entry)

            raw_target = Path(entry.quarantine_path)
            quarantine_resolved = Path(self.settings.quarantine_root).resolve(strict=False)

            # Check parent directory containment within quarantine root
            raw_parent = raw_target.parent.resolve(strict=False)
            if not (raw_parent == quarantine_resolved or raw_parent.is_relative_to(quarantine_resolved)):
                raise UnsafePathError(f"Target path is not inside quarantine root: {raw_target}")

            # Lexical final component check: DO NOT delete symlink referent
            if raw_target.is_symlink() or os.path.islink(raw_target):
                raise ValueError(f"Target is a symlink, cannot purge: {raw_target}")

            # Missing target check: FAIL CLOSED (cannot mark as purged!)
            if not raw_target.exists():
                # Only if it is still 'active': a concurrent restore may have
                # claimed the entry and moved the file meanwhile, and its
                # own final state must not be overwritten.
                session.execute(
                    update(QuarantineEntry)
                    .where(QuarantineEntry.id == entry_id, QuarantineEntry.state == "active")
                    .values(
                        state="inconsistent",
                        last_error=f"Quarantine target does not exist: {raw_target}",
                        updated_at=utcnow(),
                    )
                    .execution_options(synchronize_session=False)
                )
                session.commit()
                raise StateConflictError(f"Quarantine target does not exist: {raw_target}")

            self._claim_quarantine_entry(session, entry_id, "purging")

            if raw_target.is_dir():
                # Safe recursive lexical walk, bottom-up, without following symlinks
                for root_dir, dirnames, filenames in os.walk(raw_target, followlinks=False, topdown=False):
                    root_p = Path(root_dir)
                    for f in filenames:
                        child = root_p / f
                        # child is unlinked lexically; if it is a symlink, unlink only removes the link, NOT the referent
                        child.unlink(missing_ok=True)
                    for d in dirnames:
                        child_d = root_p / d
                        if child_d.is_symlink() or os.path.islink(child_d):
                            child_d.unlink(missing_ok=True)
                        else:
                            child_d.rmdir()
                raw_target.rmdir()
            else:
                raw_target.unlink()

            # Clean empty parent directories up to (but not including) quarantine_root
            cur = raw_target.parent.resolve(strict=False)
            while cur != quarantine_resolved and cur.is_relative_to(quarantine_resolved):
                try:
                    cur.rmdir()
                    cur = cur.parent
                except OSError:
                    break

            now = utcnow()
            entry.state = "purged"
            entry.purged_at = now
            entry.updated_at = now
            session.add(AuditEvent(
                operation="quarantine.purge",
                path=entry.quarantine_path,
                result="purged",
                details_json=json.dumps({
                    "quarantine_entry_id": entry.id,
                    "original_path": entry.original_path,
                    "quarantine_path": entry.quarantine_path,
                }, ensure_ascii=False),
            ))
            session.commit()
            return {
                "id": entry.id,
                "state": "purged",
                "status": "purged",
            }

    def _cleanup_abandoned_cross_storage_staging(self, entry: QuarantineEntry) -> None:
        """Retire a verified, never-published Gate6-C staging copy.

        Batch execution may mark an entry abandoned after the copy+SHA256 phase
        if the quarantine filesystem rejects the publication primitive. The
        private staging copy is safe to delete only when the original source is
        still the exact frozen authority, the public quarantine path is absent,
        and the staging object itself still matches the recorded verified
        quarantine identity. Any ambiguity remains fail-closed.
        """
        if entry.state not in {"abandoned", "conflict"}:
            return
        if entry.transaction_mode != "cross_storage_transactional":
            return
        if entry.tx_phase != "cross_staging_verified":
            return

        quarantine_path = Path(entry.quarantine_path)
        if os.path.lexists(quarantine_path):
            raise StateConflictError(
                f"Quarantine payload still exists for quarantine entry #{entry.id}; "
                "verified staging cleanup is blocked"
            )
        if entry.authoritative_anchor_path and os.path.lexists(entry.authoritative_anchor_path):
            raise StateConflictError(
                f"Authoritative anchor still exists for quarantine entry #{entry.id}; "
                "verified staging cleanup is blocked"
            )

        quarantine_root = Path(self.settings.quarantine_root)
        generation = int(entry.active_attempt_generation or 0)
        if generation <= 0:
            raise StateConflictError(
                f"Active transaction generation is missing for quarantine entry #{entry.id}"
            )

        tx_entry_root = quarantine_root / ".tx" / f"entry-{entry.id}"
        staging_path = tx_entry_root / f"attempt-{generation}" / "cross-storage-staging"
        if not os.path.lexists(tx_entry_root):
            return

        allowed_file = staging_path.absolute()
        directories: list[Path] = []
        discovered_staging = False
        for current, dirnames, filenames in os.walk(tx_entry_root, topdown=True, followlinks=False):
            current_path = Path(current)
            current_stat = os.lstat(current_path)
            if not stat.S_ISDIR(current_stat.st_mode) or stat.S_ISLNK(current_stat.st_mode):
                raise StateConflictError(
                    f"Transaction artifacts for quarantine entry #{entry.id} contain a non-directory object"
                )
            directories.append(current_path)

            for dirname in dirnames:
                child = current_path / dirname
                child_stat = os.lstat(child)
                if not stat.S_ISDIR(child_stat.st_mode) or stat.S_ISLNK(child_stat.st_mode):
                    raise StateConflictError(
                        f"Transaction artifacts for quarantine entry #{entry.id} contain a symlink or non-directory object"
                    )

            for filename in filenames:
                artifact = (current_path / filename).absolute()
                if artifact != allowed_file:
                    raise StateConflictError(
                        f"Transaction artifacts for quarantine entry #{entry.id} contain unexpected evidence"
                    )
                artifact_stat = os.lstat(artifact)
                if not stat.S_ISREG(artifact_stat.st_mode) or stat.S_ISLNK(artifact_stat.st_mode):
                    raise StateConflictError(
                        f"Verified staging artifact is not a regular file for quarantine entry #{entry.id}"
                    )
                discovered_staging = True

        if not discovered_staging:
            return

        source_path = Path(entry.original_path)
        valid_roots = list(self.settings.allowed_roots)
        if quarantine_root not in [Path(root) for root in valid_roots]:
            valid_roots.append(quarantine_root)

        expected_device = int(entry.device or 0)
        expected_inode = int(entry.inode or 0)
        expected_size = int(entry.size if entry.size is not None else -1)
        expected_mtime_ns = int(entry.mtime_ns or 0)
        expected_hash = str(entry.content_hash or "").lower()
        if (
            expected_device <= 0
            or expected_inode <= 0
            or expected_size < 0
            or expected_mtime_ns <= 0
            or len(expected_hash) != 64
        ):
            raise StateConflictError(
                f"Frozen source authority is incomplete for quarantine entry #{entry.id}"
            )

        try:
            with safe_open_parent_fd(source_path, valid_roots) as (parent_fd, leaf):
                src_fd = os.open(
                    leaf,
                    os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0),
                    dir_fd=parent_fd,
                )
                try:
                    src_stat = os.fstat(src_fd)
                    if not stat.S_ISREG(src_stat.st_mode):
                        raise StateConflictError(
                            f"Original source is not a regular file for quarantine entry #{entry.id}"
                        )
                    src_mtime_ns = int(
                        getattr(src_stat, "st_mtime_ns", int(src_stat.st_mtime * 1_000_000_000))
                    )
                    if (
                        int(src_stat.st_dev) != expected_device
                        or int(src_stat.st_ino) != expected_inode
                        or int(src_stat.st_size) != expected_size
                        or src_mtime_ns != expected_mtime_ns
                    ):
                        raise StateConflictError(
                            f"Original source identity changed for quarantine entry #{entry.id}"
                        )

                    digest = hashlib.sha256()
                    while True:
                        chunk = os.read(src_fd, 8 * 1024 * 1024)
                        if not chunk:
                            break
                        digest.update(chunk)
                    if digest.hexdigest().lower() != expected_hash:
                        raise StateConflictError(
                            f"Original source SHA256 changed for quarantine entry #{entry.id}"
                        )
                finally:
                    os.close(src_fd)
        except FileNotFoundError as exc:
            raise StateConflictError(
                f"Original source is missing for quarantine entry #{entry.id}; "
                "staging may be the only remaining copy"
            ) from exc

        q_device = int(entry.quarantine_device or 0)
        q_inode = int(entry.quarantine_inode or 0)
        q_mtime_ns = int(entry.quarantine_mtime_ns or 0)
        if q_device <= 0 or q_inode <= 0 or q_mtime_ns <= 0:
            raise StateConflictError(
                f"Verified staging authority is incomplete for quarantine entry #{entry.id}"
            )

        with safe_open_parent_fd(staging_path, valid_roots) as (parent_fd, leaf):
            staging_fd = os.open(
                leaf,
                os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0),
                dir_fd=parent_fd,
            )
            try:
                staging_stat = os.fstat(staging_fd)
                staging_mtime_ns = int(
                    getattr(staging_stat, "st_mtime_ns", int(staging_stat.st_mtime * 1_000_000_000))
                )
                if (
                    not stat.S_ISREG(staging_stat.st_mode)
                    or int(staging_stat.st_dev) != q_device
                    or int(staging_stat.st_ino) != q_inode
                    or int(staging_stat.st_size) != expected_size
                    or staging_mtime_ns != q_mtime_ns
                ):
                    raise StateConflictError(
                        f"Verified staging identity changed for quarantine entry #{entry.id}"
                    )

                digest = hashlib.sha256()
                while True:
                    chunk = os.read(staging_fd, 8 * 1024 * 1024)
                    if not chunk:
                        break
                    digest.update(chunk)
                if digest.hexdigest().lower() != expected_hash:
                    raise StateConflictError(
                        f"Verified staging SHA256 changed for quarantine entry #{entry.id}"
                    )
            finally:
                os.close(staging_fd)

            os.unlink(leaf, dir_fd=parent_fd)
            os.fsync(parent_fd)

        for directory in reversed(directories):
            try:
                os.rmdir(directory)
            except FileNotFoundError:
                continue
            except OSError as exc:
                raise StateConflictError(
                    f"Transaction artifacts for quarantine entry #{entry.id} are not safely empty: {exc}"
                ) from exc

    def _cleanup_empty_terminal_tx_artifacts(self, entry: QuarantineEntry) -> None:
        """Remove provably-empty transaction residue for terminal records.

        Abandoned/conflict cleanup remains fail-closed because any surviving
        transaction artifact may still be the only evidence or copy. Purged
        entries are different: the payload has already reached a permanent
        terminal state, so directory-only residue may be retired opportunistically.
        Unknown files, symlinks, or non-directory objects are never removed.
        """
        if entry.state not in {"abandoned", "conflict", "purged"}:
            return

        strict = entry.state in {"abandoned", "conflict"}
        if strict:
            self._cleanup_abandoned_cross_storage_staging(entry)

        tx_root = Path(self.settings.quarantine_root) / ".tx"
        tx_entry_root = tx_root / f"entry-{entry.id}"
        try:
            root_stat = os.lstat(tx_entry_root)
        except FileNotFoundError:
            return
        except OSError as exc:
            if strict:
                raise StateConflictError(
                    f"Cannot inspect transaction artifacts for quarantine entry #{entry.id}: {exc}"
                ) from exc
            return

        if not stat.S_ISDIR(root_stat.st_mode) or stat.S_ISLNK(root_stat.st_mode):
            if strict:
                raise StateConflictError(
                    f"Transaction artifact root for quarantine entry #{entry.id} is not a plain directory"
                )
            return

        directories: list[Path] = []
        for current, dirnames, filenames in os.walk(tx_entry_root, topdown=True, followlinks=False):
            current_path = Path(current)
            try:
                current_stat = os.lstat(current_path)
            except OSError as exc:
                if strict:
                    raise StateConflictError(
                        f"Cannot inspect transaction artifacts for quarantine entry #{entry.id}: {exc}"
                    ) from exc
                return
            if not stat.S_ISDIR(current_stat.st_mode) or stat.S_ISLNK(current_stat.st_mode):
                if strict:
                    raise StateConflictError(
                        f"Transaction artifacts for quarantine entry #{entry.id} contain a non-directory object"
                    )
                return
            if filenames:
                if strict:
                    raise StateConflictError(
                        f"Transaction artifacts for quarantine entry #{entry.id} still contain owned payload/evidence"
                    )
                return
            for dirname in dirnames:
                child = current_path / dirname
                try:
                    child_stat = os.lstat(child)
                except OSError as exc:
                    if strict:
                        raise StateConflictError(
                            f"Cannot inspect transaction artifacts for quarantine entry #{entry.id}: {exc}"
                        ) from exc
                    return
                if not stat.S_ISDIR(child_stat.st_mode) or stat.S_ISLNK(child_stat.st_mode):
                    if strict:
                        raise StateConflictError(
                            f"Transaction artifacts for quarantine entry #{entry.id} contain a symlink or non-directory object"
                        )
                    return
            directories.append(current_path)

        for directory in reversed(directories):
            try:
                os.rmdir(directory)
            except FileNotFoundError:
                continue
            except OSError as exc:
                if strict:
                    raise StateConflictError(
                        f"Transaction artifacts for quarantine entry #{entry.id} are not safely empty: {exc}"
                    ) from exc
                return

        try:
            tx_root.rmdir()
        except (FileNotFoundError, OSError):
            pass

    def _assert_quarantine_record_deletable(self, entry: QuarantineEntry) -> None:
        deletable_states = {"restored", "purged", "abandoned", "conflict"}
        if entry.state not in deletable_states:
            raise StateConflictError(
                f"Quarantine entry #{entry.id} is not a terminal cleanup state "
                f"(state={entry.state}; allowed={sorted(deletable_states)})"
            )

        def require_absent(path_value: str | None, *, label: str) -> None:
            if not path_value:
                return
            try:
                os.lstat(path_value)
            except FileNotFoundError:
                return
            except OSError as exc:
                raise StateConflictError(
                    f"Cannot prove {label} absence for quarantine entry #{entry.id}: {exc}"
                ) from exc
            raise StateConflictError(
                f"{label} still exists for quarantine entry #{entry.id}; record deletion is blocked"
            )

        require_absent(entry.quarantine_path, label="quarantine payload")

        if entry.state in {"abandoned", "conflict"}:
            require_absent(entry.authoritative_anchor_path, label="authoritative anchor")
            tx_entry_root = (
                Path(self.settings.quarantine_root)
                / ".tx"
                / f"entry-{entry.id}"
            )
            require_absent(str(tx_entry_root), label="transaction artifacts")

    def _build_restored_cleanup_plan(self, entry: QuarantineEntry) -> RestoredCleanupPlan:
        if not self.settings.allow_mutation:
            raise ValueError("Filesystem mutation is disabled")
        if not self.settings.allow_delete:
            raise ValueError("Permanent deletion is disabled")
        return build_restored_cleanup_plan(
            entry,
            allowed_roots=self.settings.allowed_roots,
            quarantine_root=self.settings.quarantine_root,
        )

    def _execute_restored_cleanup_plan(
        self,
        plan: RestoredCleanupPlan,
        *,
        worker_id: str,
    ) -> dict[str, int]:
        return execute_restored_cleanup_plan(
            plan,
            allowed_roots=self.settings.allowed_roots,
            quarantine_root=self.settings.quarantine_root,
            session_factory=self.SessionLocal,
            worker_id=worker_id,
        )

    @staticmethod
    def _normalize_quarantine_cleanup_ids(entry_ids: list[int]) -> list[int]:
        if not entry_ids:
            raise ValueError("entry_ids must not be empty")
        if len(entry_ids) > 5000:
            raise ValueError("entry_ids exceeds maximum of 5000")
        normalized_ids = [int(entry_id) for entry_id in entry_ids]
        if any(entry_id <= 0 for entry_id in normalized_ids):
            raise ValueError("entry_ids must contain positive integers")
        if len(set(normalized_ids)) != len(normalized_ids):
            raise ValueError("entry_ids must be unique")
        return normalized_ids

    def _enqueue_quarantine_record_cleanup(
        self,
        entry_ids: list[int],
        *,
        user_id: int | None,
    ) -> dict:
        if not self.settings.allow_mutation:
            raise ValueError("Filesystem mutation is disabled")
        if not self.settings.allow_delete:
            raise ValueError("Permanent deletion is disabled")

        normalized_ids = self._normalize_quarantine_cleanup_ids(entry_ids)
        with self.SessionLocal() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            rows = list(
                session.scalars(
                    select(QuarantineEntry).where(QuarantineEntry.id.in_(normalized_ids))
                ).all()
            )
            by_id = {int(row.id): row for row in rows}
            missing = [entry_id for entry_id in normalized_ids if entry_id not in by_id]
            if missing:
                session.rollback()
                raise KeyError(f"Quarantine entries not found: {missing}")

            ordered_rows = [by_id[entry_id] for entry_id in normalized_ids]
            for entry in ordered_rows:
                self._cleanup_empty_terminal_tx_artifacts(entry)
                self._assert_quarantine_record_deletable(entry)

            if not any(entry.state == "restored" for entry in ordered_rows):
                session.rollback()
                raise StateConflictError(
                    "Worker cleanup queue is only required when at least one restored entry is selected"
                )

            job = WorkJob(
                kind="quarantine-record-cleanup",
                status="queued",
                state_json=json.dumps(
                    {
                        "entry_ids": normalized_ids,
                        "requested_by_user_id": user_id,
                    },
                    ensure_ascii=False,
                ),
                progress_current=0,
                progress_total=len(normalized_ids),
                progress_message=f"Queued cleanup for {len(normalized_ids)} quarantine records",
                created_at=utcnow(),
            )
            session.add(job)
            session.flush()
            session.add(
                AuditEvent(
                    operation="quarantine.record_cleanup_enqueue",
                    path=None,
                    result="queued",
                    details_json=json.dumps(
                        {
                            "entry_ids": normalized_ids,
                            "requested_count": len(normalized_ids),
                            "work_job_id": int(job.id),
                            "user_id": user_id,
                        },
                        ensure_ascii=False,
                    ),
                )
            )
            session.commit()
            return {
                "status": "queued",
                "work_job_id": int(job.id),
                "entry_ids": normalized_ids,
                "requested_count": len(normalized_ids),
            }

    def _delete_quarantine_metadata_rows(
        self,
        normalized_ids: list[int],
        *,
        operation: str,
    ) -> dict:
        with self.SessionLocal() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            rows = list(
                session.scalars(
                    select(QuarantineEntry).where(QuarantineEntry.id.in_(normalized_ids))
                ).all()
            )
            by_id = {int(row.id): row for row in rows}
            missing = [entry_id for entry_id in normalized_ids if entry_id not in by_id]
            if missing:
                session.rollback()
                raise KeyError(f"Quarantine entries not found: {missing}")

            ordered_rows = [by_id[entry_id] for entry_id in normalized_ids]
            audit_rows: list[dict[str, Any]] = []
            for entry in ordered_rows:
                self._cleanup_empty_terminal_tx_artifacts(entry)
                self._assert_quarantine_record_deletable(entry)
                if entry.state == "restored":
                    session.rollback()
                    raise StateConflictError(
                        "Restored quarantine records require Worker cleanup authority"
                    )
                audit_rows.append(
                    {
                        "id": int(entry.id),
                        "original_path": str(entry.original_path),
                        "quarantine_path": str(entry.quarantine_path),
                        "state": str(entry.state),
                    }
                )

            for entry in ordered_rows:
                session.delete(entry)

            session.add(
                AuditEvent(
                    operation=operation,
                    path=audit_rows[0]["original_path"] if len(audit_rows) == 1 else None,
                    result="deleted",
                    details_json=json.dumps(
                        {
                            "entry_ids": normalized_ids,
                            "deleted_count": len(normalized_ids),
                            "entries": audit_rows,
                            "metadata_only": True,
                        },
                        ensure_ascii=False,
                    ),
                )
            )
            session.commit()
            return {
                "status": "ok",
                "deleted_count": len(normalized_ids),
                "deleted_ids": normalized_ids,
            }

    def cleanup_missing_quarantine_record(
        self,
        entry_id: int,
        *,
        confirmation: str,
        is_admin: bool = False,
        user_id: int | None = None,
    ) -> dict:
        """Retire ONLY database metadata when an ordinary payload is provably missing.

        This path intentionally never uses terminal record cleanup, since that
        path can remove private .tx artifacts or invoke a Worker. No file is
        touched here; all checks and AuditEvent share one SQLite write lock.
        """
        if not is_admin:
            raise PermissionError("Only administrator can clean missing quarantine records")
        if confirmation != "CLEANUP_MISSING_RECORD":
            raise ValueError("Missing-record cleanup requires 'CLEANUP_MISSING_RECORD' confirmation")
        if not self.settings.allow_mutation or not self.settings.allow_delete:
            raise ValueError("Missing-record cleanup requires ALLOW_MUTATION and ALLOW_DELETE")

        from app.quarantine.missing_record_cleanup import assert_missing_quarantine_entry_safe

        with self.SessionLocal() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            entry = session.get(QuarantineEntry, int(entry_id))
            if entry is None:
                raise KeyError(f"Quarantine entry #{entry_id} not found")

            proof = dict(
                quarantine_root=Path(self.settings.quarantine_root),
                service_started_at=self._quarantine_service_started_at,
            )
            assert_missing_quarantine_entry_safe(session, entry, **proof)
            # Repeat the nofollow observation immediately before the database
            # write to narrow filesystem TOCTOU. There is NO unlink on this
            # API, even if an external process races in after the observation.
            assert_missing_quarantine_entry_safe(session, entry, **proof)
            audit_snapshot = {
                "quarantine_entry_id": int(entry.id),
                "original_path": str(entry.original_path),
                "quarantine_path": str(entry.quarantine_path),
                "prior_state": str(entry.state),
                "requested_by_user_id": user_id,
                "external_payload_missing": True,
                "metadata_only": True,
                "filesystem_mutations": 0,
            }
            deleted_id = int(entry.id)
            session.delete(entry)
            session.add(AuditEvent(
                operation="quarantine.missing_record_cleanup",
                path=audit_snapshot["original_path"],
                result="deleted",
                details_json=json.dumps(audit_snapshot, ensure_ascii=False),
            ))
            session.commit()
            return {"status": "ok", "deleted": True, "id": deleted_id, "metadata_only": True}

    def forget_owner_deleted_quarantine_record(
        self,
        entry_id: int,
        *,
        confirmation: str,
        is_admin: bool = False,
        user_id: int | None = None,
    ) -> dict:
        """Owner-attested, DB-only emergency retirement for incident #357.

        Only entries 1106 and 884 in active/active or purging/purging are eligible,
        and only when ENABLE_INCIDENT_357_RECORD_FORGET is set. This deliberately does NOT
        inspect or mutate NAS paths, call a Worker, or finalize a transaction.
        The operator has confirmed those public payloads were removed
        separately, and accepts loss of the stale recovery metadata.
        """
        if not getattr(self.settings, "enable_incident_357_record_forget", False):
            raise PermissionError(
                "Incident #357 record retirement is disabled; set "
                "ENABLE_INCIDENT_357_RECORD_FORGET=true only on the affected installation"
            )
        if not is_admin:
            raise PermissionError("Only an administrator may forget incident records")
        if entry_id not in (1106, 884):
            raise ValueError("Manual record-only retirement is restricted to #1106 and #884")
        if confirmation != f"FORGET_OWNER_DELETED_{entry_id}":
            raise ValueError("Explicit per-entry manual deletion confirmation is required")
        if not self.settings.allow_mutation or not self.settings.allow_delete:
            raise ValueError("Manual record retirement requires ALLOW_MUTATION and ALLOW_DELETE")

        with self.SessionLocal() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            entry = session.get(QuarantineEntry, entry_id)
            if entry is None:
                raise KeyError(f"Quarantine entry #{entry_id} not found")
            if not (
                entry.transaction_mode == "cross_storage_transactional"
                and (entry.state, entry.tx_phase) in (
                    ("purging", "purging"),
                    ("active", "active"),
                )
            ):
                raise StateConflictError(
                    "Incident-only override requires the original active or interrupted "
                    "cross-storage transaction state"
                )

            evidence = {
                "quarantine_entry_id": int(entry.id),
                "prior_state": str(entry.state),
                "prior_tx_phase": str(entry.tx_phase),
                "prior_transaction_mode": str(entry.transaction_mode),
                "prior_attempt_generation": int(entry.active_attempt_generation or 0),
                "original_path": str(entry.original_path),
                "quarantine_path": str(entry.quarantine_path),
                "actor_user_id": user_id,
                "owner_attests_nas_payload_manually_removed": True,
                "override_reason": "incident_357_exact_two_records_only",
                "normal_frozen_transaction_checks_bypassed": True,
                "filesystem_checked": False,
                "filesystem_mutations": 0,
                "metadata_only": True,
                "transaction_finalized": False,
            }
            session.delete(entry)
            session.add(AuditEvent(
                operation="quarantine.owner_manual_record_forget",
                path=evidence["original_path"],
                result="retired_metadata_only",
                details_json=json.dumps(evidence, ensure_ascii=False),
            ))
            session.commit()
            return {
                "status": "ok",
                "deleted": True,
                "id": entry_id,
                "metadata_only": True,
                "transaction_finalized": False,
            }

    def retire_orphaned_quarantine_transaction_record(
        self,
        entry_id: int,
        *,
        confirmation: str,
        is_admin: bool = False,
        user_id: int | None = None,
    ) -> dict:
        """Retire only a manually-deleted, unowned orphan row; preserve audit.

        No filesystem write, transaction replay, or fake 'purged' transition.
        This is a separate, narrowly guarded action from ordinary cleanup.
        """
        if not is_admin:
            raise PermissionError("Only administrators may retire orphan transactions")
        if confirmation != f"RETIRE_ORPHAN_TX_{int(entry_id)}":
            raise ValueError("Explicit per-record orphan transaction confirmation required")
        if not self.settings.allow_mutation or not self.settings.allow_delete:
            raise ValueError("Orphan retirement requires ALLOW_MUTATION and ALLOW_DELETE")

        from app.quarantine.missing_record_cleanup import assert_orphaned_transaction_record_safe

        with self.SessionLocal() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            entry = session.get(QuarantineEntry, int(entry_id))
            if entry is None:
                raise KeyError(f"Quarantine entry #{entry_id} not found")

            conditions = dict(
                quarantine_root=Path(self.settings.quarantine_root),
                service_started_at=self._quarantine_service_started_at,
            )
            assert_orphaned_transaction_record_safe(session, entry, **conditions)
            # Recheck after all job/plan queries, as close as possible to DELETE.
            assert_orphaned_transaction_record_safe(session, entry, **conditions)
            audit_snapshot = {
                "quarantine_entry_id": int(entry.id),
                "original_path": str(entry.original_path),
                "quarantine_path": str(entry.quarantine_path),
                "prior_state": str(entry.state),
                "prior_tx_phase": str(entry.tx_phase),
                "prior_transaction_mode": str(entry.transaction_mode),
                "prior_generation": int(entry.active_attempt_generation or 0),
                "prior_quarantine_device": int(entry.quarantine_device or 0),
                "prior_quarantine_inode": int(entry.quarantine_inode or 0),
                "actor_user_id": user_id,
                "manual_external_deletion_attested": True,
                "payload_absence_checked_with_stored_mount_device": True,
                "private_tx_entry_absent": True,
                "no_active_executor_or_pending_plan_item": True,
                "metadata_only": True,
                "filesystem_mutations": 0,
                "transaction_finalized": False,
            }
            retired_id = int(entry.id)
            session.delete(entry)
            session.add(AuditEvent(
                operation="quarantine.orphan_transaction_record_retire",
                path=audit_snapshot["original_path"],
                result="retired_metadata_only",
                details_json=json.dumps(audit_snapshot, ensure_ascii=False),
            ))
            session.commit()
            return {
                "status": "ok", "deleted": True, "id": retired_id,
                "metadata_only": True, "transaction_finalized": False,
            }

    def delete_quarantine_record(
        self,
        entry_id: int,
        *,
        confirmation: str,
        is_admin: bool = False,
        user_id: int | None = None,
    ) -> dict:
        if not is_admin:
            raise PermissionError("Only administrator can delete quarantine records")
        if confirmation != "DELETE_RECORD":
            raise ValueError("Quarantine record deletion requires confirmation token 'DELETE_RECORD'")

        entry_id = int(entry_id)
        with self.SessionLocal() as session:
            entry = session.get(QuarantineEntry, entry_id)
            if entry is None:
                raise KeyError(f"Quarantine entry #{entry_id} not found")
            self._cleanup_empty_terminal_tx_artifacts(entry)
            self._assert_quarantine_record_deletable(entry)
            state = str(entry.state)

        if state == "restored":
            return self._enqueue_quarantine_record_cleanup([entry_id], user_id=user_id)

        result = self._delete_quarantine_metadata_rows(
            [entry_id],
            operation="quarantine.record_delete",
        )
        return {
            "status": result["status"],
            "deleted": True,
            "id": entry_id,
        }

    def bulk_delete_quarantine_records(
        self,
        entry_ids: list[int],
        *,
        confirmation: str,
        is_admin: bool = False,
        user_id: int | None = None,
    ) -> dict:
        if not is_admin:
            raise PermissionError("Only administrator can delete quarantine records")
        if confirmation != "DELETE_RECORDS":
            raise ValueError("Bulk quarantine record deletion requires confirmation token 'DELETE_RECORDS'")

        normalized_ids = self._normalize_quarantine_cleanup_ids(entry_ids)
        with self.SessionLocal() as session:
            rows = list(
                session.scalars(
                    select(QuarantineEntry).where(QuarantineEntry.id.in_(normalized_ids))
                ).all()
            )
            by_id = {int(row.id): row for row in rows}
            missing = [entry_id for entry_id in normalized_ids if entry_id not in by_id]
            if missing:
                raise KeyError(f"Quarantine entries not found: {missing}")
            ordered_rows = [by_id[entry_id] for entry_id in normalized_ids]
            for entry in ordered_rows:
                self._cleanup_empty_terminal_tx_artifacts(entry)
                self._assert_quarantine_record_deletable(entry)
            has_restored = any(entry.state == "restored" for entry in ordered_rows)

        if has_restored:
            return self._enqueue_quarantine_record_cleanup(
                normalized_ids,
                user_id=user_id,
            )

        return self._delete_quarantine_metadata_rows(
            normalized_ids,
            operation="quarantine.record_bulk_delete",
        )

    def execute_quarantine_record_cleanup_job(
        self,
        entry_ids: list[int],
        *,
        worker_id: str,
        job_id: int,
        user_id: int | None = None,
    ) -> dict:
        if not worker_id or not str(worker_id).strip():
            raise PermissionError("Quarantine record cleanup requires active Worker authority")
        if not self.settings.allow_mutation:
            raise ValueError("Filesystem mutation is disabled")
        if not self.settings.allow_delete:
            raise ValueError("Permanent deletion is disabled")

        from app.tasks.recovery import assert_active_worker_lease

        normalized_ids = self._normalize_quarantine_cleanup_ids(entry_ids)

        with self.SessionLocal() as session:
            rows = list(
                session.scalars(
                    select(QuarantineEntry).where(QuarantineEntry.id.in_(normalized_ids))
                ).all()
            )
            by_id = {int(row.id): row for row in rows}
            missing = [entry_id for entry_id in normalized_ids if entry_id not in by_id]
            if missing:
                raise KeyError(f"Quarantine entries not found: {missing}")

            ordered_rows = [by_id[entry_id] for entry_id in normalized_ids]
            snapshots: dict[int, dict[str, Any]] = {}
            cleanup_plans: dict[int, RestoredCleanupPlan] = {}
            for entry in ordered_rows:
                self._assert_quarantine_record_deletable(entry)
                entry_id = int(entry.id)
                snapshots[entry_id] = {
                    "state": str(entry.state),
                    "original_path": str(entry.original_path),
                    "quarantine_path": str(entry.quarantine_path),
                }
                if entry.state == "restored":
                    cleanup_plans[entry_id] = self._build_restored_cleanup_plan(entry)

        cleanup_results: dict[int, dict[str, int]] = {}
        for entry_id in normalized_ids:
            plan = cleanup_plans.get(entry_id)
            if plan is None:
                continue
            cleanup_results[entry_id] = self._execute_restored_cleanup_plan(
                plan,
                worker_id=worker_id,
            )

        with self.SessionLocal() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            assert_active_worker_lease(session, worker_id)
            rows = list(
                session.scalars(
                    select(QuarantineEntry).where(QuarantineEntry.id.in_(normalized_ids))
                ).all()
            )
            by_id = {int(row.id): row for row in rows}
            missing = [entry_id for entry_id in normalized_ids if entry_id not in by_id]
            if missing:
                session.rollback()
                raise KeyError(f"Quarantine entries disappeared during cleanup: {missing}")

            ordered_rows = [by_id[entry_id] for entry_id in normalized_ids]
            audit_rows: list[dict[str, Any]] = []
            for entry in ordered_rows:
                entry_id = int(entry.id)
                expected = snapshots[entry_id]
                if entry.state != expected["state"]:
                    session.rollback()
                    raise StateConflictError(
                        f"Quarantine entry #{entry_id} changed state during Worker cleanup "
                        f"(expected={expected['state']}, actual={entry.state})"
                    )
                self._assert_quarantine_record_deletable(entry)
                if entry.state == "restored":
                    remaining = self._build_restored_cleanup_plan(entry)
                    if remaining.artifacts:
                        session.rollback()
                        raise StateConflictError(
                            f"RESTORED_CLEANUP_INCOMPLETE: entry #{entry_id} still has private artifacts"
                        )
                audit_rows.append(
                    {
                        "id": entry_id,
                        "original_path": expected["original_path"],
                        "quarantine_path": expected["quarantine_path"],
                        "state": expected["state"],
                        "restored_cleanup": cleanup_results.get(entry_id),
                    }
                )

            for entry in ordered_rows:
                session.delete(entry)

            restored_ids = sorted(cleanup_plans)
            removed_artifact_count = sum(
                result.get("removed_artifact_count", 0)
                for result in cleanup_results.values()
            )
            removed_logical_bytes = sum(
                result.get("removed_logical_bytes", 0)
                for result in cleanup_results.values()
            )
            session.add(
                AuditEvent(
                    operation="quarantine.record_bulk_delete",
                    path=None,
                    result="deleted",
                    details_json=json.dumps(
                        {
                            "entry_ids": normalized_ids,
                            "deleted_count": len(normalized_ids),
                            "entries": audit_rows,
                            "metadata_only": False,
                            "restored_cleanup_entry_ids": restored_ids,
                            "removed_artifact_count": removed_artifact_count,
                            "removed_logical_bytes": removed_logical_bytes,
                            "work_job_id": int(job_id),
                            "user_id": user_id,
                        },
                        ensure_ascii=False,
                    ),
                )
            )
            session.commit()

        return {
            "status": "ok",
            "deleted_count": len(normalized_ids),
            "deleted_ids": normalized_ids,
            "restored_cleanup_entry_ids": sorted(cleanup_plans),
            "removed_artifact_count": sum(
                result.get("removed_artifact_count", 0)
                for result in cleanup_results.values()
            ),
            "removed_logical_bytes": sum(
                result.get("removed_logical_bytes", 0)
                for result in cleanup_results.values()
            ),
        }

    def get_quarantine_retention_policy(self) -> dict:
        with self.SessionLocal() as session:
            policy = session.scalar(select(DataLifecyclePolicy).where(DataLifecyclePolicy.id == 1))
            days = policy.quarantine_retention_days if policy else 0
            updated_at = policy.updated_at.isoformat() if policy and policy.updated_at else None
            return {
                "quarantine_retention_days": days,
                "updated_at": updated_at,
            }

    def update_quarantine_retention_policy(self, days: int) -> dict:
        if not isinstance(days, int) or isinstance(days, bool) or days not in (0, 7, 30, 90):
            raise ValueError(f"Invalid quarantine retention days: {days}. Must be one of 0, 7, 30, 90.")

        with self.SessionLocal() as session:
            policy = session.scalar(select(DataLifecyclePolicy).where(DataLifecyclePolicy.id == 1))
            now = utcnow()
            if not policy:
                policy = DataLifecyclePolicy(id=1, audit_retention_days=0, quarantine_retention_days=days, created_at=now, updated_at=now)
                session.add(policy)
            else:
                policy.quarantine_retention_days = days
                policy.updated_at = now
            session.add(AuditEvent(
                operation="lifecycle.quarantine_policy_update",
                path="data_lifecycle_policy",
                result="updated",
                details_json=json.dumps({"quarantine_retention_days": days}, ensure_ascii=False),
            ))
            session.commit()
            return {
                "quarantine_retention_days": days,
                "updated_at": now.isoformat(),
            }

    def list_quarantine_entries(
        self,
        *,
        page: int = 1,
        page_size: int = 50,
        state: str | None = None,
        search: str | None = None,
    ) -> dict:
        page = max(1, int(page))
        page_size = max(1, min(int(page_size), 500))
        offset = (page - 1) * page_size

        with self.SessionLocal() as session:
            stmt = select(QuarantineEntry)
            count_stmt = select(func.count(QuarantineEntry.id))

            if state and state.strip():
                stmt = stmt.where(QuarantineEntry.state == state.strip())
                count_stmt = count_stmt.where(QuarantineEntry.state == state.strip())

            if search and search.strip():
                pattern = f"%{search.strip()}%"
                filt = QuarantineEntry.original_path.ilike(pattern) | QuarantineEntry.quarantine_path.ilike(pattern)
                stmt = stmt.where(filt)
                count_stmt = count_stmt.where(filt)

            total = session.scalar(count_stmt) or 0
            rows = session.scalars(
                stmt.order_by(QuarantineEntry.id.desc()).offset(offset).limit(page_size)
            ).all()

            items = [self._serialize_quarantine_entry(r) for r in rows]
            return {
                "items": items,
                "total": total,
                "page": page,
                "page_size": page_size,
            }

    def get_quarantine_recovery_diagnostic(self, entry_id: int) -> dict:
        """Read-only DB and nofollow path observations for a quarantine entry.

        No payload bytes are opened and no DB or filesystem mutation occurs.
        Interrupted transactional purges may have irreversible, partially
        completed filesystem effects. Never reset purging to active/purged,
        replay destruction, or discard .tx evidence from an API diagnostic.
        Only a lease-fenced Worker with frozen authority may reconcile them.
        """
        with self.SessionLocal() as session:
            entry = session.get(QuarantineEntry, entry_id)
            if entry is None:
                raise KeyError(f"Quarantine entry #{entry_id} not found")

            job = session.get(WorkJob, entry.task_id) if entry.task_id else None
            item = session.get(BatchPlanItem, entry.plan_item_id) if entry.plan_item_id else None
            plan = session.get(BatchPlan, item.plan_id) if item else None
            transactional = (
                entry.tx_phase is not None
                or entry.authoritative_anchor_path is not None
                or entry.transaction_mode is not None
            )
            if entry.state != "purging":
                reason = "not_purging"
                guidance = "这条记录当前不处于清除中；请刷新列表后按实际状态操作。"
            elif transactional:
                reason = "transactional_purge_needs_authority"
                guidance = (
                    "事务型清除在中断后需要原计划的冻结证据和持有有效租约的 Worker "
                    "安全恢复。请检查关联任务/计划与 Worker 日志；不要手动修改状态、"
                    "删除 .tx 或直接重试不可逆清除。"
                )
            else:
                reason = "legacy_purge_requires_verification"
                guidance = (
                    "普通清除在 Docker 中断后需要核对隔离目标是否仍完整。"
                    "正常启动恢复应重新判定状态；如持续清除中，请先备份数据库、"
                    "核实 API/Worker 是否实际重启并查看日志。禁止手工改为已清除。"
                )

            # A read-only, momentary filesystem observation; never a recovery
            # decision or a pretext for bypassing frozen Worker authority.
            from app.quarantine.missing_record_cleanup import observe_quarantine_candidate
            quarantine_root = Path(self.settings.quarantine_root).absolute()
            payload_observation = observe_quarantine_candidate(
                quarantine_root, Path(entry.quarantine_path),
                label="quarantine payload", require_intact_parent=True,
            )
            tx_observation = observe_quarantine_candidate(
                quarantine_root,
                quarantine_root / ".tx" / f"entry-{entry.id}",
                label="transaction evidence",
            )

            return {
                "id": int(entry.id),
                "state": str(entry.state),
                "payload_path_observation": payload_observation,
                "transaction_evidence_observation": tx_observation,
                "observation_is_cleanup_authority": False,
                "tx_phase": entry.tx_phase,
                "transaction_mode": entry.transaction_mode,
                "has_authoritative_anchor": entry.authoritative_anchor_path is not None,
                "active_attempt_generation": int(entry.active_attempt_generation or 0),
                "work_job_id": int(job.id) if job is not None else (int(entry.task_id) if entry.task_id else None),
                "work_job_status": str(job.status) if job is not None else None,
                "work_job_error_code": job.error_code if job is not None else None,
                "plan_id": int(plan.id) if plan is not None else None,
                "plan_status": str(plan.status) if plan is not None else None,
                "plan_item_state": str(item.state) if item is not None else None,
                "last_error": entry.last_error,
                "reason": reason,
                "guidance": guidance,
                "automatic_cleanup_performed": False,
            }

    def get_quarantine_entry(self, entry_id: int) -> dict:
        with self.SessionLocal() as session:
            entry = session.get(QuarantineEntry, entry_id)
            if not entry:
                raise KeyError(f"Quarantine entry #{entry_id} not found")
            return self._serialize_quarantine_entry(entry)

    def _serialize_quarantine_entry(self, entry: QuarantineEntry) -> dict:
        return {
            "id": entry.id,
            "original_path": entry.original_path,
            "quarantine_path": entry.quarantine_path,
            "task_id": entry.task_id,
            "plan_item_id": entry.plan_item_id,
            "state": entry.state,
            "size": entry.size,
            "hash": entry.content_hash,
            "mtime_ns": entry.mtime_ns,
            "device": entry.device,
            "inode": entry.inode,
            "quarantined_at": entry.quarantined_at.isoformat() if entry.quarantined_at else None,
            "expires_at": entry.expires_at.isoformat() if entry.expires_at else None,
            "restored_at": entry.restored_at.isoformat() if entry.restored_at else None,
            "purged_at": entry.purged_at.isoformat() if entry.purged_at else None,
            "last_error": entry.last_error,
            "created_at": entry.created_at.isoformat() if entry.created_at else None,
            "updated_at": entry.updated_at.isoformat() if entry.updated_at else None,
        }

    def _validate_rebuild_eligibility(self, session, plan_id: int):
        plan = session.get(BatchPlan, plan_id)
        if plan is None:
            raise KeyError(f"Plan #{plan_id} not found")

        if plan.status != "stale":
            raise WorkflowError(
                f"Cannot rebuild plan #{plan_id}: status is '{plan.status}', must be 'stale'",
                code="PLAN_REBUILD_NOT_ELIGIBLE",
                status_code=400,
            )

        active_job = _get_active_execution_job(session, plan_id)
        if active_job is not None:
            raise WorkflowError(
                f"Cannot rebuild plan #{plan_id} while it has an active execution task #{active_job.id}",
                code="PLAN_REBUILD_NOT_ELIGIBLE",
                status_code=400,
            )

        metadata_str = plan.metadata_json or ""
        try:
            metadata = json.loads(metadata_str)
            if not isinstance(metadata, dict):
                raise ValueError("Metadata is not an object")
        except Exception:
            raise WorkflowError(
                "Plan metadata is missing or not valid JSON",
                code="PLAN_REBUILD_LINEAGE_MISSING",
                status_code=400,
            )

        if metadata.get("source") != "workflow":
            raise WorkflowError(
                f"Plan #{plan_id} is not a workflow plan (source={metadata.get('source')!r})",
                code="PLAN_REBUILD_NOT_ELIGIBLE",
                status_code=400,
            )

        if metadata.get("source") == "workflow" and metadata.get("workflow_mode") == "dedupe":
            raise DedupeRescanRequiredError(
                f"Dedupe workflow plan #{plan_id} cannot be rebuilt from historical scan. A new scan is required.",
                details={"plan_id": plan_id, "scan_job_id": metadata.get("scan_job_id")},
            )

        workflow_id = metadata.get("workflow_id")
        workflow_revision = metadata.get("workflow_revision")
        definition_sha256 = metadata.get("definition_sha256")
        runtime_inputs = metadata.get("runtime_inputs")
        compile_digest = metadata.get("compile_digest")

        if (
            not isinstance(workflow_id, int)
            or isinstance(workflow_id, bool)
            or workflow_id <= 0
            or not isinstance(workflow_revision, int)
            or isinstance(workflow_revision, bool)
            or workflow_revision <= 0
            or not isinstance(definition_sha256, str)
            or not re.fullmatch(r"[0-9a-fA-F]{64}", definition_sha256)
            or not isinstance(runtime_inputs, dict)
            or not isinstance(runtime_inputs.get("root_ids"), list)
            or len(runtime_inputs.get("root_ids")) == 0
            or not all(isinstance(r, int) and not isinstance(r, bool) and r > 0 for r in runtime_inputs["root_ids"])
            or ("directory" in runtime_inputs and (
                not isinstance(runtime_inputs["directory"], str) or not runtime_inputs["directory"]
                or len(runtime_inputs["root_ids"]) != 1
            ))
            or not isinstance(compile_digest, str)
            or not re.fullmatch(r"[0-9a-fA-F]{64}", compile_digest)
        ):
            raise WorkflowError(
                "Plan metadata has missing or invalid workflow lineage fields",
                code="PLAN_REBUILD_LINEAGE_MISSING",
                status_code=400,
            )

        wf = session.get(Workflow, workflow_id)
        if not wf:
            raise WorkflowNotFoundError(f"Workflow {workflow_id} not found")
        if wf.archived_at is not None:
            raise WorkflowArchivedError(f"Workflow {workflow_id} is archived")

        rev = session.scalar(
            select(WorkflowRevision).where(
                WorkflowRevision.workflow_id == wf.id,
                WorkflowRevision.revision == workflow_revision,
            )
        )
        if not rev:
            raise RecipeRevisionNotFoundError(f"Revision {workflow_revision} not found for workflow {workflow_id}")

        if rev.definition_sha256 != definition_sha256:
            raise WorkflowError(
                "Definition SHA256 in plan metadata does not match workflow revision",
                code="PLAN_REBUILD_LINEAGE_MISSING",
                status_code=400,
            )

        def_dict = json.loads(rev.definition_json)
        validate_raw_steps_types(def_dict.get("steps", []))
        definition = WorkflowDefinition.model_validate(def_dict)

        return plan, metadata, metadata_str, wf, rev, definition, runtime_inputs

    def rebuild_plan_preview(
        self,
        plan_id: int,
        page: int = 1,
        page_size: int = 50,
        only_changed: bool = False,
        user_id: int | None = None,
    ) -> dict[str, Any]:
        with self.SessionLocal() as session:
            plan, metadata, metadata_str, wf, rev, definition, runtime_inputs = self._validate_rebuild_eligibility(session, plan_id)

            effective_root_ids = runtime_inputs["root_ids"]
            res = self.workflow_service.compile_workflow_definition(
                session=session,
                definition=definition,
                workflow_id=wf.id,
                workflow_revision=rev.revision,
                definition_sha256=rev.definition_sha256,
                override_root_ids=effective_root_ids,
                runtime_directory=runtime_inputs.get("directory"),
            )

            all_items = res.planned_operations
            if only_changed:
                all_items = [item for item in all_items if item.get("operation") in {"rename", "move", "quarantine"}]

            total = len(all_items)
            total_pages = math.ceil(total / page_size) if total > 0 else 1
            start = (page - 1) * page_size
            end = start + page_size
            page_items = all_items[start:end]

            preview_items = [
                {
                    "source_path": item["source"],
                    "target_path": item.get("target"),
                    "operation": item["operation"],
                    "mtime_ns": item.get("mtime_ns"),
                    "changed": item.get("operation") in {"rename", "move", "quarantine"},
                    "metadata": {k: v for k, v in item.items() if k not in {"source", "target", "operation", "mtime_ns"}},
                }
                for item in page_items
            ]

            return {
                "source_plan_id": plan_id,
                "workflow_id": wf.id,
                "workflow_revision": rev.revision,
                "definition_sha256": rev.definition_sha256,
                "runtime_inputs": runtime_inputs,
                "preview_source": "organizer-live-readonly" if definition.mode == "organizer" else "index",
                "live_filesystem_verified": False,
                "compile_digest": res.compile_digest,
                "matched_count": res.matched_count,
                "matched_bytes": res.matched_bytes,
                "planned_operations_count": len(res.planned_operations),
                "page": page,
                "page_size": page_size,
                "total_pages": total_pages,
                "items": preview_items,
            }

    def rebuild_plan(
        self,
        plan_id: int,
        expected_compile_digest: str,
        plan_name: str | None = None,
        user_id: int | None = None,
    ) -> dict[str, Any]:
        # Phase 1: Read-only verification & compile in dedicated read session
        with self.SessionLocal() as read_session:
            plan, metadata, metadata_str, wf, rev, definition, runtime_inputs = self._validate_rebuild_eligibility(read_session, plan_id)

            effective_root_ids = runtime_inputs["root_ids"]
            res = self.workflow_service.compile_workflow_definition(
                session=read_session,
                definition=definition,
                workflow_id=wf.id,
                workflow_revision=rev.revision,
                definition_sha256=rev.definition_sha256,
                override_root_ids=effective_root_ids,
                runtime_directory=runtime_inputs.get("directory"),
            )

            # Capture immutable snapshots for write phase
            captured_plan_id = plan.id
            captured_metadata_str = metadata_str
            captured_wf_id = wf.id
            captured_wf_name = wf.name
            captured_revision = rev.revision
            captured_definition_sha256 = metadata.get("definition_sha256")
            captured_runtime_inputs = json.loads(json.dumps(runtime_inputs))
            captured_compile_digest = res.compile_digest
            captured_compile_context = res.compile_context
            captured_matched_count = res.matched_count
            captured_matched_bytes = res.matched_bytes
            captured_planned_operations = list(res.planned_operations)
            captured_directory_sources = dict(res.directory_sources)

        # read_session is completely closed and identity map destroyed

        if expected_compile_digest != captured_compile_digest:
            raise WorkflowDigestMismatchError(
                f"Workflow rebuild compile digest mismatch: expected '{expected_compile_digest}', got '{captured_compile_digest}'",
                details={
                    "expected_compile_digest": expected_compile_digest,
                    "actual_compile_digest": captured_compile_digest,
                },
            )

        # Phase 2: Fresh write session with immediate write lock & fresh DB recheck
        with self.SessionLocal() as write_session:
            write_session.execute(text("BEGIN IMMEDIATE"))
            source_plan = write_session.get(BatchPlan, captured_plan_id)
            active_job = _get_active_execution_job(write_session, captured_plan_id)
            source_wf = write_session.get(Workflow, captured_wf_id)
            source_rev = write_session.scalar(
                select(WorkflowRevision).where(
                    WorkflowRevision.workflow_id == captured_wf_id,
                    WorkflowRevision.revision == captured_revision,
                )
            ) if source_wf else None

            if (
                source_plan is None
                or source_plan.status != "stale"
                or active_job is not None
                or source_plan.metadata_json != captured_metadata_str
                or source_wf is None
                or source_wf.archived_at is not None
                or source_rev is None
                or source_rev.definition_sha256 != captured_definition_sha256
            ):
                write_session.rollback()
                raise WorkflowDigestMismatchError(
                    "Source plan or workflow lineage changed during rebuild transaction",
                    details={"plan_id": plan_id},
                )

            new_name = plan_name or f"工作流重建计划 - {captured_wf_name} (r{captured_revision})"
            new_metadata = {
                "source": "workflow",
                "workflow_id": captured_wf_id,
                "workflow_name": captured_wf_name,
                "workflow_revision": captured_revision,
                "definition_sha256": captured_definition_sha256,
                "compile_digest": captured_compile_digest,
                "runtime_inputs": captured_runtime_inputs,
                "compile_context": captured_compile_context,
                "matched_count": captured_matched_count,
                "matched_bytes": captured_matched_bytes,
                "rebuild_of_plan_id": plan_id,
                "rebuild_source_status": "stale",
                "created_by_user_id": user_id,
            }
            if captured_runtime_inputs.get("directory") is not None:
                new_metadata["workflow_mode"] = "file"
            new_plan = BatchPlan(
                name=new_name,
                kind=f"workflow-{captured_wf_id}",
                status="draft",
                expected_changes=len(captured_planned_operations),
                expected_reclaim_bytes=0,
                metadata_json=json.dumps(new_metadata, ensure_ascii=False),
                created_at=utcnow(),
            )
            write_session.add(new_plan)
            write_session.flush()

            for op in captured_planned_operations:
                item_metadata = {k: v for k, v in op.items() if k not in {"source", "target", "operation", "sequence"}}
                source = captured_directory_sources.get(op.get("candidate_id"), {})
                item = BatchPlanItem(
                    plan_id=new_plan.id,
                    sequence=op.get("sequence", 0),
                    operation=op["operation"],
                    source_path=op["source"],
                    target_path=op.get("target"),
                    expected_inode=source.get("expected_inode", 0),
                    expected_device=source.get("expected_device", 0),
                    expected_mtime_ns=source.get("expected_mtime_ns", 0),
                    expected_size=source.get("expected_size", op.get("size", 0)),
                    expected_hash=op.get("hash", ""),
                    state="pending",
                    reason="",
                    metadata_json=json.dumps(item_metadata, ensure_ascii=False),
                )
                write_session.add(item)
            write_session.commit()
            write_session.refresh(new_plan)
            return {
                "id": new_plan.id,
                "plan_id": new_plan.id,
                "name": new_plan.name,
                "status": new_plan.status,
                "rebuild_of_plan_id": plan_id,
                "expected_changes": new_plan.expected_changes,
                "compile_digest": captured_compile_digest,
            }

    def get_dedupe_preview(
        self,
        scan_job_id: int,
        scorer_config: dict[str, Any] | None = None,
        storage_action: str = "quarantine",
        page: int = 1,
        page_size: int = 50,
    ) -> dict[str, Any]:
        effective_protect_last_file = bool(getattr(self.settings, "protect_last_file", True))

        raw_allowed = getattr(self.settings, "allowed_roots", None)
        if raw_allowed:
            effective_allowed_roots = tuple(
                Path(canonicalize_safety_path(r))
                for r in raw_allowed
                if str(r).strip()
            )
        else:
            effective_allowed_roots = ()

        raw_quarantine = getattr(self.settings, "quarantine_root", None)
        effective_quarantine_root = (
            Path(canonicalize_safety_path(raw_quarantine))
            if raw_quarantine is not None and str(raw_quarantine).strip()
            else None
        )

        storage_action = normalize_storage_action(storage_action)
        with self.SessionLocal() as session:
            compilation = compile_advanced_dedupe_preview(
                session=session,
                scan_job_id=scan_job_id,
                config=scorer_config or {},
                protect_last_file=effective_protect_last_file,
                allowed_roots=effective_allowed_roots,
                quarantine_root=effective_quarantine_root,
            )
        if storage_action == "quarantine":
            action_snapshot = {}
            action_snapshot_digest = None
        else:
            action_snapshot = build_storage_action_snapshot(compilation, storage_action)
            action_snapshot_digest = storage_action_snapshot_digest(action_snapshot)
        return build_preview_response(
            compilation=compilation,
            protect_last_file=effective_protect_last_file,
            allowed_roots=effective_allowed_roots,
            quarantine_root=effective_quarantine_root,
            storage_action=storage_action,
            storage_action_snapshot=action_snapshot,
            storage_action_snapshot_digest=action_snapshot_digest,
            page=page,
            page_size=page_size,
        )

    def _capture_effective_dedupe_safety_snapshot(self) -> tuple[bool, tuple[Path, ...], Path | None, dict[str, Any]]:
        protect_last_file = bool(getattr(self.settings, "protect_last_file", True))

        raw_allowed = getattr(self.settings, "allowed_roots", None)
        allowed_roots = tuple(
            Path(canonicalize_safety_path(root))
            for root in (raw_allowed or ())
            if str(root).strip()
        )

        raw_quarantine = getattr(self.settings, "quarantine_root", None)
        quarantine_root = (
            Path(canonicalize_safety_path(raw_quarantine))
            if raw_quarantine is not None and str(raw_quarantine).strip()
            else None
        )

        policy = canonicalize_effective_safety_policy(
            protect_last_file=protect_last_file,
            allowed_roots=allowed_roots,
            quarantine_root=quarantine_root,
        )
        return protect_last_file, allowed_roots, quarantine_root, policy

    def _capture_dedupe_safety_snapshot(self):
        return self.workflow_service._capture_dedupe_safety_snapshot()

    def create_advanced_dedupe_plan(
        self,
        scan_job_id: int,
        *,
        scorer_config: dict[str, Any],
        expected_preview_digest: str,
        storage_action: str = "quarantine",
    ) -> dict[str, Any]:
        storage_action = normalize_storage_action(storage_action)
        protect_last_file, allowed_roots, quarantine_root, effective_safety_policy = (
            self._capture_effective_dedupe_safety_snapshot()
        )

        with self.SessionLocal() as session:
            compilation = compile_advanced_dedupe_preview(
                session=session,
                scan_job_id=scan_job_id,
                config=scorer_config,
                protect_last_file=protect_last_file,
                allowed_roots=allowed_roots,
                quarantine_root=quarantine_root,
            )

        if storage_action == "quarantine":
            action_snapshot = {}
            action_snapshot_digest = None
        else:
            action_snapshot = build_storage_action_snapshot(compilation, storage_action)
            action_snapshot_digest = storage_action_snapshot_digest(action_snapshot)
        action_paths = actionable_storage_paths(action_snapshot)

        actual_preview_digest = compute_preview_digest(
            scan_job_id=compilation.scan_job_id,
            scorer_config_digest=compilation.scorer_config_digest,
            source_snapshot_digest=compilation.source_snapshot_digest,
            decision_digest=compilation.decision_digest,
            effective_safety_policy=effective_safety_policy,
            storage_action=storage_action,
            storage_action_snapshot_digest=action_snapshot_digest,
        )
        if actual_preview_digest.lower() != expected_preview_digest.lower():
            raise DedupePreviewChangedError(details={
                "expected_preview_digest": expected_preview_digest.lower(),
                "actual_preview_digest": actual_preview_digest,
            })

        planned_action_count = (
            compilation.planned_quarantine_count
            if storage_action == "quarantine"
            else len(action_paths)
        )
        if planned_action_count == 0:
            raise DedupeEmptyPlanError(
                "DEDUPE_EMPTY_PLAN: selected storage action produced no actionable intents",
                details={
                    "scan_job_id": scan_job_id,
                    "storage_action": storage_action,
                    "preview_digest": actual_preview_digest,
                },
            )

        intents = build_advanced_dedupe_draft_intents(
            compilation,
            protect_last_file=protect_last_file,
            storage_action=storage_action,
            actionable_source_paths=action_paths,
        )
        if len(intents) != planned_action_count:
            raise DedupeInvalidConfigError(
                "Advanced dedupe intent count does not match storage-action preview",
                details={
                    "storage_action": storage_action,
                    "planned_action_count": planned_action_count,
                    "intent_count": len(intents),
                },
            )

        plan = self._persist_advanced_dedupe_draft(
            scan_job_id=scan_job_id,
            compilation=compilation,
            preview_digest=actual_preview_digest,
            effective_safety_policy=effective_safety_policy,
            storage_action=storage_action,
            storage_action_snapshot_digest=action_snapshot_digest,
            storage_action_reclaim_bytes_value=storage_action_reclaim_bytes(action_snapshot),
            storage_action_released_bytes_by_root_value=(
                {
                    str(key): value
                    for key, value in sorted(
                        compilation.released_bytes_by_scan_root.items()
                    )
                }
                if storage_action == "quarantine"
                else storage_action_released_bytes_by_scan_root(
                    action_snapshot,
                    len(compilation.scan_roots),
                )
            ),
            intents=intents,
        )

        return {
            "id": plan.id,
            "plan_id": plan.id,
            "status": plan.status,
            "items": len(intents),
            "expected_changes": plan.expected_changes,
            "expected_reclaim_bytes": plan.expected_reclaim_bytes,
            "preview_digest": actual_preview_digest,
        }

    def _persist_advanced_dedupe_draft(
        self,
        *,
        scan_job_id: int,
        compilation,
        preview_digest: str,
        effective_safety_policy: dict[str, Any],
        storage_action: str,
        storage_action_snapshot_digest: str | None,
        storage_action_reclaim_bytes_value: int,
        storage_action_released_bytes_by_root_value: dict[str, int],
        intents: tuple[DedupeDraftIntent, ...],
    ) -> BatchPlan:
        metadata = {
            "source": "dedupe",
            "dedupe_engine_version": 1,
            "scan_job_id": scan_job_id,
            "scorer_config": canonical_config_dict(compilation.scorer_config),
            "scorer_config_digest": compilation.scorer_config_digest,
            "source_snapshot_digest": compilation.source_snapshot_digest,
            "decision_digest": compilation.decision_digest,
            "preview_digest": preview_digest,
            "db_lineage_digest": compilation.db_lineage_digest,
            "selection_mode": compilation.summary.get("selection_mode"),
            "storage_action": storage_action,
            "storage_action_snapshot_digest": storage_action_snapshot_digest,
            "effective_safety_policy": effective_safety_policy,
            "summary": {
                "actionable_group_count": compilation.actionable_group_count,
                "skipped_group_count": compilation.skipped_group_count,
                "storage_action": storage_action,
                "planned_action_count": len(intents),
                "planned_quarantine_count": compilation.planned_quarantine_count if storage_action == "quarantine" else 0,
                "storage_blocked_count": (
                    max(0, compilation.planned_quarantine_count - len(intents))
                    if storage_action != "quarantine"
                    else 0
                ),
                "expected_reclaim_bytes": (
                    compilation.expected_reclaim_bytes
                    if storage_action == "quarantine"
                    else storage_action_reclaim_bytes_value
                ),
                "released_bytes_by_scan_root": storage_action_released_bytes_by_root_value,
            },
        }

        with self.SessionLocal() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            current_lineage = compute_current_dedupe_db_lineage_digest(session, scan_job_id)
            if current_lineage != compilation.db_lineage_digest:
                session.rollback()
                raise DedupePreviewChangedError(details={
                    "reason": "db_lineage_changed",
                    "expected_db_lineage_digest": compilation.db_lineage_digest,
                    "actual_db_lineage_digest": current_lineage,
                    "preview_digest": preview_digest,
                })

            plan = BatchPlan(
                name=f"scan-{scan_job_id}-advanced-dedupe",
                kind="dedupe",
                status="draft",
                expected_changes=len(intents),
                expected_reclaim_bytes=(
                    compilation.expected_reclaim_bytes
                    if storage_action == "quarantine"
                    else storage_action_reclaim_bytes_value
                ),
                metadata_json=json.dumps(metadata, ensure_ascii=False, sort_keys=True),
            )
            session.add(plan)
            session.flush()

            for intent in intents:
                session.add(BatchPlanItem(
                    plan_id=plan.id,
                    sequence=intent.sequence,
                    operation=intent.operation,
                    source_path=intent.source_path,
                    target_path=None,
                    keep_path=intent.keep_path,
                    expected_size=intent.expected_size,
                    expected_mtime_ns=intent.expected_mtime_ns,
                    expected_device=intent.expected_device,
                    expected_inode=intent.expected_inode,
                    expected_hash=intent.expected_hash,
                    state="planned",
                    metadata_json=intent.metadata_json,
                ))

            session.commit()
            session.refresh(plan)
            return plan

    def get_batch_utility_preview(
        self,
        *,
        action: QuarantineFilteredAction | SuffixTransformAction | FlattenOneLevelAction | RemoveEmptyDirsAction,
        page: int = 1,
        page_size: int = 50,
    ) -> dict[str, Any]:
        snapshot = capture_batch_utility_safety_snapshot(self.settings)
        with self.SessionLocal() as session:
            compilation = compile_batch_utility_preview(
                session=session,
                action=action,
                safety_snapshot=snapshot,
            )
            return build_batch_utility_preview_response(
                compilation,
                snapshot,
                page=page,
                page_size=page_size,
            )

    def create_batch_utility_plan(
        self,
        *,
        action: QuarantineFilteredAction | SuffixTransformAction | FlattenOneLevelAction | RemoveEmptyDirsAction,
        expected_preview_digest: str,
    ) -> dict[str, Any]:
        # Phase A: Authoritative recompile outside write transaction
        safety_snapshot = capture_batch_utility_safety_snapshot(self.settings)
        with self.SessionLocal() as session:
            compilation = compile_batch_utility_preview(
                session=session,
                action=action,
                safety_snapshot=safety_snapshot,
            )

        actual_preview_digest = compute_preview_digest_from_compilation(
            compilation,
            safety_snapshot,
        )

        expected_norm = (expected_preview_digest or "").strip().lower()
        actual_norm = actual_preview_digest.strip().lower()
        if expected_norm != actual_norm:
            raise BatchUtilityPreviewChangedError(
                "Preview digest mismatch during plan generation",
                details={
                    "expected_preview_digest": expected_preview_digest,
                    "actual_preview_digest": actual_preview_digest,
                },
            )

        if compilation.blocking_conflict_count > 0:
            blocking_rows = [
                r for r in compilation.rows
                if r.get("decision") in ("BLOCKING_CONFLICT", "CONFLICT")
            ]
            conflicts_detail = [
                {
                    "source_path": r["source_path"],
                    "target_path": r.get("target_path"),
                    "reason_code": r.get("reason_code"),
                    "reason": r.get("reason"),
                }
                for r in blocking_rows
            ]
            err_details = {
                "blocking_conflict_count": compilation.blocking_conflict_count,
                "conflicts": conflicts_detail,
            }
            codes = {r.get("reason_code") for r in blocking_rows}

            # Priority 1: TARGET_SYMLINK -> BATCH_UTILITY_SYMLINK_BLOCKED
            if any(c in codes for c in ("TARGET_SYMLINK", "WRAPPER_CHILD_SYMLINK")):
                raise BatchUtilitySymlinkBlockedError(
                    "Target path is a symlink",
                    details=err_details,
                )
            # Priority 2: TARGET_OUTSIDE_ALLOWED_ROOT / SOURCE_OUTSIDE_ALLOWED_ROOT -> BATCH_UTILITY_CROSS_ROOT
            elif any(c in codes for c in ("TARGET_OUTSIDE_ALLOWED_ROOT", "SOURCE_OUTSIDE_ALLOWED_ROOT", "CROSS_ROOT")):
                raise BatchUtilityCrossRootError(
                    "Source or target path is outside allowed roots",
                    details=err_details,
                )
            # Priority 3: NAME_TOO_LONG -> BATCH_UTILITY_NAME_TOO_LONG
            elif "NAME_TOO_LONG" in codes:
                raise BatchUtilityNameTooLongError(
                    "Target filename exceeds maximum length",
                    details=err_details,
                )
            # Priority 4: CASE_ONLY_COLLISION -> BATCH_UTILITY_CASE_COLLISION
            elif "CASE_ONLY_COLLISION" in codes:
                raise BatchUtilityCaseCollisionError(
                    "Case-only collision detected for target path",
                    details=err_details,
                )
            # Priority 5: TARGET_EXISTS, PLANNED_TARGET_COLLISION, RESERVED_TARGET, RENAME_CYCLE -> BATCH_UTILITY_COLLISION
            elif any(c in codes for c in ("TARGET_EXISTS", "PLANNED_TARGET_COLLISION", "RESERVED_TARGET", "RENAME_CYCLE")):
                raise BatchUtilityCollisionError(
                    "Target collision or cycle detected in batch utility plan",
                    details=err_details,
                )
            else:
                raise BatchUtilityConflictError(
                    "Blocking conflicts detected in batch utility plan",
                    details=err_details,
                )


        if len(compilation.intents) == 0:
            raise BatchUtilityEmptyPlanError(
                "No actionable items in batch utility action",
                details={
                    "matched_count": compilation.matched_count,
                    "skipped_count": compilation.skipped_count,
                    "safety_excluded_count": compilation.safety_excluded_count,
                    "blocking_conflict_count": compilation.blocking_conflict_count,
                },
            )

        # Phase B: Short BEGIN IMMEDIATE persistence transaction
        plan = self._persist_batch_utility_draft(
            compilation=compilation,
            preview_digest=actual_preview_digest,
            safety_snapshot=safety_snapshot,
        )

        action_type = compilation.canonical_action.get("type", "quarantine_filtered")
        return {
            "id": plan.id,
            "plan_id": plan.id,
            "status": plan.status,
            "utility_action": action_type,
            "expected_changes": plan.expected_changes,
            "expected_reclaim_bytes": plan.expected_reclaim_bytes,
            "preview_digest": actual_preview_digest,
        }

    def _persist_batch_utility_draft(
        self,
        *,
        compilation: BatchUtilityCompilation,
        preview_digest: str,
        safety_snapshot: BatchUtilitySafetySnapshot,
    ) -> BatchPlan:
        with self.SessionLocal() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            action_type = compilation.canonical_action.get("type", "quarantine_filtered")
            if action_type in {"flatten_one_level", "remove_empty_dirs"}:
                current_lineage = None
            elif action_type == "suffix_transform":
                current_lineage = compute_current_suffix_transform_db_lineage_digest(
                    session,
                    compilation.canonical_action,
                    compiled_where_clause=compilation.compiled_where_clause,
                    filter_policy_snapshot=compilation.filter_policy_snapshot,
                )
            else:
                current_lineage = compute_current_quarantine_filtered_db_lineage_digest(
                    session,
                    compilation.canonical_action,
                    compiled_where_clause=compilation.compiled_where_clause,
                    filter_policy_snapshot=compilation.filter_policy_snapshot,
                )
            if compilation.db_lineage_digest is not None and current_lineage != compilation.db_lineage_digest:
                session.rollback()
                raise BatchUtilityPreviewChangedError(
                    "Database lineage changed before draft persistence",
                    details={
                        "expected_db_lineage_digest": compilation.db_lineage_digest,
                        "actual_db_lineage_digest": current_lineage,
                        "preview_digest": preview_digest,
                    },
                )

            roots_meta = []
            for rid in compilation.canonical_action.get("root_ids", []):
                r = session.get(IndexRoot, rid)
                if r:
                    roots_meta.append({"index_root_id": r.id, "root": r.root})

            plan_metadata = {
                "source": "batch-utility",
                "utility_action": action_type,
                "utility_engine_version": 1,
                "canonical_action_config": compilation.canonical_action,
                "action_config_digest": compilation.action_config_digest,
                "source_snapshot_digest": compilation.source_snapshot_digest,
                "preview_digest": preview_digest,
                "effective_safety_policy": safety_snapshot.effective_policy,
                "canonical_filter": compilation.canonical_action.get("filter"),
                "roots": roots_meta,
                "summary": compilation.summary,
            }
            if action_type == "flatten_one_level":
                plan_metadata["wrapper_paths"] = compilation.canonical_action.get("wrapper_paths", [])
            elif action_type == "remove_empty_dirs":
                plan_metadata["scope_paths"] = compilation.canonical_action.get("scope_paths", [])

            plan_name = f"batch-utility-{action_type.replace('_', '-')}"
            plan = BatchPlan(
                name=plan_name,
                kind="batch-utility",
                status="draft",
                expected_changes=len(compilation.intents),
                expected_reclaim_bytes=compilation.expected_reclaim_bytes,
                metadata_json=json.dumps(plan_metadata, ensure_ascii=False, sort_keys=True),
            )
            session.add(plan)
            session.flush()

            for intent in compilation.intents:
                session.add(BatchPlanItem(
                    plan_id=plan.id,
                    sequence=intent.sequence,
                    operation=intent.operation,
                    source_path=intent.source_path,
                    target_path=intent.target_path,
                    keep_path=intent.keep_path,
                    expected_size=intent.expected_size,
                    expected_mtime_ns=intent.expected_mtime_ns,
                    expected_device=intent.expected_device,
                    expected_inode=intent.expected_inode,
                    expected_hash=intent.expected_hash,
                    state="planned",
                    metadata_json=intent.metadata_json,
                ))

            session.commit()
            session.refresh(plan)
            return plan


