"""Compare every viable pair and keep only direct evidence for each decision."""

from __future__ import annotations

import zlib
from base64 import b64decode
from collections.abc import Callable, Iterable, Iterator
from functools import lru_cache

import numpy as np

from .candidates import HASH_DISTANCE, ORIENTATION_DISTANCE, candidate_rows, colour_limits, comparison_key
from .fingerprints import (
    AUDIO_BANDS,
    PHOTO_EDGE,
    TICKS_PER_SECOND,
    VIDEO_EDGE,
    oriented,
)
from .relations import RANK, components

MATCH_VERSION = "direct-pairs-v2"


def _result(level: str, evidence: str, visual: float, audio: float | None = None,
            offset: float = 0.0) -> dict:
    return {
        "level": level, "evidence": evidence, "offset": offset,
        "visual": round(float(visual), 5), "audio": None if audio is None else round(float(audio), 5),
    }


def _equal(a: dict, b: dict, field: str) -> bool:
    return bool(a.get(field)) and a[field] == b.get(field)


def _frames(fp: dict, edge: int) -> np.ndarray:
    count = fp["sample_count"]
    if not 1 <= count <= 120:
        raise ValueError("媒体指纹帧数异常")
    expected = count * edge**2 * 3
    decompressor = zlib.decompressobj()
    try:
        data = decompressor.decompress(b64decode(fp["visual"]), expected + 1)
    except zlib.error as exc:
        raise ValueError("媒体指纹格式异常") from exc
    if len(data) != expected or not decompressor.eof:
        raise ValueError("媒体指纹长度异常")
    return np.frombuffer(data, dtype=np.uint8).reshape(count, edge, edge, 3).astype(np.float32)


def _scores(a: np.ndarray, b: np.ndarray, pairs: tuple[np.ndarray, np.ndarray] | None = None) -> np.ndarray:
    """Combine absolute RGB error with error relative to the contrast of each frame."""
    # A video frame participates in multiple time offsets. Compute its contrast
    # only once, then reuse the indexed copy as scratch space for the errors.
    left = a.var(axis=(1, 2)).mean(axis=1)
    right = b.var(axis=(1, 2)).mean(axis=1)
    if pairs is None:
        variation = left + right
        error = a - b
    else:
        rows, cols = pairs
        variation = left[rows] + right[cols]
        error = a[rows]
        np.subtract(error, b[cols], out=error)
    np.abs(error, out=error)
    mean = error.mean(axis=(1, 2, 3))
    np.square(error, out=error)
    rms = np.sqrt(error.mean(axis=(1, 2, 3)))
    return np.clip(1 - 0.47 * rms / np.sqrt(variation + 400) - mean / 280 - rms / 500, 0, 1)


@lru_cache(maxsize=1)
def _crop_grid():
    """The interpolation coordinates are fixed by the sampling grid, not the picture."""
    edge = PHOTO_EDGE
    trims = ((1, 1, 1, 1), (2, 2, 2, 2), (3, 3, 3, 3),
             (0, 0, 2, 2), (2, 2, 0, 0), (2, 0, 0, 0), (0, 2, 0, 0),
             (0, 0, 2, 0), (0, 0, 0, 2))
    left, right, top, bottom = np.array(trims).T
    x = np.linspace(left, edge - 1 - right, edge, axis=1)[:, None, :, None]
    y = np.linspace(top, edge - 1 - bottom, edge, axis=1)[:, :, None, None]
    xi, yi = x.astype(int), y.astype(int)
    dx, dy = x - xi, y - yi
    xi2, yi2 = np.minimum(xi + 1, edge - 1), np.minimum(yi + 1, edge - 1)
    return xi, yi, dx, dy, xi2, yi2


def _aligned_stills(image: np.ndarray) -> np.ndarray:
    """Small symmetric and one-edge crops on the reduced grid, without rereading files."""
    xi, yi, dx, dy, xi2, yi2 = _crop_grid()
    source = image[0]
    return ((1 - dy) * ((1 - dx) * source[yi[..., 0], xi[..., 0]] + dx * source[yi[..., 0], xi2[..., 0]])
            + dy * ((1 - dx) * source[yi2[..., 0], xi[..., 0]] + dx * source[yi2[..., 0], xi2[..., 0]]))


def _still_score(a: np.ndarray, b: np.ndarray) -> float:
    score = float(_scores(a, b)[0])
    if score > 0.95:
        return score
    # Allow a small corner watermark only if the entire interior still agrees.
    if (np.abs(a - b).max(axis=3) > 24).mean() <= 0.05:
        center = (slice(None), slice(5, -5), slice(5, -5))
        inside = float(_scores(a[center], b[center])[0])
        score = max(score, 0.90 * inside + 0.10 * score)
    if score >= 0.95 or score < 0.35:
        return score
    return max(score, float(_scores(_aligned_stills(a), b).max()), float(_scores(a, _aligned_stills(b)).max()))


