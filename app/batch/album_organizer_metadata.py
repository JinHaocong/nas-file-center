"""Read Apple pairing evidence and basic media integrity from bound source descriptors."""

from __future__ import annotations

from collections.abc import Callable, Iterator, Sequence
from contextlib import ExitStack, contextmanager
from dataclasses import dataclass
from datetime import date
import json
import os
from pathlib import Path
import re
import stat
import struct
import subprocess
from tempfile import TemporaryFile
import time

from PIL import Image

from app.batch.file_rename import _DIRECTORY_FLAGS

_METADATA_BATCH = 32
_JPEG_SUFFIXES = frozenset({".jpg", ".jpeg", ".jfif"})
_OUTPUT_LIMIT = 1024 * 1024
_DATE = re.compile(r"^([0-9]{4})[:-]([0-9]{2})[:-]([0-9]{2})(?:$|[ T])")
_IDENTIFIER = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", re.I | re.ASCII)
_IMAGE_TYPES = {
    ".jpg": {"JPEG"}, ".jpeg": {"JPEG"}, ".jfif": {"JPEG"}, ".png": {"PNG"}, ".gif": {"GIF"},
    ".bmp": {"BMP"}, ".webp": {"WEBP"}, ".avif": {"AVIF"}, ".heic": {"HEIC", "HEIF"},
    ".heif": {"HEIC", "HEIF"}, ".dng": {"DNG"}, ".tif": {"TIFF"}, ".tiff": {"TIFF"},
    ".svg": {"SVG"},
}
_VIDEO_TYPES = {
    ".mov": {"MOV"}, ".mp4": {"MP4", "MOV"}, ".m4v": {"M4V", "MP4", "MOV"},
    ".avi": {"AVI"}, ".mkv": {"MKV"}, ".webm": {"WEBM", "MKV"}, ".flv": {"FLV"},
    ".wmv": {"WMV", "ASF"}, ".ts": {"M2TS", "MPEG"}, ".mts": {"M2TS"}, ".m2ts": {"M2TS"},
    ".3gp": {"3GP", "MP4", "MOV"},
}
_ISO_MOVIES = frozenset({".mov", ".mp4", ".m4v", ".3gp"})
_ISO_IMAGES = frozenset({".heic", ".heif", ".avif"})
_DECODABLE_IMAGES = frozenset({".jpg", ".jpeg", ".jfif", ".png", ".gif", ".bmp", ".webp", ".tif", ".tiff"})
_BAD_METADATA = re.compile(r"truncat|end of file|unexpected end|past end|error reading|format error|corrupt", re.I)


def stat_identity(info: os.stat_result) -> tuple[int, int, int, int]:
    """Use the same file identity as the app's frozen media manifests."""
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns


@dataclass(frozen=True)
class AlbumSource:
    path: Path
    kind: str
    identity: tuple[int, int, int, int]
    detected_extension: str | None = None


@dataclass(frozen=True)
class AlbumMetadata:
    month: str | None = None
    content_id: str | None = None
    error: str | None = None
    detected_extension: str | None = None


@contextmanager
def album_directory(root_fd: int, path: Path) -> Iterator[int]:
    """Resolve one relative directory through no-follow, same-device handles."""
    if path.is_absolute() or ".." in path.parts:
        raise ValueError("目录超出相册根目录")
    fd = os.dup(root_fd)
    device = os.fstat(root_fd).st_dev
    try:
        for component in path.parts:
            child = os.open(component, _DIRECTORY_FLAGS, dir_fd=fd)
            os.close(fd)
            fd = child
            if os.fstat(fd).st_dev != device:
                raise ValueError("相册目录跨设备")
        yield fd
    finally:
        os.close(fd)


