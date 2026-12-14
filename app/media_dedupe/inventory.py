"""Discover regular media through no-follow handles and bind Live Photo pairs."""
from __future__ import annotations

import json
import os
import re
import shutil
import stat
import struct
from collections import defaultdict
from collections.abc import Callable, Iterator
from contextlib import ExitStack
from dataclasses import dataclass
from hashlib import sha256
from pathlib import Path

from PIL import Image

from app.batch.album_organizer_metadata import (
    AlbumSource,
    _bound_source,
    _fd_path,
    _json_probe,
    stat_identity,
)
from app.batch.file_rename import _open_directory_nofollow
from app.config import Settings
from app.filters.excludes import DEFAULT_EXCLUDE_DIR_NAMES
from app.media_dedupe.fingerprints import (
    _MAX_IMAGE_BYTES,
    FINGERPRINT_VERSION,
    IMAGE_EXTENSIONS,
    VIDEO_EXTENSIONS,
    _input,
    _open_image,
)
from app.path_safety import require_allowed_path, require_unreserved_path

_RESERVED = {name.casefold() for name in DEFAULT_EXCLUDE_DIR_NAMES} | {"#recycle", "@recycle", ".applelivephotovideo"}
_LIVE_IMAGES = {".heic", ".heif", ".jpg", ".jpeg"}
_LIVE_MOVIES = {".mov", ".mp4"}
_UUID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", re.IGNORECASE | re.ASCII)
_PAIR_UNKNOWN = "unknown"


def digest(value: object) -> str:
    return sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def _reserved(part: str) -> bool:
    name = part.casefold()
    return name.startswith(".nfc-") or name in _RESERVED


def scan_roots(options: dict, settings: Settings) -> list[tuple[str, Path]]:
    """Validate both at enqueue and at Worker admission, including aliasing roots."""
    roles = ["library", "incoming"] if options["mode"] == "compare" else ["incoming"]
    roots = []
    identities = set()
    for role in roles:
        raw = options[role]
        root = Path(raw)
        if (not root.is_absolute() or str(root) != raw or ".." in root.parts
                or any(_reserved(part) for part in root.parts) or "\0" in raw):
            raise ValueError("请选择真实的媒体目录")
        checked = require_unreserved_path(require_allowed_path(root, settings.allowed_roots), settings.quarantine_root)
        if checked != root or root.is_relative_to(settings.config_dir.resolve()):
            raise ValueError("请选择允许访问的实际目录，避开应用配置目录和链接")
        fd = _open_directory_nofollow(root)
        try:
            info = os.fstat(fd)
            identity = (info.st_dev, info.st_ino)
        finally:
            os.close(fd)
        if identity in identities or any(root.is_relative_to(p) or p.is_relative_to(root) for _, p in roots):
            raise ValueError("已有库与待整理目录不能相同或相互包含")
        identities.add(identity)
        roots.append((role, root))
    return roots


@dataclass(frozen=True)
class Source:
    path: Path
    side: str
    info: os.stat_result

    @property
    def kind(self) -> str:
        return "image" if self.path.suffix.lower() in IMAGE_EXTENSIONS else "video"

    @property
    def path_key(self) -> str:
        return digest(str(self.path))

    @property
    def identity(self) -> str:
        return digest([FINGERPRINT_VERSION, stat_identity(self.info), self.info.st_ctime_ns])

    def unchanged(self) -> bool:
        try:
            parent = _open_directory_nofollow(self.path.parent)
            try:
                current = os.stat(self.path.name, dir_fd=parent, follow_symlinks=False)
                return (stat.S_ISREG(current.st_mode) and stat_identity(self.info) == stat_identity(current)
                        and self.info.st_ctime_ns == current.st_ctime_ns)
            finally:
                os.close(parent)
        except OSError:
            return False

    def snapshot(self, fp: dict) -> dict:
        return {"path": str(self.path), "device": self.info.st_dev, "inode": self.info.st_ino,
                "size": self.info.st_size, "mtime_ns": self.info.st_mtime_ns,
                "ctime_ns": self.info.st_ctime_ns, "sha256": fp["sha256"]}


