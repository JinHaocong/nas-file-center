from __future__ import annotations

import json
import os
import shutil
import subprocess
from hashlib import sha256
from io import BytesIO
from pathlib import Path

import pytest
from fastapi import FastAPI, Request
from fastapi.testclient import TestClient
from PIL import Image, ImageFilter, ImageStat

from app.config import Settings
from app.media_dedupe.preview import media_response


def _snapshot(path: Path) -> dict:
    info = path.stat()
    return {
        "path": str(path), "device": info.st_dev, "inode": info.st_ino, "size": info.st_size,
        "mtime_ns": info.st_mtime_ns, "ctime_ns": info.st_ctime_ns,
        "sha256": sha256(path.read_bytes()).hexdigest(),
    }


@pytest.fixture
def review(tmp_path):
    folder = tmp_path / "archive"
    folder.mkdir()
    settings = Settings(config_dir=folder / "config", allowed_roots_raw=str(folder),
                        quarantine_root=folder / "trash", _env_file=None)
    app = FastAPI()
    file = {}

    @app.api_route("/review", methods=["GET", "HEAD"])
    def view(request: Request, thumbnail: bool = False):
        return media_response(request, settings, file, thumbnail=thumbnail)

    with TestClient(app) as client:
        yield folder, file, client


def test_sanitized_preview_and_thumbnail(review):
    folder, file, client = review
    photo = folder / "photo.jpg"
    exif = Image.Exif()
    exif[274] = 6
    exif[270] = "private details"
    Image.new("RGB", (1200, 800), "red").save(photo, exif=exif)
    file.update(_snapshot(photo))
    response = client.get("/review")
    assert response.status_code == 200
    assert response.headers["content-type"] == "image/jpeg"
    assert response.headers["x-content-type-options"] == "nosniff"
    assert "no-store" in response.headers["cache-control"]
    assert b"private details" not in response.content
    assert Image.open(BytesIO(response.content)).size == (800, 1200)
    thumbnail = client.get("/review?thumbnail=true")
    assert Image.open(BytesIO(thumbnail.content)).size == (320, 480)


@pytest.mark.parametrize("extension", ["gif", "webp"])
def test_animation_preserves_frames_and_timing_without_original_bytes(review, extension):
    folder, file, client = review
    path = folder / f"moving.{extension}"
    frames = [Image.new("RGB", (180, 120), color) for color in ("red", "blue", "green")]
    frames[0].save(path, save_all=True, append_images=frames[1:], duration=[100, 180, 200], loop=0)
    with path.open("ab") as output:
        output.write(b"private trailing data")
    file.update(_snapshot(path))
    response = client.get("/review")
    assert response.status_code == 200
    assert response.headers["content-type"] == f"image/{extension}"
    assert b"private trailing data" not in response.content
    with Image.open(BytesIO(response.content)) as animation:
        assert animation.n_frames == 3
        animation.seek(1)
        animation.load()
        assert animation.info["duration"] == 180
        assert animation.convert("RGB").getpixel((0, 0))[2] > 220
    assert client.get("/review?thumbnail=true").headers["content-type"] == "image/jpeg"


def test_heic_detail_and_cover(review):
    import pillow_heif

    folder, file, client = review
    path = folder / "photo.heic"
    pillow_heif.from_pillow(Image.new("RGB", (640, 480), "teal")).save(path)
    file.update(_snapshot(path))
    for url, expected in (("/review", (640, 480)), ("/review?thumbnail=true", (480, 360))):
        response = client.get(url)
        assert response.status_code == 200 and response.headers["content-type"] == "image/jpeg"
        assert Image.open(BytesIO(response.content)).size == expected


