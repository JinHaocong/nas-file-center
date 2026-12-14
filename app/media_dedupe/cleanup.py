"""Delete terminal media reviews as a unit without touching any user files."""
from __future__ import annotations

import json
from collections import defaultdict
from itertools import batched

from sqlalchemy import case, delete, func, select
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


def _prune_cache(session: Session, *, legacy_remaining: bool) -> int:
    # An ignore can be shared by another scan of exactly the same sources.
    still_ignored = select(MediaDedupeGroup.id).where(MediaDedupeGroup.review == "ignore")
    session.execute(delete(MediaDedupeIgnore).where(MediaDedupeIgnore.group_id.not_in(still_ignored)))
    used = select(MediaDedupeFingerprintUse.path_key)
    orphaned = delete(MediaDedupeFingerprint).where(MediaDedupeFingerprint.path_key.not_in(used))
    if legacy_remaining:
        # Before 2.0.30 unmatched files had no ownership record. Retain only
        # that legacy pool until its last possible owner is removed.
        body = MediaDedupeFingerprint.body_json
        valid = case((func.json_valid(body), body), else_="{}")
        orphaned = orphaned.where(func.json_extract(valid, "$.tracked") == 1)
    return session.execute(orphaned).rowcount


def clear_media_tasks(session: Session, *, target: WorkJob | None = None, statuses: set[str] | None = None) -> dict:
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
    if not groups:
        return summary
    scans = {str(s.job_id): s for s in session.scalars(select(MediaDedupeScan))}
    protected = set(session.scalars(select(QuarantineEntry.task_id).where(
        QuarantineEntry.task_id.is_not(None),
        QuarantineEntry.state.not_in(("active", "restored", "purged", "abandoned")),
    )))
    ids = []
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
        legacy.discard(scan_id)

    if ids:
        # CASCADE removes events, scan, plan, groups and ownership rows.
        # The quarantine and its recovery journal use SET NULL and remain
        # independently restorable even after the original job disappears.
        for batch in batched(ids, 500):
            summary["job_count"] += session.execute(delete(WorkJob).where(
                WorkJob.id.in_(batch), WorkJob.kind.in_(MEDIA_TASKS),
            ).execution_options(synchronize_session=False)).rowcount
        summary["fingerprint_count"] = _prune_cache(session, legacy_remaining=bool(legacy))
    return summary


def clear_preview_cache() -> None:
    """Drop volatile cover data after the deletion has committed."""
    from app.media import thumbnails
    from app.media_dedupe import preview

    preview._verify_source.cache_clear()
    preview._video_poster.cache_clear()
    thumbnails._render.cache_clear()