def _animation(a: dict, b: dict, left: np.ndarray, right: np.ndarray) -> dict | None:
    count = min(len(left), len(right))
    if count < 2:
        return None
    left = left[np.linspace(0, len(left) - 1, count, dtype=int)]
    right = right[np.linspace(0, len(right) - 1, count, dtype=int)]
    scores = _scores(left, right)
    score = float(scores.mean())
    if score < 0.75 or (scores >= 0.78).mean() < 0.7:
        return None
    timing = a["frame_count"] == b["frame_count"] and np.allclose(a["delays"], b["delays"], atol=10, rtol=0.05)
    if timing and score >= 0.94 and scores.min() >= 0.88:
        level = "high"
    else:
        level = "possible" if score >= 0.85 else "similar"
    note = "播放节奏一致" if timing else "帧数或播放节奏不同"
    return _result(level, f"动图比对 {count} 帧，画面相似度 {score:.1%}，{note}。", score)


def _image(a: dict, b: dict, transforms: list[int], direct: bool) -> dict | None:
    if _equal(a, b, "sha256"):
        return _result("exact", "文件完整 SHA-256 一致。", 1)
    if _equal(a, b, "pixel_sha256"):
        return _result("high", "按拍摄方向还原后，全部帧的像素一致，文件字节不同。", 1)
    if a.get("animated") != b.get("animated") or not a.get("width") or not b.get("width"):
        return None
    aspect = a["width"] * b["height"] / (a["height"] * b["width"])
    direct = direct and 0.72 <= aspect <= 1 / 0.72
    swapped = a["width"] * b["width"] / (a["height"] * b["height"])
    transforms = [i for i in transforms if 0.9 <= (swapped if i % 2 else aspect) <= 1 / 0.9]
    if not direct and not transforms:
        return None
    if not a.get("visual") or not b.get("visual"):
        return None
    left, right = _frames(a, PHOTO_EDGE), _frames(b, PHOTO_EDGE)
    if a["animated"]:
        return _animation(a, b, left, right)
    score = _still_score(left, right) if direct else 0.0
    # A rotated or reflected export may be an intentional edit. Require strong
    # pixel agreement and always leave the final decision to the reviewer.
    if transforms and score < 0.98:
        aligned = np.concatenate([oriented(right, i) for i in transforms])
        scores = _scores(left, aligned)
        index = int(scores.argmax())
        best = float(scores[index])
        if best >= 0.92 and best > score + 0.015:
            edit = "镜像" if transforms[index] >= 4 else "旋转"
            return _result("possible", f"{edit}对齐后画面相似度 {best:.1%}，请核对构图方向。", best)
    if score < 0.73:
        return None
    detail = min(float(l.std(axis=(1, 2)).max()) for l in (left, right))
    if detail < 4:
        if score < 0.95:
            return None
        return _result("possible", "画面接近纯色，缺少可验证的纹理，需人工核实。", score)
    level = "high" if score >= 0.94 and 0.9 <= aspect <= 1 / 0.9 else "possible" if score >= 0.83 else "similar"
    return _result(level, f"校正方向并比较缩放和轻微裁切后的画面，相似度 {score:.1%}。", score)


def _audio_scores(a: dict, b: dict, lags: np.ndarray) -> dict[int, float]:
    if not a.get("audio") or not b.get("audio"):
        return {}
    left, right = (np.frombuffer(b64decode(fp["audio"]), dtype=np.uint8)
                   .reshape(-1, AUDIO_BANDS).astype(np.float32) / 255 for fp in (a, b))
    delta = np.subtract.outer(a["audio_times"], b["audio_times"])
    scores = {}
    for lag in lags:
        rows, cols = np.where(delta == lag)
        if len(rows) < 3:
            continue
        x, y = left[rows], right[cols]
        active = np.any(x + y > 0, axis=1)
        if active.sum() >= 3:
            scores[int(lag)] = min(1.0, float((x * y).sum(axis=1)[active].mean()))
    return scores


