from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from hashlib import sha256
from pathlib import Path

import pytest
from PIL import Image, ImageDraw, ImageOps

from app.media_dedupe import fingerprints, matching
from app.media_dedupe.fingerprints import FINGERPRINT_VERSION, fingerprint
from app.media_dedupe.matching import compare_pair, find_groups


def _check():
    pass


def _item(path: Path, kind="image", side="incoming") -> dict:
    fp = fingerprint(path, kind, checkpoint=_check)
    assert fp["version"] == FINGERPRINT_VERSION
    assert fp["sha256"] == sha256(path.read_bytes()).hexdigest()
    assert 0 <= fp["quality"] <= 1
    return {
        "id": path.name, "path": str(path), "side": side, "kind": kind,
        "size": path.stat().st_size, "fp": json.loads(json.dumps(fp, allow_nan=False)),
    }


def _scene() -> Image.Image:
    image = Image.new("RGB", (480, 320), "#779edf")
    draw = ImageDraw.Draw(image)
    draw.ellipse((35, 45, 105, 115), fill="#ffd18c")
    draw.polygon([(0, 230), (150, 100), (350, 290), (0, 290)], fill="#475976")
    draw.polygon([(70, 290), (360, 55), (480, 230), (480, 290)], fill="#526549")
    draw.rectangle((0, 270, 480, 320), fill="#83ae88")
    for i in range(12):
        draw.ellipse((35 * i, 275, 35 * i + 15, 290), fill="#ffdb75")
    return image


def test_bytes_pixels_orientation_and_cache_roundtrip(tmp_path):
    original, copied, rotated = [tmp_path / name for name in ("original.png", "copy.png", "rotated.png")]
    photo = _scene()
    photo.save(original)
    shutil.copyfile(original, copied)
    exif = Image.Exif()
    exif[274] = 6
    photo.transpose(Image.Transpose.ROTATE_90).save(rotated, exif=exif)
    a, b, c = map(_item, (original, copied, rotated))
    assert compare_pair(a, b)["level"] == "exact"
    assert c["fp"]["has_exif"]
    assert (c["fp"]["width"], c["fp"]["height"]) == photo.size
    assert a["fp"]["pixel_sha256"] == c["fp"]["pixel_sha256"]
    assert "像素" in compare_pair(a, c)["evidence"]
    assert compare_pair(a, c)["level"] == "high"


def test_scaled_watermarked_cropped_and_unrelated_stills(tmp_path):
    photo = _scene()
    photo.save(tmp_path / "original.png")
    small = photo.resize((240, 160))
    ImageDraw.Draw(small).rectangle((194, 144, 232, 152), fill="white")
    small.save(tmp_path / "shared.jpg", quality=80)
    photo.crop((23, 16, 457, 304)).save(tmp_path / "crop.webp")
    ImageOps.invert(photo).save(tmp_path / "other.png")
    a, b, c, d = [_item(tmp_path / name) for name in ("original.png", "shared.jpg", "crop.webp", "other.png")]
    assert compare_pair(a, b)["level"] == "high"
    assert compare_pair(a, c)["level"] in {"high", "possible"}
    assert compare_pair(a, d) is None
    group, = find_groups([b, a], compare=False, checkpoint=_check)
    assert group["recommended_id"] == a["id"]


@pytest.mark.parametrize("operation", list(Image.Transpose))
def test_reoriented_stills_require_review_even_with_a_large_candidate_index(tmp_path, operation):
    photo = _scene()
    photo.save(tmp_path / "original.png")
    photo.transpose(operation).save(tmp_path / "edited.jpg", quality=88)
    original = _item(tmp_path / "original.png", side="library")
    edited = _item(tmp_path / "edited.jpg")
    unrelated = [dict(original, id=f"lib{i}", fp={"sha256": str(i)}) for i in range(80)]
    group, = find_groups([original, *unrelated, edited], compare=True, checkpoint=_check)
    assert group["level"] == "possible"
    evidence = group["members"][1]["evidence"]
    assert "旋转" in evidence or "镜像" in evidence
    assert compare_pair(edited, original)["level"] == "possible"


def test_16_bit_pixels_are_not_clipped_to_identical_white(tmp_path):
    left, right = tmp_path / "a.png", tmp_path / "b.png"
    Image.new("I;16", (32, 32), 1000).save(left)
    Image.new("I;16", (32, 32), 62000).save(right)
    a, b = _item(left), _item(right)
    assert a["fp"]["pixel_sha256"] != b["fp"]["pixel_sha256"]
    assert compare_pair(a, b) is None


def test_heic_is_decoded_without_global_registration(tmp_path):
    import pillow_heif

    source = _scene()
    source.save(tmp_path / "original.png")
    pillow_heif.from_pillow(source).save(tmp_path / "photo.heic", quality=85)
    heic = _item(tmp_path / "photo.heic")
    assert heic["fp"]["format"] in {"HEIF", "HEIC"}
    assert compare_pair(_item(tmp_path / "original.png"), heic)["level"] == "high"


