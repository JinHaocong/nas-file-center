"""Read-only, incremental media comparison on the shared Worker queue."""
from __future__ import annotations

import json
from contextlib import contextmanager
from functools import lru_cache
from itertools import batched
from time import monotonic

from sqlalchemy import delete, insert, select, text
from sqlalchemy.dialects.sqlite import insert as sqlite_insert

from app.media_dedupe import SCAN_KIND
from app.media_dedupe.fingerprints import fingerprint
from app.media_dedupe.inventory import (
    digest,
    discover,
    live_markers,
    pair_sources,
    scan_roots,
)
from app.media_dedupe.models import (
    MediaDedupeFingerprint,
    MediaDedupeFingerprintUse,
    MediaDedupeGroup,
    MediaDedupeIgnore,
    MediaDedupeScan,
)
from app.media_dedupe.report import report_rows
from app.models import FilterPolicy, WorkJob, utcnow
from app.tasks.context import JobContext
from app.tasks.handlers_base import TaskHandler, register_handler
from app.tasks.state_machine import JobLeaseLost


@register_handler
class MediaDedupeScanHandler(TaskHandler):
    job_type = SCAN_KIND
    supports_retry = False
    supports_pause = True
    supports_resume = True

    def run(self, job: WorkJob, context: JobContext, settings) -> None:
        scan_media(job, context, settings)


class _Progress:
    """Poll pause/cancel during hashing and decoding, without writing every media frame."""
    def __init__(self, context: JobContext, job: WorkJob):
        self.context = context
        self.last = 0.0
        self.phase = "inventory"
        self.message = "正在检查扫描范围"
        self.current = self.cached = self.skipped = 0
        self.total = job.progress_total or 0

    def update(self, phase: str, message: str) -> None:
        self.phase = phase
        self.message = message
        self.checkpoint(force=True)

    def checkpoint(self, *, force=False) -> None:
        now = monotonic()
        if not force and now - self.last < 0.45:
            return
        self.context.checkpoint(
            progress_current=self.current, progress_total=self.total, progress_message=self.message,
            checkpoint_data={"schema_version": 1, "phase": self.phase,
                             "cached": self.cached, "skipped": self.skipped},
        )
        self.last = now


@contextmanager
def _writer(context: JobContext):
    from app.tasks.recovery import assert_active_worker_lease

    with context.SessionLocal() as session:
        session.execute(text("BEGIN IMMEDIATE"))
        if context.worker_id is not None:
            assert_active_worker_lease(session, context.worker_id, now=utcnow())
        current = session.get(WorkJob, context.job_id)
        if current and current.kind == SCAN_KIND and (
            current.status == "cancel_requested" or current.cancel_requested_at or current.pause_requested_at
        ):
            # A request can arrive inside the progress throttle interval. Release the
            # writer lock before checkpoint performs the transition in its own session.
            session.rollback()
            context.checkpoint()
            raise JobLeaseLost("任务状态已变化")
        if current is None or current.kind != SCAN_KIND or current.status != "running":
            raise JobLeaseLost("当前任务已不再执行")
        yield session
        session.commit()


class _Features(dict):
    """Keep the candidate index small; load full samples only for shortlisted comparisons."""
    _HEAVY = frozenset({"visual", "times", "audio", "audio_times", "delays"})

    def __init__(self, fp, load, source):
        super().__init__((k, v) for k, v in fp.items() if k not in self._HEAVY)
        self.load = load
        self.key = source.path_key
        self.identity = source.identity

    def __missing__(self, key):
        if key not in self._HEAVY:
            raise KeyError(key)
        return self.load(self.key, self.identity)[key]

    def get(self, key, default=None):
        if key in self._HEAVY:
            return self.load(self.key, self.identity).get(key, default)
        return super().get(key, default)


def _read_cached(session, sources):
    rows = session.scalars(select(MediaDedupeFingerprint).where(
        MediaDedupeFingerprint.path_key.in_([s.path_key for s in sources])))
    by_key = {row.path_key: row for row in rows}
    for source in sources:
        row = by_key.get(source.path_key)
        if row and row.identity == source.identity:
            yield source, json.loads(row.body_json)


def _link_cached(session, progress, keys):
    if keys:
        session.execute(sqlite_insert(MediaDedupeFingerprintUse).on_conflict_do_nothing(), [
            {"scan_id": progress.context.job_id, "path_key": key} for key in keys
        ])


def _claim_cached(progress, sources):
    # Claim hits in the same transaction as their lookup. An older scan can
    # then be cleaned while matching lazily reads full samples for this one.
    with _writer(progress.context) as session:
        hits = list(_read_cached(session, sources))
        _link_cached(session, progress, [s.path_key for s, _ in hits])
    return {s.path: data["fp"] for s, data in hits}