def discover(roots: list[tuple[str, Path]], settings: Settings, excluded: set[str],
             checkpoint: Callable[[], None]) -> Iterator[Source]:
    """The reference library is walked first. Multiple hard links represent the same payload."""
    seen = set()
    private = {settings.config_dir.resolve(), settings.quarantine_root.resolve()}
    for role, root in roots:
        device = root.lstat().st_dev
        stack = [root]
        while stack:
            checkpoint()
            directory = stack.pop()
            fd = _open_directory_nofollow(directory)
            try:
                if os.fstat(fd).st_dev != device:
                    continue
                for name in sorted(os.listdir(fd)):
                    checkpoint()
                    path = directory / name
                    if _reserved(name) or path in private or os.fsencode(name).decode("utf-8", "ignore") != name:
                        continue
                    try:
                        info = os.stat(name, dir_fd=fd, follow_symlinks=False)
                    except FileNotFoundError:
                        continue
                    if info.st_dev != device:
                        continue
                    if stat.S_ISDIR(info.st_mode):
                        if name.casefold() not in excluded:
                            stack.append(path)
                    elif (stat.S_ISREG(info.st_mode) and path.suffix.lower() in IMAGE_EXTENSIONS | VIDEO_EXTENSIONS
                          and (info.st_dev, info.st_ino) not in seen):
                        seen.add((info.st_dev, info.st_ino))
                        yield Source(path, role, info)
            finally:
                os.close(fd)


def _marker(fields: dict) -> str | None:
    identifier = (fields.get("Apple:ContentIdentifier") or fields.get("Apple:MediaGroupUUID")
                  or fields.get("Keys:ContentIdentifier"))
    if isinstance(identifier, str) and _UUID.fullmatch(identifier):
        return identifier.lower()
    if identifier is not None or "Apple:LivePhotoVideoIndex" in fields or "Error" in fields or "ExifTool:Error" in fields:
        return _PAIR_UNKNOWN
    return None


def _apple_note(note: bytes) -> str | None:
    """Read the Apple MakerNote IFD, never treating a camera or burst UUID as the pair ID."""
    if not isinstance(note, bytes) or not note.startswith(b"Apple iOS\0"):
        return None
    if len(note) < 16 or note[10:14] != b"\x00\x01MM":
        return _PAIR_UNKNOWN
    count = int.from_bytes(note[14:16], "big")
    if count > 1024 or len(note) < 16 + count * 12:
        return _PAIR_UNKNOWN
    fields = {}
    for index in range(count):
        tag, fmt, size, offset = struct.unpack_from(">HHII", note, 16 + index * 12)
        if tag == 0x0017:
            fields["Apple:LivePhotoVideoIndex"] = True
        elif tag == 0x0011:
            if (fmt != 2 or size not in (36, 37) or offset + size > len(note)
                    or "Apple:ContentIdentifier" in fields):
                return _PAIR_UNKNOWN
            fields["Apple:ContentIdentifier"] = note[offset:offset + size].rstrip(b"\0").decode("ascii")
    return _marker(fields)


def _without_exiftool(fd: int, source: Source, checkpoint: Callable[[], None]) -> str | None:
    """Use only the bound descriptor and known metadata fields on a minimal host."""
    suffix = source.path.suffix.lower()
    if source.kind == "image":
        if source.info.st_size > _MAX_IMAGE_BYTES:
            return _PAIR_UNKNOWN
        try:
            with os.fdopen(os.dup(fd), "rb") as stream, _open_image(stream, suffix) as image:
                return _apple_note(image.getexif().get_ifd(34665).get(37500, b""))
        except (Image.DecompressionBombError, SyntaxError, EOFError, struct.error, TypeError,
                IndexError, KeyError, OverflowError, ZeroDivisionError):
            return _PAIR_UNKNOWN
    field = "com.apple.quicktime.content.identifier"
    data = _json_probe([os.getenv("FFPROBE_BINARY", "ffprobe"), *_input(fd, suffix),
                        "-show_entries", f"format_tags={field}", "-of", "json"], (fd,), 12, checkpoint)
    if not isinstance(data, dict) or "format" not in data:
        return _PAIR_UNKNOWN
    identifier = data["format"].get("tags", {}).get(field)
    if identifier is not None:
        return _marker({"Keys:ContentIdentifier": identifier})
    size = source.info.st_size
    head = os.pread(fd, 512 * 1024, 0)
    tail = os.pread(fd, 512 * 1024, max(len(head), size - 512 * 1024))
    hints = (field.encode(), b"com.apple.quicktime.still-image-time")
    return _PAIR_UNKNOWN if any(hint in head or hint in tail for hint in hints) else None


