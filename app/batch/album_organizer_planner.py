"""Read-only incremental planning for a monthly NAS photo album."""

from __future__ import annotations

from collections import defaultdict
from collections.abc import Callable
from dataclasses import dataclass, replace
import os
from pathlib import Path
import re
import stat
from unicodedata import normalize

from app.batch.album_organizer_metadata import (
    AlbumMetadata, AlbumSource, album_directory, credible_month, inspect_album_metadata, stat_identity,
)
from app.batch.album_organizer_scope import ALBUM_INBOX
from app.batch.file_rename import _open_directory_nofollow
from app.batch.media_package_naming import allocate_names, numbered_name
from app.batch.media_package_organizer import MAX_FILES_PER_GROUP, MAX_VIDEOS_PER_GROUP, _size_label
from app.filters.excludes import DEFAULT_EXCLUDE_DIR_NAMES
from app.filters.media_types import get_media_type

ALBUM_LIVE_FOLDER = "实况照片"
_TEMPORARY = re.compile(r"(?:^\..+\.z[0-9a-f]{32}$|\.(?:part|partial|crdownload|download)$)", re.I | re.ASCII)
_MONTH = re.compile(r"(?:19|20|21)[0-9]{2}-(?:0[1-9]|1[0-2])")
_BUCKET = re.compile(r"(P|V|Other)(?:_([1-9][0-9]{0,5}))? \[[0-9]+ [^/]+\]", re.I | re.ASCII)
_ORDINAL = re.compile(r"[0-9]{3,7}", re.ASCII)
_SKIP = frozenset(name.casefold() for name in (*DEFAULT_EXCLUDE_DIR_NAMES, ".DS_Store"))
_MAX_FILES = 100_000
_MAX_DEPTH = 32
_LIMIT = {"P": MAX_FILES_PER_GROUP, "V": MAX_VIDEOS_PER_GROUP, "Other": MAX_FILES_PER_GROUP}
_ISSUES = {
    "ambiguous_live_pair": ("配对不唯一", "实况标识重复或不一致，请核对来源文件。"),
    "destination_conflict": ("归档目录冲突", "目标目录不能安全追加，此文件保留在原位置。"),
    "incomplete_backup": ("备份未完成", "识别为备份临时文件，文件保留在原位置。"),
    "missing_live_photo": ("缺少配对照片", "已识别实况标识，未找到对应照片。"),
    "missing_live_video": ("缺少配对视频", "已识别实况标识，未找到对应视频。"),
    "unreadable_media": ("媒体无法核实", "请核对文件是否已备份完成。"),
    "unknown_capture_month": ("拍摄年月待核对", "拍摄信息和原目录均未提供可核实的年月。"),
    "unsafe_entry": ("无法安全读取", "链接、跨设备或无法打开的项目保留在原位置。"),
}


def _fold(name: str) -> str:
    return normalize("NFC", name).casefold()


def _sort_path(path: Path) -> tuple[str, str]:
    return _fold(path.as_posix()), path.as_posix()


def _kind(name: str) -> str:
    suffix = Path(name).suffix
    media_type = get_media_type(suffix)
    if media_type == "image" or suffix.casefold() in (".dng", ".heif", ".tif"):
        return "P"
    if media_type == "video" or suffix.casefold() == ".3gp":
        return "V"
    return "Other"


def _source_month(path: Path) -> str | None:
    for directory in reversed(path.parent.parts[1:]):
        if _MONTH.fullmatch(directory):
            return directory
        if month := credible_month(directory):
            return month
    return None


def _issue(path: Path, code: str, month: str | None = None, message: str | None = None) -> dict:
    reason, explanation = _ISSUES[code]
    return {"name": path.name, "source": path.as_posix(), "month": month or _source_month(path),
            "code": code, "reason": reason, "message": message or explanation}


def _entries(fd: int) -> dict[str, os.stat_result]:
    entries = {}
    with os.scandir(fd) as contents:
        for index, entry in enumerate(contents, 1):
            if index > _MAX_FILES:
                raise ValueError("相册目录的项目过多")
            entries[entry.name] = entry.stat(follow_symlinks=False)
    return entries


