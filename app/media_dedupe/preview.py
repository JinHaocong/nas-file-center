"""Serve only the authorized scan snapshot selected by the review route."""

from __future__ import annotations

import math
import os
import re
from collections.abc import Iterator
from contextlib import contextmanager
from functools import lru_cache
from hashlib import sha256
from io import BytesIO
from pathlib import Path
from threading import BoundedSemaphore, Lock

from fastapi import HTTPException, Request
from fastapi.responses import Response
from PIL import Image, ImageOps

from app.batch.file_rename import _open_directory_nofollow
from app.config import Settings
from app.media import thumbnails
from app.path_safety import UnsafePathError

from . import fingerprints
from .video_response import VideoResponse

_MIME = {
    ".mp4": "video/mp4", ".mov": "video/quicktime", ".m4v": "video/mp4", ".3gp": "video/3gpp",
    ".webm": "video/webm", ".mkv": "video/x-matroska", ".avi": "video/x-msvideo",
    ".wmv": "video/x-ms-wmv", ".flv": "video/x-flv", ".ogv": "video/ogg",
    ".ts": "video/mp2t", ".mts": "video/mp2t", ".m2ts": "video/mp2t",
    ".mpg": "video/mpeg", ".mpeg": "video/mpeg",
}
_HEADERS = {
    "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
    "Content-Disposition": "inline", "Cross-Origin-Resource-Policy": "same-origin",
}
_STALE = "媒体文件已变化或不再可用，请重新扫描"
_Identity = tuple[int, int, int, int, int]
_CHUNK = 256 * 1024
_RANGE_WINDOW = 1024 * 1024
_VERIFY_SLOTS = BoundedSemaphore(4)
_SOURCE_LOCKS = tuple(Lock() for _ in range(128))


@contextmanager
def _single_source(path: Path):
    """Serialize cold cache misses for the same file, including simultaneous Range requests."""
    lock = _SOURCE_LOCKS[hash(path) % len(_SOURCE_LOCKS)]
    if not lock.acquire(timeout=4):
        raise thumbnails.ThumbnailBusy
    try:
        yield
    finally:
        lock.release()


@contextmanager
def _bound(path: Path, identity: _Identity) -> Iterator[int]:
    parent = _open_directory_nofollow(path.parent)
    try:
        fd = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
        try:
            if os.fstat(parent).st_dev != identity[0] or thumbnails._identity(os.fstat(fd)) != identity:
                raise HTTPException(409, _STALE)
            yield fd
        finally:
            os.close(fd)
    finally:
        os.close(parent)


@lru_cache(maxsize=256)
def _verify_source(path: Path, identity: _Identity, expected_digest: str | None) -> None:
    """Bind an unchanged payload to its current ctime. Do not change the saved scan."""
    if not _VERIFY_SLOTS.acquire(timeout=1):
        raise thumbnails.ThumbnailBusy
    try:
        _check_payload(path, identity, expected_digest)
    finally:
        _VERIFY_SLOTS.release()


def _check_payload(path: Path, identity: _Identity, expected_digest: str | None) -> None:
    with _bound(path, identity) as fd:
        if expected_digest is not None:
            digest = sha256()
            step = 4 * 1024**2
            for offset in range(0, identity[2], step):
                expected = min(step, identity[2] - offset)
                block = os.pread(fd, expected, offset)
                if len(block) != expected:
                    raise HTTPException(409, _STALE)
                digest.update(block)
            if digest.hexdigest() != expected_digest:
                raise HTTPException(409, _STALE)
        # A suffix alone cannot authorize streaming arbitrary files as video.
        suffix = path.suffix.lower()
        if suffix in _MIME:
            video, _, _ = fingerprints._probe(fd, fingerprints._input(fd, suffix), lambda: None)
            if (not video.get("codec_name") or video.get("codec_name") in {"none", "unknown"}
                    or not video.get("width") or not video.get("height")):
                raise HTTPException(415, "没有可播放的视频流")
        if thumbnails._identity(os.fstat(fd)) != identity:
            raise HTTPException(409, _STALE)