def live_markers(sources: list[Source], checkpoint: Callable[[], None]) -> dict[Path, str | None]:
    """Read only Apple pair IDs on cache misses. Do not store unrelated EXIF fields."""
    results = {}
    exiftool = shutil.which("exiftool")
    with ExitStack() as stack:
        inventory = {}
        for source in sources:
            if source.path.suffix.lower() not in _LIVE_IMAGES | _LIVE_MOVIES:
                continue
            results[source.path] = _PAIR_UNKNOWN
            try:
                parent = _open_directory_nofollow(source.path.parent)
                stack.callback(os.close, parent)
                entry = AlbumSource(Path(source.path.name), "P" if source.kind == "image" else "V",
                                    stat_identity(source.info))
                fd = stack.enter_context(_bound_source(parent, entry))
                if not exiftool:
                    results[source.path] = _without_exiftool(fd, source, checkpoint)
                else:
                    inventory[_fd_path(fd)] = (source.path, fd)
            except (ValueError, OSError):
                continue
        if inventory:
            output = _json_probe([
                exiftool, "-config", "", "-json", "-G1", "-s", "-fast", "-api", "LargeFileSupport=1",
                "-Apple:ContentIdentifier", "-Apple:MediaGroupUUID", "-Apple:LivePhotoVideoIndex",
                "-Keys:ContentIdentifier", "-Error", "-FileType", *inventory,
            ], tuple(fd for _, fd in inventory.values()), 20, checkpoint)
            for fields in output if isinstance(output, list) else []:
                if isinstance(fields, dict) and fields.get("SourceFile") in inventory:
                    path, _ = inventory[fields["SourceFile"]]
                    results[path] = _marker(fields)
    return results


def pair_sources(sources: list[Source], markers: dict[Path, str | None], kind: str) -> tuple[list[tuple[Source, ...]], int]:
    """Match identifiers within a directory. A shared basename alone only warrants protection."""
    by_id = defaultdict(list)
    by_name = defaultdict(list)
    held = set()
    pairs = []
    for source in sources:
        path = source.path
        marker = markers.get(path)
        if marker == _PAIR_UNKNOWN:
            held.add(path)
        elif marker:
            by_id[(path.parent, marker)].append(source)
        if path.suffix.lower() in _LIVE_IMAGES | _LIVE_MOVIES:
            by_name[(path.parent, path.stem.casefold())].append(source)

    for members in by_id.values():
        photos = [s for s in members if s.kind == "image"]
        movies = [s for s in members if s.kind == "video"]
        if len(photos) == len(movies) == 1:
            pairs.append((photos[0], movies[0]))
            continue
        # Repeated exports can share an identifier. Require a unique basename match for each.
        for photo in photos:
            stem = photo.path.stem.casefold()
            matched = [movie for movie in movies if movie.path.stem.casefold() == stem]
            if len(matched) == 1 and sum(p.path.stem.casefold() == stem for p in photos) == 1:
                pairs.append((photo, matched[0]))
        held.update(s.path for s in members)
    paired_paths = {s.path for pair in pairs for s in pair}
    for members in by_name.values():
        if len({s.kind for s in members}) > 1:
            held.update(s.path for s in members)
    held.difference_update(paired_paths)
    ordinary = [(s,) for s in sources if s.path not in held and s.path not in paired_paths
                and (kind == "all" or kind == s.kind)]
    if kind != "video":
        ordinary.extend(pairs)
    return ordinary, len(held)
