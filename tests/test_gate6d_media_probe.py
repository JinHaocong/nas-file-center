import json
import os
from pathlib import Path

import pytest
from PIL import Image

from app.media.probe import (
    IMAGE_EXTENSIONS,
    VIDEO_EXTENSIONS,
    classify_media_kind,
    parse_ffprobe_payload,
    probe_image,
    probe_media_file,
    run_ffprobe,
)


def test_media_candidate_classification_is_explicit():
    assert classify_media_kind(Path("/data/a.JPG")) == "image"
    assert classify_media_kind(Path("/data/a.mkv")) == "video"
    assert classify_media_kind(Path("/data/a.txt")) is None
    assert ".jpg" in IMAGE_EXTENSIONS
    assert ".mp4" in VIDEO_EXTENSIONS


def test_image_probe_extracts_metadata_and_is_healthy(tmp_path: Path):
    path = tmp_path / "photo.jpg"
    image = Image.new("RGB", (32, 24), (12, 34, 56))
    exif = Image.Exif()
    exif[271] = "OpenAI Camera Co"
    exif[272] = "Model X"
    exif[274] = 6
    exif[36867] = "2026:09:21 12:34:56"
    image.save(path, format="JPEG", exif=exif)

    result = probe_media_file(path, kind="image", ffprobe_binary="ffprobe")

    assert result.integrity_status == "healthy"
    assert result.width == 32
    assert result.height == 24
    assert result.format == "JPEG"
    assert result.camera == "OpenAI Camera Co Model X"
    assert result.orientation == 6
    assert result.date_taken == "2026-09-21T12:34:56"
    assert result.corrupt_sha256 is None


def test_image_probe_calls_verify_immediately_after_first_open(monkeypatch, tmp_path: Path):
    path = tmp_path / "strict.jpg"
    path.write_bytes(b"placeholder")
    calls: list[str] = []

    class _Verifier:
        def __enter__(self):
            calls.append("enter-verifier")
            return self

        def __exit__(self, *_args):
            calls.append("exit-verifier")
            return False

        def verify(self):
            calls.append("verify")

        @property
        def size(self):
            raise AssertionError("size must not be read before verify")

        def getexif(self):
            raise AssertionError("EXIF must not be read before verify")

    class _Decoded:
        size = (11, 7)
        format = "JPEG"

        def __enter__(self):
            calls.append("enter-decoded")
            return self

        def __exit__(self, *_args):
            calls.append("exit-decoded")
            return False

        def getexif(self):
            calls.append("getexif")
            return {}

        def load(self):
            calls.append("load")

    opened = iter((_Verifier(), _Decoded()))

    def strict_open(*_args, **_kwargs):
        calls.append("open")
        return next(opened)

    monkeypatch.setattr("app.media.probe.Image.open", strict_open)

    result = probe_image(path)

    assert result.integrity_status == "healthy"
    assert result.width == 11
    assert result.height == 7
    assert calls[:4] == ["open", "enter-verifier", "verify", "exit-verifier"]
    assert calls[4:] == ["open", "enter-decoded", "getexif", "load", "exit-decoded"]