def _video(a: dict, b: dict) -> dict | None:
    if _equal(a, b, "sha256"):
        return _result("exact", "文件完整 SHA-256 一致。", 1, None if a.get("silent", True) else 1)
    if not a.get("duration") or not b.get("duration"):
        return None
    short, long = sorted((a["duration"], b["duration"]))
    if short < 0.3 or short < long * 0.62 or not a.get("visual") or not b.get("visual"):
        return None
    left, right = _frames(a, VIDEO_EDGE), _frames(b, VIDEO_EDGE)
    # Time ticks are absolute within each version, including sparse windows.
    # A positive lag means the second version starts later on the first timeline.
    delta = np.subtract.outer(a["times"], b["times"])
    rows, cols = np.where(np.abs(delta) <= min(20, max(2, round(short * TICKS_PER_SECOND / 3))))
    offsets = delta[rows, cols]
    lags = np.unique(offsets)
    audio = _audio_scores(a, b, lags)
    visual = _scores(left, right, (rows, cols))
    options = []
    for lag in lags:
        match = offsets == lag
        count = int(match.sum())
        if count < max(3, 0.45 * min(len(left), len(right))):
            continue
        aligned = visual[match]
        # Audio can break a visual tie but cannot rescue unrelated footage.
        score = float(aligned.mean())
        rank = score - abs(lag) * 0.00015 + 0.025 * (audio.get(int(lag), 0.8) - 0.8)
        options.append((rank, -abs(lag), int(lag), score))
    if not options:
        return None
    _, _, lag, score = max(options)
    match = offsets == lag
    aligned = visual[match]
    agreed = float((aligned >= 0.8).mean())
    if score < 0.74 or agreed < 0.65:
        return None
    offset = lag / TICKS_PER_SECOND
    overlap = min(a["duration"], b["duration"] + offset) - max(0, offset)
    sound = audio.get(lag)
    motion = min(float(frames.std(axis=0).mean()) for frames in (left[rows[match]], right[cols[match]]))
    span = (np.ptp(np.array(a["times"])[rows[match]]) + 1) / TICKS_PER_SECOND
    audio_mismatch = bool(a.get("audio")) != bool(b.get("audio"))
    audio_agrees = not audio_mismatch and (not a.get("audio") or (sound is not None and sound >= 0.84))
    if (audio_agrees and score >= 0.93 and agreed >= 0.9 and overlap >= long * 0.9 and span >= short * 0.7
            and len(aligned) >= 5 and motion >= 0.65):
        level = "high"
    else:
        level = "possible" if score >= 0.84 else "similar"
    note = "静音或缺少有效音轨，音频未参与判断" if sound is None else f"音频相似度 {sound:.1%}"
    if audio_mismatch:
        note = "仅一个版本检测到有效音频，请核实音轨差异"
    elif a.get("audio") and sound is None:
        note = "未能对齐有效音频，请核实音轨差异"
    if motion < 0.65:
        note += "，画面变化有限"
    return _result(level, f"对齐 {len(aligned)} 帧，画面相似度 {score:.1%}，{note}。", score, sound, offset)


def compare_pair(a: dict, b: dict) -> dict | None:
    """Compare b directly against a. Offsets are in seconds, independent of group order."""
    if a["kind"] != b["kind"]:
        return None
    left, right = a["fp"], b["fp"]
    direct = True
    transforms = []
    if left.get("colors") and right.get("colors") and not _equal(left, right, "sha256"):
        moving = a["kind"] == "video" or left.get("animated")
        near, far = colour_limits(moving)
        distance = sum(abs(x - y) for x, y in zip(left["colors"], right["colors"])) / 48
        if not moving and right.get("orientations"):
            original = int(left["phashes"][0], 16)
            transforms = [i for i, value in enumerate(right["orientations"], 1)
                          if (original ^ int(value, 16)).bit_count() <= ORIENTATION_DISTANCE]
            # DCT rounding can admit a transform in one direction only. Include
            # its inverse, then apply the same direct pixel threshold as before.
            reverse = int(right["phashes"][0], 16)
            for i, value in enumerate(left.get("orientations", ()), 1):
                inverse = 4 - i if i < 4 else i
                if inverse not in transforms and (reverse ^ int(value, 16)).bit_count() <= ORIENTATION_DISTANCE:
                    transforms.append(inverse)
        direct = distance <= near or (distance <= far and any(
            (int(x, 16) ^ int(y, 16)).bit_count() <= HASH_DISTANCE
            for x in left["phashes"] for y in right["phashes"]
        ))
        if not direct and not transforms:
            return None
    if a["kind"] == "video":
        return _video(a["fp"], b["fp"])
    photo = _image(left, right, transforms, direct)
    if a["kind"] != "live" or not photo:
        return photo
    motion = _video(a.get("motion") or {}, b.get("motion") or {})
    if not motion:
        level = "similar" if photo["level"] == "similar" else "possible"
        return _result(level, "静态照片相似，配对视频未能确认同源。请成对核实。", photo["visual"])
    level = min(photo["level"], motion["level"], key=RANK.get)
    return _result(level, f"实况照片成对比对。{photo['evidence']}{motion['evidence']}",
                   min(photo["visual"], motion["visual"]), motion["audio"], motion["offset"])


