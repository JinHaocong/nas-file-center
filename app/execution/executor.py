from __future__ import annotations

import contextlib
from dataclasses import dataclass
import errno
import json
import os
from pathlib import Path
import re
import stat
from typing import Any, Iterable

from app.batch.plans import OperationItem
from app.execution.utility_structural_cleanup import remove_authorized_empty_wrapper
from app.execution.verifier import verify_duplicate_pair
from app.path_safety import UnsafePathError, is_reserved_quarantine_path, require_allowed_path


@dataclass(frozen=True)
class ItemResult:
    state: str
    reason: str
    result_path: Path | None = None
    # COMPAT transactional quarantine already performs authoritative pre/post
    # capture SHA256 qualification and persists the frozen identity on the
    # QuarantineEntry. Callers may therefore skip a redundant pathname hash
    # that would otherwise reread the same payload only for discarded data.
    quarantine_identity_authoritative: bool = False


def _skip(reason: str) -> ItemResult:
    return ItemResult("skipped", reason)


def _quarantine_completion_postcondition(source: Path, target: Path) -> str | None:
    """A Quarantine move is complete only when the source name is retired."""

    if os.path.lexists(source):
        return (
            "QUARANTINE_SOURCE_RETIREMENT_UNCONFIRMED: source pathname still "
            f"exists after quarantine mutation: {source}"
        )
    if not os.path.lexists(target):
        return (
            "QUARANTINE_PUBLICATION_UNCONFIRMED: quarantine payload is missing "
            f"after quarantine mutation: {target}"
        )
    return None


def _count_regular_files(root: Path) -> int:
    """Return enough information for the Last-File fence without a full tree count.

    The only caller needs to distinguish 0/1 regular files from 2-or-more.
    Stop immediately at two so healthy protected trees do not get recursively
    walked to completion for every Execute item.
    """
    count = 0
    for current, dirnames, filenames in os.walk(root, followlinks=False):
        current_path = Path(current)
        dirnames[:] = [d for d in dirnames if not (current_path / d).is_symlink()]
        for name in filenames:
            p = current_path / name
            if not p.is_symlink() and p.is_file():
                count += 1
                if count >= 2:
                    return count
    return count


def _compat_regular_file_move_noreplace(source: Path, target: Path) -> None:
    """Fallback for filesystems without native RENAME_NOREPLACE.

    Hard-link publication provides atomic no-clobber target creation. The source
    binding is removed only after publication succeeds. Directories and special
    files remain unsupported so the fallback cannot silently weaken semantics.
    """
    source_stat = os.lstat(source)
    if not stat.S_ISREG(source_stat.st_mode):
        raise OSError(
            errno.EOPNOTSUPP,
            "COMPAT no-replace move supports regular files only",
            os.fspath(source),
        )

    os.link(source, target, follow_symlinks=False)
    try:
        os.unlink(source)
    except OSError as unlink_error:
        try:
            os.unlink(target)
        except OSError as rollback_error:
            raise OSError(
                errno.EIO,
                f"COMPAT no-replace move rollback failed: {rollback_error}",
                os.fspath(source),
            ) from unlink_error
        raise


# A small per-Worker cache avoids repeat mkdir(exist_ok=True) for thousands
# of moves into the same P/V directory. Each hit must still lstat and compare
# the live directory identity. A replaced directory fails closed instead of
# blindly trusting cached existence (including symlink replacement).
_MEDIA_MOVE_PARENT_CACHE_LIMIT = 512


def _ensure_move_parent(
    parent: Path,
    cache: dict[str, tuple[int, int]] | None,
) -> None:
    if cache is None:
        parent.mkdir(parents=True, exist_ok=True)
        return
    key = str(parent)
    expected = cache.get(key)
    if expected is None:
        parent.mkdir(parents=True, exist_ok=True)
    current = os.lstat(parent)
    if not stat.S_ISDIR(current.st_mode):
        raise OSError(errno.ENOTDIR, "Media move target parent is no longer a directory", key)
    identity = (int(current.st_dev), int(current.st_ino))
    if expected is not None and identity != expected:
        raise OSError(errno.ESTALE, "Media move target parent changed during execution", key)
    if expected is None:
        if len(cache) >= _MEDIA_MOVE_PARENT_CACHE_LIMIT:
            cache.pop(next(iter(cache)))
        cache[key] = identity


def _containing_root(path: Path, roots: Iterable[Path | str]) -> tuple[int, Path] | None:
    resolved_roots = [Path(r).expanduser().resolve(strict=False) for r in roots]
    matches = [(i, r) for i, r in enumerate(resolved_roots) if path == r or path.is_relative_to(r)]
    if not matches:
        return None
    return max(matches, key=lambda pair: len(pair[1].parts))


def _safe_plan_id(plan_id: str) -> str:
    return re.sub(r"[^A-Za-z0-9._-]+", "_", plan_id) or "plan"


def _quarantine_target(source: Path, *, allowed_roots: Iterable[Path | str], quarantine_root: Path, plan_id: str) -> Path:
    match = _containing_root(source, allowed_roots)
    if match is None:
        raise UnsafePathError(f"Path is outside configured roots: {source}")
    index, root = match
    relative = source.relative_to(root)
    return quarantine_root / _safe_plan_id(plan_id) / f"root-{index}" / relative


