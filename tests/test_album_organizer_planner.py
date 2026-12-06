import shutil
import struct
import subprocess

import pytest


def put(root, path, content=b"data"):
    file = root / path
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_bytes(content)
    return file


def use_metadata(monkeypatch, results=None):
    from app.batch import album_organizer_planner
    from app.batch.album_organizer_metadata import AlbumMetadata

    def probe(root_fd, files, checkpoint):
        return {item.path: AlbumMetadata(**(results or {}).get(item.path.name, {"month": "2026-12"}))
                for item in files}

    monkeypatch.setattr(album_organizer_planner, "inspect_album_metadata", probe)
    return album_organizer_planner.build_album_plan


def test_append_to_last_picture_bucket_and_roll_over_at_200(tmp_path, monkeypatch):
    plan_album = use_metadata(monkeypatch)
    root = tmp_path / "My Phone"
    for index in range(1, 200):
        put(root, f"2026-12/P [199 796B]/{index:03}.JPG")
    put(root, "最近项目/DCIM/A.DNG")
    put(root, "最近项目/DCIM/B.JPG")
    put(root, "另一个备份目录/留在原处.JPG")

    plan = plan_album(root)
    month, = plan["months"]
    assert plan["scanned_files"] == 2
    assert (month["photos"], month["file_count"]) == (2, 2)
    assert [(x["target"], x["kind"]) for x in month["moves"]] == [
        ("2026-12/P [200 800B]/200.DNG", "P"),
        ("2026-12/P_1 [1 4B]/001.JPG", "P"),
    ]
    rename, = month["bucket_renames"]
    assert (rename["source"], rename["target"], len(rename["entries"])) == (
        "2026-12/P [199 796B]", "2026-12/P [200 800B]", 199,
    )
    assert (root / rename["source"] / "001.JPG").exists()
    assert not (root / rename["target"]).exists()


def test_match_live_metadata_and_preserve_both_component_extensions(tmp_path, monkeypatch):
    plan_album = use_metadata(monkeypatch, {
        "Still.HEIC": {"month": "2026-12", "content_id": "pair-001"},
        "Clip.MOV": {"month": "2027-01", "content_id": "pair-001"},
        "Missing.HEIC": {"month": "2026-12", "content_id": "missing-video"},
    })
    root = tmp_path / "My Phone"
    for name in ["Still.HEIC", "Clip.MOV", "Missing.HEIC"]:
        put(root, f"最近项目/DCIM/{name}")
    put(root, "2026-12/实况照片/003.HEIC")
    put(root, "2026-12/实况照片/003.MOV")
    (root / "2026-12/实况照片/待核对").mkdir()

    result = plan_album(root)
    month, = result["months"]
    assert (month["month"], month["photos"], month["videos"], month["live_pairs"], month["review_count"]) == (
        "2026-12", 0, 0, 1, 1,
    )
    assert {x["target"] for x in month["moves"]} == {
        "2026-12/实况照片/004.HEIC", "2026-12/实况照片/004.MOV",
    }
    assert len({x["pair_id"] for x in month["moves"]}) == 1
    assert result["issues"][0]["name"] == "Missing.HEIC"
    assert result["issues"][0]["code"] == "missing_live_video"


def test_ambiguity_aborts_whole_live_group_and_excludes_pending_backup(tmp_path, monkeypatch):
    plan_album = use_metadata(monkeypatch, {
        "one.JPG": {"month": "2026-12", "content_id": "shared"},
        "two.HEIC": {"month": "2026-12", "content_id": "shared"},
        "one.MOV": {"month": "2026-12", "content_id": "shared"},
    })
    root = tmp_path / "My Phone"
    for file in ["one.JPG", "two.HEIC", "one.MOV", ".bad.mov.z1234567890abcdef1234567890abcdef"]:
        put(root, "最近项目/2026-12/" + file)

    result = plan_album(root)
    assert not any(month["moves"] for month in result["months"])
    assert {issue["code"] for issue in result["issues"]} == {"ambiguous_live_pair", "incomplete_backup"}
    assert sum(issue["code"] == "ambiguous_live_pair" for issue in result["issues"]) == 3


def test_requires_supported_date_and_does_not_traverse_symlinks(tmp_path, monkeypatch):
    plan_album = use_metadata(monkeypatch, {
        "unknown.JPG": {},
        "good.JPG": {},
    })
    root = tmp_path / "My Phone"
    put(root, "最近项目/unknown.JPG")
    put(root, "最近项目/2026-12-03/good.JPG")
    put(root, "最近项目/2026-12/readme.txt")
    (root / "最近项目/2026-11").symlink_to(tmp_path, target_is_directory=True)

    result = plan_album(root)
    assert {issue["code"] for issue in result["issues"]} == {"unknown_capture_month", "unsafe_entry"}
    assert {row["target"] for month in result["months"] for row in month["moves"]} == {
        "2026-12/P [1 4B]/001.JPG", "2026-12/Other [1 4B]/readme.txt",
    }


def test_unsafe_destination_month_does_not_block_an_unrelated_month(tmp_path, monkeypatch):
    plan_album = use_metadata(monkeypatch, {"safe.JPG": {"month": "2026-11"}})
    root = tmp_path / "My Phone"
    put(root, "最近项目/unsafe.JPG")
    put(root, "最近项目/safe.JPG")
    (root / "2026-12").symlink_to(tmp_path, target_is_directory=True)

    result = plan_album(root)
    assert {row["source"] for month in result["months"] for row in month["moves"]} == {"最近项目/safe.JPG"}
    assert [(issue["name"], issue["code"]) for issue in result["issues"]] == [("unsafe.JPG", "destination_conflict")]


