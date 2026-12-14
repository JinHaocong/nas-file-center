"""Exercise discovery, cached re-scans, review and execution through the real API."""

import shutil
import struct
import subprocess
from pathlib import Path

import pytest
from PIL import Image
from sqlalchemy import select

from app.media_dedupe import inventory, scanner
from app.media_dedupe.inventory import Source, pair_sources
from app.models import User
from tests.test_media_dedupe_matching import _scene
from tests.test_media_organizer_batch import _run_next
from tests.test_media_package_execute_jobs import _fixture

SCANS = "/api/media-dedupe/scans"
SAMPLES = Path(__file__).resolve().parents[1] / "frontend" / "src" / "demo" / "images"


def _prepare(tmp_path: Path, **kwargs):
    client, settings, _ = _fixture(tmp_path, **kwargs)
    incoming = settings.data_mount / "下载"
    library = settings.data_mount / "归档"
    incoming.mkdir()
    library.mkdir()
    options = {
        "mode": "compare",
        "kind": "all",
        "incoming": str(incoming),
        "library": str(library),
        "name": "本地媒体比较",
    }
    return client, settings, incoming, library, options


def _run(client, settings, options):
    result = client.post(SCANS, json=options)
    assert result.status_code == 200, result.text
    scan_id = result.json()["id"]
    assert isinstance(scan_id, str)
    url = f"{SCANS}/{scan_id}"
    assert client.get(url + "/results").status_code == 409
    assert _run_next(settings, scan_id), client.get(url).text
    assert client.get(url).json()["status"] == "completed"
    return url


def _identical(incoming, library):
    photo = library / "A-原图.png"
    other = incoming / "B-副本.png"
    _scene().save(photo)
    shutil.copyfile(photo, other)
    return photo, other


def _choose(url, group, action="plan"):
    left, right = group["versions"]
    return url + "/groups/" + group["id"] + "/decision", {
        "type": action,
        "keep_id": left["id"],
        "selected_ids": [right["id"]] if action == "plan" else [],
    }


def test_folder_keeps_trailing_spaces_only_task_name_is_trimmed(tmp_path):
    client, settings, incoming, library, options = _prepare(tmp_path)
    spaced = incoming.with_name(incoming.name + " ")
    spaced.mkdir()
    _identical(spaced, library)
    assert client.post(SCANS, json={**options, "name": "   "}).status_code == 422
    url = _run(client, settings, {**options, "incoming": str(spaced), "name": "  比较  "})
    assert client.get(url).json()["name"] == "比较"
    (group,) = client.get(url + "/results").json()["items"]
    assert group["versions"][1]["folder"] == str(spaced)


@pytest.mark.parametrize("action,expected", [("pause", "paused"), ("cancel", "cancelled")])
def test_scan_control_at_pending_write_boundary(tmp_path, monkeypatch, action, expected):
    client, settings, incoming, library, options = _prepare(tmp_path)
    _identical(incoming, library)
    scan_id = client.post(SCANS, json=options).json()["id"]
    url = f"{SCANS}/{scan_id}"
    original = scanner._write_cached

    def interrupt(progress, records):
        assert client.post(url + "/" + action).is_success
        original(progress, records)

    with monkeypatch.context() as patch:
        patch.setattr(scanner, "_write_cached", interrupt)
        assert _run_next(settings, scan_id)
    assert client.get(url).json()["status"] == expected
    assert client.get(url + "/results").status_code == 409
    if action == "pause":
        assert client.post(url + "/resume").is_success
        assert _run_next(settings, scan_id)
        assert client.get(url + "/results").json()["total"] == 1


