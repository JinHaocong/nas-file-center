"""Local, descriptor-bound media features. Callers authorize the scan root."""

from __future__ import annotations

import json
import math
import os
import selectors
import stat
import struct
import subprocess
import time
import zlib
from base64 import b64encode
from collections.abc import Callable
from contextlib import ExitStack, nullcontext
from fractions import Fraction
from hashlib import sha256
from pathlib import Path

import numpy as np
from PIL import Image, ImageOps

from app.batch.file_rename import _open_directory_nofollow

FINGERPRINT_VERSION = "media-v1.2"
IMAGE_EXTENSIONS = frozenset({
    ".jpg", ".jpeg", ".jfif", ".png", ".gif", ".webp", ".bmp", ".tif", ".tiff",
    ".avif", ".heic", ".heif",
})
_DEMUXERS = {
    ".mp4": "mov", ".mov": "mov", ".m4v": "mov", ".3gp": "mov",
    ".webm": "matroska", ".mkv": "matroska", ".avi": "avi", ".wmv": "asf",
    ".ts": "mpegts", ".mts": "mpegts", ".m2ts": "mpegts", ".flv": "flv",
    ".mpeg": "mpeg", ".mpg": "mpeg", ".ogv": "ogg",
}
VIDEO_EXTENSIONS = frozenset(_DEMUXERS)
_MAX_PIXELS = 48_000_000
_MAX_EDGE = 65_535
_MAX_IMAGE_BYTES = 128 * 1024**2
_MAX_ANIMATION_PIXELS = 160_000_000
_MAX_ANIMATION_FRAMES = 512
PHOTO_EDGE = 32
VIDEO_EDGE = 12
TICKS_PER_SECOND = 10
AUDIO_BANDS = 24
_Check = Callable[[], None]
_ReuseMovie = Callable[[str, Callable[[], dict]], dict]


def _identity(info: os.stat_result) -> tuple[int, ...]:
    if not stat.S_ISREG(info.st_mode) or info.st_size <= 0:
        raise ValueError("需要非空普通文件")
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def _digest(fd: int, size: int, checkpoint: _Check) -> str:
    """Only a complete digest can certify identity, including container metadata."""
    result = sha256()
    os.lseek(fd, 0, os.SEEK_SET)
    while size:
        checkpoint()
        block = os.read(fd, min(size, 8 * 1024**2))
        if not block:
            raise ValueError("媒体文件读取不完整")
        result.update(block)
        size -= len(block)
    return result.hexdigest()


def fingerprint(path: Path, kind: str, *, checkpoint: _Check, reuse_movie: _ReuseMovie | None = None) -> dict:
    """Return JSON-safe features after verifying that the source stayed unchanged."""
    suffix = path.suffix.lower()
    if not path.is_absolute() or ".." in path.parts or suffix not in {
        "image": IMAGE_EXTENSIONS, "video": VIDEO_EXTENSIONS,
    }.get(kind, ()):
        raise ValueError("媒体类型或路径不受支持")
    checkpoint()
    parent = _open_directory_nofollow(path.parent)
    try:
        fd = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
        try:
            identity = _identity(os.fstat(fd))
            if identity[0] != os.fstat(parent).st_dev:
                raise ValueError("媒体文件跨设备")
            if kind == "image":
                if identity[2] > _MAX_IMAGE_BYTES:
                    raise ValueError("图片超过解码大小限制")
                data = _photo(fd, suffix, checkpoint)
                digest = _digest(fd, identity[2], checkpoint)
            else:
                digest = _digest(fd, identity[2], checkpoint)

                def decode() -> dict:
                    result = _movie(fd, suffix, checkpoint)
                    # A racing write must not publish its samples under the pre-write digest.
                    if _identity(os.fstat(fd)) != identity:
                        raise ValueError("计算指纹期间文件已变化")
                    return result

                data = reuse_movie(digest, decode) if reuse_movie else decode()
                data = {**data, "format": suffix[1:].upper()}
            current = _open_directory_nofollow(path.parent)
            try:
                if (_identity(os.fstat(fd)) != identity
                        or _identity(os.stat(path.name, dir_fd=current, follow_symlinks=False)) != identity):
                    raise ValueError("计算指纹期间文件已变化")
            finally:
                os.close(current)
            return {**data, "version": FINGERPRINT_VERSION, "sha256": digest}
        finally:
            os.close(fd)
    finally:
        os.close(parent)