def test_incomplete_iso_bmff_is_detected_before_any_metadata_tag_can_authorize_it(tmp_path):
    from app.batch.album_organizer_metadata import movie_or_heif_complete

    target = tmp_path / "clip.MOV"
    target.write_bytes(b"\x00\x00\x00\x0cftyp" + b"qt  " + b"\x00\x00\x01\x00mdat" + b"partial")
    with target.open("rb") as source:
        assert not movie_or_heif_complete(source.fileno(), target.stat().st_size, movie=True)


def test_large_jpeg_batch_uses_fast_metadata_and_still_rejects_truncated_image(tmp_path, monkeypatch):
    from PIL import Image

    from app.batch import album_organizer_metadata as metadata
    from app.batch.album_organizer_planner import build_album_plan

    folder = tmp_path / "最近项目/2026-10"
    folder.mkdir(parents=True)
    Image.new("RGB", (48, 48)).save(folder / "complete.JPG")
    (folder / "partial.JPG").write_bytes((folder / "complete.JPG").read_bytes()[:-30])

    def probe(command, fds, timeout, checkpoint):
        if "-fast" not in command or "-Validate" in command:
            return None  # The old metadata scan times out on slow, large JPEG batches.
        return [{"SourceFile": metadata._fd_path(fd), "File:FileType": "JPEG"} for fd in fds]

    monkeypatch.setattr(metadata, "_json_probe", probe)
    plan = build_album_plan(tmp_path.resolve())
    month, = plan["months"]
    assert [move["source"] for move in month["moves"]] == ["最近项目/2026-10/complete.JPG"]
    assert [(issue["name"], issue["code"]) for issue in plan["issues"]] == [("partial.JPG", "unreadable_media")]


@pytest.mark.skipif(not shutil.which("exiftool"), reason="ExifTool is provided by the production image")
def test_capture_tag_overrides_disagreeing_source_folder(tmp_path):
    from PIL import Image

    from app.batch.album_organizer_planner import build_album_plan

    source = tmp_path / "最近项目/2026-11/new.JPG"
    source.parent.mkdir(parents=True)
    exif = Image.Exif()
    exif[36867] = "2026:12:02 16:21:00"
    Image.new("RGB", (16, 16)).save(source, exif=exif)

    month, = build_album_plan(tmp_path.resolve())["months"]
    assert month["month"] == "2026-12"
    assert month["file_count"] == 1


@pytest.mark.skipif(not all(shutil.which(tool) for tool in ("exiftool", "ffprobe", "ffmpeg")),
                    reason="ExifTool and FFmpeg are provided by the production image")
def test_recognized_movie_header_does_not_move_truncated_backup(tmp_path):
    from app.batch.album_organizer_planner import build_album_plan

    folder = tmp_path / "最近项目/2026-11"
    folder.mkdir(parents=True)
    movie = folder / "valid.MOV"
    subprocess.run(
        ["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=blue:size=16x16:rate=1", "-t", "1",
         "-c:v", "mpeg4", str(movie)], check=True, timeout=15,
    )
    (folder / "truncated.MOV").write_bytes(movie.read_bytes()[:100])

    plan = build_album_plan(tmp_path.resolve())

    month, = plan["months"]
    assert [(move["source"], move["kind"]) for move in month["moves"]] == [("最近项目/2026-11/valid.MOV", "V")]
    assert [(issue["name"], issue["code"]) for issue in plan["issues"]] == [("truncated.MOV", "unreadable_media")]


@pytest.mark.skipif(not all(shutil.which(tool) for tool in ("exiftool", "ffprobe", "ffmpeg")),
                    reason="ExifTool and FFmpeg are provided by the production image")
def test_apple_pair_uses_jpg_extension_when_backup_names_jpeg_as_heic(tmp_path):
    from PIL import Image

    from app.batch.album_organizer_planner import build_album_plan

    identifier = b"b06245ac-e803-413b-9555-502948f45df3\0"
    # Apple MakerNote starts with its header and an IFD containing tag 0x0011.
    value = b"Apple iOS\0\x00\x01MM" + struct.pack(">HHHIII", 1, 0x0011, 2, len(identifier), 32, 0) + identifier
    folder = tmp_path / "最近项目/2026-11"
    folder.mkdir(parents=True)
    exif = Image.Exif()
    exif[271] = "Apple"
    exif[34665] = {36867: "2026:12:02 16:21:00", 37500: value}
    photo = folder / "one.HEIC"
    Image.new("RGB", (16, 16)).save(photo, format="JPEG", exif=exif)
    subprocess.run(
        ["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=blue:size=16x16:rate=1", "-t", "1",
         "-c:v", "mpeg4", "-movflags", "use_metadata_tags", "-metadata",
         "com.apple.quicktime.content.identifier=" + identifier[:-1].decode(), str(folder / "different.MOV")],
        check=True, timeout=15,
    )

    result = build_album_plan(tmp_path.resolve())
    assert not result["issues"]
    month, = result["months"]
    assert (month["month"], month["live_pairs"]) == ("2026-12", 1)
    assert {move["target"] for move in month["moves"]} == {
        "2026-12/实况照片/001.jpg", "2026-12/实况照片/001.MOV",
    }