def test_scan_compare_guard_preview_recovery_and_retained_file(tmp_path):
    client, settings, incoming, library, options = _prepare(tmp_path)
    original, duplicate = _identical(incoming, library)
    Image.new("RGB", (85, 130), "black").save(incoming / "new.png")
    (incoming / "invalid.jpg").write_bytes(b"not an image")
    (incoming / "jump").symlink_to(library, target_is_directory=True)
    (incoming / "alias.png").symlink_to(original)
    (incoming / ".nfc-private").mkdir()
    shutil.copyfile(original, incoming / ".nfc-private" / "hidden.png")
    url = _run(client, settings, options)
    assert client.get(url).json()["skipped"] == 1
    data = client.get(url + "/results").json()
    assert data["counts"] == {"check": 1, "new": 1, "later": 0, "record": 0}
    (group,) = data["items"]
    assert group["level"] == "exact"
    keep, candidate = group["versions"]
    assert keep["protected"] and not candidate["protected"]
    assert "_files" not in keep
    assert client.get(candidate["thumbnail_url"]).headers["content-type"] == "image/jpeg"
    assert client.head(candidate["preview_url"]).status_code == 200
    assert client.get(candidate["preview_url"].replace(candidate["id"], "0" * 64)).status_code == 404
    assert client.get(url + "/results?search=副本").json()["total"] == 1
    assert client.get(url + "/results?search=hidden").json()["total"] == 0
    assert client.get(url + "/results?tab=new").json()["items"][0]["versions"][0]["name"] == "new.png"
    endpoint, payload = _choose(url, group)
    for bad in [
        {"selected_ids": [keep["id"]], "keep_id": candidate["id"]},
        {"selected_ids": [keep["id"], candidate["id"]]},
        {"selected_ids": [candidate["id"], candidate["id"]]},
        {"selected_ids": ["9" * 64]},
    ]:
        assert client.put(endpoint, json={**payload, **bad}).status_code == 409
    assert client.put(endpoint, json=payload).is_success
    assert client.get(url + "/selection").json()["count"] == 1
    draft = client.post(url + "/plan", json={}).json()
    assert draft["status"] == "draft"
    frozen = client.post(url + "/plan/freeze", json={"plan_id": draft["id"]}).json()
    assert frozen["status"] == "frozen"
    command = {"destination": "quarantine", "plan_id": frozen["id"]}
    for value in (False, "true", 1, None):
        assert client.post(url + "/plan/execute", json={**command, "confirm": value}).status_code == 422
    response = client.post(url + "/plan/execute", json={**command, "confirm": True})
    assert response.is_success, response.text
    job_id = response.json()["job_id"]
    assert isinstance(job_id, str)
    assert client.put(endpoint, json={"type": "reset"}).status_code == 409
    assert client.post(url + "/plan/execute", json={**command, "confirm": True}).status_code == 409
    assert _run_next(settings, job_id)
    assert client.get(url + "/plan").json()["status"] == "completed"
    assert client.get(url + "/selection").json()["count"] == 0
    (receipt,) = client.get(url + "/results?tab=record").json()["items"]
    assert receipt["decision"]["type"] == "done"
    assert original.exists() and not duplicate.exists()
    assert client.get(candidate["preview_url"]).status_code == 409
    assert client.put(endpoint, json={"type": "reset"}).status_code == 409
    assert client.get(SCANS).json()["items"][0]["id"] == url.split("/")[-1]


def test_ignored_groups_incremental_cache_and_changed_sources(tmp_path, monkeypatch):
    client, settings, incoming, library, options = _prepare(tmp_path)
    _, copy = _identical(incoming, library)
    url = _run(client, settings, options)
    group = client.get(url + "/results").json()["items"][0]
    endpoint, payload = _choose(url, group, "ignore")
    assert client.put(endpoint, json=payload).is_success
    with monkeypatch.context() as patch:
        patch.setattr(scanner, "fingerprint", lambda *args, **kwargs: pytest.fail("recomputed unchanged media"))
        repeat = _run(client, settings, options)
    assert client.get(repeat).json()["progress"]["cached"] == 2
    assert client.get(repeat + "/results").json()["counts"]["later"] == 1
    assert client.put(repeat + "/groups/" + group["id"] + "/decision", json={"type": "reset"}).is_success
    assert client.get(repeat + "/results").json()["total"] == 1
    assert client.put(endpoint, json=payload).is_success
    _scene().resize((240, 160)).save(copy)
    assert client.get(group["versions"][1]["preview_url"]).status_code == 409
    latest = _run(client, settings, options)
    assert client.get(latest).json()["progress"]["cached"] == 1
    current = client.get(latest + "/results").json()
    assert current["counts"]["later"] == 0
    assert current["items"][0]["level"] == "high"
    assert current["items"][0]["id"] != group["id"]


