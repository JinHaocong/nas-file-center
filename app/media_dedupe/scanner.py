"""Read-only, incremental media comparison on the shared Worker queue."""
from __future__ import annotations

import json
from contextlib import contextmanager
from functools import lru_cache
from hashlib import sha256
from itertools import batched
from time import monotonic

from sqlalchemy import delete, func, insert, select, text
from sqlalchemy.dialects.sqlite import insert as sqlite_insert

from app.media_dedupe import SCAN_KIND, matching
from app.media_dedupe.fingerprint_jobs import FingerprintJobs
from app.media_dedupe.fingerprints import FINGERPRINT_VERSION, fingerprint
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
    MediaDedupePairCache,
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
        self.unreadable = self.shared_decodes = 0
        self.unpaired = 0
        self.pair_current = self.pair_total = self.pair_cached = 0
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
            checkpoint_data={
                "schema_version": 1, "phase": self.phase, "cached": self.cached, "skipped": self.skipped,
                "pair_current": self.pair_current, "pair_total": self.pair_total, "pair_cached": self.pair_cached,
                "shared_decodes": self.shared_decodes, "unpaired": self.unpaired, "unreadable": self.unreadable,
            },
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
    with _writer(progress.context) as session:
        keys = [row["path_key"] for row in records]
        # A cache miss at a known path replaces a different revision. Older
        # reports still have snapshots, but cannot use the replacement bytes.
        # Cascades invalidate every cached pair that used this revision,
        # including a Live Photo whose motion clip alone was replaced.
        session.execute(delete(MediaDedupeFingerprint).where(MediaDedupeFingerprint.path_key.in_(keys)))
        session.execute(insert(MediaDedupeFingerprint), records)
        _link_cached(session, progress, keys)


def _markers(sources, progress):
    """Batch the relatively expensive EXIF lookup, including counterparts of filtered types."""
    markers = {}
    for batch in batched(sources, 32):
        progress.checkpoint()
        missing = {s.path_key: s for s in batch}
        with progress.context.SessionLocal() as session:
            # Avoid fetching and deserializing whole audio/video samples twice.
            table = MediaDedupeFingerprint
            query = select(table.path_key, table.identity, func.json_extract(table.body_json, "$.marker")).where(
                table.path_key.in_(missing.keys())
            )
            for key, identity, marker in session.execute(query):
                source = missing[key]
                if source.identity == identity:
                    markers[source.path] = marker
                    missing.pop(key)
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
    with FingerprintJobs(fingerprint, load, progress.checkpoint) as jobs:
        for batch in batched(assets, 24):
            cached = _claim_cached(progress, [s for asset in batch for s in asset])
            records = []
            for asset, computed in jobs.results(batch, cached):
                progress.current += len(asset)
                if computed is None:
                    progress.skipped += len(asset)
                    progress.unreadable += len(asset)
                    continue
                features = []
                snapshots = []
                for source, (fp, shared) in zip(asset, computed):
                    if source.path in cached:
                        progress.cached += 1
                    else:
                        progress.shared_decodes += int(shared)
                        records.append({
                            "path_key": source.path_key, "identity": source.identity,
                            "body_json": json.dumps({"tracked": True, "marker": markers.get(source.path), "fp": fp},
                                                    separators=(",", ":"), allow_nan=False),
                        })
                    features.append(_Features(fp, load, source))
                    snapshots.append(source.snapshot(fp))
                # Save costly video work before polling for the next asset.
                if records and asset[-1].kind == "video":
                    _write_cached(progress, records)
                    records.clear()
                first = asset[0]
                items.append({
                    "id": digest(snapshots), "path": str(first.path), "side": first.side,
                    "size": sum(s.info.st_size for s in asset), "files": snapshots, "fp": features[0],
                    "kind": "live" if len(asset) == 2 else first.kind,
                    "motion": features[1] if len(asset) == 2 else None,
                })
            _write_cached(progress, records)
    return items


def _pair_key(left: dict, right: dict) -> str:
    # The two asset IDs cover the complete snapshots, including motion and SHA-256.
    # Keep direction: a timeline offset is relative to the left version.
    key = f"{FINGERPRINT_VERSION}/{matching.MATCH_VERSION}/{left['id']}/{right['id']}"
    return sha256(key.encode("ascii")).hexdigest()


def _compare_cached(progress: _Progress, pairs, total: int):
    """Reuse both positive and negative verdicts. Never hold SQLite while comparing pixels."""
    progress.pair_total = total
    progress.checkpoint(force=True)
    cache = MediaDedupePairCache
    for batch in batched(pairs, 256):
        progress.checkpoint()
        keys = [_pair_key(left, right) for left, right in batch]
        with progress.context.SessionLocal() as session:
            hits = dict(session.execute(select(cache.key, cache.result_json).where(cache.key.in_(keys))).all())
        records = []
        for key, (left, right) in zip(keys, batch, strict=True):
            progress.checkpoint()
            if key in hits:
                match = json.loads(hits[key]) if hits[key] else None
                progress.pair_cached += 1
            else:
                match = matching.compare_pair(left, right)
                records.append({
                    "key": key, "left_path_key": left["fp"].key, "right_path_key": right["fp"].key,
                    "left_motion_key": left["motion"].key if left.get("motion") else None,
                    "right_motion_key": right["motion"].key if right.get("motion") else None,
                    "result_json": json.dumps(match, ensure_ascii=False, separators=(",", ":")) if match else None,
                })
            progress.pair_current += 1
            yield left, right, match
        if records:
            with _writer(progress.context) as session:
                session.execute(sqlite_insert(cache).on_conflict_do_nothing(), records)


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
    progress.unpaired = progress.skipped
    progress.total = max(progress.total, sum(len(asset) for asset in assets))
    progress.update("fingerprints", "正在计算图片和视频指纹")
    items = _fingerprints(assets, markers, progress)
    progress.update("matching", "正在比对画面、时间轴和音频")
    rows = report_rows(job.id, options, items, progress.checkpoint,
                       resolve_pairs=lambda pairs, total: _compare_cached(progress, pairs, total))
    _store_rows(progress, rows)
    progress.current = progress.total
    progress.update("completed", "媒体扫描完成")