def _inventory(
    root_fd: int, checkpoint: Callable[[], None] | None,
) -> tuple[list[AlbumSource], list[dict], list[int]]:
    inbox = Path(ALBUM_INBOX)
    with album_directory(root_fd, inbox) as fd:
        binding = list(stat_identity(os.fstat(fd))[:2])
    device = binding[0]
    files, issues = [], []
    pending = [inbox]
    visited = 0
    while pending:
        if checkpoint is not None:
            checkpoint()
        directory = pending.pop()
        with album_directory(root_fd, directory) as fd:
            entries = _entries(fd)
        for name, info in sorted(entries.items(), key=lambda item: (_fold(item[0]), item[0])):
            path = directory / name
            if name.casefold() in _SKIP or name.casefold().startswith(".nfc-"):
                continue
            visited += 1
            if visited > _MAX_FILES:
                raise ValueError("备份入口的项目过多，请分批整理")
            if checkpoint is not None and visited % 256 == 0:
                checkpoint()
            if info.st_dev != device:
                issues.append(_issue(path, "unsafe_entry"))
            elif stat.S_ISDIR(info.st_mode) and len(path.parts) < _MAX_DEPTH:
                pending.append(path)
            elif not stat.S_ISREG(info.st_mode):
                issues.append(_issue(path, "unsafe_entry"))
            elif _TEMPORARY.search(name):
                issues.append(_issue(path, "incomplete_backup"))
            else:
                files.append(AlbumSource(path, _kind(name), stat_identity(info)))
    return sorted(files, key=lambda source: _sort_path(source.path)), issues, binding


@dataclass(frozen=True)
class _MonthSources:
    pictures: list[AlbumSource]
    videos: list[AlbumSource]
    other: list[AlbumSource]
    pairs: list[tuple[AlbumSource, AlbumSource, str]]


def _month_sources() -> _MonthSources:
    return _MonthSources([], [], [], [])


def _group_sources(
    files: list[AlbumSource], metadata: dict[Path, AlbumMetadata], issues: list[dict],
) -> dict[str, _MonthSources]:
    by_month: defaultdict[str, _MonthSources] = defaultdict(_month_sources)
    by_identifier: defaultdict[str, list[AlbumSource]] = defaultdict(list)
    by_stem: defaultdict[tuple[Path, str], list[AlbumSource]] = defaultdict(list)
    photos_capable = {".jpg", ".jpeg", ".heic", ".heif"}
    excluded: set[Path] = set()

    def month(file: AlbumSource) -> str | None:
        return metadata.get(file.path, AlbumMetadata()).month or _source_month(file.path)

    for file in files:
        read = metadata.get(file.path)
        if read and read.content_id:
            by_identifier[read.content_id].append(file)
        if file.path.suffix.casefold() in photos_capable | {".mov", ".mp4"}:
            by_stem[(file.path.parent, _fold(file.path.stem))].append(file)
        if file.kind != "Other" and (read is None or read.error):
            issues.append(_issue(file.path, "unreadable_media", month(file), read.error if read else None))
            excluded.add(file.path)

    for identifier, members in by_identifier.items():
        kinds = {member.kind for member in members}
        if len(members) == 2 and kinds == {"P", "V"}:
            photo, video = sorted(members, key=lambda item: item.kind)
            if all(member.path not in excluded for member in members):
                # Apple's original still capture date takes precedence over the movie's timezone.
                target_month = (metadata[photo.path].month or metadata[video.path].month
                                or _source_month(photo.path) or _source_month(video.path))
                if target_month:
                    by_month[target_month].pairs.append((photo, video, identifier))
                else:
                    issues.extend(_issue(member.path, "unknown_capture_month") for member in members)
            else:
                for member in members:
                    if member.path not in excluded:
                        issues.append(_issue(member.path, "unreadable_media", month(member),
                                             "配对的另一份文件无法读取，整对保留在备份入口。"))
        else:
            for member in members:
                if member.path in excluded:
                    continue
                code = ("missing_live_video" if member.kind == "P" else "missing_live_photo") if len(members) == 1 else "ambiguous_live_pair"
                issues.append(_issue(member.path, code, month(member)))
        excluded.update(member.path for member in members)

    # A shared basename is only a reason to hold files. It never authorizes pairing.
    for candidates in by_stem.values():
        if {member.kind for member in candidates} == {"P", "V"}:
            for member in candidates:
                if member.path not in excluded:
                    issues.append(_issue(member.path, "ambiguous_live_pair", month(member)))
                    excluded.add(member.path)

    for file in files:
        if file.path in excluded:
            continue
        target_month = month(file)
        if not target_month:
            issues.append(_issue(file.path, "unknown_capture_month"))
            continue
        row = by_month[target_month]
        {"P": row.pictures, "V": row.videos, "Other": row.other}[file.kind].append(file)
    return by_month