def _snapshot(path: Path, settings: Settings, file: dict) -> _Identity:
    thumbnails._guard(path, settings)
    if any(part.casefold() in {"#recycle", "@recycle", ".applelivephotovideo"} for part in path.parts):
        raise UnsafePathError("Reserved path")
    if path.suffix.lower() not in fingerprints.IMAGE_EXTENSIONS and path.suffix.lower() not in _MIME:
        raise HTTPException(415, "不支持此媒体格式")
    identity = thumbnails._source_identity(path)
    keys = ("device", "inode", "size", "mtime_ns")
    if (not isinstance(file.get("sha256"), str) or not re.fullmatch("[a-f0-9]{64}", file["sha256"])
            or ("ctime_ns" in file and type(file["ctime_ns"]) is not int)
            or any(type(file.get(k)) is not int or file[k] != identity[i] for i, k in enumerate(keys))):
        raise HTTPException(409, _STALE)
    # A NAS may update metadata without changing the media. Never ignore ctime
    # blindly: require the original SHA-256 before allowing the new revision.
    digest = None if file.get("ctime_ns") == identity[4] else file["sha256"]
    with _single_source(path):
        _verify_source(path, identity, digest)
    return identity


def _range(value: str, size: int) -> tuple[int, int] | None:
    """Bound a single browser fetch. Keep suffix requests anchored at EOF."""
    match = re.fullmatch(r"bytes=([0-9]{0,20})-([0-9]{0,20})", value.strip(), re.IGNORECASE)
    if not match:
        return None
    start, end = match.groups()
    if not start:
        length = min(int(end or 0), _RANGE_WINDOW)
        return (max(0, size - length), size - 1) if length else None
    left = int(start)
    right = min(int(end), size - 1) if end else size - 1
    return (left, min(right, left + _RANGE_WINDOW - 1)) if left <= right else None


def _chunks(path: Path, identity: _Identity, start: int, end: int) -> Iterator[bytes]:
    # Never retain a file or parent directory while the proxy drains a write.
    while start <= end:
        count = min(_CHUNK, end - start + 1)
        with _bound(path, identity) as fd:
            block = os.pread(fd, count, start)
            if len(block) != count or thumbnails._identity(os.fstat(fd)) != identity:
                raise OSError(_STALE)
        yield block
        start += count


def _stream(request: Request, path: Path, identity: _Identity, digest: str) -> Response:
    size = identity[2]
    etag = f'"{digest}"'
    headers = {**_HEADERS, "Accept-Ranges": "bytes", "ETag": etag}
    status, start, end = 200, 0, size - 1
    ranges = request.headers.getlist("range")
    if ranges and request.headers.get("if-range", etag) == etag:
        interval = _range(ranges[0], size) if len(ranges) == 1 else None
        if interval is None:
            return Response(status_code=416, headers={**headers, "Content-Range": f"bytes */{size}"})
        status, (start, end) = 206, interval
        headers["Content-Range"] = f"bytes {start}-{end}/{size}"
    headers["Content-Length"] = str(end - start + 1)
    mime = _MIME[path.suffix.lower()]
    if request.method == "HEAD":
        return Response(status_code=status, media_type=mime, headers=headers)
    return VideoResponse(_chunks(path, identity, start, end), status_code=status, media_type=mime, headers=headers)


@lru_cache(maxsize=64)
def _video_poster(path: Path, identity: _Identity) -> bytes:
    """Cache only generated JPEGs after snapshot validation, never source video bytes."""
    if not thumbnails._DECODE_SLOTS.acquire(timeout=1):
        raise thumbnails.ThumbnailBusy
    try:
        return _decode_poster(path, identity)
    finally:
        thumbnails._DECODE_SLOTS.release()


def _decode_poster(path: Path, identity: _Identity) -> bytes:
    edge = thumbnails.MAX_EDGE
    with _bound(path, identity) as fd:
        # A seekable descriptor also works for large MP4s with a trailing moov atom.
        return fingerprints._run([
            "ffmpeg", "-nostdin", *fingerprints._input(fd, path.suffix.lower()),
            "-map", "0:V:0", "-an", "-sn", "-dn", "-frames:v", "1", "-filter_threads", "1",
            "-vf", f"scale='min(iw,{edge})':'min(ih,{edge})':force_original_aspect_ratio=decrease",
            "-threads", "1", "-c:v", "mjpeg", "-q:v", "4", "-f", "image2pipe", "pipe:1",
        ], fd, lambda: None, limit=2 * 1024**2, timeout=8)