def test_unauthorized_locations_symlinks_and_non_media_are_never_served(review):
    folder, file, client = review
    for blocked in (folder.parent, folder / "config", folder / "trash", folder / "@recycle", folder / ".nfc-temp"):
        blocked.mkdir(exist_ok=True)
        path = blocked / "private.png"
        Image.new("RGB", (10, 10), "red").save(path)
        file.update(_snapshot(path))
        assert client.get("/review").status_code == 403
    path = folder / "cover.png"
    Image.new("RGB", (10, 10), "red").save(path)
    link = folder / "link.png"
    link.symlink_to(path)
    file.update(_snapshot(link))
    assert client.get("/review").status_code == 403
    hidden = folder / "private.txt"
    hidden.write_text("secret content")
    file.update(_snapshot(hidden))
    assert client.get("/review").status_code == 415
    if shutil.which("ffprobe"):
        forged = folder / "fake.mp4"
        hidden.rename(forged)
        file.update(_snapshot(forged))
        response = client.get("/review", headers={"Range": "bytes=0-50"})
        assert response.status_code == 415
        assert b"secret content" not in response.content


def test_identity_is_checked_on_cache_hits_and_legacy_hash_is_required(review):
    folder, file, client = review
    path = folder / "cover.bmp"
    Image.new("RGB", (32, 20), "red").save(path)
    file.update(_snapshot(path))
    assert client.get("/review?thumbnail=true").status_code == 200
    file.pop("ctime_ns")
    assert client.get("/review").status_code == 200
    Image.new("RGB", (32, 20), "blue").save(path)
    os.utime(path, ns=(file["mtime_ns"], file["mtime_ns"]))
    assert path.stat().st_size == file["size"]
    assert client.get("/review").status_code == 409
    file.update(_snapshot(path))
    path.unlink()
    assert client.get("/review?thumbnail=true").status_code == 409


@pytest.fixture
def movie(review):
    if not shutil.which("ffmpeg") or not shutil.which("ffprobe"):
        pytest.skip("ffmpeg and ffprobe are required for video previews")
    folder, file, client = review
    path = folder / "sample.mp4"
    subprocess.run([
        "ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=10:duration=2",
        "-c:v", "mpeg4", "-threads", "1", str(path),
    ], check=True, timeout=20)
    file.update(_snapshot(path))
    return path, client


def test_video_range_headers_and_poster(movie, monkeypatch):
    path, client = movie
    raw = path.read_bytes()
    pread = os.pread
    reads = []

    def track(fd, count, offset):
        reads.append((count, offset))
        return pread(fd, count, offset)

    monkeypatch.setattr(os, "pread", track)
    head = client.head("/review")
    assert head.status_code == 200 and head.content == b""
    assert int(head.headers["content-length"]) == len(raw)
    assert head.headers["accept-ranges"] == "bytes"
    response = client.get("/review", headers={"Range": "bytes=27-33"})
    assert response.status_code == 206 and response.content == raw[27:34]
    assert response.headers["content-type"] == "video/mp4"
    assert response.headers["content-range"] == f"bytes 27-33/{len(raw)}"
    assert reads == [(7, 27)]
    assert client.get("/review", headers={"Range": "bytes=-13"}).content == raw[-13:]
    assert client.get("/review", headers={"Range": "bytes=15-"}).content == raw[15:]
    assert client.get("/review").content == raw
    poster = client.get("/review?thumbnail=true")
    assert poster.status_code == 200 and poster.headers["content-type"] == "image/jpeg"
    assert Image.open(BytesIO(poster.content)).size == (480, 270)


def test_bad_ranges_and_replaced_video(movie):
    path, client = movie
    size = path.stat().st_size
    for invalid in ("bytes=6-4", "bytes=-0", f"bytes={size}-", "bytes=1-3,10-20", "notbytes=1-2"):
        response = client.get("/review", headers={"Range": invalid})
        assert response.status_code == 416 and response.headers["content-range"] == f"bytes */{size}"
        assert response.content == b""
    new = path.with_suffix(".tmp")
    new.write_bytes(path.read_bytes())
    os.replace(new, path)
    assert client.get("/review", headers={"Range": "bytes=0-1"}).status_code == 409