def _resolve_frozen_unlink_purge_authority(
    item: OperationItem,
    *,
    plan_id: str,
    session_factory: Any,
) -> tuple[int | None, dict | None, str | None]:
    """Resolve only the exact frozen Gate6-A2 BatchPlanItem authority.

    BatchPlanExecuteHandler historically passes quarantine-specific authority only
    for legacy operations. Gate6-A2 recovery therefore resolves the already-frozen
    item by the immutable plan/sequence/operation/source/identity binding. It never
    derives authority from live filesystem topology and never consults the old
    quarantine_purge manifest.
    """
    try:
        numeric_plan_id = int(plan_id)
    except (TypeError, ValueError):
        return None, None, "UNLINK_PURGE_AUTHORITY_MISSING: invalid frozen plan id"

    from app.models import BatchPlan, BatchPlanItem

    with session_factory() as session:
        plan = session.get(BatchPlan, numeric_plan_id)
        if plan is None or plan.kind != "quarantine-bulk-purge":
            return None, None, "UNLINK_PURGE_AUTHORITY_MISSING: Gate6-A2 bulk purge plan not found"

        rows = list(
            session.query(BatchPlanItem)
            .filter(
                BatchPlanItem.plan_id == numeric_plan_id,
                BatchPlanItem.sequence == item.sequence,
            )
            .all()
        )
        if len(rows) != 1:
            return None, None, "UNLINK_PURGE_AUTHORITY_MISSING: exact frozen plan item is not unique"
        row = rows[0]
        if row.operation != "quarantine_unlink_purge":
            return None, None, "UNLINK_PURGE_AUTHORITY_CHANGED: frozen operation identity changed"
        if row.source_path != os.fspath(item.source):
            return None, None, "UNLINK_PURGE_AUTHORITY_CHANGED: frozen source binding changed"
        if row.state != "executing":
            return None, None, "UNLINK_PURGE_AUTHORITY_CHANGED: frozen plan item is not executing"

        for attr in (
            "expected_device",
            "expected_inode",
            "expected_size",
            "expected_mtime_ns",
            "expected_hash",
        ):
            if getattr(row, attr) != getattr(item, attr):
                return None, None, f"UNLINK_PURGE_AUTHORITY_CHANGED: frozen {attr} binding changed"

        try:
            metadata = json.loads(row.metadata_json or "{}")
            plan_metadata = json.loads(plan.metadata_json or "{}")
        except Exception:
            return None, None, "UNLINK_PURGE_AUTHORITY_MISSING: malformed frozen purge metadata"
        if not isinstance(metadata, dict) or not isinstance(plan_metadata, dict):
            return None, None, "UNLINK_PURGE_AUTHORITY_MISSING: malformed frozen purge metadata"

        raw_entry_id = metadata.get("quarantine_entry_id")
        if not isinstance(raw_entry_id, int) or isinstance(raw_entry_id, bool) or raw_entry_id <= 0:
            return None, None, "UNLINK_PURGE_AUTHORITY_MISSING: invalid frozen quarantine_entry_id"
        frozen_manifest = metadata.get("unlink_manifest")
        if not isinstance(frozen_manifest, dict):
            return None, None, "UNLINK_PURGE_AUTHORITY_MISSING: frozen unlink manifest is missing"
        if metadata.get("purge_semantics") != "unlink_v1":
            return None, None, "UNLINK_PURGE_AUTHORITY_CHANGED: item purge semantics changed"
        if plan_metadata.get("action") != "purge" or plan_metadata.get("purge_semantics") != "unlink_v1":
            return None, None, "UNLINK_PURGE_AUTHORITY_CHANGED: plan purge semantics changed"
        if metadata.get("preview_digest") != plan_metadata.get("preview_digest"):
            return None, None, "UNLINK_PURGE_AUTHORITY_CHANGED: preview digest binding changed"
        entry_ids = plan_metadata.get("entry_ids")
        if not isinstance(entry_ids, list) or raw_entry_id not in entry_ids:
            return None, None, "UNLINK_PURGE_AUTHORITY_CHANGED: selected entry binding changed"
        if frozen_manifest.get("purge_semantics") != "unlink_v1":
            return None, None, "UNLINK_PURGE_AUTHORITY_CHANGED: unlink manifest semantics changed"
        if frozen_manifest.get("selected_entry_id") != raw_entry_id:
            return None, None, "UNLINK_PURGE_AUTHORITY_CHANGED: unlink manifest entry binding changed"
        if frozen_manifest.get("blockers") != []:
            return None, None, "UNLINK_PURGE_AUTHORITY_CHANGED: frozen unlink manifest is blocked"

        return raw_entry_id, frozen_manifest, None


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


def _resolve_utility_empty_wrapper_cleanup_authority(
    item: OperationItem,
    *,
    plan_id: str,
    session_factory: Any,
) -> bool:
    """Authorize only an exact frozen single-child MOVE -> empty-wrapper cleanup pair."""
    try:
        numeric_plan_id = int(plan_id)
    except (TypeError, ValueError):
        return False

    from sqlalchemy import select

    from app.models import BatchPlan, BatchPlanItem

    try:
        with session_factory() as session:
            plan = session.get(BatchPlan, numeric_plan_id)
            if plan is None:
                return False

            try:
                plan_metadata = json.loads(plan.metadata_json or "{}")
            except Exception:
                return False
            if not _is_single_child_wrapper_cleanup_plan_context(plan_metadata):
                return False

            current_rows = list(
                session.scalars(
                    select(BatchPlanItem).where(
                        BatchPlanItem.plan_id == numeric_plan_id,
                        BatchPlanItem.sequence == item.sequence,
                    )
                ).all()
            )
            if len(current_rows) != 1:
                return False
            current = current_rows[0]
            if current.operation != "rmdir_empty":
                return False
            if current.source_path != os.fspath(item.source):
                return False
            for frozen_identity in (
                current.expected_device,
                current.expected_inode,
                item.expected_device,
                item.expected_inode,
            ):
                if (
                    not isinstance(frozen_identity, int)
                    or isinstance(frozen_identity, bool)
                    or frozen_identity <= 0
                ):
                    return False
            if current.expected_device != item.expected_device:
                return False
            if current.expected_inode != item.expected_inode:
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
                        BatchPlanItem.plan_id == numeric_plan_id,
                        BatchPlanItem.sequence == current.sequence - 1,
                    )
                ).all()
            )
            if len(predecessor_rows) != 1:
                return False
            predecessor = predecessor_rows[0]
            if predecessor.operation != "move":
                return False
            if predecessor.state != "completed":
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
    except Exception:
        return False


