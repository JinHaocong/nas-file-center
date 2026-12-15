"""Delete terminal media reviews as a unit without touching any user files."""
from __future__ import annotations

import json
from collections import defaultdict
from itertools import batched

from sqlalchemy import case, delete, func, or_, select
from sqlalchemy.orm import Session

from app.media_dedupe import EXECUTE_KIND, MEDIA_TASKS, SCAN_KIND
from app.media_dedupe.models import (
    MediaDedupeFingerprint,
    MediaDedupeFingerprintUse,
    MediaDedupeGroup,
    MediaDedupeIgnore,
    MediaDedupeScan,
)
from app.models import QuarantineEntry, WorkJob
from app.tasks.state_machine import TERMINAL_STATES


def _object(raw: str | None) -> dict | None:
    try:
        value = json.loads(raw or "{}")
    except (ValueError, RecursionError):
        return None
    return value if isinstance(value, dict) else None


def _can_clear(scan: MediaDedupeScan | None, jobs: list[WorkJob], protected: set[int]) -> bool:
    if scan is None or not any(job.kind == SCAN_KIND and job.id == scan.job_id for job in jobs):
        return False
    plan = _object(scan.plan_json)
    if plan is None or plan.get("status") not in {None, "none", "draft", "frozen", "completed", "failed"}:
        return False
    if plan.get("job_id") is not None and not any(
        job.kind == EXECUTE_KIND and str(job.id) == str(plan["job_id"]) for job in jobs
    ):
        return False
    for job in jobs:
        if job.status not in TERMINAL_STATES or job.id in protected:
            return False
        state = _object(job.checkpoint_json)
        if state is None or state.get("intent") is not None:
            return False
    return True


def _prune_ignores(session: Session, batch: tuple[int, ...] | None) -> int:
    """Only a deliberate all-status cleanup may include previously retained orphan records."""
    references = select(MediaDedupeGroup.id).where(MediaDedupeGroup.review == "ignore")
    remove = delete(MediaDedupeIgnore)
    if batch is not None:
        owned = references.where(MediaDedupeGroup.scan_id.in_(batch))
        remove = remove.where(MediaDedupeIgnore.group_id.in_(owned))
        references = references.where(MediaDedupeGroup.scan_id.not_in(batch))
    return session.execute(remove.where(MediaDedupeIgnore.group_id.not_in(references))
                           .execution_options(synchronize_session=False)).rowcount


def _prune_cache(session: Session, batch: tuple[int, ...] | None, *,
                 legacy_remaining: bool, retiring_legacy: bool) -> int:
    """Remove only unshared fingerprints. Pair caches reference them with ON DELETE CASCADE."""
    fingerprints = MediaDedupeFingerprint
    uses = MediaDedupeFingerprintUse
    references = select(uses.path_key)
    remove = delete(fingerprints)
    # Before 2.0.30, unmatched inputs had no ownership record. Keep that
    # historical pool until the last possible legacy owner has been cleared.
    body = case((func.json_valid(fingerprints.body_json), fingerprints.body_json), else_="{}")
    tracked = func.coalesce(func.json_extract(body, "$.tracked"), 0) == 1
    if batch is not None:
        in_scope = fingerprints.path_key.in_(references.where(uses.scan_id.in_(batch)))
        if retiring_legacy and not legacy_remaining:
            in_scope = or_(in_scope, ~tracked)
        remove = remove.where(in_scope)
        references = references.where(uses.scan_id.not_in(batch))
    if legacy_remaining:
        remove = remove.where(tracked)
    return session.execute(remove.where(fingerprints.path_key.not_in(references))
                           .execution_options(synchronize_session=False)).rowcount


def clear_media_tasks(session: Session, *, target: WorkJob | None = None, statuses: set[str] | None = None,
                      clear_media_cache: bool = False, clear_media_ignores: bool = False) -> dict:
    """Run under the task service's IMMEDIATE transaction, including legacy hidden rows."""
    jobs = list(session.scalars(select(WorkJob).where(WorkJob.kind.in_(MEDIA_TASKS))))
    groups = defaultdict(list)
    legacy = set()
    for job in jobs:
        state = _object(job.state_json) or {}
        if job.kind == SCAN_KIND:
            scan_id = str(job.id)
            if not state.get("fingerprint_links"):
                legacy.add(scan_id)
        else:
            scan_id = str(state.get("scan_id", ""))
        groups[scan_id].append(job)

    summary = {"scan_count": 0, "job_count": 0, "fingerprint_count": 0, "skipped_count": 0}
    all_statuses = target is None and (statuses is None or statuses == TERMINAL_STATES)
    if not groups and not (all_statuses and (clear_media_cache or clear_media_ignores)):
        return summary
    scans = {str(s.job_id): s for s in session.scalars(select(MediaDedupeScan))}
    protected = set(session.scalars(select(QuarantineEntry.task_id).where(
        QuarantineEntry.task_id.is_not(None),
        QuarantineEntry.state.not_in(("active", "restored", "purged", "abandoned")),
    )))
    ids = []
    retiring_legacy = False
    for scan_id, members in groups.items():
        if target is not None and target not in members:
            continue
        if statuses is not None and not any(job.status in statuses for job in members):
            continue
        if ((statuses is not None and any(job.status not in statuses for job in members))
                or not _can_clear(scans.get(scan_id), members, protected)):
            if target is not None:
                raise ValueError("同次扫描还有任务未结束或回收结果待核对，暂时不能清理")
            summary["skipped_count"] += 1
            continue
        ids.extend(job.id for job in members)
        summary["scan_count"] += 1
        retiring_legacy |= scan_id in legacy
        legacy.discard(scan_id)

    def prune(batch: tuple[int, ...] | None) -> None:
        if clear_media_cache:
            summary["fingerprint_count"] += _prune_cache(
                session, batch, legacy_remaining=bool(legacy), retiring_legacy=retiring_legacy,
            )
        if clear_media_ignores:
            summary["ignore_count"] = summary.get("ignore_count", 0) + _prune_ignores(session, batch)

    # Scoped cleanup must use the ownership links before their scan cascades.
    # Quarantine entries and recovery journals are independent and remain restorable.
    for batch in batched(ids, 400):
        if not all_statuses:
            prune(batch)
        summary["job_count"] += session.execute(delete(WorkJob).where(
            WorkJob.id.in_(batch), WorkJob.kind.in_(MEDIA_TASKS),
        ).execution_options(synchronize_session=False)).rowcount
    if all_statuses:
        prune(None)
    return summary


def clear_preview_cache() -> None:
    """Drop volatile cover data after the deletion has committed."""
    from app.media import thumbnails
    from app.media_dedupe import preview

    preview._verify_source.cache_clear()
    preview._video_poster.cache_clear()
    thumbnails._render.cache_clear()