def _destination_snapshot(root_fd: int, path: Path, info: os.stat_result) -> dict:
    with album_directory(root_fd, path) as fd:
        if stat_identity(os.fstat(fd))[:2] != stat_identity(info)[:2]:
            raise ValueError("目标目录已变化")
        directory_identity = list(stat_identity(info)[:2])
        files, nested = {}, {}
        names = set()
        for name, child in _entries(fd).items():
            if child.st_dev != info.st_dev or _fold(name) in names:
                raise ValueError("目标目录含冲突路径")
            names.add(_fold(name))
            if stat.S_ISREG(child.st_mode):
                files[name] = list(stat_identity(child))
            elif stat.S_ISDIR(child.st_mode):
                nested[name] = list(stat_identity(child)[:2])
            else:
                raise ValueError("目标目录含无法核实的路径")
        return {"identity": directory_identity, "entries": files, "reserved_dirs": nested}


def _existing_bucket(root_fd: int, month: Path, contents: dict, kind: str) -> tuple[int, str | None, dict | None]:
    labels = {}
    for name in contents:
        if (match := _BUCKET.fullmatch(name)) and match[1].casefold() == kind.casefold():
            ordinal = int(match[2] or 0)
            if ordinal in labels:
                raise ValueError("同一分桶序号存在多个目录")
            labels[ordinal] = name
    if not labels:
        return 0, None, None
    ordinal = max(labels)
    name = labels[ordinal]
    try:
        snapshot = _destination_snapshot(root_fd, month / name, contents[name])
    except (OSError, ValueError):
        return ordinal + 1, None, None
    entries = snapshot["entries"]
    stem = kind + (f"_{ordinal}" if ordinal else "")
    expected = f"{stem} [{len(entries)} {_size_label(sum(identity[2] for identity in entries.values()))}]"
    if (name != expected or not entries or snapshot["reserved_dirs"] or len(entries) >= _LIMIT[kind]
            or any(_kind(file) != kind for file in entries)):
        return ordinal + 1, None, None
    if kind != "Other" and any(
        name != numbered_name(index, name) for index, name in enumerate(sorted(entries), 1)
    ):
        return ordinal + 1, None, None
    return ordinal, name, snapshot


def _file_move(source: AlbumSource, target: Path, kind: str, pair_id: str | None = None) -> dict:
    return {"source": source.path.as_posix(), "target": target.as_posix(), "kind": kind,
            "identity": list(source.identity), "pair_id": pair_id}


def _bucket_row(name: str, kind: str, existing: int, added: int, *, is_new: bool, start: int | None = None) -> dict:
    return {"name": name, "kind": kind, "existing_count": existing, "added_count": added,
            "first_number": start, "last_number": start + added - 1 if start is not None else None, "is_new": is_new}


def _plan_buckets(
    root_fd: int, target: Path, contents: dict, kind: str, sources: list[AlbumSource], plan: dict,
    checkpoint: Callable[[], None] | None,
) -> None:
    if not sources:
        return
    ordinal, current_name, snapshot = _existing_bucket(root_fd, target, contents, kind)
    occupied = {_fold(name) for name in contents}
    offset = 0
    while offset < len(sources):
        if checkpoint is not None:
            checkpoint()
        entries = snapshot["entries"] if snapshot else {}
        chunk = sources[offset:offset + _LIMIT[kind] - len(entries)]
        stem = kind + (f"_{ordinal}" if ordinal else "")
        sizes = sum(identity[2] for identity in entries.values()) + sum(file.identity[2] for file in chunk)
        name = f"{stem} [{len(entries) + len(chunk)} {_size_label(sizes)}]"
        if _fold(name) in occupied and name != current_name:
            raise ValueError("目标桶已被占用")
        target_dir = target / name
        if snapshot is None:
            plan["destination_directories"][target_dir.as_posix()] = None
        elif current_name != name:
            plan["bucket_renames"].append({"source": (target / current_name).as_posix(), "target": target_dir.as_posix(),
                                            "identity": snapshot["identity"], "entries": entries})
        if kind == "Other":
            names, _ = allocate_names([{"name": filename} for filename in entries]
                                      + [{"name": file.path.name} for file in chunk], kind="Other")
            names = names[len(entries):]
        else:
            names = [numbered_name(index, source.path.name, detected_extension=source.detected_extension)
                     for index, source in enumerate(chunk, len(entries) + 1)]
        if len({_fold(filename) for filename in [*entries, *names]}) != len(entries) + len(names):
            raise ValueError("同一个桶有重名文件")
        plan["moves"].extend(_file_move(file, target_dir / filename, kind)
                             for file, filename in zip(chunk, names, strict=True))
        plan["buckets"].append(_bucket_row(name, kind, len(entries), len(chunk),
                                           is_new=snapshot is None, start=len(entries) + 1 if kind != "Other" else None))
        offset += len(chunk)
        ordinal += 1
        snapshot = current_name = None