@contextmanager
def _bound_source(root_fd: int, source: AlbumSource) -> Iterator[int]:
    with album_directory(root_fd, source.path.parent) as parent:
        fd = os.open(source.path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or stat_identity(info) != source.identity:
                raise ValueError("来源文件已变化")
            yield fd
        finally:
            os.close(fd)


def _fd_path(fd: int) -> str:
    prefix = "/proc/self/fd" if os.path.isdir("/proc/self/fd") else "/dev/fd"
    return f"{prefix}/{fd}"


def _json_probe(command: list[str], fds: tuple[int, ...], seconds: float, checkpoint: Callable[[], None] | None) -> dict | list | None:
    """Bound probe wall time and output, retaining cancellation while it runs."""
    with TemporaryFile() as stdout, TemporaryFile() as stderr:
        try:
            proc = subprocess.Popen(command, stdout=stdout, stderr=stderr, pass_fds=fds)
        except OSError:
            return None
        deadline = time.monotonic() + seconds
        try:
            while proc.poll() is None:
                remaining = deadline - time.monotonic()
                if remaining <= 0 or max(os.fstat(stream.fileno()).st_size for stream in (stdout, stderr)) > _OUTPUT_LIMIT:
                    return None
                try:
                    proc.wait(timeout=min(0.25, remaining))
                except subprocess.TimeoutExpired:
                    if checkpoint is not None:
                        checkpoint()
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait()
        if max(os.fstat(stream.fileno()).st_size for stream in (stdout, stderr)) > _OUTPUT_LIMIT:
            return None
        stdout.seek(0)
        try:
            # ExifTool may exit with status 1 after reporting individual input errors.
            value = json.loads(stdout.read(_OUTPUT_LIMIT + 1))
        except (UnicodeError, ValueError, RecursionError):
            return None
        return value if isinstance(value, (dict, list)) else None


def credible_month(value: object) -> str | None:
    """Accept a calendar date supplied by metadata, never filesystem timestamps."""
    match = _DATE.match(value) if isinstance(value, str) else None
    if match is None:
        return None
    yyyy, mm, dd = (int(part) for part in match.groups())
    if not 1900 <= yyyy <= 2199:
        return None
    try:
        return date(yyyy, mm, dd).strftime("%Y-%m")
    except ValueError:
        return None


def movie_or_heif_complete(fd: int, size: int, *, movie: bool) -> bool:
    """Check top-level ISO media boxes stay within the file and store playable metadata."""
    offset = 0
    present = set()
    for _ in range(8192):
        if offset >= size:
            needed = {b"moov", b"mdat"} if movie else {b"ftyp", b"meta"}
            return offset == size and needed.issubset(present)
        head = os.pread(fd, 16, offset)
        if len(head) < 8:
            return False
        length, name = struct.unpack(">I4s", head[:8])
        header = 8
        if length == 1:
            if len(head) < 16:
                return False
            length = int.from_bytes(head[8:16], "big")
            header = 16
        elif length == 0:
            length = size - offset
        if length < header or offset + length > size:
            return False
        present.add(name)
        offset += length
    return False


def _video_has_stream(fd: int, checkpoint: Callable[[], None] | None) -> bool:
    result = _json_probe([
        "ffprobe", "-v", "error", "-protocol_whitelist", "file",
        "-format_whitelist", "mov,matroska,webm,avi,mpegts,asf,flv,mpeg",
        "-select_streams", "V:0", "-show_entries", "stream=codec_name,width,height",
        "-of", "json", "-i", _fd_path(fd),
    ], (fd,), 12, checkpoint)
    streams = result.get("streams") if isinstance(result, dict) else None
    return isinstance(streams, list) and any(
        isinstance(item, dict) and isinstance(item.get("codec_name"), str)
        and item["codec_name"] not in ("unknown", "none")
        and type(item.get("width")) is int and item["width"] > 0
        and type(item.get("height")) is int and item["height"] > 0 for item in streams
    )


def _image_decodes(fd: int) -> bool:
    try:
        with os.fdopen(os.dup(fd), "rb") as stream:
            stream.seek(0)
            with Image.open(stream) as verifier:
                verifier.verify()
            stream.seek(0)
            with Image.open(stream) as image:
                image.load()
                return image.width > 0 and image.height > 0
    except (OSError, ValueError, SyntaxError, RuntimeError, Image.DecompressionBombError):
        return False


def _interpret(
    source: AlbumSource, fd: int, fields: dict, checkpoint: Callable[[], None] | None,
) -> AlbumMetadata:
    suffix = source.path.suffix.casefold()
    photo = source.kind == "P"
    kind_label = "图片" if photo else "视频"
    relevant_dates = (
        ("ExifIFD:DateTimeOriginal", "IFD0:DateTimeOriginal", "XMP-exif:DateTimeOriginal", "ExifIFD:CreateDate",
         "XMP-photoshop:DateCreated")
        if photo else ("Keys:CreationDate", "UserData:DateTimeOriginal", "QuickTime:CreateDate")
    )
    month = next((value for name in relevant_dates if (value := credible_month(fields.get(name)))
                  and (name != "QuickTime:CreateDate" or value not in {"1904-01", "1970-01"})), None)
    # Bookworm's 12.57 calls the same Apple maker-note tag MediaGroupUUID.
    marker = (fields.get("Apple:ContentIdentifier") or fields.get("Apple:MediaGroupUUID")
              if photo else fields.get("Keys:ContentIdentifier"))
    identifier = marker.lower() if isinstance(marker, str) and _IDENTIFIER.fullmatch(marker) else None
    actual = fields.get("File:FileType") or fields.get("ExifTool:FileType")
    # Some NAS backups retain the HEIC name after exporting JPEG bytes.
    extension = ".jpg" if suffix in (".heic", ".heif") and actual == "JPEG" else suffix
    expected = (_IMAGE_TYPES if photo else _VIDEO_TYPES).get(extension, set())
    diagnostic = " ".join(str(value) for key, value in fields.items()
                          if key.rsplit(":", 1)[-1] in {"Error", "Warning"})
    error = None
    if not isinstance(actual, str) or actual not in expected:
        error = f"{kind_label}格式无法确认，或文件内容与后缀不一致。"
    elif _BAD_METADATA.search(diagnostic) or ("ExifTool:Error" in fields):
        error = f"{kind_label}数据不完整，已保留在备份入口。"
    elif (extension in _ISO_IMAGES | _ISO_MOVIES
          and not movie_or_heif_complete(fd, source.identity[2], movie=not photo)):
        error = f"{kind_label}文件的容器数据不完整。"
    elif extension in _DECODABLE_IMAGES and not _image_decodes(fd):
        error = "图片无法完整解码，已保留在备份入口。"
    elif not photo and not _video_has_stream(fd, checkpoint):
        error = "视频无法确认有可读的视频流，已保留在备份入口。"
    elif (marker is not None or "Apple:LivePhotoVideoIndex" in fields) and identifier is None:
        error = "实况标识无法核实，已保留在备份入口。"
    if stat_identity(os.fstat(fd)) != source.identity:
        error = "文件在扫描期间发生变化，请重新扫描。"
    return AlbumMetadata(month, identifier, error, extension if extension != suffix else None)


def inspect_album_metadata(
    root_fd: int, files: Sequence[AlbumSource], checkpoint: Callable[[], None] | None,
) -> dict[Path, AlbumMetadata]:
    """Read metadata in bounded batches without moving or transforming the files."""
    results: dict[Path, AlbumMetadata] = {}
    media = [file for file in files if file.kind in ("P", "V")]
    # JPEG trailer scans can read the entire file on NAS descriptor paths.
    # The fast metadata pass still reads Apple MakerNotes. Pillow checks full image data below.
    jpeg = [file for file in media if file.path.suffix.casefold() in _JPEG_SUFFIXES]
    other = [file for file in media if file.path.suffix.casefold() not in _JPEG_SUFFIXES]
    for partition, mode in ((jpeg, "-fast"), (other, "-Validate")):
        _inspect_album_batches(root_fd, partition, mode, checkpoint, results)
    return results


def _inspect_album_batches(
    root_fd: int, media: list[AlbumSource], mode: str, checkpoint: Callable[[], None] | None,
    results: dict[Path, AlbumMetadata],
) -> None:
    """Read compatible formats together, preserving each bound descriptor and its result."""
    for offset in range(0, len(media), _METADATA_BATCH):
        if checkpoint is not None:
            checkpoint()
        with ExitStack() as stack:
            inventory = {}
            for source in media[offset:offset + _METADATA_BATCH]:
                try:
                    fd = stack.enter_context(_bound_source(root_fd, source))
                except (OSError, ValueError):
                    results[source.path] = AlbumMetadata(error="文件在扫描期间发生变化，请重新扫描。")
                    continue
                inventory[_fd_path(fd)] = (source, fd)
            if not inventory:
                continue
            output = _json_probe([
                "exiftool", "-config", "", "-json", "-G1", "-s", "-api", "LargeFileSupport=1",
                "-api", "QuickTimeUTC=1", "-FileType", "-Error", "-Warning", mode,
                "-Apple:ContentIdentifier", "-Apple:MediaGroupUUID", "-Apple:LivePhotoVideoIndex", "-Keys:ContentIdentifier",
                "-ExifIFD:DateTimeOriginal", "-IFD0:DateTimeOriginal", "-ExifIFD:CreateDate", "-XMP-exif:DateTimeOriginal",
                "-XMP-photoshop:DateCreated", "-Keys:CreationDate", "-UserData:DateTimeOriginal",
                "-QuickTime:CreateDate", *inventory,
            ], tuple(fd for _, fd in inventory.values()), 20, checkpoint)
            fields_by_path = {
                fields["SourceFile"]: fields for fields in output
                if isinstance(fields, dict) and isinstance(fields.get("SourceFile"), str)
            } if isinstance(output, list) else {}
            for path, (source, fd) in inventory.items():
                fields = fields_by_path.get(path)
                if fields is None:
                    results[source.path] = AlbumMetadata(error="媒体元数据无法读取，请确认扫描工具和源文件可用。")
                    continue
                try:
                    results[source.path] = _interpret(source, fd, fields, checkpoint)
                except OSError:
                    results[source.path] = AlbumMetadata(error="文件读取失败，已保留在备份入口。")