def test_metadata_changes_require_a_new_digest_but_not_a_new_scan(movie, review, monkeypatch):
    path, client = movie
    _, file, _ = review
    raw = path.read_bytes()
    original = path.stat()
    # Simulate an earlier snapshot even if the filesystem timestamps are coarse.
    file["ctime_ns"] -= 1
    reads = []
    pread = os.pread

    def count(fd, size, offset):
        reads.append(size)
        return pread(fd, size, offset)

    monkeypatch.setattr(os, "pread", count)
    response = client.get("/review", headers={"Range": "bytes=0-1"})
    assert response.status_code == 206 and response.content == raw[:2]
    assert sum(reads) == len(raw) + 2
    reads.clear()
    assert client.get("/review", headers={"Range": "bytes=7-17"}).content == raw[7:18]
    assert reads == [11]
    # An in-place edit can preserve the inode, size and mtime. Do not reuse
    # the earlier validation for a different ctime.
    path.write_bytes(raw[:-1] + bytes([raw[-1] ^ 1]))
    os.utime(path, ns=(original.st_atime_ns, original.st_mtime_ns))
    assert client.get("/review", headers={"Range": "bytes=0-1"}).status_code == 409
    assert client.get("/review?thumbnail=true").status_code == 409


def test_video_poster_reuses_decode_while_checking_snapshot_on_every_request(movie, monkeypatch):
    from app.media_dedupe import fingerprints

    path, client = movie
    url = "/review?thumbnail=true"
    first = client.get(url)
    assert first.status_code == 200
    monkeypatch.setattr(fingerprints, "_run", lambda *a, **k: pytest.fail("decoded the same poster twice"))
    assert client.get(url).content == first.content
    path.unlink()
    assert client.get(url).status_code == 409


def _make_video(path, source, filters="null"):
    if not shutil.which("ffmpeg") or not shutil.which("ffprobe"):
        pytest.skip("FFmpeg and ffprobe are required for poster tests")
    subprocess.run([
        "ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi", "-i", source,
        "-vf", filters, "-c:v", "mpeg4", "-q:v", "3", "-threads", "1", str(path),
    ], check=True, timeout=15)


def _edge_strength(body):
    with Image.open(BytesIO(body)) as picture:
        assert picture.format == "JPEG" and max(picture.size) <= 480
        gray = picture.convert("L")
        edges = gray.filter(ImageFilter.FIND_EDGES)
        return ImageStat.Stat(edges.crop((4, 4, edges.width - 4, edges.height - 4))).mean[0]


@pytest.mark.parametrize("intro", [
    "drawbox=color=black:t=fill", "drawbox=color=blue:t=fill", "gblur=sigma=18",
])
def test_poster_without_scan_samples_avoids_flat_or_blurred_intros(review, intro):
    folder, file, client = review
    path = folder / "opening.mp4"
    _make_video(path, "testsrc2=size=320x180:rate=10:duration=5", intro + ":enable='lt(t,1.6)'")
    file.update(_snapshot(path))
    cover = client.get("/review?thumbnail=true")
    assert cover.status_code == 200
    assert _edge_strength(cover.content) > 4


def test_scan_sample_prefers_detail_over_a_blurred_majority(tmp_path):
    from app.media_dedupe import fingerprints, posters

    path = tmp_path / "blurred.mp4"
    _make_video(path, "testsrc2=size=320x180:rate=10:duration=6", "gblur=sigma=18:enable='lt(t,4.2)'")
    fp = fingerprints.fingerprint(path, "video", checkpoint=lambda: None)
    at = posters.scan_time(json.dumps({"fp": fp}), fp["sha256"])
    assert 4.2 <= at < 6
    for malformed in ({"visual": "corrupt"}, {"times": [-1]}, {"version": "unknown"}):
        assert posters.scan_time(json.dumps({"fp": {**fp, **malformed}}), fp["sha256"]) is None