def _plan_live(
    root_fd: int, target: Path, contents: dict, pairs: list[tuple[AlbumSource, AlbumSource, str]], plan: dict,
) -> None:
    if not pairs:
        return
    folder = target / ALBUM_LIVE_FOLDER
    info = contents.get(ALBUM_LIVE_FOLDER)
    snapshot = _destination_snapshot(root_fd, folder, info) if info is not None else None
    plan["destination_directories"][folder.as_posix()] = snapshot
    entries = snapshot["entries"] if snapshot else {}
    existing_ordinals: defaultdict[int, set[str]] = defaultdict(set)
    reserved = set(entries) | (set(snapshot["reserved_dirs"]) if snapshot else set())
    for name in reserved:
        stem = Path(name).stem
        if _ORDINAL.fullmatch(stem):
            existing_ordinals[int(stem)].add(_kind(name) if name in entries else "reserved")
    max_number = max(existing_ordinals, default=0)
    existing = sum(kinds == {"P", "V"} for kinds in existing_ordinals.values())
    for ordinal, (photo, video, identifier) in enumerate(
        sorted(pairs, key=lambda pair: _sort_path(pair[0].path)), start=max_number + 1,
    ):
        for member in (photo, video):
            name = numbered_name(ordinal, member.path.name, detected_extension=member.detected_extension)
            plan["moves"].append(_file_move(member, folder / name, "live", identifier))
    plan["buckets"].append(_bucket_row(ALBUM_LIVE_FOLDER, "live", existing, len(pairs),
                                       is_new=snapshot is None, start=max_number + 1))


def _plan_month(
    fd: int, month: str, sources: _MonthSources, inbox_identity: list[int], checkpoint: Callable[[], None] | None,
) -> dict:
    path = Path(month)
    try:
        with album_directory(fd, path) as target:
            info = os.fstat(target)
            month_identity = list(stat_identity(info)[:2])
            contents = _entries(target)
    except FileNotFoundError:
        month_identity = None
        contents = {}
    plan = {
        "month": month, "photos": len(sources.pictures), "videos": len(sources.videos),
        "other": len(sources.other), "live_pairs": len(sources.pairs),
        "file_count": 0, "review_count": 0, "buckets": [], "moves": [], "bucket_renames": [],
        "root_identity": list(stat_identity(os.fstat(fd))[:2]), "month_identity": month_identity,
        "inbox_identity": inbox_identity, "destination_directories": {},
    }
    for kind, files in (("P", sources.pictures), ("V", sources.videos), ("Other", sources.other)):
        _plan_buckets(fd, path, contents, kind, files, plan, checkpoint)
    _plan_live(fd, path, contents, sources.pairs, plan)
    plan["file_count"] = len(plan["moves"])
    return plan


def build_album_plan(root: Path, *, checkpoint: Callable[[], None] | None = None) -> dict:
    """Scan only 最近项目, returning verified monthly append targets and review issues."""
    if ".." in root.parts:
        raise ValueError("相册根目录无效")
    fd = _open_directory_nofollow(root)
    try:
        files, issues, inbox_identity = _inventory(fd, checkpoint)
        scanned_files = len(files) + len(issues)
        metadata = inspect_album_metadata(fd, files, checkpoint)
        files = [replace(file, detected_extension=read.detected_extension)
                 if (read := metadata.get(file.path)) and read.detected_extension else file for file in files]
        by_month = _group_sources(files, metadata, issues)
        months = {}
        for month, sources in by_month.items():
            try:
                months[month] = _plan_month(fd, month, sources, inbox_identity, checkpoint)
            except (OSError, ValueError):
                affected = sources.pictures + sources.videos + sources.other
                affected.extend(file for photo, video, _ in sources.pairs for file in (photo, video))
                issues.extend(_issue(file.path, "destination_conflict", month) for file in affected)
        review_counts: defaultdict[str, int] = defaultdict(int)
        for issue in issues:
            if issue["month"]:
                review_counts[issue["month"]] += 1
        for month, count in review_counts.items():
            if month not in months:
                months[month] = {"month": month, "photos": 0, "videos": 0, "other": 0, "live_pairs": 0,
                                 "file_count": 0, "buckets": [], "moves": [], "bucket_renames": []}
            months[month]["review_count"] = count
        return {"scanned_files": scanned_files, "months": [months[key] for key in sorted(months, reverse=True)],
                "issues": sorted(issues, key=lambda issue: _sort_path(Path(issue["source"])))}
    finally:
        os.close(fd)