def test_scope_rbac_pause_resume_cancel_and_plan_invalidation(tmp_path):
    client, settings, incoming, library, options = _prepare(tmp_path)
    (incoming / "nested").mkdir()
    (incoming / "link").symlink_to(library, target_is_directory=True)
    for root in (incoming, incoming / "nested", incoming / "link", tmp_path, settings.quarantine_root):
        assert client.post(SCANS, json={**options, "library": str(root)}).status_code in {403, 409}
    _identical(incoming, incoming)
    within = {**options, "mode": "within", "library": "", "kind": "image"}
    first = client.post(SCANS, json=within).json()["id"]
    url = SCANS + "/" + first
    assert client.post(url + "/pause").json()["status"] == "paused"
    assert client.post(url + "/resume").json()["status"] == "queued"
    assert client.post(url + "/cancel").json()["status"] == "cancelled"
    url = _run(client, settings, within)
    (group,) = client.get(url + "/results?level=exact&kind=image&page_size=1").json()["items"]
    assert all(not version["protected"] for version in group["versions"])
    endpoint, payload = _choose(url, group)
    assert client.put(endpoint, json=payload).is_success
    plan_id = client.post(url + "/plan", json={}).json()["id"]
    assert client.put(endpoint, json={"type": "reset"}).is_success
    assert client.post(url + "/plan/freeze", json={"plan_id": plan_id}).status_code == 409
    with client.app.state.service.SessionLocal() as session:
        user = session.scalar(select(User).where(User.username == "admin"))
        user.role = "viewer"
        session.commit()
    assert client.get(url).status_code == 403
    assert client.get(group["versions"][0]["preview_url"]).status_code == 403
    assert client.put(endpoint, json=payload).status_code == 403
    assert client.get("/api/tasks/" + first).status_code == 403
    assert client.get("/api/tasks/" + first + "/logs").status_code == 403
    assert client.get("/api/tasks?job_type=media-dedupe-scan").json()["total"] == 0
    assert client.get("/api/work-jobs/" + first).status_code == 404
    assert client.get("/api/work-jobs").json()["total"] == 0
    assert client.post("/api/tasks/" + first + "/resume").status_code == 403
    client.cookies.clear()
    assert client.get(SCANS).status_code == 401


def test_pairing_checks_content_ids_and_excludes_ambiguous_sources(tmp_path):
    files = []
    for name in ("still.HEIC", "other.MOV", "two.jpg", "two.mov", "three.jpg", "three.mp4", "missing.jpg"):
        path = tmp_path / name
        path.write_bytes(b"file")
        files.append(Source(path, "incoming", path.stat()))
    markers = {s.path: "pair" for s in files[:2]}
    markers[files[-1].path] = "missing"
    assets, skipped = pair_sources(files, markers, "all")
    assert assets == [(files[0], files[1])]
    assert skipped == 5
    assert pair_sources(files, markers, "video")[0] == []
    assert pair_sources(files, markers, "image")[0] == assets


@pytest.mark.skipif(not shutil.which("ffmpeg") or not shutil.which("ffprobe"), reason="ffmpeg is unavailable")
def test_real_video_aligned_transcode_media_endpoint_and_cached_rescan(tmp_path):
    client, settings, incoming, library, options = _prepare(tmp_path)
    for folder, filename in ((library, "flower.mp4"), (incoming, "garden-b.mp4"), (incoming, "garden-c.mp4")):
        shutil.copyfile(SAMPLES / filename, folder / filename)
    url = _run(client, settings, options)
    (group,) = client.get(url + "/results").json()["items"]
    assert group["level"] == "high"
    a, b, c = group["versions"]
    assert a["protected"] and group["recommended_id"] == a["id"]
    assert b["offset"] == 0 and c["offset"] == pytest.approx(0.1)
    assert b["evidence"] != c["evidence"]
    assert all(entry["audio"] is None for entry in (a, b, c))
    ranged = client.get(c["preview_url"], headers={"Range": "bytes=4-10"})
    assert ranged.status_code == 206 and len(ranged.content) == 7
    assert client.get(c["thumbnail_url"]).status_code == 200
    second = _run(client, settings, options)
    assert client.get(second).json()["progress"]["cached"] == 3
    assert client.get(second + "/results").json()["items"][0]["id"] == group["id"]