def test_animation_uses_later_frames_and_timing(tmp_path):
    first = _scene()
    frames = [first, ImageOps.mirror(first), ImageOps.flip(first)]
    first.save(tmp_path / "a.gif", save_all=True, append_images=frames[1:], duration=120, loop=0)
    first.save(tmp_path / "b.webp", save_all=True, append_images=frames[1:], duration=120, loop=0)
    first.save(tmp_path / "slow.gif", save_all=True, append_images=frames[1:], duration=500, loop=0)
    other = [Image.new("RGB", first.size, color) for color in ("red", "blue")]
    first.save(tmp_path / "other.gif", save_all=True, append_images=other, duration=120, loop=0)
    first.save(tmp_path / "cover.png")
    a, b = _item(tmp_path / "a.gif"), _item(tmp_path / "b.webp")
    assert a["fp"]["animated"] and b["fp"]["frame_count"] == 3
    assert compare_pair(a, b)["level"] == "high"
    assert compare_pair(a, _item(tmp_path / "slow.gif"))["level"] == "possible"
    assert compare_pair(a, _item(tmp_path / "other.gif")) is None
    assert compare_pair(a, _item(tmp_path / "cover.png")) is None


def test_group_includes_secondary_matches_without_inheriting_unmatched_pairs(monkeypatch):
    items = [{"id": str(i), "kind": "image", "side": "incoming", "fp": {}} for i in range(4)]

    def pair(a, b):
        if a["id"] == "0" and b["id"] == "2":
            return None
        return {"level": "possible" if b["id"] == "3" else "high", "visual": 0.9,
                "audio": None, "offset": 0.0, "evidence": "测试"}

    monkeypatch.setattr(matching, "compare_pair", pair)
    group, = find_groups(items, compare=False, checkpoint=_check)
    assert [i["id"] for i in group["members"]] == ["0", "1", "2", "3"]
    edges = {(pair["left_id"], pair["right_id"]) for pair in group["pairs"]}
    assert ("0", "2") not in edges
    assert ("1", "2") in edges and ("2", "3") in edges
    assert group["level"] == "possible"


def test_library_first_strongest_match_and_no_same_side_group(tmp_path):
    _scene().save(tmp_path / "library.png")
    _scene().save(tmp_path / "library.jpg")
    library = _item(tmp_path / "library.png", side="library")
    weaker = _item(tmp_path / "library.jpg", side="library")
    incoming = dict(library, id="incoming", side="incoming")
    assert find_groups([library, weaker], compare=True, checkpoint=_check) == []
    assert find_groups([incoming, dict(incoming, id="copy")], compare=True, checkpoint=_check) == []
    # Exercise the indexed path as well as the small-batch exhaustive path.
    unrelated = [dict(library, id=f"lib{i}", fp={"sha256": str(i)}) for i in range(80)]
    result, = find_groups([incoming, weaker, *unrelated, library], compare=True, checkpoint=_check)
    assert [member["id"] for member in result["members"]] == [library["id"], "incoming"]
    assert result["level"] == "exact" and result["recommended_id"] == library["id"]


@pytest.fixture(scope="module")
def videos(tmp_path_factory):
    if not shutil.which("ffmpeg") or not shutil.which("ffprobe"):
        pytest.skip("ffmpeg and ffprobe are required to generate real video fixtures")
    folder = tmp_path_factory.mktemp("fingerprints")

    def generate(name, *args):
        path = folder / name
        subprocess.run(["ffmpeg", "-nostdin", "-v", "error", *args, "-threads", "1", str(path)],
                       check=True, timeout=20)
        return _item(path, "video")

    scene = ("-f", "lavfi", "-i", "testsrc2=size=320x180:rate=20:duration=4")
    encoder = ("-c:v", "mpeg4", "-q:v", "3", "-c:a", "aac")
    original = generate("original.mp4", *scene, "-f", "lavfi", "-i", "sine=frequency=440:duration=4", *encoder)
    alternate = generate("audio.mp4", *scene, "-f", "lavfi", "-i", "sine=frequency=1200:duration=4", *encoder)
    silent = generate("silent.mp4", *scene, "-f", "lavfi", "-i", "anullsrc=d=4", *encoder)
    shifted = generate("trim.mkv", "-ss", "0.1", "-i", original["path"], "-vf", "scale=192:108",
                       "-c:v", "ffv1", "-c:a", "pcm_s16le")
    muted = generate("muted.mkv", "-ss", "0.1", "-i", silent["path"], "-an", "-c:v", "ffv1")
    other = generate("other.mp4", "-i", original["path"], "-vf", "negate=enable=gte(t\\,0.3)", *encoder)
    return original, alternate, silent, shifted, muted, other