def test_one_frame_black_clip_and_failed_seek_have_an_in_budget_fallback(review, monkeypatch):
    from app.media_dedupe import fingerprints

    folder, file, client = review
    path = folder / "short.mp4"
    _make_video(path, "color=black:size=160x90:rate=10:duration=0.1")
    file.update(_snapshot(path))
    cover = client.get("/review?thumbnail=true")
    assert cover.status_code == 200 and _edge_strength(cover.content) == 0

    path = folder / "seek.mp4"
    _make_video(path, "testsrc2=size=320x180:rate=10:duration=5")
    file.update(_snapshot(path))
    run = fingerprints._run
    attempts = []

    def reject_seek(command, *args, **kwargs):
        if command[0] == "ffmpeg":
            attempts.append((command, kwargs["timeout"]))
            if "-ss" in command:
                raise ValueError("seek unavailable")
        return run(command, *args, **kwargs)

    monkeypatch.setattr(fingerprints, "_run", reject_seek)
    fallback = client.get("/review?thumbnail=true")
    assert fallback.status_code == 200 and _edge_strength(fallback.content) > 4
    assert len(attempts) == 2 and "-ss" not in attempts[1][0]
    assert 0 < attempts[1][1] <= 8


def test_scan_poster_uses_only_matching_fingerprint_and_skips_ordinary_range_reads(tmp_path, monkeypatch):
    from sqlalchemy import event

    from app.media_dedupe import fingerprints, preview
    from app.media_dedupe.inventory import digest
    from app.media_dedupe.models import MediaDedupeFingerprint

    # The integration fixture imports the ASGI entry point, which also creates
    # its default app. Keep that one in temporary storage when run standalone.
    monkeypatch.setenv("CONFIG_DIR", str(tmp_path / "default-config"))
    from tests.test_media_dedupe_api import _prepare, _run

    client, settings, incoming, library, options = _prepare(tmp_path)
    path = incoming / "long.mp4"
    # Middle and beginning are black. Only one of the scan's five independent
    # windows contains a useful frame. A fixed seek into the middle will fail.
    _make_video(path, "testsrc2=size=320x180:rate=10:duration=24",
                "drawbox=color=black:t=fill:enable='not(between(t,16,19))'")
    shutil.copyfile(path, library / path.name)
    url = _run(client, settings, options)
    version = client.get(url + "/results").json()["items"][0]["versions"][1]
    commands = []
    run = fingerprints._run

    def monitor(command, *args, **kwargs):
        if command[0] == "ffmpeg":
            commands.append(command)
        return run(command, *args, **kwargs)

    monkeypatch.setattr(fingerprints, "_run", monitor)
    response = client.get(version["thumbnail_url"])
    assert response.status_code == 200
    assert _edge_strength(response.content) > 4
    assert len(commands) == 1
    assert 16 <= float(commands[0][commands[0].index("-ss") + 1]) < 19
    assert commands[0].index("-ss") < commands[0].index("-i")
    assert int(commands[0][commands[0].index("-frames:v") + 1]) <= 3

    service = client.app.state.service
    statements = []

    def inspect_query(conn, cursor, statement, *args):
        statements.append(statement)

    event.listen(service.engine, "before_cursor_execute", inspect_query)
    try:
        assert client.get(version["preview_url"], headers={"Range": "bytes=0-1"}).status_code == 206
        assert statements and not any("media_dedupe_fingerprints" in sql for sql in statements)
    finally:
        event.remove(service.engine, "before_cursor_execute", inspect_query)

    path_key = digest(str(path))
    with service.SessionLocal() as session:
        record = session.get(MediaDedupeFingerprint, path_key)
        payload = json.loads(record.body_json)
        payload["fp"]["sha256"] = "0" * 64
        record.body_json = json.dumps(payload)
        session.commit()
    preview._video_poster.cache_clear()
    commands.clear()
    assert client.get(version["thumbnail_url"]).status_code == 200
    assert 1 <= len(commands) <= 2
    assert not 16 <= float(commands[0][commands[0].index("-ss") + 1]) < 19
    with service.SessionLocal() as session:
        session.delete(session.get(MediaDedupeFingerprint, path_key))
        session.commit()
    preview._video_poster.cache_clear()
    assert client.get(version["thumbnail_url"]).status_code == 200
