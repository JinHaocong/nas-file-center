"""Produce compact, self-contained evidence and immutable media version identities."""
from __future__ import annotations

import json
from collections.abc import Callable, Iterator
from pathlib import Path

from app.media_dedupe.inventory import digest
from app.media_dedupe.matching import find_groups


def _video_info(fp: dict) -> tuple[str, str]:
    codec = str(fp.get("codec") or fp.get("format") or "").upper()
    codec = {"H264": "H.264", "HEVC": "H.265"}.get(codec, codec)
    bitrate = fp.get("bitrate") or 0
    if bitrate >= 1_000_000:
        codec += f" · {bitrate/1_000_000:.2f} Mbps"
    elif bitrate:
        codec += f" · {bitrate/1000:.0f} kbps"
    return codec, f"{fp['duration']:.2f} 秒"


def _entry(scan_id: int, group_id: str, item: dict, evidence: dict) -> dict:
    fp = item["fp"]
    path = Path(item["path"])
    files = item["files"]
    is_live = item["kind"] == "live"
    media = item.get("motion") or fp
    if is_live:
        detail = f"{fp['format']} + {Path(files[1]['path']).suffix[1:].upper()}"
        note = f"动态 {media['duration']:.2f} 秒"
    elif item["kind"] == "video":
        detail, note = _video_info(fp)
    else:
        detail = fp["format"]
        note = "含拍摄信息" if fp.get("has_exif") else "无拍摄信息"
        if fp.get("animated"):
            note = f"动图 · {fp['frame_count']} 帧"
    url = f"/api/media-dedupe/scans/{scan_id}/groups/{group_id}/versions/{item['id']}"
    return {
        "id": item["id"], "name": path.name, "path": str(path), "folder": str(path.parent),
        "size": item["size"], "dimensions": f"{fp['width']} × {fp['height']}",
        "detail": detail, "note": note, "duration": media.get("duration") or None,
        "protected": item["side"] == "library", "offset": evidence.get("offset", 0.0),
        "visual": evidence.get("visual"), "audio": evidence.get("audio"),
        "evidence": evidence.get("evidence"),
        "preview_url": url + "/preview", "thumbnail_url": url + "/thumbnail",
        "motion_url": url + "/motion" if is_live else None,
        "motion_name": Path(files[1]["path"]).name if is_live else None, "_files": files,
    }


def _advice(level: str, best: dict, members: list[dict], compare: bool) -> tuple[str, str]:
    if level == "new":
        return level, "已有库中没有找到对应版本。"
    if level == "exact":
        return level, "文件内容一致，建议优先保留已有库版本。" if compare else "文件内容一致，请核对要保留的路径。"
    if level in {"possible", "similar"}:
        return level, "可能有独立的细节或不同片段，建议先全部保留。"
    if best["kind"] == "live":
        return level, "照片和配对视频将一起处理，请同时核对静态画面和动态片段。"
    fp = best["fp"]
    reference = members[0]["fp"]
    is_video = best["kind"] == "video"
    if compare and best["side"] == "incoming":
        larger = fp["width"] * fp["height"] > reference["width"] * reference["height"]
        if larger and fp["quality"] > reference["quality"] and (
            not is_video or fp["duration"] >= reference["duration"] * 0.99
        ):
            return "upgrade", "新版本分辨率更高，建议对比细节后再决定，已有库受保护。"
        return level, "两个版本各有差异，请核对已有库和待整理目录中的文件。"
    if is_video:
        return level, "按画面尺寸、码率和时长推荐保留版本，请核对音轨和片头片尾。"
    return level, "综合原始尺寸、画面细节和拍摄信息推荐保留版本。"


def _make_row(scan_id: int, scope: str, items: dict[str, dict], result: dict, compare: bool) -> dict:
    members = [items[m["id"]] for m in result["members"]]
    group_id = digest([scope, sorted(item["id"] for item in members)])
    recommended = items[result["recommended_id"]]
    level, advice = _advice(result["level"], recommended, members, compare)
    versions = [_entry(scan_id, group_id, items[m["id"]], m) for m in result["members"]]
    body = {
        "id": group_id, "label": Path(recommended["path"]).stem, "level": level,
        "kind": recommended["kind"], "evidence": result["evidence"], "recommendation": advice,
        "recommended_id": recommended["id"], "versions": versions,
    }
    return {
        "scan_id": scan_id, "id": group_id, "kind": body["kind"], "level": level,
        "entry_count": len(versions), "review": "new" if level == "new" else "check",
        "search_text": "\n".join(file["path"].casefold() for v in versions for file in v["_files"]),
        "body_json": json.dumps(body, ensure_ascii=False, allow_nan=False, separators=(",", ":")),
    }


def report_rows(scan_id: int, options: dict, items: list[dict], checkpoint: Callable[[], None]) -> Iterator[dict]:
    compare = options["mode"] == "compare"
    scope = digest([options["mode"], options["incoming"], options["library"]])
    by_id = {item["id"]: item for item in items}
    matches = find_groups(items, compare=compare, checkpoint=checkpoint)
    seen = set()
    for match in matches:
        checkpoint()
        row = _make_row(scan_id, scope, by_id, match, compare)
        seen.update(m["id"] for m in match["members"])
        yield row
    if compare:
        for item in items:
            if item["side"] == "incoming" and item["id"] not in seen:
                checkpoint()
                yield _make_row(scan_id, scope, by_id, {
                    "level": "new", "evidence": "未匹配到已有版本。", "recommended_id": item["id"],
                    "members": [{"id": item["id"]}],
                }, compare)