def execute_item(
    item: OperationItem,
    *,
    allowed_roots: Iterable[Path | str],
    allow_mutation: bool,
    allow_delete: bool,
    quarantine_root: Path | str,
    plan_id: str,
    session_factory: Any = None,
    worker_id: str | None = None,
    quarantine_entry_id: int | None = None,
    purge_manifest: dict | None = None,
    unlink_manifest: dict | None = None,
    negative_capability_probe_cache: set[int] | None = None,
    directory_move_transaction_id: str | None = None,
    move_parent_cache: dict[str, tuple[int, int]] | None = None,
) -> ItemResult:
    if item.state == "completed":
        return ItemResult("completed", "already completed")
    if not allow_mutation:
        return _skip("filesystem mutation is disabled")

    if item.operation in {"hardlink_optimize", "reflink_optimize"}:
        if not session_factory or not worker_id:
            return ItemResult(
                "failed",
                "STORAGE_OPTIMIZATION_AUTHORITY_MISSING: worker authority and session_factory are required",
            )
        if item.keep is None:
            return ItemResult(
                "failed",
                "STORAGE_OPTIMIZATION_KEEP_MISSING: optimization item requires KEEP",
            )

        verified = verify_duplicate_pair(
            item.keep,
            item.source,
            allowed_roots=allowed_roots,
            expected_size=item.expected_size,
            expected_hash=item.expected_hash,
        )
        if not verified.ok:
            return ItemResult(
                "failed",
                f"STORAGE_OPTIMIZATION_DUPLICATE_VERIFY_FAILED:{verified.reason}",
            )

        try:
            from app.storage_optimization.executor import execute_storage_optimization

            reason = execute_storage_optimization(
                item,
                plan_id=plan_id,
                allowed_roots=allowed_roots,
                session_factory=session_factory,
                worker_id=worker_id,
            )
        except Exception as exc:
            from app.tasks.state_machine import JobLeaseLost

            if isinstance(exc, JobLeaseLost):
                raise
            return ItemResult("failed", str(exc))
        return ItemResult("completed", reason, Path(item.source))

    utility_empty_cleanup_authorized = False
    if item.operation == "rmdir_empty" and session_factory is not None:
        utility_empty_cleanup_authorized = _resolve_utility_empty_wrapper_cleanup_authority(
            item,
            plan_id=plan_id,
            session_factory=session_factory,
        )

    if (
        item.operation in {"unlink", "rmdir_empty", "quarantine_purge", "quarantine_unlink_purge", "media_corrupt_unlink_delete"}
        and not allow_delete
        and not utility_empty_cleanup_authorized
    ):
        return _skip("permanent deletion is disabled")
    if item.operation in {"hardlink_optimize", "reflink_optimize"}:
        if not session_factory or not worker_id:
            return ItemResult(
                "failed",
                "STORAGE_OPTIMIZATION_AUTHORITY_MISSING: Worker authority and session_factory are required",
            )
        try:
            from app.storage_optimization.executor import execute_storage_optimization

            reason = execute_storage_optimization(
                item,
                plan_id=plan_id,
                allowed_roots=allowed_roots,
                session_factory=session_factory,
                worker_id=worker_id,
            )
        except Exception as exc:
            from app.tasks.state_machine import JobLeaseLost

            if isinstance(exc, JobLeaseLost):
                raise
            return ItemResult("failed", str(exc))
        return ItemResult("completed", reason, Path(item.source))

    if item.operation == "media_corrupt_unlink_delete":
        if not session_factory or not worker_id:
            return ItemResult(
                "failed",
                "MEDIA_CORRUPT_DELETE_AUTHORITY_MISSING: worker authority and session_factory are required",
            )
        try:
            from app.media.corrupt_delete import execute_corrupt_media_delete

            reason = execute_corrupt_media_delete(
                item,
                plan_id=plan_id,
                allowed_roots=allowed_roots,
                quarantine_root=quarantine_root,
                session_factory=session_factory,
                worker_id=worker_id,
            )
        except Exception as exc:
            from app.tasks.state_machine import JobLeaseLost

            if isinstance(exc, JobLeaseLost):
                raise
            return ItemResult("failed", str(exc))
        return ItemResult("completed", reason)

    if item.operation == "quarantine_unlink_purge":
        if not session_factory or not worker_id:
            return ItemResult(
                "failed",
                "UNLINK_PURGE_AUTHORITY_MISSING: worker authority and session_factory are required",
            )

        resolved_entry_id = quarantine_entry_id
        resolved_manifest = unlink_manifest
        if resolved_entry_id is None or resolved_manifest is None:
            frozen_entry_id, frozen_manifest, authority_error = _resolve_frozen_unlink_purge_authority(
                item,
                plan_id=plan_id,
                session_factory=session_factory,
            )
            if authority_error is not None or frozen_entry_id is None or frozen_manifest is None:
                return ItemResult("failed", authority_error or "UNLINK_PURGE_AUTHORITY_MISSING")
            if resolved_entry_id is not None and resolved_entry_id != frozen_entry_id:
                return ItemResult("failed", "UNLINK_PURGE_AUTHORITY_CHANGED: quarantine entry binding changed")
            if resolved_manifest is not None and resolved_manifest != frozen_manifest:
                return ItemResult("failed", "UNLINK_PURGE_AUTHORITY_CHANGED: unlink manifest binding changed")
            resolved_entry_id = frozen_entry_id
            resolved_manifest = frozen_manifest

        try:
            from app.quarantine.unlink_purge import execute_journaled_unlink_purge

            execute_journaled_unlink_purge(
                session_factory,
                entry_id=resolved_entry_id,
                quarantine_root=quarantine_root,
                frozen_manifest=resolved_manifest,
                worker_id=worker_id,
            )
        except Exception as exc:
            from app.tasks.state_machine import JobLeaseLost

            if isinstance(exc, JobLeaseLost):
                raise
            return ItemResult("failed", str(exc))
        return ItemResult("completed", "purged")
    if item.operation == "quarantine_purge":
        return ItemResult(
            "failed",
            "EOPNOTSUPP: Gate6-A bulk permanent purge is deferred because safe hard-link ownership scope cannot be proven",
        )
        if not session_factory or not worker_id or not quarantine_entry_id or purge_manifest is None:
            return ItemResult(
                "failed",
                "EOPNOTSUPP: quarantine purge requires worker authority, session_factory, quarantine_entry_id, and frozen purge manifest",
            )
        if (
            item.expected_device is None
            or item.expected_inode is None
            or item.expected_size is None
            or item.expected_mtime_ns is None
            or not item.expected_hash
        ):
            return ItemResult(
                "failed",
                "PURGE_FROZEN_IDENTITY_MISSING: BatchPlanItem.expected_* is required",
            )
        frozen_identity = (
            int(item.expected_device),
            int(item.expected_inode),
            int(item.expected_size),
            int(item.expected_mtime_ns),
            str(item.expected_hash).lower(),
        )
        frozen_purge_authority = dict(purge_manifest)
        frozen_purge_authority["frozen_payload_identity"] = {
            "device": frozen_identity[0],
            "inode": frozen_identity[1],
            "size": frozen_identity[2],
            "mtime_ns": frozen_identity[3],
            "content_hash": frozen_identity[4],
        }

        from app.models import QuarantineEntry

        with session_factory() as session:
            q_entry = session.get(QuarantineEntry, quarantine_entry_id)
            if q_entry is None:
                return ItemResult(
                    "failed",
                    f"PURGE_FROZEN_IDENTITY_CHANGED: quarantine entry #{quarantine_entry_id} no longer exists",
                )
            current_identity = (
                int(q_entry.device or 0),
                int(q_entry.inode or 0),
                int(q_entry.size or 0),
                int(q_entry.mtime_ns or 0),
                str(q_entry.content_hash or "").lower(),
            )
            if current_identity != frozen_identity:
                return ItemResult(
                    "failed",
                    f"PURGE_FROZEN_IDENTITY_CHANGED: quarantine entry #{quarantine_entry_id} identity changed after Freeze",
                )
        try:
            from app.quarantine.purge import (
                destroy_transactional_purge_capture,
                execute_transactional_purge_capture,
            )
            execute_transactional_purge_capture(
                session_factory,
                quarantine_entry_id,
                worker_id,
                frozen_purge_authority,
                quarantine_root,
                list(allowed_roots),
            )
            destroy_transactional_purge_capture(
                session_factory,
                quarantine_entry_id,
                worker_id,
                frozen_purge_authority,
                quarantine_root,
                list(allowed_roots),
            )
        except Exception as exc:
            return ItemResult("failed", str(exc))
        return ItemResult("completed", "purged")
    if item.operation not in {"rename", "move", "touch", "quarantine", "unlink", "restore", "rmdir_empty", "mkdir_empty", "restore_empty_dir"}:
        return _skip(f"unsupported operation: {item.operation}")

    source_raw = Path(item.source)
    if source_raw.is_symlink():
        return _skip("symlink is not allowed")
    try:
        valid_roots = list(allowed_roots)
        if item.operation in {"restore", "restore_empty_dir"} and quarantine_root:
            valid_roots.append(Path(quarantine_root).resolve())
        source = require_allowed_path(source_raw, valid_roots)
    except UnsafePathError as exc:
        return _skip(str(exc))
    is_tx_restore = False
    tx_anchor_p = None
    tx_transaction_mode = None
    if item.operation == "restore" and session_factory and quarantine_entry_id:
        with session_factory() as session:
            from app.models import QuarantineEntry
            qe = session.get(QuarantineEntry, quarantine_entry_id)
            if qe and ((qe.tx_phase not in (None, "legacy")) or (qe.authoritative_anchor_path is not None)):
                is_tx_restore = True
                tx_transaction_mode = qe.transaction_mode
                if qe.authoritative_anchor_path:
                    tx_anchor_p = Path(qe.authoritative_anchor_path)

    if not is_tx_restore:
        if not source.exists():
            return _skip("source does not exist")

        if item.expected_size and source.is_file():
            try:
                if source.stat(follow_symlinks=False).st_size != item.expected_size:
                    return _skip("source size changed")
            except OSError as exc:
                return _skip(f"stat failed: {exc}")

    if item.protected_dir is not None and item.operation in {"quarantine", "unlink"}:
        protected = Path(item.protected_dir)
        try:
            protected = require_allowed_path(protected, allowed_roots)
        except UnsafePathError as exc:
            return _skip(str(exc))
        if source.is_relative_to(protected) and _count_regular_files(protected) <= 1:
            return _skip("protected directory last file")

    if item.keep is not None and item.operation in {"quarantine", "unlink"}:
        verified = verify_duplicate_pair(
            item.keep,
            source,
            allowed_roots=allowed_roots,
            expected_size=item.expected_size,
            expected_hash=item.expected_hash,
        )
        if not verified.ok:
            return _skip(verified.reason)

    try:
        if item.operation in {"rename", "move"}:
            if item.target is None:
                return _skip("target is required for rename/move")
            target_raw = Path(item.target)
            if target_raw.is_symlink():
                return _skip("target symlink is not allowed")
            target = require_allowed_path(target_raw, allowed_roots)
            _ensure_move_parent(
                target.parent,
                move_parent_cache if item.operation == "move" else None,
            )
            try:
                from app.fs_ops import rename_directory_noreplace_compat, rename_noreplace
                try:
                    rename_noreplace(source, target)
                except OSError as exc:
                    if exc.errno != errno.EOPNOTSUPP:
                        raise
                    source_stat = os.lstat(source)
                    if stat.S_ISDIR(source_stat.st_mode):
                        try:
                            rename_directory_noreplace_compat(source, target)
                        except OSError as compat_exc:
                            if compat_exc.errno != errno.EOPNOTSUPP:
                                raise
                            from app.execution.directory_transplant import move_directory_tree_noreplace
                            move_directory_tree_noreplace(
                                source,
                                target,
                                quarantine_root=quarantine_root,
                                plan_id=plan_id,
                                sequence=item.sequence,
                                expected_device=item.expected_device,
                                expected_inode=item.expected_inode,
                                transaction_id=directory_move_transaction_id,
                            )
                    elif stat.S_ISREG(source_stat.st_mode):
                        _compat_regular_file_move_noreplace(source, target)
                    else:
                        raise OSError(
                            errno.EOPNOTSUPP,
                            "COMPAT no-replace move supports regular files and positively-probed directories only",
                            os.fspath(source),
                        )
            except FileExistsError:
                return _skip("target already exists")
            except OSError as exc:
                return ItemResult("failed", str(exc))
            return ItemResult("completed", "moved", target)

        if item.operation == "restore":
            if item.target is None:
                return _skip("target is required for restore")
            target_raw = Path(item.target)
            if target_raw.is_symlink():
                return _skip("target symlink is not allowed")
            target = require_allowed_path(target_raw, allowed_roots)
            if is_reserved_quarantine_path(target, quarantine_root):
                return _skip("restore target cannot be within quarantine root")

            from app.quarantine.capability import MutationCapability, resolve_mutation_capability
            from app.quarantine.cross_storage import CROSS_STORAGE_MODE
            valid_roots = list(allowed_roots)
            if quarantine_root:
                valid_roots.append(Path(quarantine_root).resolve())
            probe_src = tx_anchor_p if (is_tx_restore and tx_anchor_p and tx_anchor_p.exists()) else source

            # A prior quarantine may have entered the verified-copy transaction
            # because linkat()/rename crossed a mount boundary even when st_dev
            # was identical (common with bind mounts / NAS mount layouts).
            # Persisted transaction mode is stronger evidence than a later
            # device-number-only capability probe, so restoration must use the
            # matching copy-verify-publish-retire protocol.
            if tx_transaction_mode == CROSS_STORAGE_MODE:
                capability = MutationCapability.CROSS_STORAGE_TRANSACTIONAL
            else:
                capability = resolve_mutation_capability(
                    probe_src,
                    target.parent,
                    quarantine_root,
                    valid_roots,
                    negative_probe_cache=negative_capability_probe_cache,
                )

            if capability == MutationCapability.CROSS_STORAGE_TRANSACTIONAL:
                if not session_factory or not worker_id or not quarantine_entry_id:
                    return ItemResult(
                        "failed",
                        "EOPNOTSUPP: cross-storage restore requires worker authority, session_factory and quarantine_entry_id",
                    )
                try:
                    from app.quarantine.cross_storage import execute_cross_storage_restore
                    execute_cross_storage_restore(
                        session_factory,
                        quarantine_entry_id,
                        worker_id,
                        allowed_roots=list(allowed_roots),
                        quarantine_root=quarantine_root,
                        destination=target,
                    )
                except Exception as exc:
                    return ItemResult("failed", str(exc))
                return ItemResult("completed", "restored", target)

            if capability == MutationCapability.COMPAT_TRANSACTIONAL:
                if not session_factory or not quarantine_entry_id:
                    return ItemResult("failed", "EOPNOTSUPP: transactional restore requires session_factory and quarantine_entry_id")

                with session_factory() as session:
                    from app.models import QuarantineEntry
                    q_entry = session.get(QuarantineEntry, quarantine_entry_id)
                    if not q_entry:
                        return ItemResult("failed", f"Quarantine entry #{quarantine_entry_id} not found")
                    has_anchor = bool(q_entry.authoritative_anchor_path and Path(q_entry.authoritative_anchor_path).exists())
                    if not has_anchor:
                        return ItemResult("failed", "EOPNOTSUPP: legacy quarantine entry without authoritative anchor cannot be restored under COMPAT_TRANSACTIONAL")

                try:
                    from app.quarantine.restore import execute_transactional_restore
                    execute_transactional_restore(
                        session_factory,
                        quarantine_entry_id,
                        worker_id=worker_id,
                        allowed_roots=valid_roots,
                        quarantine_root=quarantine_root,
                        custom_target=str(target),
                    )
                except Exception as exc:
                    return ItemResult("failed", str(exc))
                return ItemResult("completed", "restored", target)
            elif capability == MutationCapability.UNSUPPORTED:
                return ItemResult("failed", "unsupported mutation capability")
            else:
                # Final pre-mutation integrity checks for native atomic rename
                if item.expected_hash:
                    from app.quarantine.paths import safe_quarantine_hash
                    current_h = safe_quarantine_hash(source)
                    if current_h != item.expected_hash:
                        return ItemResult("failed", f"Hash verification failed: Quarantined file hash mismatch (expected {item.expected_hash}, got {current_h})")
                if item.expected_size is not None and item.expected_size > 0:
                    try:
                        st = source.stat(follow_symlinks=False)
                        if st.st_size != item.expected_size:
                            return ItemResult("failed", f"Quarantined file size mismatch (expected {item.expected_size}, got {st.st_size})")
                    except OSError as exc:
                        return ItemResult("failed", f"Stat failed on quarantined source: {exc}")

                target.parent.mkdir(parents=True, exist_ok=True)
                try:
                    from app.fs_ops import rename_noreplace
                    rename_noreplace(source, target)
                except FileExistsError:
                    return _skip("target already exists")
                except OSError as exc:
                    if exc.errno == errno.EXDEV:
                        return ItemResult("failed", "cross-filesystem restore is not supported")
                    if exc.errno == errno.EOPNOTSUPP:
                        return ItemResult("failed", "unsupported filesystem operation: RENAME_NOREPLACE")
                    return ItemResult("failed", str(exc))
                return ItemResult("completed", "restored", target)

        if item.operation == "touch":
            target_mtime_ns = getattr(item, "target_mtime_ns", None)
            if target_mtime_ns is None:
                expected_mtime_ns = getattr(item, "expected_mtime_ns", None)
                target_mtime_ns = expected_mtime_ns if (expected_mtime_ns or 0) > 0 else None
            if target_mtime_ns is not None:
                try:
                    st = source.stat(follow_symlinks=False)
                    atime_ns = getattr(st, "st_atime_ns", int(st.st_atime * 1e9))
                except OSError:
                    atime_ns = target_mtime_ns
                os.utime(source, ns=(atime_ns, target_mtime_ns), follow_symlinks=False)
            else:
                os.utime(source, None, follow_symlinks=False)
            return ItemResult("completed", "mtime refreshed", source)

        if item.operation == "quarantine":
            quarantine = Path(quarantine_root).expanduser().resolve(strict=False)
            quarantine_valid_roots = list(allowed_roots)
            resolved_allowed_roots = [Path(r).expanduser().resolve(strict=False) for r in quarantine_valid_roots]

            if not quarantine.exists():
                # Backward compatibility: an in-tree same-storage quarantine root may
                # still be created lazily. An external Gate6-C root must already exist
                # so a missing NAS/NVMe mount cannot silently turn into local storage.
                if any(quarantine == root or quarantine.is_relative_to(root) for root in resolved_allowed_roots):
                    quarantine.mkdir(parents=True, exist_ok=True)
                else:
                    return ItemResult(
                        "failed",
                        "external quarantine root is missing; refusing to create an unmounted cross-storage directory",
                    )

            if quarantine not in resolved_allowed_roots:
                quarantine_valid_roots.append(quarantine)

            if item.target is not None:
                target_raw = Path(item.target)
                if target_raw.is_symlink():
                    return _skip("target symlink is not allowed")
                target = require_allowed_path(target_raw, quarantine_valid_roots)
                if not is_reserved_quarantine_path(target, quarantine):
                    return _skip("quarantine target must be within quarantine root")
            else:
                target = _quarantine_target(
                    source,
                    allowed_roots=allowed_roots,
                    quarantine_root=quarantine,
                    plan_id=plan_id,
                )
                require_allowed_path(target, quarantine_valid_roots)

            try:
                from app.quarantine.cross_storage import ensure_safe_quarantine_parent
                ensure_safe_quarantine_parent(quarantine, target)
            except Exception as exc:
                return ItemResult("failed", f"invalid quarantine storage path: {exc}")

            from app.quarantine.capability import MutationCapability, resolve_mutation_capability
            capability = resolve_mutation_capability(
                source,
                target.parent,
                quarantine,
                quarantine_valid_roots,
                negative_probe_cache=negative_capability_probe_cache,
            )

            if capability == MutationCapability.CROSS_STORAGE_TRANSACTIONAL:
                if not session_factory or not worker_id or not quarantine_entry_id:
                    return ItemResult(
                        "failed",
                        "EOPNOTSUPP: cross-storage quarantine requires worker authority, session_factory and quarantine_entry_id",
                    )
                try:
                    from app.quarantine.cross_storage import execute_cross_storage_quarantine
                    execute_cross_storage_quarantine(
                        session_factory,
                        quarantine_entry_id,
                        worker_id,
                        allowed_roots=list(allowed_roots),
                        quarantine_root=quarantine,
                        expected_device=item.expected_device,
                        expected_inode=item.expected_inode,
                        expected_size=item.expected_size,
                        expected_mtime_ns=item.expected_mtime_ns,
                        expected_hash=item.expected_hash,
                    )
                except Exception as exc:
                    return ItemResult("failed", str(exc))
                postcondition_error = _quarantine_completion_postcondition(source, target)
                if postcondition_error is not None:
                    return ItemResult(
                        "failed",
                        postcondition_error,
                        target if os.path.lexists(target) else None,
                        quarantine_identity_authoritative=True,
                    )
                return ItemResult(
                    "completed",
                    "quarantined",
                    target,
                    quarantine_identity_authoritative=True,
                )

            if capability == MutationCapability.COMPAT_TRANSACTIONAL:
                if not session_factory or not worker_id or not quarantine_entry_id:
                    return ItemResult(
                        "failed",
                        "EOPNOTSUPP: transactional quarantine requires worker authority, session_factory and quarantine_entry_id",
                    )
                try:
                    from app.quarantine.engine import execute_transactional_quarantine
                    execute_transactional_quarantine(
                        session_factory,
                        quarantine_entry_id,
                        worker_id,
                        allowed_roots=quarantine_valid_roots,
                        quarantine_root=quarantine,
                    )
                except OSError as exc:
                    if exc.errno != errno.EXDEV:
                        return ItemResult("failed", str(exc))

                    # st_dev parity does not prove hard-link/rename reachability
                    # across Linux mount boundaries. Automatic fallback is safe
                    # only if COMPAT failed at its first candidate-anchor link:
                    # tx_phase remains "preparing" and no authoritative anchor
                    # has been promoted. Later EXDEV failures are deliberately
                    # left for transactional recovery instead of widening
                    # mutation authority.
                    with session_factory() as session:
                        from app.models import QuarantineEntry
                        fallback_entry = session.get(QuarantineEntry, quarantine_entry_id)
                        fallback_safe = bool(
                            fallback_entry is not None
                            and fallback_entry.tx_phase == "preparing"
                            and fallback_entry.authoritative_anchor_path is None
                        )
                    if not fallback_safe:
                        return ItemResult(
                            "failed",
                            f"EXDEV_AFTER_TRANSACTION_START: {exc}",
                        )

                    try:
                        from app.quarantine.cross_storage import execute_cross_storage_quarantine
                        execute_cross_storage_quarantine(
                            session_factory,
                            quarantine_entry_id,
                            worker_id,
                            allowed_roots=list(allowed_roots),
                            quarantine_root=quarantine,
                            expected_device=item.expected_device,
                            expected_inode=item.expected_inode,
                            expected_size=item.expected_size,
                            expected_mtime_ns=item.expected_mtime_ns,
                            expected_hash=item.expected_hash,
                        )
                    except Exception as fallback_exc:
                        return ItemResult("failed", str(fallback_exc))
                except Exception as exc:
                    return ItemResult("failed", str(exc))
                postcondition_error = _quarantine_completion_postcondition(source, target)
                if postcondition_error is not None:
                    return ItemResult(
                        "failed",
                        postcondition_error,
                        target if os.path.lexists(target) else None,
                        quarantine_identity_authoritative=True,
                    )
                return ItemResult(
                    "completed",
                    "quarantined",
                    target,
                    quarantine_identity_authoritative=True,
                )

            if capability == MutationCapability.UNSUPPORTED:
                return ItemResult("failed", "unsupported mutation capability")

            try:
                from app.fs_ops import rename_noreplace
                rename_noreplace(source, target)
            except FileExistsError:
                return _skip("quarantine target already exists")
            except OSError as exc:
                if exc.errno == errno.EXDEV:
                    return ItemResult("failed", "cross-filesystem quarantine requires Gate6-C transactional capability")
                if exc.errno == errno.EOPNOTSUPP:
                    return ItemResult("failed", "unsupported filesystem operation: RENAME_NOREPLACE")
                return ItemResult("failed", str(exc))
            return ItemResult("completed", "quarantined", target)

        if item.operation == "rmdir_empty":
            if quarantine_root and is_reserved_quarantine_path(source, quarantine_root):
                return _skip("source is in reserved quarantine storage")

            if utility_empty_cleanup_authorized and not os.path.lexists(source):
                return ItemResult(
                    "completed",
                    "paired wrapper cleanup already converged",
                )

            if source.is_symlink() or os.path.islink(source) or not source.is_dir():
                return _skip("source is not a directory")
            if item.expected_device or item.expected_inode:
                try:
                    st = os.lstat(source)
                    if (item.expected_device and st.st_dev != item.expected_device) or (item.expected_inode and st.st_ino != item.expected_inode):
                        return _skip("source identity changed")
                except OSError as exc:
                    return _skip(f"stat failed: {exc}")

            if utility_empty_cleanup_authorized:
                structural = remove_authorized_empty_wrapper(
                    source,
                    allowed_roots=allowed_roots,
                    expected_device=item.expected_device,
                    expected_inode=item.expected_inode,
                )
                return ItemResult(structural.state, structural.reason)

            from app.batch_utilities.empty_dir_quarantine import relocate_empty_dir_to_quarantine

            reloc_res = relocate_empty_dir_to_quarantine(
                source,
                allowed_roots=allowed_roots,
                quarantine_root=quarantine_root,
                plan_id=plan_id,
                sequence=item.sequence,
                expected_device=item.expected_device,
                expected_inode=item.expected_inode,
            )
            return ItemResult(
                state=reloc_res.state,
                reason=reloc_res.reason,
                result_path=reloc_res.quarantine_path if reloc_res.state == "completed" else (reloc_res.quarantine_path or source),
            )

        if item.operation == "mkdir_empty":
            if item.target is None:
                return _skip("target is required for mkdir_empty")
            target_raw = Path(item.target)
            if target_raw.is_symlink() or os.path.lexists(target_raw):
                return _skip("target already exists")
            try:
                rel = target_raw.relative_to(source)
                if str(rel) in ("", "."):
                    return _skip("target must be strict descendant of anchor")
            except Exception:
                return _skip("target is not descendant of anchor")
            parent = target_raw.parent
            if parent.is_symlink() or not parent.exists() or not parent.is_dir():
                return _skip("target parent is missing or not a directory")
            target = require_allowed_path(target_raw, allowed_roots)
            if quarantine_root and (
                is_reserved_quarantine_path(target, quarantine_root)
                or is_reserved_quarantine_path(source, quarantine_root)
                or is_reserved_quarantine_path(parent, quarantine_root)
            ):
                return _skip("path is in reserved quarantine storage")
            if item.expected_device or item.expected_inode:
                try:
                    st = os.lstat(source)
                    if (item.expected_device and st.st_dev != item.expected_device) or (item.expected_inode and st.st_ino != item.expected_inode):
                        return _skip("anchor identity changed")
                except OSError as exc:
                    return _skip(f"stat failed: {exc}")

            flags = os.O_RDONLY | os.O_DIRECTORY
            if hasattr(os, "O_NOFOLLOW"):
                flags |= os.O_NOFOLLOW

            with contextlib.ExitStack() as stack:
                try:
                    anchor_fd = os.open(str(source), flags)
                    stack.callback(os.close, anchor_fd)
                except OSError as exc:
                    return _skip(f"failed to open anchor directory: {exc}")

                try:
                    st_anchor = os.fstat(anchor_fd)
                except OSError as exc:
                    return _skip(f"stat failed on anchor: {exc}")

                if not stat.S_ISDIR(st_anchor.st_mode):
                    return _skip("anchor is not a directory")
                if (item.expected_device and st_anchor.st_dev != item.expected_device) or (
                    item.expected_inode and st_anchor.st_ino != item.expected_inode
                ):
                    return _skip("anchor identity changed")

                rel_to_anchor = target_raw.relative_to(source)
                parent_parts = rel_to_anchor.parts[:-1]
                leaf_name = rel_to_anchor.parts[-1]

                curr_fd = anchor_fd
                for comp in parent_parts:
                    try:
                        next_fd = os.open(comp, flags, dir_fd=curr_fd)
                        stack.callback(os.close, next_fd)
                        curr_fd = next_fd
                    except OSError:
                        return _skip("target parent is missing or not a directory")

                try:
                    os.stat(leaf_name, dir_fd=curr_fd, follow_symlinks=False)
                    return _skip("target already exists")
                except FileNotFoundError:
                    pass
                except OSError as exc:
                    if exc.errno == errno.ENOENT:
                        pass
                    else:
                        return ItemResult("failed", str(exc))

                try:
                    os.mkdir(leaf_name, dir_fd=curr_fd)
                except OSError as exc:
                    return ItemResult("failed", str(exc))

                return ItemResult("completed", "empty directory created", target)

        if item.operation == "restore_empty_dir":
            if item.target is None:
                return _skip("target is required for restore_empty_dir")
            target_raw = Path(item.target)
            if target_raw.is_symlink() or os.path.lexists(target_raw):
                return _skip("target already exists")

            target = require_allowed_path(target_raw, allowed_roots)
            if is_reserved_quarantine_path(target, quarantine_root):
                return _skip("restore target cannot be within quarantine root")

            if not is_reserved_quarantine_path(source, quarantine_root):
                return _skip("restore source must be within quarantine root")

            if source.is_symlink() or not source.is_dir():
                return _skip("restore source is missing or not a directory")

            parent_raw = target_raw.parent
            if parent_raw.is_symlink() or not parent_raw.exists() or not parent_raw.is_dir():
                return _skip("target parent is missing or not a directory")

            if item.expected_device or item.expected_inode:
                try:
                    st_src = os.lstat(source)
                    if (item.expected_device and st_src.st_dev != item.expected_device) or (
                        item.expected_inode and st_src.st_ino != item.expected_inode
                    ):
                        return _skip("quarantined source identity changed")
                except OSError as exc:
                    return _skip(f"stat failed on source: {exc}")

            flags = os.O_RDONLY | os.O_DIRECTORY
            if hasattr(os, "O_NOFOLLOW"):
                flags |= os.O_NOFOLLOW

            from app.batch_utilities.empty_dir_quarantine import acquire_safe_quarantine_root_fd
            try:
                q_fd, q_root, _ = acquire_safe_quarantine_root_fd(quarantine_root)
            except Exception as exc:
                return ItemResult("failed", f"failed to open quarantine root: {exc}")

            match_target = _containing_root(target, allowed_roots)
            if match_target is None:
                os.close(q_fd)
                return _skip("target is outside configured roots")
            _, base_root = match_target
            rel_target = target.relative_to(base_root)
            target_leaf = rel_target.parts[-1]
            parent_parts = rel_target.parts[:-1]

            from app.fs_ops import rename_noreplace_at

            with contextlib.ExitStack() as stack:
                stack.callback(os.close, q_fd)

                try:
                    curr_fd = os.open(str(base_root), flags)
                    stack.callback(os.close, curr_fd)
                    for comp in parent_parts:
                        next_fd = os.open(comp, flags, dir_fd=curr_fd)
                        stack.callback(os.close, next_fd)
                        curr_fd = next_fd
                except OSError as exc:
                    return _skip(f"target parent is missing or not a directory: {exc}")

                target_parent_fd = curr_fd

                try:
                    os.stat(target_leaf, dir_fd=target_parent_fd, follow_symlinks=False)
                    return _skip("target already exists")
                except FileNotFoundError:
                    pass
                except OSError as exc:
                    if exc.errno != errno.ENOENT:
                        return ItemResult("failed", str(exc))

                rel_src = source.relative_to(q_root)
                if len(rel_src.parts) == 1:
                    src_q_fd = q_fd
                    src_name = rel_src.parts[0]
                else:
                    src_curr = q_fd
                    for p in rel_src.parts[:-1]:
                        s_next = os.open(p, flags, dir_fd=src_curr)
                        stack.callback(os.close, s_next)
                        src_curr = s_next
                    src_q_fd = src_curr
                    src_name = rel_src.parts[-1]

                try:
                    st_q = os.stat(src_name, dir_fd=src_q_fd, follow_symlinks=False)
                except OSError as exc:
                    return _skip(f"stat failed on quarantine source: {exc}")

                if stat.S_ISLNK(st_q.st_mode) or not stat.S_ISDIR(st_q.st_mode):
                    return _skip("quarantine source is not a directory")

                if (item.expected_device and st_q.st_dev != item.expected_device) or (
                    item.expected_inode and st_q.st_ino != item.expected_inode
                ):
                    return _skip("quarantined source identity changed")

                try:
                    rename_noreplace_at(
                        src_q_fd,
                        src_name,
                        target_parent_fd,
                        target_leaf,
                    )
                except FileExistsError:
                    return _skip("target already exists")
                except OSError as exc:
                    if exc.errno == errno.EXDEV:
                        return ItemResult("failed", "cross-filesystem restore is not supported")
                    return ItemResult("failed", str(exc))

                return ItemResult("completed", "empty directory restored from quarantine", target)

        if item.operation == "unlink":
            os.unlink(source)
            return ItemResult("completed", "unlinked")

        return _skip(f"unsupported operation: {item.operation}")
    except (OSError, UnsafePathError) as exc:
        return ItemResult("failed", str(exc))