def _quality(item: dict) -> tuple:
    photo = item["fp"]
    motion = item.get("motion") or {}
    quality = photo.get("quality", 0)
    if motion:
        quality = quality * 0.65 + 0.35 * motion.get("quality", 0)
    length = (motion or photo).get("duration") or 0
    return quality, length, item.get("side") == "library", item.get("size", 0)


def _candidates(items, compare, checkpoint):
    """Count the proposed comparisons without materializing millions of Python pairs."""
    # Keep at most ~16 MiB of indices. For a very dense scope regenerate the
    # cheap numeric screen instead of growing a quadratic list in the Worker.
    packed = []
    total = 0
    for right, left in candidate_rows(items, compare, checkpoint):
        total += len(left)
        if total <= 2_000_000:
            packed.append((right, left))
    if total > 2_000_000:
        packed.clear()
        rows = candidate_rows(items, compare, checkpoint)
    else:
        rows = packed
    return total, ((items[index], items[right]) for right, left in rows for index in left)


def _direct(pairs: Iterable[tuple[dict, dict]], checkpoint: Callable[[], None]) -> Iterator[tuple]:
    for n, (a, b) in enumerate(pairs):
        if not n % 32:
            checkpoint()
        yield a, b, compare_pair(a, b)


def _matched_groups(ordered: list[dict], results: Iterable[tuple], compare: bool, checkpoint):
    """Library comparison retains the strongest protected reference per incoming asset."""
    best_library = {}
    pairs = []
    aliases = {}
    for a, b, verdict in results:
        if not verdict:
            continue
        edge = {"left_id": a["id"], "right_id": b["id"], **verdict}
        if compare:
            previous = best_library.get(b["id"])
            rank = (RANK[verdict["level"]], verdict["visual"], _quality(a))
            if previous is None or rank > previous[0]:
                best_library[b["id"]] = rank, edge
        elif verdict["level"] == "exact" or (
            verdict["level"] == "high" and a["kind"] == "image"
            and _equal(a["fp"], b["fp"], "pixel_sha256") and comparison_key(a) == comparison_key(b)
        ):
            aliases[b["id"]] = a["id"]
        else:
            pairs.append(edge)
    if compare:
        pairs = [edge for _, edge in best_library.values()]

    by_id = {item["id"]: item for item in ordered}
    members = [{"id": key, **({"match_id": aliases[key]} if key in aliases else {})} for key in by_id]
    for group, edges in components(members, pairs):
        checkpoint()
        first = group[0]["id"]
        direct = {p["right_id"]: p for p in edges if p["left_id"] == first}
        byte_ids = {}
        same_pixels = False
        for member in group:
            key = member.get("match_id", member["id"])
            item = by_id[member["id"]]
            if item["kind"] == "image" and key != member["id"] and not _equal(
                item["fp"], by_id[key]["fp"], "sha256"
            ):
                same_pixels = True
                member["byte_id"] = byte_ids.setdefault(item["fp"]["sha256"], member["id"])
                member["evidence"] = "还原后像素一致，文件字节不同。"
            if key == first:
                member.update(offset=0.0, visual=1.0, audio=None)
            elif match := direct.get(key):
                member.update({field: match[field] for field in ("offset", "visual", "audio", "evidence")})
        strongest = max(group, key=lambda m: _quality(by_id[m["id"]]))
        weakest = min(edges, key=lambda p: (RANK[p["level"]], p["visual"]), default=None)
        level = "high" if same_pixels else "exact"
        evidence = "还原后像素一致，文件字节不同。" if same_pixels else "文件完整 SHA-256 一致。"
        yield {
            "level": weakest["level"] if weakest else level,
            "evidence": weakest["evidence"] if weakest else evidence,
            "recommended_id": strongest["id"], "members": group, "pairs": edges,
        }


def find_groups(items: list[dict], *, compare: bool, checkpoint: Callable[[], None],
                resolve_pairs: Callable | None = None) -> list[dict]:
    """The comparison set is independent of which versions matched earlier in the scan."""
    ordered = sorted(items, key=lambda item: item["side"] != "library") if compare else items
    total, pairs = _candidates(ordered, compare, checkpoint)
    results = resolve_pairs(pairs, total) if resolve_pairs else _direct(pairs, checkpoint)
    return list(_matched_groups(ordered, results, compare, checkpoint))