def _perceptual_hash(rgb: np.ndarray) -> str:
    """Low-frequency DCT signs, used only for candidate retrieval."""
    luma = rgb @ np.array([0.299, 0.587, 0.114])
    x = (np.arange(luma.shape[0]) + 0.5) * np.pi / luma.shape[0]
    basis = np.cos(np.outer(np.arange(8), x))
    dct = (basis @ luma @ basis.T).ravel()
    return np.packbits(dct > np.median(dct[1:])).tobytes().hex()


def oriented(image: np.ndarray, transform: int) -> np.ndarray:
    """Apply the same eight orientations to an RGB thumbnail or a stack of frames."""
    base = np.flip(image, axis=-2) if transform >= 4 else image
    return np.rot90(base, k=transform % 4, axes=(-3, -2))


def _visual(frames: np.ndarray) -> dict:
    average = frames.mean(axis=0)
    # Reject clearly different scenes using 4×4 spatial means before
    # decompressing full features for an indexed candidate.
    step = average.shape[0] // 4
    colors = average.reshape(4, step, 4, step, 3).mean(axis=(1, 3))
    hashes = [_perceptual_hash(average)]
    if len(frames) == 1:
        hashes.append(_perceptual_hash(average[2:-2, 2:-2]))
    else:
        hashes.extend(_perceptual_hash(frames[i]) for i in (len(frames) // 3, len(frames) * 2 // 3))
    orientations = {}
    if len(frames) == 1 and average.shape[0] == PHOTO_EDGE:
        orientations["orientations"] = [_perceptual_hash(oriented(average, i)) for i in range(1, 8)]
    return {
        **orientations,
        "phashes": list(dict.fromkeys(hashes)),
        "colors": colors.astype(np.uint8).ravel().tolist(),
        "visual": b64encode(zlib.compress(frames.tobytes(), level=1)).decode("ascii"),
        "sample_count": len(frames),
    }


def _resolution(width: int, height: int) -> float:
    return min(1.0, math.log1p(width * height / 100_000) / math.log(481))


def _open_image(stream, suffix: str) -> Image.Image:
    if suffix in {".heic", ".heif"}:
        # Phone exports can preserve the HEIC filename while supplying JPEG data.
        if os.pread(stream.fileno(), 3, 0) == b"\xff\xd8\xff":
            return Image.open(stream, formats=["JPEG"])
        from pillow_heif import HeifImageFile

        return HeifImageFile(stream)
    formats = ["JPEG", "PNG", "WEBP", "GIF", "BMP", "TIFF"]
    if suffix == ".avif":
        formats.append("AVIF")
    return Image.open(stream, formats=formats)


def _photo(fd: int, suffix: str, checkpoint: _Check) -> dict:
    try:
        with os.fdopen(os.dup(fd), "rb") as stream, _open_image(stream, suffix) as image:
            return _photo_features(image, checkpoint)
    except (Image.DecompressionBombError, SyntaxError, KeyError, struct.error, OverflowError,
            IndexError, EOFError, ZeroDivisionError) as exc:
        raise ValueError("图片格式异常或超过解码限制") from exc


def _reduced_image(pixels: Image.Image, edge: int, method: Image.Resampling) -> Image.Image:
    source = pixels.convert("RGBA") if pixels.mode in {"1", "P"} else pixels
    small = source.resize((edge, edge), method)
    if pixels.mode.startswith("I;16"):
        # Pillow's direct 16→8 conversion clips every value above 255 to white.
        small = small.convert("I").point(lambda value: value / 257).convert("L")
    return small


def _photo_features(image: Image.Image, checkpoint: _Check) -> dict:
    if image.width * image.height > _MAX_PIXELS or max(image.size) > _MAX_EDGE:
        raise ValueError("图片像素超过解码限制")
    fmt = image.format
    has_exif = bool(image.getexif())
    loop = str(image.info.get("loop", "")).encode("ascii")
    digest = sha256(loop)
    frames, delays = [], []
    total_pixels = 0
    # Iterate sequentially, including disposal/composition of GIF frames.
    # Do not call GIF.n_frames first: it walks the entire input unbounded.
    for index in range(_MAX_ANIMATION_FRAMES + 1):
        checkpoint()
        if index:
            try:
                image.seek(index)
            except EOFError:
                break
        total_pixels += image.width * image.height
        if (index == _MAX_ANIMATION_FRAMES or total_pixels > _MAX_ANIMATION_PIXELS or max(image.size) > _MAX_EDGE
                or image.width * image.height > _MAX_PIXELS):
            raise ValueError("图片帧数或像素总量超过解码限制")
        orientation = image.getexif().get(274, 1)
        with (ImageOps.exif_transpose(image) if orientation != 1 else nullcontext(image)) as pixels:
            pixels.load()
            if not index:
                width, height = pixels.size
                gray = _reduced_image(pixels, 512, Image.Resampling.BOX).convert("L")
                raw = np.asarray(gray, dtype=np.float32)
                sharpness = sum(float(np.abs(np.diff(raw, axis=axis)).mean()) for axis in (0, 1)) / 2
            delay = int(image.info.get("duration") or 0)
            delays.append(delay)
            digest.update(struct.pack(">III", *pixels.size, delay))
            # Avoid duplicating a large decoded image just to hash its bytes.
            native = pixels.mode.startswith("I;16") or pixels.mode in {"I", "F"}
            if native:
                digest.update(pixels.mode.encode("ascii"))
            rows = 1024**2 // pixels.width
            for y in range(0, pixels.height, rows):
                if y and y % (rows * 8) == 0:
                    checkpoint()
                strip = pixels.crop((0, y, pixels.width, min(y + rows, pixels.height)))
                digest.update((strip if native else strip.convert("RGBA")).tobytes())
            small = _reduced_image(pixels, PHOTO_EDGE, Image.Resampling.LANCZOS).convert("RGBA")
            rgb = Image.new("RGB", small.size, "white")
            rgb.paste(small, mask=small.getchannel("A"))
            frames.append(np.asarray(rgb))
    count = len(frames)
    duration = sum(delays) / 1000
    selected = np.linspace(0, count - 1, min(count, 16), dtype=int)
    quality = 0.78 * _resolution(width, height) + 0.08 * has_exif + 0.14 * min(1, sharpness / 20)
    return {
        "width": width, "height": height, "format": fmt, "codec": fmt,
        "duration": duration, "fps": count / duration if duration else 0.0, "bitrate": 0,
        "has_exif": has_exif, "animated": count > 1, "frame_count": count,
        "quality": round(quality, 5), "sharpness": round(sharpness, 3),
        "pixel_sha256": digest.hexdigest(), "delays": delays if count > 1 else [],
        **_visual(np.stack([frames[i] for i in selected])),
    }


def _run(command: list[str], fd: int, checkpoint: _Check, *, limit: int, timeout: float) -> bytes:
    output, _ = _run_outputs(command, fd, checkpoint, limit=limit, timeout=timeout)
    return output


def _run_outputs(command: list[str], fd: int, checkpoint: _Check, *, limit: int, timeout: float,
                 audio: list[str] | None = None, audio_limit: int = 0) -> tuple[bytes, bytes]:
    """Drain both bounded outputs concurrently so one full pipe cannot stall the other."""
    checkpoint()
    os.lseek(fd, 0, os.SEEK_SET)
    deadline = time.monotonic() + timeout
    output, sound = bytearray(), bytearray()
    with ExitStack() as stack:
        passed = [fd]
        if audio:
            read_fd, write_fd = os.pipe()
            stack.callback(os.close, read_fd)
            writer = stack.enter_context(os.fdopen(write_fd, "wb"))
            passed.append(write_fd)
            command = [*command, *audio, f"pipe:{write_fd}"]
        proc = stack.enter_context(subprocess.Popen(
            command, pass_fds=passed, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        ))
        try:
            if audio:
                writer.close()
            with selectors.DefaultSelector() as selector:
                selector.register(proc.stdout, selectors.EVENT_READ, (output, limit))
                if audio:
                    selector.register(read_fd, selectors.EVENT_READ, (sound, audio_limit))
                next_check = time.monotonic() + 0.2
                while selector.get_map() or proc.poll() is None:
                    now = time.monotonic()
                    if now >= deadline:
                        raise ValueError("媒体解码超时")
                    if now >= next_check:
                        checkpoint()
                        next_check = now + 0.2
                    if not selector.get_map():
                        try:
                            proc.wait(timeout=0.1)
                        except subprocess.TimeoutExpired:
                            pass
                        continue
                    for key, _ in selector.select(timeout=0.1):
                        data, bound = key.data
                        chunk = os.read(key.fd, min(65536, bound + 1 - len(data)))
                        if not chunk:
                            selector.unregister(key.fd)
                        data.extend(chunk)
                        if len(data) > bound:
                            raise ValueError("媒体解码输出过大")
            if proc.returncode:
                raise ValueError("无法解析媒体流")
            return bytes(output), bytes(sound)
        finally:
            if proc.poll() is None:
                proc.kill()


def _number(value) -> float:
    try:
        number = float(Fraction(str(value)))
    except (ValueError, ZeroDivisionError, OverflowError):
        return 0.0
    return number if math.isfinite(number) and number > 0 else 0.0


def _input(fd: int, suffix: str) -> list[str]:
    # Force a self-contained demuxer. Even a playlist renamed to .mp4
    # cannot switch to a playlist reader or open a URL/reference track.
    source = "/proc/self/fd" if os.path.isdir("/proc/self/fd") else "/dev/fd"
    demuxer = _DEMUXERS[suffix]
    args = ["-v", "error", "-max_alloc", "134217728", "-threads", "1",
            "-max_pixels", str(_MAX_PIXELS), "-probesize", "4194304", "-analyzeduration", "5000000",
            "-protocol_whitelist", "file", "-f", demuxer]
    if demuxer == "mov":
        args += ["-enable_drefs", "0", "-use_absolute_path", "0"]
    return [*args, "-i", f"{source}/{fd}"]


def _probe(fd: int, source: list[str], checkpoint: _Check) -> tuple[dict, dict, dict]:
    entries = ("format=duration,bit_rate:stream=index,codec_name,codec_type,width,height,"
               "avg_frame_rate,bit_rate,duration,sample_rate,channels,nb_frames:"
               "stream_disposition=attached_pic:stream_side_data=rotation")
    result = _run([os.getenv("FFPROBE_BINARY", "ffprobe"), *source, "-show_entries", entries,
                   "-of", "json"], fd, checkpoint, limit=256 * 1024, timeout=12)
    probe = json.loads(result)
    streams = probe.get("streams", [])
    video = next((s for s in streams if s.get("codec_type") == "video"
                  and not s.get("disposition", {}).get("attached_pic")), None)
    if not video:
        raise ValueError("没有可读的视频流")
    audio = next((s for s in streams if s.get("codec_type") == "audio"), {})
    return video, audio, probe.get("format", {})


def _windows(ticks: int) -> list[tuple[int, int]]:
    """Seek to bounded windows for large inputs, retaining both ends."""
    if ticks <= 120:
        return [(0, ticks)]
    return [(round((ticks - 24) * i / 4), 24) for i in range(5)]


def _movie_samples(fd: int, source: list[str], index: int, audio_index: int | None,
                   duration: float, checkpoint: _Check):
    frames, times = [], []
    audio_bins, audio_times = [], []
    rate = 8000
    width = rate // TICKS_PER_SECOND
    pixels = VIDEO_EDGE**2 * 3
    for start, count in _windows(math.ceil(duration * TICKS_PER_SECOND)):
        command = [
            "ffmpeg", "-nostdin", "-ss", str(start / TICKS_PER_SECOND), *source,
            "-map", f"0:{index}", "-an", "-sn", "-dn", "-frames:v", str(count),
            "-vf", f"fps={TICKS_PER_SECOND},scale={VIDEO_EDGE}:{VIDEO_EDGE}:flags=area",
            "-filter_threads", "1", "-threads", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1",
        ]
        # Keep the original stream-specific output bounds. A short audio track
        # must not truncate video samples, or vice versa.
        audio_args = [
            "-map", f"0:{audio_index}", "-vn", "-sn", "-dn", "-t", str(count / TICKS_PER_SECOND),
            "-ac", "1", "-ar", str(rate), "-f", "s16le",
        ] if audio_index is not None else None
        raw, sound = _run_outputs(command, fd, checkpoint, limit=count * pixels, timeout=15,
                                  audio=audio_args, audio_limit=(count + 1) * width * 2)
        if not raw or len(raw) % pixels:
            raise ValueError("视频采样不完整")
        frames.append(np.frombuffer(raw, dtype=np.uint8).reshape(-1, VIDEO_EDGE, VIDEO_EDGE, 3))
        times.extend(range(start, start + len(raw) // pixels))
        if audio_index is not None:
            pcm = np.frombuffer(sound, dtype="<i2").astype(np.float32)
            audio_bins.append(pcm[:len(pcm) // width * width].reshape(-1, width))
            audio_times.extend(range(start, start + len(audio_bins[-1])))
    spectrum = _audio_spectrum(np.concatenate(audio_bins)) if audio_bins else None
    return np.concatenate(frames), times, spectrum, audio_times if spectrum else []


def _audio_spectrum(bins: np.ndarray) -> str | None:
    """Encode spectral shape in 100 ms bins. Silence supplies no positive evidence."""
    width = bins.shape[1]
    active = np.mean(bins**2, axis=1) >= 32**2
    if np.count_nonzero(active) < 3:
        return None
    spectrum = np.abs(np.fft.rfft(bins * np.hanning(width)))[:, 1:]
    edges = np.geomspace(1, width // 2, AUDIO_BANDS + 1)
    edges = np.maximum(np.arange(AUDIO_BANDS + 1), np.rint(edges).astype(int) - 1)
    power = np.add.reduceat(spectrum**2, edges[:-1], axis=1)
    normalized = np.sqrt(power / np.maximum(power.sum(axis=1, keepdims=True), 1.0))
    normalized[~active] = 0
    return b64encode(np.rint(normalized * 255).astype(np.uint8).tobytes()).decode("ascii")


def _movie(fd: int, suffix: str, checkpoint: _Check) -> dict:
    source = _input(fd, suffix)
    video, audio, container = _probe(fd, source, checkpoint)
    width, height = int(video.get("width", 0)), int(video.get("height", 0))
    if any(int(s.get("rotation", 0)) % 180 == 90 for s in video.get("side_data_list", [])):
        width, height = height, width
    duration = _number(video.get("duration")) or _number(container.get("duration"))
    if (width <= 0 or height <= 0 or max(width, height) > _MAX_EDGE
            or width * height > _MAX_PIXELS or not 0 < duration <= 72 * 3600):
        raise ValueError("视频尺寸或时长异常")
    frames, times, spectrum, audio_times = _movie_samples(
        fd, source, video["index"], audio.get("index"), duration, checkpoint,
    )
    bitrate = int(_number(video.get("bit_rate")) or _number(container.get("bit_rate")))
    fps = _number(video.get("avg_frame_rate"))
    quality = (0.55 * _resolution(width, height) + 0.26 * min(1.0, math.log1p(bitrate / 100_000) / 7)
               + 0.11 * min(1.0, fps / 60) + 0.08 * bool(spectrum))
    return {
        "width": width, "height": height, "format": suffix[1:].upper(), "codec": video.get("codec_name"),
        "duration": duration, "fps": fps, "bitrate": bitrate, "has_exif": False, "animated": False,
        "frame_count": int(_number(video.get("nb_frames"))), "quality": round(quality, 5),
        "has_audio": bool(audio), "audio_codec": audio.get("codec_name"), "silent": spectrum is None,
        "channels": audio.get("channels", 0), "sample_rate": int(_number(audio.get("sample_rate"))),
        "audio": spectrum, "audio_times": audio_times, "times": times, **_visual(frames),
    }
