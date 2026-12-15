"""Bounded media work. Only the owning Worker advances the scan and commits its results."""
from __future__ import annotations

import os
from collections.abc import Callable, Iterator
from concurrent.futures import CancelledError, ThreadPoolExecutor, wait
from pathlib import Path
from threading import Event, Lock

from app.media_dedupe.fingerprints import FINGERPRINT_VERSION, _DEMUXERS
from app.media_dedupe.inventory import Source

_PARALLEL_LIMIT = 2


def _parallel_allowed() -> bool:
    """Conservatively limit CPU and peak image memory on smaller NAS containers."""
    host_cpus = os.cpu_count() or 1
    cpus = host_cpus
    try:
        cpus = min(cpus, len(os.sched_getaffinity(0)))
    except (AttributeError, OSError):
        pass
    try:
        quota, period = Path("/sys/fs/cgroup/cpu.max").read_text().split()
        if quota != "max":
            cpus = min(cpus, int(quota) // int(period))
    except (OSError, ValueError, ZeroDivisionError):
        pass
    if cpus < 2:
        return False
    try:
        if os.getloadavg()[0] >= host_cpus * 0.9:
            return False
    except (AttributeError, OSError):
        return False
    try:
        if os.sysconf("SC_PHYS_PAGES") * os.sysconf("SC_PAGE_SIZE") < 2 * 1024**3:
            return False
    except (AttributeError, OSError, ValueError):
        pass
    try:
        limit = int(Path("/sys/fs/cgroup/memory.max").read_text())
        used = int(Path("/sys/fs/cgroup/memory.current").read_text())
        if limit - used < 1024**3:
            return False
    except (OSError, ValueError):
        pass
    return True


def _key(source: Source, digest: str) -> tuple[str, str]:
    # The demuxer is forced from the suffix, so byte identity alone is not sufficient.
    return _DEMUXERS[source.path.suffix.lower()], digest


class FingerprintJobs:
    """Share decoded video samples by content for the duration of one scan."""

    def __init__(self, compute: Callable, load: Callable, checkpoint: Callable[[], None]):
        self._compute = compute
        self._load = load
        self._checkpoint = checkpoint
        self._pool = ThreadPoolExecutor(max_workers=_PARALLEL_LIMIT, thread_name_prefix="media-fingerprint")
        self._stop = Event()
        self._lock = Lock()
        self._locks: dict[tuple[str, str], Lock] = {}
        self._ready: dict[tuple[str, str], dict] = {}
        # Retain only the identity of a durable cache entry after each bounded batch.
        self._saved: dict[tuple[str, str], tuple[str, str]] = {}

    def __enter__(self) -> FingerprintJobs:
        return self

    def __exit__(self, *_):
        self._stop.set()
        self._pool.shutdown(wait=True, cancel_futures=True)

    def _poll(self) -> None:
        if self._stop.is_set():
            raise CancelledError

    def _one(self, source: Source, check: Callable[[], None]) -> tuple[dict, bool]:
        self._poll()
        shared = False

        def reuse(digest, decode):
            nonlocal shared
            key = _key(source, digest)
            with self._lock:
                gate = self._locks.setdefault(key, Lock())
            # Race only on matching bytes. A failed decode never poisons the
            # next owner's attempt, which still uses its own bound descriptor.
            with gate:
                check()
                if key in self._ready:
                    shared = True
                    return self._ready[key]
                if key in self._saved:
                    data = self._load(*self._saved[key])
                    shared = True
                else:
                    data = decode()
                self._ready[key] = data
                return data

        if source.kind == "video":
            fp = self._compute(source.path, source.kind, checkpoint=check, reuse_movie=reuse)
        else:
            fp = self._compute(source.path, source.kind, checkpoint=check)
        return fp, shared

    def results(self, batch, cached: dict[Path, dict]) -> Iterator:
        """Retire results in inventory order, including when one component of a pair fails."""
        self._ready.clear()
        self._locks.clear()
        missing = []
        for asset in batch:
            for source in asset:
                fp = cached.get(source.path)
                if fp is None:
                    missing.append(source)
                elif source.kind == "video" and fp.get("version") == FINGERPRINT_VERSION:
                    self._ready[_key(source, fp["sha256"])] = fp
        pending = {}
        if len(missing) > 1 and _parallel_allowed():
            pending = {source.path: self._pool.submit(self._one, source, self._poll) for source in missing}

        saved = {}
        for asset in batch:
            self._checkpoint()
            features = []
            for source in asset:
                task = pending.get(source.path)
                if task is not None:
                    while not wait([task], timeout=0.1).done:
                        self._checkpoint()
                try:
                    if source.path in cached:
                        fp, shared = cached[source.path], False
                    elif task is not None:
                        fp, shared = task.result()
                    else:
                        fp, shared = self._one(source, self._checkpoint)
                    features.append((fp, shared))
                except (OSError, ValueError, OverflowError):
                    # The owner skips the entire logical asset, including Live Photo partners.
                    continue
            # Check both Live Photo paths after the slower partner has finished.
            if len(features) == len(asset) and all(source.unchanged() for source in asset):
                for source, (fp, _) in zip(asset, features):
                    if source.kind == "video":
                        saved[_key(source, fp["sha256"])] = (source.path_key, source.identity)
                yield asset, features
            else:
                yield asset, None
        self._saved.update(saved)