def _animation(image: Image.Image) -> tuple[bytes, str]:
    """Re-encode only composed frames and timing. Drop source metadata and trailing data."""
    maximum = min(fingerprints._MAX_ANIMATION_FRAMES,
                  fingerprints._MAX_ANIMATION_PIXELS // (image.width * image.height))
    try:
        image.seek(maximum)
    except EOFError:
        image.seek(0)
    else:
        raise ValueError("动图超过帧数限制")
    count = image.n_frames
    # Keep the retained RGBA frames under ~64 MiB even for long animations.
    scale = min(1, thumbnails.MAX_DETAIL_EDGE / max(image.size),
                math.sqrt(16_000_000 / (count * image.width * image.height)))
    size = (max(1, int(image.width * scale)), max(1, int(image.height * scale)))
    frames, delays = [], []
    kwargs = {"loop": image.info["loop"]} if "loop" in image.info else {}
    for i in range(count):
        image.seek(i)
        image.load()
        frame = image.convert("RGBA").resize(size, Image.Resampling.LANCZOS)
        frame.info.clear()
        frames.append(frame)
        delays.append(int(image.info.get("duration", 100)))
    if image.format == "GIF":
        kwargs["disposal"] = 2
    with BytesIO() as output:
        frames[0].save(output, format=image.format, save_all=True, append_images=frames[1:],
                       duration=delays, **kwargs)
        return output.getvalue(), "image/gif" if image.format == "GIF" else "image/webp"


def _extra_image(path: Path, identity: _Identity, thumbnail: bool) -> tuple[bytes, str]:
    if identity[2] > fingerprints._MAX_IMAGE_BYTES:
        raise ValueError("图片超过预览限制")
    with (
        _bound(path, identity) as fd,
        os.fdopen(fd, "rb", closefd=False) as stream,
        fingerprints._open_image(stream, path.suffix.lower()) as image,
    ):
        if image.width * image.height > fingerprints._MAX_PIXELS or max(image.size) > fingerprints._MAX_EDGE:
            raise ValueError("图片超过预览限制")
        if not thumbnail and image.format in {"GIF", "WEBP"} and image.is_animated:
            return _animation(image)
        edge = thumbnails.MAX_EDGE if thumbnail else thumbnails.MAX_DETAIL_EDGE
        image.thumbnail((edge, edge), Image.Resampling.LANCZOS)
        with (
            ImageOps.exif_transpose(image) as oriented,
            oriented.convert("RGBA") as rgba,
            Image.new("RGB", rgba.size, "white") as preview,
            BytesIO() as output,
        ):
            preview.paste(rgba, mask=rgba.getchannel("A"))
            preview.save(output, format="JPEG", quality=80 if thumbnail else 91)
            return output.getvalue(), "image/jpeg"


def _render(path: Path, identity: _Identity, settings: Settings, thumbnail: bool) -> tuple[bytes, str]:
    suffix = path.suffix.lower()
    if suffix in _MIME:
        with _single_source(path):
            return _video_poster(path, identity), "image/jpeg"
    if (suffix in thumbnails._IMAGE_SUFFIXES and identity[2] <= thumbnails.MAX_IMAGE_BYTES
            and (thumbnail or suffix not in {".gif", ".webp"})):
        try:
            if thumbnail:
                return thumbnails.load_thumbnail(str(path), False, settings)[0], "image/jpeg"
            return thumbnails.load_image_preview(path, settings, device=identity[0]).content, "image/jpeg"
        except thumbnails.ThumbnailUnavailable:
            # The scanner accepts some larger photos than the generic cover loader.
            pass
    if not thumbnails._DECODE_SLOTS.acquire(timeout=1):
        raise thumbnails.ThumbnailBusy
    try:
        return _extra_image(path, identity, thumbnail)
    finally:
        thumbnails._DECODE_SLOTS.release()


def media_response(request: Request, settings: Settings, file: dict, *, thumbnail: bool) -> Response:
    """Serve an internal file snapshot after the route authorizes its scan and group."""
    try:
        path = Path(file["path"])
        identity = _snapshot(path, settings, file)
        if not thumbnail and path.suffix.lower() in _MIME:
            return _stream(request, path, identity, file["sha256"])
        body, mime = _render(path, identity, settings, thumbnail)
        thumbnails._guard(path, settings)
        if thumbnails._source_identity(path) != identity:
            raise HTTPException(409, _STALE)
        if not body:
            raise HTTPException(415, "无法生成媒体预览")
        headers = {**_HEADERS, "Content-Length": str(len(body))}
        return Response(b"" if request.method == "HEAD" else body, media_type=mime, headers=headers)
    except (UnsafePathError, PermissionError) as exc:
        raise HTTPException(403, "无权访问此媒体位置") from exc
    except thumbnails.ThumbnailBusy as exc:
        raise HTTPException(503, "预览繁忙，请稍后重试") from exc
    except (OSError, thumbnails.ThumbnailUnavailable) as exc:
        raise HTTPException(409, _STALE) from exc
    except (ValueError, KeyError, TypeError, RuntimeError, SyntaxError, EOFError, Image.DecompressionBombError) as exc:
        raise HTTPException(415, "无法读取有效的媒体内容") from exc
