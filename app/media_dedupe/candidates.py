"""Shortlist every pair that can pass the direct matcher's colour or orientation gate."""
from __future__ import annotations

from collections import defaultdict
from collections.abc import Callable, Iterator

import numpy as np

# Both the scalar matcher and the batch screen use these thresholds. A hash
# band collision is never a prerequisite for checking a candidate.
HASH_DISTANCE = 18
ORIENTATION_DISTANCE = 12
_BLOCK = 4096


def colour_limits(moving: bool) -> tuple[int, int]:
    return (24, 60) if moving else (16, 40)


def _hashes(item: dict) -> list[int]:
    return [int(value, 16) for value in item["fp"].get("phashes", ())]


def _asset_digest(item: dict) -> tuple | None:
    """Exact copies can share a comparison, but a Live Photo needs both payloads."""
    photo = item["fp"].get("sha256")
    if not photo:
        return None
    if item["kind"] == "live":
        motion = (item.get("motion") or {}).get("sha256")
        return (photo, motion) if motion else None
    return (photo,)


def comparison_key(item: dict) -> tuple | None:
    fp = item["fp"]
    if item["kind"] == "image" and fp.get("pixel_sha256"):
        # Different encodings may render exactly the same pixels. Only share
        # their comparison work, not their byte-identity verdict.
        return ("pixels", fp["pixel_sha256"], tuple(fp.get("phashes", ())),
                tuple(fp.get("colors", ())), tuple(fp.get("orientations", ())))
    return _asset_digest(item)


class _Screen:
    """Bound temporary memory to one block, including the rotated-image search."""

    def __init__(self, items: list[dict]):
        self.features = [item["fp"] for item in items]
        self.colours = np.array([fp.get("colors") or [0] * 48 for fp in self.features], dtype=np.int16)
        self.known = np.array([bool(fp.get("colors")) for fp in self.features])
        self.hashes = [_hashes(item) for item in items]
        width = max(1, max(map(len, self.hashes)))
        self.matrix = np.zeros((len(items), width), dtype=np.uint64)
        for i, values in enumerate(self.hashes):
            if values:
                self.matrix[i, :] = values[0]
                self.matrix[i, :len(values)] = values
        self.movie = items[0]["kind"] == "video"
        self.duration = np.asarray([fp.get("duration") or 0 for fp in self.features])
        self.orientations = None
        if any(fp.get("orientations") for fp in self.features):
            self.orientations = np.array([
                [int(code, 16) for code in fp["orientations"]] if fp.get("orientations") else [0] * 7
                for fp in self.features
            ], dtype=np.uint64)
        self.by_digest = defaultdict(list)
        for i, fp in enumerate(self.features):
            if fp.get("sha256"):
                self.by_digest[fp["sha256"]].append(i)

    def shortlist(self, start: int, stop: int, right: int) -> np.ndarray:
        """Vectorize compare_pair's necessary conditions, retaining every ambiguous case."""
        segment = slice(start, stop)
        fp = self.features[right]
        if not self.known[right]:
            return np.arange(start, stop)
        moving = self.movie or fp.get("animated", False)
        near, far = colour_limits(moving)
        distance = np.abs(self.colours[segment] - self.colours[right]).sum(axis=1, dtype=np.int32)
        keep = (distance <= near * 48) | ~self.known[segment]
        maybe = np.flatnonzero((distance <= far * 48) & ~keep)
        if len(maybe):
            hashes = self.matrix[start + maybe]
            for bits in self.hashes[right]:
                keep[maybe] |= (np.bitwise_count(hashes ^ np.uint64(bits)) <= HASH_DISTANCE).any(axis=1)
        if not moving and fp.get("orientations"):
            originals = self.matrix[segment, 0]
            for value in fp["orientations"]:
                keep |= np.bitwise_count(originals ^ np.uint64(int(value, 16))) <= ORIENTATION_DISTANCE
            if self.orientations is not None:
                opposite = self.orientations[segment] ^ self.matrix[right, 0]
                keep |= (np.bitwise_count(opposite) <= ORIENTATION_DISTANCE).any(axis=1)
        if self.movie:
            short = np.minimum(self.duration[segment], self.duration[right])
            long = np.maximum(self.duration[segment], self.duration[right])
            keep &= (short >= .3) & (short >= long * .62)
        # SHA equality bypasses both colour and duration gates in compare_pair.
        for index in self.by_digest.get(fp.get("sha256"), ()):
            if start <= index < stop:
                keep[index - start] = True
        return np.flatnonzero(keep) + start


def candidate_rows(items: list[dict], compare: bool, checkpoint: Callable[[], None]
                   ) -> Iterator[tuple[int, np.ndarray]]:
    """Yield a right index and its left neighbours, preserving discovery order within each kind."""
    by_kind = defaultdict(list)
    for index, item in enumerate(items):
        by_kind[item["kind"]].append(index)

    for indices in by_kind.values():
        unique = []
        first = {}
        for index in indices:
            checkpoint()
            item = items[index]
            key = _asset_digest(item) if compare else comparison_key(item)
            if compare and item["side"] == "library":
                if key is not None:
                    first.setdefault(key, index)
            elif key is not None and key in first:
                # An exact library hit already outranks every other candidate.
                # Within a directory one representative covers all equal copies.
                yield index, np.array([first[key]])
                continue
            elif not compare and key is not None:
                first[key] = index
            unique.append(index)
        if len(unique) < 2:
            continue
        group = [items[i] for i in unique]
        refs = np.asarray(unique)
        library_count = sum(item["side"] == "library" for item in group) if compare else 0
        if compare and not library_count:
            continue
        screen = _Screen(group) if len(group) > 64 else None
        for right in range(max(library_count, 1), len(group)):
            checkpoint()
            end = library_count if compare else right
            if screen is None:
                yield unique[right], refs[:end]
                continue
            for start in range(0, end, _BLOCK):
                checkpoint()
                left = screen.shortlist(start, min(start + _BLOCK, end), right)
                if len(left):
                    yield unique[right], refs[left]