def test_video_offset_sound_silence_and_distinct_footage(videos):
    original, alternate, silent, shifted, muted, other = videos
    assert original["fp"]["audio"] and not original["fp"]["silent"]
    assert silent["fp"]["silent"] and not muted["fp"]["has_audio"]
    same = compare_pair(original, shifted)
    assert same["level"] == "high" and same["offset"] == pytest.approx(0.1)
    assert same["audio"] > 0.95 and same["visual"] > 0.93
    assert compare_pair(shifted, original)["offset"] == pytest.approx(-0.1)
    assert compare_pair(original, alternate)["level"] == "possible"
    assert compare_pair(original, silent)["level"] == "possible"
    assert compare_pair(original, other) is None
    quiet = compare_pair(silent, muted)
    assert quiet["audio"] is None and quiet["level"] == "high"
    assert quiet["offset"] == pytest.approx(0.1)


def test_live_requires_both_components(tmp_path, videos):
    original, alternate, _, shifted, _, other = videos
    path = tmp_path / "still.png"
    _scene().save(path)
    still = dict(_item(path), kind="live")
    item = dict(still, motion=original["fp"])
    assert compare_pair(item, item)["level"] == "exact"
    assert compare_pair(item, dict(still, motion=shifted["fp"]))["level"] == "high"
    for motion in (None, alternate["fp"], other["fp"]):
        assert compare_pair(item, dict(still, motion=motion))["level"] == "possible"


def test_sparse_windows_cover_ends():
    windows = fingerprints._windows(72_000)
    assert sum(length for _, length in windows) <= 120
    assert windows[0][0] == 0 and sum(windows[-1]) == 72_000
    assert windows[2][0] <= 36_000 <= sum(windows[2])


def test_long_video_samples_later_audio(tmp_path):
    if not shutil.which("ffmpeg") or not shutil.which("ffprobe"):
        pytest.skip("ffmpeg and ffprobe are required for this test")
    items = []
    for hz in (440, 1200):
        path = tmp_path / f"{hz}.mp4"
        subprocess.run([
            "ffmpeg", "-nostdin", "-v", "error",
            "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=20:duration=24",
            "-f", "lavfi", "-i", "sine=frequency=440:duration=6",
            "-f", "lavfi", "-i", f"sine=frequency={hz}:duration=18",
            "-filter_complex", "[1:a][2:a]concat=n=2:v=0:a=1", "-c:v", "mpeg4",
            "-c:a", "aac", "-threads", "1", str(path),
        ], check=True, timeout=20)
        items.append(_item(path, "video"))
    assert items[0]["fp"]["sample_count"] <= 120
    assert items[0]["fp"]["audio_times"][-1] > 225
    match = compare_pair(*items)
    assert match["level"] == "possible" and match["audio"] < 0.5


def test_large_features_are_not_loaded_for_implausible_candidates():
    class Metadata(dict):
        def get(self, key, default=None):
            assert key not in {"audio", "visual", "times", "audio_times"}
            return super().get(key, default)

    a = {"kind": "video", "fp": Metadata(sha256="a", duration=120, colors=[60] * 48)}
    b = {"kind": "video", "fp": Metadata(sha256="b", duration=10, colors=[60] * 48)}
    assert compare_pair(a, b) is None
    assert compare_pair(a, a)["level"] == "exact"
    b["fp"].update(duration=120, colors=[240] * 48)
    assert compare_pair(a, b) is None


def test_reject_invalid_symlink_and_changed_source(tmp_path):
    path = tmp_path / "photo.png"
    path.write_bytes(b"not an image")
    with pytest.raises((ValueError, OSError)):
        _item(path)
    _scene().save(path)
    symlink = tmp_path / "link.png"
    symlink.symlink_to(path)
    with pytest.raises((ValueError, OSError)):
        _item(symlink)
    with pytest.raises(ValueError):
        fingerprint(Path("relative.jpg"), "image", checkpoint=_check)
    with pytest.raises(ValueError):
        fingerprint(tmp_path / "playlist.m3u8", "video", checkpoint=_check)
    calls = 0

    def replace_during_read():
        nonlocal calls
        calls += 1
        if calls == 2:
            other = tmp_path / "updated.png"
            _scene().save(other)
            os.replace(other, path)

    with pytest.raises(ValueError, match="变化"):
        fingerprint(path, "image", checkpoint=replace_during_read)


def test_cancellation_and_output_bound(tmp_path):
    source = tmp_path / "source"
    source.write_bytes(b"test")
    count = 0

    def cancel():
        nonlocal count
        count += 1
        if count >= 2:
            raise InterruptedError

    with source.open("rb") as file:
        with pytest.raises(InterruptedError):
            fingerprints._run([sys.executable, "-c", "import time; time.sleep(8)"],
                              file.fileno(), cancel, limit=256, timeout=3)
        with pytest.raises(ValueError, match="输出过大"):
            fingerprints._run([sys.executable, "-c", "print('x' * 500)"],
                              file.fileno(), _check, limit=100, timeout=3)
        with pytest.raises(ValueError, match="超时"):
            fingerprints._run([sys.executable, "-c", "import time; time.sleep(8)"],
                              file.fileno(), _check, limit=100, timeout=0.05)
