"""Choose a representative video thumbnail from scan samples and a short local seek."""
from __future__ import annotations

import json
import math
from io import BytesIO
from time import monotonic

import numpy as np
from PIL import Image

from app.media import thumbnails
from app.media_dedupe import fingerprints
from app.media_dedupe.matching import _frames


def _quality(gray: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Rank by spatial contrast, edge sharpness and non-clipped midtones."""
    center = gray[:, 1:-1, 1:-1]
    edges = 4 * center - gray[:, :-2, 1:-1] - gray[:, 2:, 1:-1] - gray[:, 1:-1, :-2] - gray[:, 1:-1, 2:]
    detail = np.abs(edges).mean(axis=(1, 2))
    contrast = center.std(axis=(1, 2))
    lit = ((center > 14) & (center < 242)).mean(axis=(1, 2))
    usable = (contrast > 6) & (detail > 1.5) & (lit > 0.15)
    # Keep headroom for sharp edges even in the tiny 12 × 12 scan samples.
    score = 0.6 * detail / (detail + 45) + 0.2 * contrast / (contrast + 24) + 0.2 * lit
    return score + usable, usable


def scan_time(body: str, digest: str) -> float | None:
    """Old, corrupt or replaced fingerprints can only disable the seek hint."""
    if len(body) > 128 * 1024:
        return None
    try:
        fp = json.loads(body)["fp"]
        if fp["sha256"] != digest or fp["version"] != fingerprints.FINGERPRINT_VERSION:
            return None
        times = fp["times"]
        duration = fp["duration"]
        if (not isinstance(times, list) or not 1 <= len(times) == fp["sample_count"] <= 120
                or not 0 < duration <= 72 * 3600
                or any(type(t) is not int or not 0 <= t < duration * fingerprints.TICKS_PER_SECOND for t in times)):
            return None
        frames = _frames(fp, fingerprints.VIDEO_EDGE)
    except (KeyError, TypeError, ValueError, OverflowError, RecursionError):
        return None
    gray = frames @ np.array([0.299, 0.587, 0.114], dtype=np.float32)
    scores, usable = _quality(gray)
    seconds = np.asarray(times) / fingerprints.TICKS_PER_SECOND
    # Ignore uninformative intros when estimating the typical composition.
    if usable.any():
        typical = np.median(frames[usable], axis=0)
        scores -= np.abs(frames - typical).mean(axis=(1, 2, 3)) / 550
    scores -= 0.08 * np.abs(seconds / duration - 0.5)
    return float(seconds[scores.argmax()])


def _sample(fd: int, suffix: str, start: float, timeout: float) -> list[bytes]:
    edge = thumbnails.MAX_EDGE
    seek = ["-ss", f"{start:.3f}"] if start > 0 else []
    scale = f"scale='min(iw,{edge})':'min(ih,{edge})':force_original_aspect_ratio=decrease"
    filters = "select='not(mod(n,2))'," + scale if start > 0 else scale
    data = fingerprints._run([
        "ffmpeg", "-nostdin", *seek, "-t", "0.5", *fingerprints._input(fd, suffix),
        "-map", "0:V:0", "-an", "-sn", "-dn", "-map_metadata", "-1", "-frames:v", "3",
        "-filter_threads", "1", "-vf", filters,
        "-fps_mode", "passthrough", "-threads", "1", "-c:v", "mjpeg", "-q:v", "4", "-f", "image2pipe", "pipe:1",
    ], fd, lambda: None, limit=2 * 1024**2, timeout=timeout)
    # Only parse FFmpeg's own metadata-free MJPEG output, never the input container.
    return [part + b"\xff\xd9" for part in data.split(b"\xff\xd9", 3)[:-1] if part.startswith(b"\xff\xd8")]


def decode_poster(fd: int, suffix: str, duration: float, hint: float | None) -> bytes:
    """Use one bounded decode normally. A failed seek can fall back within the same budget."""
    duration = duration if math.isfinite(duration) and 0 < duration <= 72 * 3600 else 0.0
    start = hint if hint is not None and 0 <= hint < duration else duration * 0.45
    if duration < 0.3:
        start = 0.0
    deadline = monotonic() + 8
    best = b""
    highest = -1.0
    for _ in range(2):
        remaining = deadline - monotonic()
        if remaining <= 0:
            break
        try:
            samples = _sample(fd, suffix, start, min(6.0, remaining))
            for sample in samples:
                with Image.open(BytesIO(sample), formats=["JPEG"]) as image:
                    gray = image.convert("L").resize((96, 96), Image.Resampling.BILINEAR)
                score, _ = _quality(np.asarray(gray, dtype=np.float32)[None, 6:-6, 6:-6])
                if score[0] > highest:
                    best, highest = sample, score[0]
        except (OSError, ValueError):
            pass
        if not start or highest >= 1 or (best and hint is not None):
            break
        # Unseekable containers need a first-frame fallback. Older scans with
        # no samples can try a different position when the middle was blank.
        start = duration * 0.72 if best else 0.0
    if not best:
        raise ValueError("无法读取视频封面")
    return best