def test_truncated_supported_image_is_corrupt_and_gets_delete_authority_hash(tmp_path: Path):
    path = tmp_path / "broken.jpg"
    image = Image.new("RGB", (64, 64), (200, 100, 20))
    image.save(path, format="JPEG")
    raw = path.read_bytes()
    path.write_bytes(raw[: max(32, len(raw) // 3)])

    result = probe_media_file(path, kind="image", ffprobe_binary="ffprobe")

    assert result.integrity_status == "corrupt"
    assert result.integrity_reason_code == "IMAGE_DECODE_FAILED"
    assert result.corrupt_sha256 is not None
    assert len(result.corrupt_sha256) == 64


def test_parse_ffprobe_payload_extracts_video_metadata():
    payload = {
        "streams": [
            {
                "codec_type": "video",
                "codec_name": "h264",
                "width": 1920,
                "height": 1080,
                "avg_frame_rate": "30000/1001",
                "duration": "12.5",
                "bit_rate": "8000000",
            },
            {"codec_type": "audio", "codec_name": "aac"},
        ],
        "format": {"duration": "12.5", "bit_rate": "8500000", "format_name": "mov,mp4,m4a,3gp,3g2,mj2"},
    }

    result = parse_ffprobe_payload(payload)

    assert result.integrity_status == "healthy"
    assert result.width == 1920
    assert result.height == 1080
    assert result.codec == "h264"
    assert result.audio_codec == "aac"
    assert result.duration_seconds == pytest.approx(12.5)
    assert result.fps == pytest.approx(30000 / 1001)
    assert result.bitrate == 8000000


def test_parse_ffprobe_payload_rejects_impossible_video_dimensions():
    result = parse_ffprobe_payload(
        {
            "streams": [
                {
                    "codec_type": "video",
                    "codec_name": "h264",
                    "width": 0,
                    "height": 1080,
                    "avg_frame_rate": "25/1",
                }
            ],
            "format": {},
        }
    )
    assert result.integrity_status == "corrupt"
    assert result.integrity_reason_code == "VIDEO_IMPOSSIBLE_METADATA"


def test_ffprobe_no_video_stream_is_unknown_not_corrupt():
    result = parse_ffprobe_payload(
        {
            "streams": [{"codec_type": "audio", "codec_name": "aac"}],
            "format": {"duration": "4.0"},
        }
    )
    assert result.integrity_status == "unknown"
    assert result.integrity_reason_code == "VIDEO_STREAM_NOT_FOUND"



def test_image_runtime_error_stays_unknown_and_does_not_abort_analysis(monkeypatch, tmp_path: Path):
    path = tmp_path / "runtime.jpg"
    path.write_bytes(b"placeholder")

    class RuntimeFailImage:
        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

        def verify(self):
            raise RuntimeError("decoder runtime state failure")

    monkeypatch.setattr("app.media.probe.Image.open", lambda *_args, **_kwargs: RuntimeFailImage())

    result = probe_image(path)

    assert result.integrity_status == "unknown"
    assert result.integrity_reason_code == "IMAGE_DECODE_AMBIGUOUS"
    assert result.corrupt_sha256 is None


def test_image_runtime_oserror_stays_unknown(monkeypatch, tmp_path: Path):
    path = tmp_path / "io.jpg"
    path.write_bytes(b"placeholder")

    def fail_open(*_args, **_kwargs):
        raise OSError(5, "Input/output error")

    monkeypatch.setattr("app.media.probe.Image.open", fail_open)
    result = probe_image(path)

    assert result.integrity_status == "unknown"
    assert result.integrity_reason_code == "IMAGE_DECODE_AMBIGUOUS"
    assert result.corrupt_sha256 is None


class _FakeFfprobeProcess:
    def __init__(self, stderr: str, stderr_stream):
        self.returncode = 1
        stderr_stream.write(stderr.encode("utf-8"))
        stderr_stream.flush()

    def wait(self, timeout=None):
        return self.returncode

    def kill(self):
        return None

    def poll(self):
        return self.returncode


def test_ffprobe_ambiguous_nonzero_exit_stays_unknown(monkeypatch, tmp_path: Path):
    path = tmp_path / "ambiguous.mp4"
    path.write_bytes(b"x")

    monkeypatch.setattr(
        "app.media.probe.subprocess.Popen",
        lambda *_args, **kwargs: _FakeFfprobeProcess(
            "Unknown decoder library failure", kwargs["stderr"]
        ),
    )
    result = run_ffprobe(path)

    assert result.integrity_status == "unknown"
    assert result.integrity_reason_code == "FFPROBE_FAILED_AMBIGUOUS"


def test_ffprobe_explicit_invalid_data_is_corrupt(monkeypatch, tmp_path: Path):
    path = tmp_path / "invalid.mp4"
    path.write_bytes(b"x")

    monkeypatch.setattr(
        "app.media.probe.subprocess.Popen",
        lambda *_args, **kwargs: _FakeFfprobeProcess(
            "Invalid data found when processing input", kwargs["stderr"]
        ),
    )
    result = run_ffprobe(path)

    assert result.integrity_status == "corrupt"
    assert result.integrity_reason_code == "FFPROBE_FAILED"



def test_ffprobe_output_budget_is_enforced_while_child_runs(monkeypatch, tmp_path: Path):
    path = tmp_path / "oversized.mp4"
    path.write_bytes(b"x")

    class OversizedProcess:
        def __init__(self, stdout_stream):
            self.returncode = 1
            stdout_stream.write(b"x" * (300 * 1024))
            stdout_stream.flush()

        def poll(self):
            return self.returncode

        def wait(self, timeout=None):
            return self.returncode

        def kill(self):
            return None

    monkeypatch.setattr(
        "app.media.probe.subprocess.Popen",
        lambda *_args, **kwargs: OversizedProcess(kwargs["stdout"]),
    )
    result = run_ffprobe(path)

    assert result.integrity_status == "unknown"
    assert result.integrity_reason_code == "FFPROBE_OUTPUT_TOO_LARGE"


def test_unrecognised_container_is_unknown_not_corrupt(tmp_path):
    # An HEIC/AVIF saved with a .jpg extension: ISO BMFF "ftyp" box, not JPEG.
    heic_named_jpg = tmp_path / "IMG_0001.jpg"
    heic_named_jpg.write_bytes(b"\x00\x00\x00\x18ftypheic\x00\x00\x00\x00mif1heic" + b"\x00" * 64)
    result = probe_image(heic_named_jpg)
    assert result.integrity_status == "unknown"
    assert result.integrity_reason_code == "IMAGE_FORMAT_UNRECOGNIZED"

    mp4_named_gif = tmp_path / "clip.gif"
    mp4_named_gif.write_bytes(b"\x00\x00\x00\x20ftypisom\x00\x00\x02\x00isomiso2mp41" + b"\x01" * 64)
    assert probe_image(mp4_named_gif).integrity_status == "unknown"

    random_text = tmp_path / "notes.png"
    random_text.write_bytes(b"hello, this is just text")
    assert probe_image(random_text).integrity_status == "unknown"


def test_damaged_native_formats_are_still_corrupt(tmp_path):
    jpeg = tmp_path / "broken.jpg"
    jpeg.write_bytes(b"\xff\xd8\xff" + b"garbage" * 4)
    assert probe_image(jpeg).integrity_status == "corrupt"

    zeroed = tmp_path / "zeroed.jpg"
    zeroed.write_bytes(b"\x00" * 4096)
    assert probe_image(zeroed).integrity_status == "corrupt"

    empty = tmp_path / "empty.png"
    empty.write_bytes(b"")
    assert probe_image(empty).integrity_status == "corrupt"


def test_non_mp4_ffprobe_is_limited_to_local_files(tmp_path, monkeypatch):
    """A playlist renamed to .mkv must not let ffprobe open URLs."""
    path = tmp_path / "clip.mkv"
    path.write_bytes(b"#EXTM3U\nhttp://example.invalid/x.ts\n")
    seen = {}

    class _Proc:
        returncode = 1

        def __init__(self, command, **kwargs):
            seen["command"] = list(command)

        def poll(self):
            return 1

        def wait(self, timeout=None):
            return 1

        def kill(self):
            pass

    import app.media.probe as probe_module

    monkeypatch.setattr(probe_module.subprocess, "Popen", _Proc)
    run_ffprobe(path)
    command = seen["command"]
    assert "-protocol_whitelist" in command
    assert command[command.index("-protocol_whitelist") + 1] == "file"
    assert command[-1] == f"file:{path}"


def test_loose_signatures_do_not_make_other_files_corrupt(tmp_path):
    # Text that merely starts with the letters "BM" is not a damaged bitmap.
    bm_text = tmp_path / "BMW notes.jpg"
    bm_text.write_bytes(b"BMW service record, nothing else here" * 4)
    assert probe_image(bm_text).integrity_status == "unknown"

    # Zero bytes at the start only: something else follows, so not blank.
    padded = tmp_path / "padded.jpg"
    padded.write_bytes(b"\x00" * 128 + b"\x00\x00\x00\x18ftypheic" + b"\x01" * 64)
    assert probe_image(padded).integrity_status == "unknown"


def test_damaged_real_bitmap_is_still_corrupt(tmp_path):
    good = tmp_path / "good.bmp"
    Image.new("RGB", (40, 40), (9, 9, 9)).save(good, format="BMP")
    raw = good.read_bytes()
    broken = tmp_path / "broken.bmp"
    broken.write_bytes(raw[:20])
    assert probe_image(broken).integrity_status == "corrupt"