@pytest.mark.skipif(not shutil.which("ffmpeg") or not shutil.which("ffprobe"), reason="requires FFmpeg")
@pytest.mark.parametrize("with_exiftool", [True, False])
def test_apple_pair_ids_keep_ordinary_photos_and_protect_orphans(tmp_path, monkeypatch, with_exiftool):
    if with_exiftool and not shutil.which("exiftool"):
        pytest.skip("ExifTool is provided by the production image")
    if not with_exiftool:
        monkeypatch.setattr(inventory.shutil, "which", lambda _: None)
    client, settings, incoming, library, options = _prepare(tmp_path)
    identifier = "b06245ac-e803-413b-9555-502948f45df3"
    photo = library / "still.jpg"
    movie = library / "other.MOV"

    def apple_photo(path, tag, value):
        content = value.encode() + b"\0"
        apple = b"Apple iOS\0\x00\x01MM" + struct.pack(">HHHIII", 1, tag, 2, len(content), 32, 0) + content
        exif = Image.Exif()
        exif[271] = "Apple"
        exif[34665] = {37500: apple}
        _scene().save(path, exif=exif)

    apple_photo(photo, 0x0011, identifier)
    apple_photo(incoming / "unpaired.jpg", 0x0011, "b06245ac-e803-413b-9555-502948f45df4")
    apple_photo(incoming / "ordinary.jpg", 0x0015, identifier)
    subprocess.run(
        [
            "ffmpeg",
            "-v",
            "error",
            "-i",
            str(SAMPLES / "flower.mp4"),
            "-c",
            "copy",
            "-movflags",
            "use_metadata_tags",
            "-metadata",
            "com.apple.quicktime.content.identifier=" + identifier,
            str(movie),
        ],
        check=True,
        timeout=15,
    )
    shutil.copyfile(photo, incoming / "export.HEIC")
    shutil.copyfile(movie, incoming / "motion.MOV")
    url = _run(client, settings, options)
    assert client.get(url).json()["skipped"] == 1
    assert client.get(url + "/results?tab=new").json()["items"][0]["label"] == "ordinary"
    (group,) = client.get(url + "/results?kind=live").json()["items"]
    assert group["level"] == "exact"
    left, right = group["versions"]
    assert left["protected"] and not right["protected"]
    assert right["motion_name"] == "motion.MOV"
    assert client.get(right["preview_url"]).headers["content-type"] == "image/jpeg"
    assert client.head(right["motion_url"]).status_code == 200
    endpoint, decision = _choose(url, group)
    assert client.put(endpoint, json=decision).is_success
    assert client.get(url + "/selection").json()["count"] == 2
    repeat = _run(client, settings, {**options, "kind": "image"})
    assert client.get(repeat).json()["progress"]["cached"] == 5
    assert client.get(repeat + "/results").json()["items"][0]["id"] == group["id"]


def test_recheck_after_authorization_preserves_selection_requires_fresh_confirmation(tmp_path, monkeypatch):
    from app.media_dedupe import plans

    client, settings, incoming, library, options = _prepare(tmp_path)
    original, other = _identical(incoming, library)
    url = _run(client, settings, options)
    group, = client.get(url + "/results").json()["items"]
    endpoint, decision = _choose(url, group)
    assert client.put(endpoint, json=decision).is_success
    draft = client.post(url + "/plan", json={}).json()
    old = {"plan_id": draft["id"]}
    assert client.post(url + "/plan/recheck", json=old).status_code == 409
    binding = None

    def native_binding(settings, groups=(), *, probe=False):
        if probe:
            assert len(groups) == 1
        return binding

    monkeypatch.setattr(plans, "_native_binding", native_binding)
    assert not client.post(url + "/plan/freeze", json=old).json()["zspace_available"]
    before = client.get(url + "/selection").json()
    binding = "renewed"
    updated = client.post(url + "/plan/recheck", json=old).json()
    assert updated["status"] == "frozen" and updated["id"] != draft["id"]
    assert updated["zspace_available"] and not updated["job_id"] and not updated["destination"]
    assert client.get(url + "/selection").json() == before
    stale = {**old, "destination": "quarantine", "confirm": True}
    assert client.post(url + "/plan/execute", json=stale).status_code == 409
    assert client.post(url + "/plan/recheck", json=old).status_code == 409
    assert original.read_bytes() == other.read_bytes()
    other.write_bytes(b"edited")
    assert client.post(url + "/plan/recheck", json={"plan_id": updated["id"]}).status_code == 409
    assert client.get(url + "/plan").json()["id"] == updated["id"]