def _write_cached(progress, records):
    if not records:
        return
    stmt = sqlite_insert(MediaDedupeFingerprint)
    with _writer(progress.context) as session:
        keys = [row["path_key"] for row in records]
        # A cache miss at a known path replaces a different revision. Older
        # reports still have snapshots, but cannot use the replacement bytes.
        session.execute(delete(MediaDedupeFingerprintUse).where(MediaDedupeFingerprintUse.path_key.in_(keys)))
        session.execute(stmt.on_conflict_do_update(
            index_elements=[MediaDedupeFingerprint.path_key],
            set_={"identity": stmt.excluded.identity, "body_json": stmt.excluded.body_json},
        ), records)
        _link_cached(session, progress, keys)


def _markers(sources, progress):
    """Batch the relatively expensive EXIF lookup, including counterparts of filtered types."""
    markers = {}
    for batch in batched(sources, 32):
        progress.checkpoint()
        missing = {s.path: s for s in batch}
        with progress.context.SessionLocal() as session:
            for source, record in _read_cached(session, batch):
                markers[source.path] = record["marker"]
                missing.pop(source.path)
        if missing:
            markers.update(live_markers(list(missing.values()), progress.checkpoint))
    return markers


def _fingerprints(assets, markers, progress):
    sessions = progress.context.SessionLocal

    @lru_cache(maxsize=96)
    def load(key: str, identity: str) -> dict:
        with sessions() as session:
            row = session.get(MediaDedupeFingerprint, key)
            if row is None or row.identity != identity:
                raise ValueError("媒体指纹已变化，请重新扫描")
            return json.loads(row.body_json)["fp"]

    items = []
    for batch in batched(assets, 24):
        cached = _claim_cached(progress, [s for asset in batch for s in asset])
        records = []
        for asset in batch:
            progress.checkpoint()
            features = []
            snapshots = []
            for source in asset:
                try:
                    if source.path in cached:
                        fp = cached[source.path]
                        progress.cached += 1
                    else:
                        fp = fingerprint(source.path, source.kind, checkpoint=progress.checkpoint)
                    if not source.unchanged():
                        raise ValueError("媒体已变更")
                    if source.path not in cached:
                        records.append({
                            "path_key": source.path_key, "identity": source.identity,
                            "body_json": json.dumps({"tracked": True, "marker": markers.get(source.path), "fp": fp},
                                                    separators=(",", ":"), allow_nan=False),
                        })
                    features.append(_Features(fp, load, source))
                    snapshots.append(source.snapshot(fp))
                except (OSError, ValueError, OverflowError):
                    progress.skipped += len(asset)
                    break
            # Flush expensive video samples before starting the next decode. For
            # still images keep the writes batched to limit SQLite contention.
            if records and asset[-1].kind == "video":
                _write_cached(progress, records)
                records.clear()
            progress.current += len(asset)
            if len(features) != len(asset):
                continue
            first = asset[0]
            items.append({
                "id": digest(snapshots), "path": str(first.path), "side": first.side,
                "size": sum(s.info.st_size for s in asset), "files": snapshots, "fp": features[0],
                "kind": "live" if len(asset) == 2 else first.kind,
                "motion": features[1] if len(asset) == 2 else None,
            })
        _write_cached(progress, records)
    return items


def _store_rows(progress, rows):
    # Partial batches never become visible. Queries require a completed WorkJob.
    with _writer(progress.context) as session:
        session.execute(delete(MediaDedupeGroup).where(MediaDedupeGroup.scan_id == progress.context.job_id))
    for batch in batched(enumerate(rows), 128):
        progress.checkpoint()
        with _writer(progress.context) as session:
            ignored = dict(session.execute(select(
                MediaDedupeIgnore.group_id, MediaDedupeIgnore.decision_json,
            ).where(MediaDedupeIgnore.group_id.in_([row["id"] for _, row in batch]))).all())
            for position, row in batch:
                row["position"] = position
                decision = ignored.get(row["id"])
                if decision and row["review"] == "check":
                    row.update(review="ignore", decision_json=decision)
            session.execute(insert(MediaDedupeGroup), [row for _, row in batch])
    with _writer(progress.context) as session:
        scan = session.get(MediaDedupeScan, progress.context.job_id)
        scan.cached = progress.cached
        scan.skipped = progress.skipped


def scan_media(job: WorkJob, context: JobContext, settings) -> None:
    options = json.loads(job.state_json)
    roots = scan_roots(options, settings)
    with context.SessionLocal() as session:
        policy = session.get(FilterPolicy, 1)
        excluded = {entry.casefold() for entry in json.loads(policy.exclude_dir_names_json)} if policy else set()

    progress = _Progress(context, job)
    progress.update("inventory", "正在读取目录")
    sources = list(discover(roots, settings, excluded, progress.checkpoint))
    progress.update("pairing", "正在核对实况照片配对")
    markers = _markers(sources, progress)
    assets, progress.skipped = pair_sources(sources, markers, options["kind"])
    progress.total = max(progress.total, sum(len(asset) for asset in assets))
    progress.update("fingerprints", "正在计算图片和视频指纹")
    items = _fingerprints(assets, markers, progress)
    progress.update("matching", "正在比对画面、时间轴和音频")
    rows = report_rows(job.id, options, items, progress.checkpoint)
    _store_rows(progress, rows)
    progress.current = progress.total
    progress.update("completed", "媒体扫描完成")
