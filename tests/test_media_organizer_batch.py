"""User-level media organizer acceptance using the actual Worker and filesystem."""
import errno
from io import BytesIO
import json
import os
from itertools import accumulate
from pathlib import Path

import pytest
from PIL import Image
from sqlalchemy import event

from app.db import create_engine_and_session
from app.models import WorkJob
from app.tasks.recovery import acquire_worker_ownership, claim_next_job, recover_interrupted_jobs
from app.worker import process_work_job
from tests.test_media_package_execute_jobs import _fixture


def _run_next(settings, expected_id, *, trace_sql=None):
    engine, sessions = create_engine_and_session(settings.database_path)
    if trace_sql is not None:
        event.listen(engine, "connect", lambda conn, _: conn.set_trace_callback(trace_sql))
    worker = "organizer-test-worker"
    try:
        assert acquire_worker_ownership(engine, sessions, worker)
        job_id = claim_next_job(engine, sessions, worker)
        assert str(job_id) == expected_id
        return process_work_job(settings, job_id, sessions, engine, worker)
    finally:
        engine.dispose()


def _preview(client, settings, selection):
    response = client.post("/api/media-organizer/previews", json={
        "selection": str(selection), "batch_flow": True,
    })
    assert response.status_code == 200, response.text
    job_id = response.json()["job_id"]
    assert isinstance(job_id, str)
    assert _run_next(settings, job_id)
    response = client.get(f"/api/media-organizer/previews/{job_id}")
    assert response.status_code == 200, response.text
    return response.json()


def test_already_organized_contents_are_bound_to_the_selected_unit_and_read_current_entries(tmp_path):
    client, settings, _ = _fixture(tmp_path)
    root = settings.data_mount / "作品集"
    unit = root / "已整理作品"
    unit.mkdir(parents=True)
    (unit / "001.jpg").write_bytes(b"one")
    (unit / "002.jpg").write_bytes(b"two")
    sibling = root / "另一份作品"
    sibling.mkdir()
    (sibling / "原图.jpg").write_bytes(b"private to the sibling")
    preview = _preview(client, settings, root)
    row, = [row for row in preview["units"] if row["unit"] == str(unit)]
    assert row["status"] == "already_organized"

    (unit / "003.jpg").write_bytes(b"added after scanning")
    (unit / "越界链接").symlink_to(sibling, target_is_directory=True)
    endpoint = f"/api/media-organizer/previews/{preview['job_id']}/entries"
    binding = {"unit": str(unit), "cursor": row["contents_cursor"]}
    page = client.get(endpoint, params={**binding, "directory": str(unit), "page": 2, "page_size": 2})
    assert page.status_code == 200, page.text
    assert page.json()["total"] == 3
    assert page.json()["items"] == [{"name": "003.jpg", "path": str(unit / "003.jpg"), "type": "file", "kind": "image"}]
    for directory in (sibling, unit / "越界链接"):
        denied = client.get(endpoint, params={**binding, "directory": str(directory)})
        assert denied.status_code == 409
    assert client.get(endpoint, params={**binding, "unit": str(sibling), "directory": str(sibling)}).status_code == 404


def test_ready_unit_directory_flows_count_all_reviewed_rows_and_validate_the_unit(tmp_path, monkeypatch):
    client, settings, package_root = _fixture(tmp_path)
    unit = package_root / "2611/261123/素材/海岸线随拍"
    for folder, count, suffix in (("相机原图", 236, "jpg"), ("补拍", 24, "jpg"), ("视频", 4, "mp4")):
        source = unit / folder
        source.mkdir(parents=True)
        for index in range(count):
            (source / f"{index:03}.{suffix}").write_bytes(b"x")
    preview = _preview(client, settings, unit)
    row, = preview["units"]
    assert row["bucket_rule"] == {"mode": "type_and_capacity", "limits": {"P": 200, "V": 50}}
    assert row["total_proposals"] == 264 and len(row["sample_moves"]) == 10
    endpoint = f"/api/media-organizer/previews/{preview['job_id']}/directory-flows"
    params = {"unit": str(unit), "cursor": row["mapping_cursor"]}
    response = client.get(endpoint, params=params)
    assert response.status_code == 200, response.text
    result = response.json()
    assert result["unit"] == str(unit)
    assert not result["too_many_relations"]
    assert {
        (Path(edge["source"]).name, Path(edge["target"]).name): edge["counts"]
        for edge in result["relations"]
    } == {
        ("相机原图", "P [200 200B]"): {"P": 200}, ("相机原图", "P_1 [60 60B]"): {"P": 36},
        ("补拍", "P_1 [60 60B]"): {"P": 24}, ("视频", "V [4 4B]"): {"V": 4},
    }
    assert client.get(endpoint, params={**params, "unit": str(unit.parent)}).status_code == 404
    assert client.get(endpoint, params={**params, "cursor": "1"}).status_code == 404
    # If a preview has more distinct relationships than the graph supports, never
    # publish a partially counted graph. The original paged file mapping still works.
    with monkeypatch.context() as patch:
        patch.setattr("app.batch.media_organizer_jobs.MAX_DIRECTORY_FLOW_RELATIONS", 2)
        assert client.get(endpoint, params=params).json() == {
            "unit": str(unit), "too_many_relations": True, "relations": [],
        }
        mapping = client.get(f"/api/media-organizer/previews/{preview['job_id']}/mappings/{row['mapping_id']}")
        assert mapping.status_code == 200 and mapping.json()["total_moves"] == 264
    archive = settings.reports_dir / "organizer-v1-previews" / preview["job_id"] / f'{row["mapping_id"]}.jsonl'
    rows = archive.read_bytes().splitlines(keepends=True)
    archive.write_bytes(b"".join(rows[:-1]))
    assert client.get(endpoint, params=params).status_code == 409
    archive.unlink()
    assert client.get(endpoint, params=params).status_code == 404


def test_directory_flows_keep_in_place_renames_at_the_unit_root(tmp_path):
    client, settings, _ = _fixture(tmp_path)
    unit = settings.data_mount / "海岸线照片"
    unit.mkdir()
    for filename in ("IMG_001.JPG", "IMG_002.JPG"):
        (unit / filename).write_bytes(b"image")
    preview = _preview(client, settings, unit)
    row, = preview["units"]
    response = client.get(f"/api/media-organizer/previews/{preview['job_id']}/directory-flows",
                          params={"unit": str(unit), "cursor": row["mapping_cursor"]})
    assert response.status_code == 200, response.text
    assert response.json()["relations"] == [{"source": str(unit), "target": str(unit), "counts": {"P": 2}}]


def test_author_single_video_child_flattens_with_unnumbered_root_in_one_pass(tmp_path):
    client, settings, _ = _fixture(tmp_path)
    month = settings.data_mount / "Else/2604"
    author = month / "260429/作者"
    child = author / "JK"
    child.mkdir(parents=True)
    (author / "y.mp4").write_bytes(b"first")
    (author / "z.mp4").write_bytes(b"second")
    (child / "clip.mp4").write_bytes(b"third")

    preview = _preview(client, settings, month)
    ready, = [row for row in preview["units"] if row["status"] == "ready"]
    assert ready["unit"] == str(author)
    assert ready["operation"] == "flatten_pure_media"
    assert preview["summary"]["blocked_count"] == 0
    batch = _batch(client, preview)
    assert _run_next(settings, batch)
    result = client.get(f"/api/media-organizer/batches/{batch}").json()
    assert result["summary"]["success_count"] == 1
    assert {path.name: path.read_bytes() for path in author.iterdir()} == {
        "001.mp4": b"first", "002.mp4": b"second", "003.mp4": b"third",
    }
    fresh = _preview(client, settings, month)
    assert fresh["summary"]["ready_count"] == fresh["summary"]["blocked_count"] == 0, fresh


def test_gapped_numbered_media_leaves_are_renamed_independently(tmp_path):
    client, settings, _ = _fixture(tmp_path)
    root = settings.data_mount / "Download/下载目录"
    sources = {
        "6/原视频.mp4": b"video",
        "15/另一个视频.mp4": b"film",
        "15/封面.jpg": b"cover",
        "命名作品/001.mp4": b"existing",
    }
    for relative, payload in sources.items():
        path = root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(payload)

    preview = _preview(client, settings, root)
    assert preview["summary"]["blocked_count"] == 0, preview
    assert {row["unit"] for row in preview["units"] if row["status"] == "ready"} == {
        str(root / "6"), str(root / "15"),
    }
    batch = _batch(client, preview)
    assert _run_next(settings, batch)
    result = client.get(f"/api/media-organizer/batches/{batch}").json()
    assert result["summary"]["success_count"] == 2
    assert {p.relative_to(root).as_posix(): p.read_bytes() for p in root.rglob("*") if p.is_file()} == {
        "6/001.mp4": b"video",
        "15/P [1 5B]/001.jpg": b"cover",
        "15/V [1 4B]/001.mp4": b"film",
        "命名作品/001.mp4": b"existing",
    }
    fresh = _preview(client, settings, root)
    assert fresh["summary"]["ready_count"] == fresh["summary"]["blocked_count"] == 0, fresh


@pytest.mark.parametrize("scope", ["semantic", "luolcy_root", "luolcy_nested"])
def test_old_video_bucket_is_split_at_its_owning_root(tmp_path, scope):
    client, settings, luolcy = _fixture(tmp_path)
    root = settings.data_mount / "Else" if scope == "semantic" else luolcy
    unit = root / "2609/260916/作者"
    old_bucket = (unit / "V" if scope == "luolcy_nested" else unit) / "V [51 51B]"
    old_bucket.mkdir(parents=True)
    for number in range(1, 52):
        (old_bucket / f"{number:03d}.mp4").write_bytes(bytes([number]))

    preview = _preview(client, settings, unit)
    row, = [item for item in preview["units"] if item["status"] == "ready"]
    assert row["unit"] == str(unit)
    assert [group["name"] for group in row["groups"]] == ["V [50 50B]", "V_1 [1 1B]"]

    batch = _batch(client, preview)
    assert _run_next(settings, batch)
    result = client.get(f"/api/media-organizer/batches/{batch}").json()
    assert result["summary"]["success_count"] == 1
    first_group = unit / "V [50 50B]"
    assert [path.read_bytes() for path in sorted(first_group.iterdir())] == [bytes([n]) for n in range(1, 51)]
    assert (unit / "V_1 [1 1B]/001.mp4").read_bytes() == bytes([51])
    assert {path.name for path in unit.iterdir()} == {"V [50 50B]", "V_1 [1 1B]"}
    fresh = _preview(client, settings, unit)
    assert fresh["summary"]["ready_count"] == fresh["summary"]["blocked_count"] == 0


@pytest.mark.parametrize("mode", ["semantic", "luolcy", "luolcy_author"])
def test_second_organize_cleans_a_bucket_that_was_empty_before_preview(tmp_path, mode):
    client, settings, luolcy = _fixture(tmp_path)
    root = settings.data_mount / "Else" if mode == "semantic" else luolcy
    author = root / "2609/260918/作者"
    work = author if mode == "luolcy_author" else author / "NO.001"
    work.mkdir(parents=True)
    (work / "photo.jpg").write_bytes(b"jpeg")
    (work / "clip.mp4").write_bytes(b"clip")

    first = _batch(client, _preview(client, settings, work))
    assert _run_next(settings, first)
    (work / "V [1 4B]/001.mp4").unlink()
    old_bucket = work / "V [1 4B]"
    ordinary_empty = work / "V"
    ordinary_empty.mkdir()

    assert _preview(client, settings, old_bucket)["summary"]["ready_count"] == 0
    preview = _preview(client, settings, work)
    cleanup, = [row for row in preview["units"] if row["unit"] == str(old_bucket)]
    assert cleanup["status"] == "ready" and cleanup["operation"] == "cleanup_empty_media_bucket"
    assert cleanup["wrapper_cleanup_paths"] == [str(old_bucket)]
    assert cleanup["needed_moves"] == 0 and "_empty_bucket_identity" not in cleanup
    assert old_bucket.is_dir() and list(old_bucket.iterdir()) == [], "preview is read-only"

    second = _batch(client, preview)
    assert _run_next(settings, second)
    report = client.get(f"/api/media-organizer/batches/{second}").json()
    assert report["summary"]["success_count"] == 2
    assert (work / "001.jpg").read_bytes() == b"jpeg"
    assert not old_bucket.exists() and not (work / "P [1 4B]").exists()
    assert ordinary_empty.is_dir()
    assert _preview(client, settings, work)["summary"]["ready_count"] == 0


@pytest.mark.parametrize("change", ["unchanged", "hidden_file", "replacement", "symlink"])
def test_empty_bucket_cleanup_only_rechecks_contents_and_identity(tmp_path, change):
    client, settings, _ = _fixture(tmp_path)
    work = settings.data_mount / "Else/2609/260918/作者/NO.002"
    bucket = work / ("Other [1 8B]" if change == "unchanged" else "V_1 [5 7.2MiB]")
    bucket.mkdir(parents=True)
    (work / "001.jpg").write_bytes(b"jpeg")
    backup = work / "P [2 备份]"
    backup.mkdir()
    preview = _preview(client, settings, work)
    assert preview["summary"]["ready_count"] == 1
    assert preview["summary"]["needed_moves"] == 0
    batch = _batch(client, preview)
    original = tmp_path / "原空桶"
    if change == "hidden_file":
        (bucket / ".DS_Store").write_bytes(b"metadata")
    elif change in ("replacement", "symlink"):
        bucket.rename(original)
        if change == "replacement":
            bucket.mkdir()
        else:
            bucket.symlink_to(original, target_is_directory=True)
    assert _run_next(settings, batch)
    result = client.get(f"/api/media-organizer/batches/{batch}").json()
    assert result["summary"]["success_count"] == int(change == "unchanged")
    assert bucket.exists() is (change != "unchanged")
    assert backup.is_dir()
    assert (work / "001.jpg").read_bytes() == b"jpeg"
    if change == "hidden_file":
        assert (bucket / ".DS_Store").read_bytes() == b"metadata"
    if change == "symlink":
        assert bucket.is_symlink() and original.is_dir()


def test_empty_bucket_remains_when_its_owning_move_fails_preflight(tmp_path):
    client, settings, _ = _fixture(tmp_path)
    work = settings.data_mount / "Else/2609/260918/作者/NO.003"
    picture = work / "P [1 4B]"
    picture.mkdir(parents=True)
    (picture / "001.jpg").write_bytes(b"jpeg")
    bucket = work / "V [1 4B]"
    bucket.mkdir()
    preview = _preview(client, settings, work)
    assert preview["summary"]["ready_count"] == 2
    (picture / "002.jpg").write_bytes(b"new")
    batch = _batch(client, preview)

    assert _run_next(settings, batch)
    report = client.get(f"/api/media-organizer/batches/{batch}").json()
    assert [(item["unit"], item["status"]) for item in report["items"]] == [
        (str(work), "conflict"), (str(bucket), "skipped"),
    ]
    assert bucket.is_dir() and (picture / "002.jpg").read_bytes() == b"new"


def test_resume_after_removing_a_luolcy_author_empty_bucket(tmp_path, monkeypatch):
    from app.batch import media_organizer_jobs as jobs

    client, settings, luolcy = _fixture(tmp_path)
    author = luolcy / "2609/260918/作者"
    author.mkdir(parents=True)
    (author / "photo.jpg").write_bytes(b"jpeg")
    (author / "clip.mp4").write_bytes(b"clip")
    assert _run_next(settings, _batch(client, _preview(client, settings, author)))
    bucket = author / "V [1 4B]"
    (bucket / "001.mp4").unlink()
    (author / "V").mkdir()
    preview = _preview(client, settings, author)
    assert preview["summary"]["ready_count"] == 2
    batch = _batch(client, preview)
    remove = jobs.remove_reviewed_empty_bucket

    def remove_then_interrupt(path, *args):
        assert path == bucket and remove(path, *args).state == "completed"
        raise SystemExit("worker stopped after rmdir")

    with monkeypatch.context() as patch:
        patch.setattr(jobs, "remove_reviewed_empty_bucket", remove_then_interrupt)
        with pytest.raises(SystemExit):
            _run_next(settings, batch)
    db, sessions = create_engine_and_session(settings.database_path)
    try:
        assert recover_interrupted_jobs(db, sessions, worker_id="organizer-test-worker")["recovered_requeued"] == 1
    finally:
        db.dispose()

    assert _run_next(settings, batch)
    report = client.get(f"/api/media-organizer/batches/{batch}").json()
    assert report["summary"]["success_count"] == 2
    assert (author / "001.jpg").read_bytes() == b"jpeg" and not bucket.exists()


def test_luolcy_already_organized_author_can_clean_an_empty_bucket_only(tmp_path):
    client, settings, luolcy = _fixture(tmp_path)
    author = luolcy / "2609/260918/作者"
    picture = author / "P [1 4B]"
    picture.mkdir(parents=True)
    (picture / "001.jpg").write_bytes(b"jpeg")
    bucket = author / "V [1 4B]"
    bucket.mkdir()
    preview = _preview(client, settings, author)
    assert preview["summary"]["ready_count"] == 1 and preview["summary"]["needed_moves"] == 0
    batch = _batch(client, preview)
    assert _run_next(settings, batch)
    assert (picture / "001.jpg").read_bytes() == b"jpeg" and not bucket.exists()


@pytest.mark.parametrize(("count", "old_groups"), [(51, []), (201, [200, 1])])
def test_frozen_preupgrade_batch_keeps_its_approved_video_layout(tmp_path, monkeypatch, count, old_groups):
    from app.batch import media_organizer_planner as planner
    from app.batch import media_package_execution as executor

    client, settings, _ = _fixture(tmp_path)
    unit = settings.data_mount / "Else/2609/260916/NO.001"
    unit.mkdir(parents=True)
    for number in range(1, count + 1):
        (unit / f"clip-{number:03d}.mp4").write_bytes(bytes([number]))
    plan = planner.preview_organizing_unit

    def before_upgrade(*args, **kwargs):
        return plan(*args, **kwargs, video_bucket_limit=200)

    with monkeypatch.context() as patch:
        patch.setattr(planner, "preview_organizing_unit", before_upgrade)
        preview = _preview(client, settings, unit)
    row, = preview["units"]
    if old_groups:
        assert row["bucket_rule"]["limits"]["V"] == 200
    assert [group["count"] for group in row["groups"]] == old_groups
    batch = _batch(client, preview)
    with client.app.state.service.SessionLocal() as session:
        frozen_job = session.get(WorkJob, batch).id
    approved = before_upgrade(
        unit, mode="semantic", allowed_roots=settings.allowed_roots,
        quarantine_root=settings.quarantine_root, media_package_root=settings.media_package_root,
        include_items=True, include_mapping=True,
    )
    manifest = executor._freeze_layout(
        unit, approved, media_package_root=settings.media_package_root, job_id=frozen_job, video_bucket_limit=200,
        organizer_scope={"organizer_mode": "semantic", "quarantine_root": str(settings.quarantine_root)},
    )
    manifest.pop("video_bucket_limit")
    evidence = settings.reports_dir / "organizer-v1-executions" / batch / "0.json"
    executor.save_frozen_manifest(evidence, manifest)

    assert _run_next(settings, batch)
    result = client.get(f"/api/media-organizer/batches/{batch}").json()
    assert result["summary"]["success_count"] == 1
    assert sorted(path.read_bytes() for path in unit.rglob("*.mp4")) == [bytes([n]) for n in range(1, count + 1)]
    fresh = _preview(client, settings, unit)
    assert fresh["summary"]["ready_count"] == 1
    assert [group["count"] for group in fresh["units"][0]["groups"]] == [50] * (count // 50) + [1]


def test_new_preview_survives_removal_of_highest_unconfirmed_task(tmp_path):
    client, settings, _ = _fixture(tmp_path)
    selection = settings.data_mount / "NO.001"
    selection.mkdir()
    (selection / "cover.jpg").write_bytes(b"cover")
    first = _preview(client, settings, selection)
    old_id = first["job_id"]
    artifact = settings.reports_dir / "organizer-v1-previews" / old_id / "summary.json"
    evidence = artifact.read_bytes()
    assert client.delete(f"/api/tasks/{old_id}").status_code == 200
    assert client.get(f"/api/tasks/{old_id}").status_code == 404

    second = _preview(client, settings, selection)
    assert second["job_id"] != old_id
    assert second["summary"] == first["summary"]
    assert artifact.read_bytes() == evidence


@pytest.mark.parametrize("subfolder", ["", "retained"])
def test_preview_rejects_direct_selection_inside_a_reserved_workspace(tmp_path, subfolder):
    client, settings, _ = _fixture(tmp_path)
    stage = settings.data_mount / "NO.001" / ".nfc-media-organizer-stage-35"
    selected = stage / subfolder
    selected.mkdir(parents=True)
    (selected / "frozen-item.jpg").write_bytes(b"unchanged")

    response = client.post("/api/media-organizer/previews", json={"selection": str(selected)})

    assert response.status_code == 409, response.text
    assert (selected / "frozen-item.jpg").read_bytes() == b"unchanged"


def test_old_frozen_history_does_not_block_new_recursive_batch(tmp_path):
    client, settings, _ = _fixture(tmp_path)
    selection = settings.data_mount / "合集"
    first = selection / "A3594-53"
    second = selection / "A3594-54"
    (first / "P1").mkdir(parents=True)
    (first / "P1" / "cover.JPG").write_bytes(b"cover")
    second.mkdir()
    (second / "trailer.mp4").write_bytes(b"trailer")

    engine, sessions = create_engine_and_session(settings.database_path)
    try:
        with sessions.begin() as session:
            session.add(WorkJob(id=35, kind="media-organizer-execute", status="failed",
                                state_json=json.dumps({"unit": str(first)}),
                                checkpoint_json=json.dumps({
                                    "phase": "frozen", "frozen_job_id": 35,
                                    "manifest_checksum": "a" * 64, "_task_queue_dismissed": True,
                                })))
    finally:
        engine.dispose()

    preview = _preview(client, settings, selection)
    assert preview["summary"]["ready_count"] == 2
    assert "confirmation_tokens" not in preview
    assert (first / "P1" / "cover.JPG").exists()
    route = f"/api/media-organizer/previews/{preview['job_id']}/batches"
    created = client.post(route, json={})
    assert created.status_code == 200, created.text
    batch_id = created.json()["job_id"]
    assert client.post(route, json={}).json()["job_id"] == batch_id
    assert _run_next(settings, batch_id)
    report = client.get(f"/api/media-organizer/batches/{batch_id}").json()
    assert report["summary"] == {
        "success_count": 2, "skipped_count": 0, "conflict_count": 0, "failed_count": 0,
    }, report
    assert (first / "001.JPG").read_bytes() == b"cover"
    assert not (first / "P1").exists()
    assert (second / "001.mp4").read_bytes() == b"trailer"
    assert client.get(f"/api/media-organizer/previews/{preview['job_id']}").json()["batch_job_id"] == batch_id
    again = _preview(client, settings, selection)
    assert again["summary"]["already_organized_count"] == 2
    assert (again["summary"]["needed_moves"], again["summary"]["renamed_count"]) == (0, 0)


def _batch(client, preview):
    route = f"/api/media-organizer/previews/{preview['job_id']}/batches"
    response = client.post(route, json={})
    assert response.status_code == 200, response.text
    return response.json()["job_id"]


def test_batch_organizes_exact_same_name_wrappers_at_the_outer_work_in_one_pass(tmp_path):
    client, settings, _ = _fixture(tmp_path)
    selection = settings.data_mount / "Else/合集"
    repeated_video = selection / "三层视频"
    works = {
        selection / "纯视频": {"clip.MP4": ("001.MP4", b"vids")},
        repeated_video: {"clip.MP4": ("001.MP4", b"deep")},
        selection / "图视频作品": {
            "cover.JPG": ("P [1 4B]/001.JPG", b"phot"),
            "clip.mp4": ("V [1 4B]/001.mp4", b"clip"),
        },
    }
    for work, files in works.items():
        inner = work / work.name
        if work == repeated_video:
            inner /= work.name
        inner.mkdir(parents=True)
        for source, (_, content) in files.items():
            (inner / source).write_bytes(content)

    preview = _preview(client, settings, selection)
    assert {(row["unit"], row["status"]) for row in preview["units"]} == {
        (str(work), "ready") for work in works
    }
    batch_id = _batch(client, preview)
    assert _run_next(settings, batch_id)
    report = client.get(f"/api/media-organizer/batches/{batch_id}").json()
    assert report["summary"]["success_count"] == len(works), report
    for work, files in works.items():
        assert not (work / work.name).exists()
        assert all((work / target).read_bytes() == content for target, content in files.values())
    assert _preview(client, settings, selection)["summary"]["already_organized_count"] == len(works)


def test_batch_scans_named_works_inside_numbered_volumes_in_place(tmp_path):
    client, settings, _ = _fixture(tmp_path)
    selection = settings.data_mount / "Else/作品合集/网盘"
    works = [selection / "1/作品 EXVOL.01", selection / "2/春节特别期 [2P-6B]"]
    for work in works:
        work.mkdir(parents=True)
        (work / "cover.jpg").write_bytes(b"cover")

    preview = _preview(client, settings, selection)
    assert [(row["unit"], row["status"]) for row in preview["units"]] == [
        (str(work), "ready") for work in works
    ]
    assert preview["summary"]["blocked_count"] == 0

    batch_id = _batch(client, preview)
    assert _run_next(settings, batch_id)
    report = client.get(f"/api/media-organizer/batches/{batch_id}").json()
    assert report["summary"] == {"success_count": 2, "skipped_count": 0, "conflict_count": 0, "failed_count": 0}
    for work in works:
        assert (work / "001.jpg").read_bytes() == b"cover"
        assert list(work.parent.iterdir()) == [work]
    assert sorted(path.name for path in selection.iterdir()) == ["1", "2"]
    again = _preview(client, settings, selection)
    assert [(row["unit"], row["status"]) for row in again["units"]] == [
        (str(work), "already_organized") for work in works
    ]


def test_batch_promotes_numbered_photo_groups_and_numbers_each_group_independently(tmp_path):
    client, settings, _ = _fixture(tmp_path)
    selection = settings.data_mount / "Else/下载目录"
    work = selection / "系列 [4P 4B]"
    files = {
        "图片/3/a.jpg": ("3/001.jpg", b"a"),
        "图片/3/b.JPG": ("3/002.JPG", b"b"),
        "图片/9/a.jpg": ("9/001.jpg", b"c"),
        "图片/12/a.jpg": ("12/001.jpg", b"d"),
    }
    for relative, (_, content) in files.items():
        path = work / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)

    preview = _preview(client, settings, selection)
    assert [(row["unit"], row["status"], row["needed_moves"]) for row in preview["units"]] == [
        (str(work), "ready", 4),
    ]
    assert preview["units"][0]["bucket_rule"] == {"mode": "preserve_numbered_groups"}
    assert [group["name"] for group in preview["units"][0]["groups"]] == ["3", "9", "12"]
    assert {(move["source"], move["target"]) for move in preview["units"][0]["sample_moves"]} == {
        (str(work / before), str(work / after)) for before, (after, _) in files.items()
    }
    batch_id = _batch(client, preview)
    assert _run_next(settings, batch_id)
    result = client.get(f"/api/media-organizer/batches/{batch_id}").json()
    assert result["summary"]["success_count"] == 1, result
    assert sorted(entry.name for entry in work.iterdir()) == ["12", "3", "9"]
    assert all((work / after).read_bytes() == content for after, content in files.values())
    again = _preview(client, settings, selection)
    assert again["summary"]["ready_count"] == 0
    assert again["summary"]["blocked_count"] == 0


@pytest.mark.parametrize("boundary", ["occupied-target", "interrupted-cleanup"])
def test_numbered_photo_group_worker_respects_frozen_destinations(tmp_path, monkeypatch, boundary):
    from app.batch import media_package_execution as engine

    client, settings, _ = _fixture(tmp_path)
    work = settings.data_mount / "Else/下载目录/系列 [2P 4B]"
    before = [work / "图片/3/cover.jpg", work / "图片/9/cover.jpg"]
    for path in before:
        path.parent.mkdir(parents=True)
        path.write_bytes(b"ok")
    batch_id = _batch(client, _preview(client, settings, work))

    if boundary == "occupied-target":
        save_manifest = engine.save_frozen_manifest

        def occupy_target(path, manifest):
            save_manifest(path, manifest)
            (work / "3").mkdir()
            (work / "3/foreign.jpg").write_bytes(b"foreign")

        monkeypatch.setattr(engine, "save_frozen_manifest", occupy_target)
        assert _run_next(settings, batch_id)
        report = client.get(f"/api/media-organizer/batches/{batch_id}").json()
        assert report["summary"]["conflict_count"] == 1, report
        assert (work / "3/foreign.jpg").read_bytes() == b"foreign"
        assert all(path.read_bytes() == b"ok" for path in before)
        assert not list(work.glob(".nfc-*"))
        return

    def stop_before_final_cleanup(*args, **kwargs):
        if not kwargs.get("only_under"):
            raise SystemExit("Worker stopped after publication before cleanup")

    with monkeypatch.context() as patch:
        patch.setattr(engine, "_remove_empty_sources", stop_before_final_cleanup)
        with pytest.raises(SystemExit):
            _run_next(settings, batch_id)
    assert (work / "图片").is_dir() and (work / "3/001.jpg").read_bytes() == b"ok"

    db, sessions = create_engine_and_session(settings.database_path)
    try:
        recovered = recover_interrupted_jobs(db, sessions, worker_id="organizer-test-worker")
        assert recovered["recovered_requeued"] == 1
    finally:
        db.dispose()
    assert _run_next(settings, batch_id)
    report = client.get(f"/api/media-organizer/batches/{batch_id}").json()
    assert report["summary"]["success_count"] == 1, report
    assert sorted(path.name for path in work.iterdir()) == ["3", "9"]


def test_batch_appends_an_only_child_video_without_moving_numbered_root_videos(tmp_path, monkeypatch):
    from app.batch import media_package_execution

    client, settings, _ = _fixture(tmp_path)
    author = settings.data_mount / "Else/2611/261123/AKS"
    video = author / "#AKs 11.19号 标题" / "001.mp4"
    video.parent.mkdir(parents=True)
    video.write_bytes(b"nested")
    originals = {author / f"{index:03d}.mp4": bytes([index]) for index in range(1, 6)}
    for path, content in originals.items():
        path.write_bytes(content)
    destination = author / "006.mp4"

    preview = _preview(client, settings, author.parent)
    assert [(row["unit"], row["status"], row["needed_moves"]) for row in preview["units"]] == [
        (str(author), "ready", 1),
    ]
    assert [(move["source"], move["target"]) for move in preview["units"][0]["sample_moves"]] == [
        (str(video), str(destination)),
    ]
    assert video.read_bytes() == b"nested"
    staged_sources = []
    move_one = media_package_execution._move_one

    def record_move(row, **kwargs):
        staged_sources.append(row["source"])
        return move_one(row, **kwargs)

    monkeypatch.setattr(media_package_execution, "_move_one", record_move)
    job = _batch(client, preview)
    assert _run_next(settings, job)
    report = client.get(f"/api/media-organizer/batches/{job}").json()
    assert report["summary"]["success_count"] == 1, report
    assert staged_sources == [str(video)]
    assert all(path.read_bytes() == content for path, content in originals.items())
    assert destination.read_bytes() == b"nested"
    assert not video.parent.exists()
    again = _preview(client, settings, author.parent)
    assert [(row["unit"], row["status"]) for row in again["units"]] == [
        (str(author), "already_organized"),
    ]


@pytest.mark.parametrize("interrupted", [None, "staging", "publication"])
def test_batch_appends_an_author_initials_wrapper_and_preserves_named_video_groups(
    tmp_path, monkeypatch, interrupted,
):
    from app.batch import media_package_execution as engine

    client, settings, _ = _fixture(tmp_path)
    month = settings.data_mount / "Else/2611"
    author = month / "261120/小可爱甜甜"
    wrapper = author / "xkatt"
    wrapper.mkdir(parents=True)
    kept = author / "001.mp4"
    kept.write_bytes(b"existing")
    sources = [wrapper / f"{index:03d}.mp4" for index in range(1, 6)]
    for index, path in enumerate(sources, 1):
        path.write_bytes(bytes([index]))

    other = month / "261103/小意"
    child = other / "小意裸舞"
    child.mkdir(parents=True)
    (other / "001.mp4").write_bytes(b"loose")
    for index in range(1, 3):
        (child / f"{index:03d}.mp4").write_bytes(b"named group")

    preview = _preview(client, settings, month)
    assert [(row["unit"], row["needed_moves"]) for row in preview["units"] if row["status"] == "ready"] == [
        (str(author), 5),
    ]
    staged = []
    move_one = engine._move_one

    def record_move(row, **kwargs):
        result = move_one(row, **kwargs)
        if result == "moved":
            staged.append(row["source"])
            if interrupted == "staging" and len(staged) == 1:
                raise SystemExit("Worker stopped after staging the first video")
        return result

    monkeypatch.setattr(engine, "_move_one", record_move)
    if interrupted == "publication":
        publish = engine._publish_flat_file

        def stop_after_first_publication(row, *args, **kwargs):
            result = publish(row, *args, **kwargs)
            if result == "published" and row["target_name"] == "002.mp4":
                raise SystemExit("Worker stopped after publishing the first video")
            return result

        monkeypatch.setattr(engine, "_publish_flat_file", stop_after_first_publication)
    batch_id = _batch(client, preview)
    if interrupted:
        with pytest.raises(SystemExit):
            _run_next(settings, batch_id)
        assert kept.read_bytes() == b"existing"
        db, sessions = create_engine_and_session(settings.database_path)
        try:
            recovered = recover_interrupted_jobs(db, sessions, worker_id="organizer-test-worker")
            assert recovered["recovered_requeued"] == 1
        finally:
            db.dispose()
    assert _run_next(settings, batch_id)
    summary = client.get(f"/api/media-organizer/batches/{batch_id}").json()["summary"]
    assert summary == {"success_count": 1, "skipped_count": 2, "conflict_count": 0, "failed_count": 0}
    assert staged == [str(path) for path in sources]
    assert kept.read_bytes() == b"existing"
    assert [(author / f"{index:03d}.mp4").read_bytes() for index in range(2, 7)] == [
        bytes([index]) for index in range(1, 6)
    ]
    assert not wrapper.exists()
    assert sorted(path.name for path in child.iterdir()) == ["001.mp4", "002.mp4"]
    assert _preview(client, settings, month)["summary"]["already_organized_count"] == 3


@pytest.mark.parametrize("phase", ["staging", "publication"])
def test_author_initials_resume_checks_all_videos_before_moving_more(tmp_path, monkeypatch, phase):
    from app.batch import media_package_execution as engine

    client, settings, _ = _fixture(tmp_path)
    author = settings.data_mount / "Else/2611/261120/小可爱甜甜"
    wrapper = author / "xkatt"
    wrapper.mkdir(parents=True)
    (author / "001.mp4").write_bytes(b"keep")
    (wrapper / "001.mp4").write_bytes(b"first")
    (wrapper / "002.mp4").write_bytes(b"second")
    (wrapper / "003.mp4").write_bytes(b"third")
    batch_id = _batch(client, _preview(client, settings, author))
    real_move = engine._move_one

    def stop_after_first_staged_video(row, **kwargs):
        real_move(row, **kwargs)
        raise SystemExit("Worker stopped during staging")

    def stop_before_publication(*args, **kwargs):
        raise SystemExit("Worker stopped after marking the stage ready")

    with monkeypatch.context() as patch:
        if phase == "staging":
            patch.setattr(engine, "_move_one", stop_after_first_staged_video)
        else:
            patch.setattr(engine, "_publish_flat_file", stop_before_publication)
        with pytest.raises(SystemExit):
            _run_next(settings, batch_id)
    if phase == "staging":
        missing = wrapper / "003.mp4"
        second = wrapper / "002.mp4"
    else:
        missing, = author.glob(".nfc-*/004.mp4")
        second, = author.glob(".nfc-*/003.mp4")
    missing.unlink()

    db, sessions = create_engine_and_session(settings.database_path)
    try:
        recovered = recover_interrupted_jobs(db, sessions, worker_id="organizer-test-worker")
        assert recovered["recovered_requeued"] == 1
    finally:
        db.dispose()
    assert _run_next(settings, batch_id)
    report = client.get(f"/api/media-organizer/batches/{batch_id}").json()
    assert report["summary"]["conflict_count"] == 1, report
    assert not (author / "002.mp4").exists()
    staged, = author.glob(".nfc-*/002.mp4")
    assert staged.read_bytes() == b"first"
    assert second.read_bytes() == b"second"
    assert (author / "001.mp4").read_bytes() == b"keep"


@pytest.mark.parametrize("foreign_path", [None, "003.mp4", "002.mp4", "#AKS 标题/new.mp4"])
def test_appending_one_video_checks_its_scope_before_resuming_publication(tmp_path, monkeypatch, foreign_path):
    from app.batch import media_package_execution as engine

    client, settings, _ = _fixture(tmp_path)
    author = settings.data_mount / "Else/2611/261123/AKS"
    video = author / "#AKS 标题" / "001.mp4"
    video.parent.mkdir(parents=True)
    video.write_bytes(b"nested")
    kept = author / "001.mp4"
    kept.write_bytes(b"existing")
    inode = kept.stat().st_ino
    batch_id = _batch(client, _preview(client, settings, author))

    def stop_before_publication(*args, **kwargs):
        raise SystemExit("Worker stopped after staging the new video")

    with monkeypatch.context() as patch:
        patch.setattr(engine, "_publish_flat_file", stop_before_publication)
        with pytest.raises(SystemExit):
            _run_next(settings, batch_id)
    assert kept.read_bytes() == b"existing"
    assert not (author / "002.mp4").exists()
    assert not video.exists()
    if foreign_path:
        (author / foreign_path).write_bytes(b"foreign")

    db, sessions = create_engine_and_session(settings.database_path)
    try:
        recovered = recover_interrupted_jobs(db, sessions, worker_id="organizer-test-worker")
        assert recovered["recovered_requeued"] == 1
    finally:
        db.dispose()
    assert _run_next(settings, batch_id)
    summary = client.get(f"/api/media-organizer/batches/{batch_id}").json()["summary"]
    assert kept.stat().st_ino == inode and kept.read_bytes() == b"existing"
    if foreign_path:
        assert summary["conflict_count"] == 1
        assert (author / foreign_path).read_bytes() == b"foreign"
        assert (author / "002.mp4").exists() == (foreign_path == "002.mp4")
        staged, = author.glob(".nfc-*/002.mp4")
        assert staged.read_bytes() == b"nested"
    else:
        assert summary["success_count"] == 1
        assert (author / "002.mp4").read_bytes() == b"nested"
        assert {item.name for item in author.iterdir()} == {"001.mp4", "002.mp4"}


def test_append_refuses_an_occupied_target_before_staging(tmp_path, monkeypatch):
    from app.batch import media_package_execution as engine

    client, settings, _ = _fixture(tmp_path)
    author = settings.data_mount / "Else/2611/261123/AKS"
    video = author / "#AKS 标题" / "001.mp4"
    video.parent.mkdir(parents=True)
    video.write_bytes(b"nested")
    (author / "001.mp4").write_bytes(b"existing")
    batch_id = _batch(client, _preview(client, settings, author))
    save_manifest = engine.save_frozen_manifest

    def occupy_target(path, manifest):
        save_manifest(path, manifest)
        (author / "002.mp4").write_bytes(b"foreign")

    monkeypatch.setattr(engine, "save_frozen_manifest", occupy_target)
    assert _run_next(settings, batch_id)
    report = client.get(f"/api/media-organizer/batches/{batch_id}").json()
    assert report["summary"]["conflict_count"] == 1, report
    assert (author / "001.mp4").read_bytes() == b"existing"
    assert (author / "002.mp4").read_bytes() == b"foreign"
    assert video.read_bytes() == b"nested"
    assert not list(author.glob(".nfc-*"))


def test_batch_flattens_the_whole_author_tree_around_one_mixed_numbered_folder(tmp_path):
    client, settings, _ = _fixture(tmp_path)
    author = settings.data_mount / "Else/2611/261123/作者A"
    files = {
        "1/a.mp4": b"numbered-folder-video",
        "1/子作品/clip.mp4": b"nested-work-video",
        "z-root.mp4": b"author-root-video",
        "其他作品/clip.mp4": b"sibling-work-video",
    }
    for name, content in files.items():
        path = author / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)

    preview = _preview(client, settings, author.parent.parent)
    assert [(row["unit"], row["status"], row["needed_moves"]) for row in preview["units"]] == [
        (str(author), "ready", 4),
    ]
    assert all((author / name).read_bytes() == content for name, content in files.items())
    batch_id = _batch(client, preview)
    assert _run_next(settings, batch_id)
    report = client.get(f"/api/media-organizer/batches/{batch_id}").json()
    assert report["summary"] == {"success_count": 1, "conflict_count": 0, "failed_count": 0, "skipped_count": 0}
    assert {path.name: path.read_bytes() for path in author.iterdir()} == {
        f"{index:03d}.mp4": content for index, content in enumerate(files.values(), 1)
    }
    again = _preview(client, settings, author.parent.parent)
    assert [(row["unit"], row["status"]) for row in again["units"]] == [
        (str(author), "already_organized"),
    ]


@pytest.mark.parametrize("after_freeze", [False, True])
def test_whole_author_batch_leaves_files_in_place_if_a_numbered_sibling_appears(
    tmp_path, monkeypatch, after_freeze,
):
    from app.batch import media_package_execution

    client, settings, _ = _fixture(tmp_path)
    author = settings.data_mount / "Else/2611/261123/作者A"
    sources = [author / name for name in ("root.mp4", "1/clip.mp4", "1/子作品/nested.mp4")]
    for path in sources:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"original")
    preview = _preview(client, settings, author)
    assert [row["unit"] for row in preview["units"]] == [str(author)]
    if after_freeze:
        save_manifest = media_package_execution.save_frozen_manifest

        def add_folder_after_saving(path, manifest):
            save_manifest(path, manifest)
            (author / "02").mkdir()

        monkeypatch.setattr(media_package_execution, "save_frozen_manifest", add_folder_after_saving)
    else:
        (author / "02").mkdir()

    batch_id = _batch(client, preview)
    assert _run_next(settings, batch_id)
    report = client.get(f"/api/media-organizer/batches/{batch_id}").json()
    assert report["summary"]["conflict_count"] == 1
    assert all(path.read_bytes() == b"original" for path in sources)
    assert not (author / "001.mp4").exists()


def test_batch_preserves_ambiguous_loose_files_and_organizes_confirmed_units(tmp_path):
    client, settings, _ = _fixture(tmp_path)
    selection = settings.data_mount / "Else album"
    author = selection / "2602" / "260216" / "作者A"
    named_work = author / "NO.001"
    work = selection / "作品B"
    mixed_wrapper = work / "P"
    nested_work = mixed_wrapper / "NO.002"
    volumes = selection / "两卷合集"

    kept = {
        author / "随手拍.mp4": b"author level media",
        author / "归属不明.jpg": b"an unrelated author level picture",
    }
    moved = {
        named_work / "封面.jpg": (named_work / "001.jpg", b"named work cover"),
        mixed_wrapper / "散图.jpg": (mixed_wrapper / "001.jpg", b"local picture"),
        nested_work / "封面.webp": (nested_work / "001.webp", b"nested work cover"),
        work / "videos" / "片段.mp4": (work / "001.mp4", b"work clip"),
        volumes / "01" / "a.jpg": (volumes / "01" / "001.jpg", b"first cover"),
        volumes / "01" / "b.PNG": (volumes / "01" / "002.PNG", b"first page"),
        volumes / "02" / "a.jpg": (volumes / "02" / "001.jpg", b"second cover"),
    }
    inputs = kept | {source: content for source, (_, content) in moved.items()}
    for path, content in inputs.items():
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)

    expected_ready = {named_work, mixed_wrapper, nested_work, work, volumes / "01", volumes / "02"}
    expected_blocked = {author}
    preview = _preview(client, settings, selection)
    assert {Path(row["unit"]) for row in preview["units"] if row["status"] == "ready"} == expected_ready
    assert {Path(row["unit"]) for row in preview["units"] if row["status"] == "blocked"} == expected_blocked

    batch_id = _batch(client, preview)
    assert _run_next(settings, batch_id)
    result = client.get(f"/api/media-organizer/batches/{batch_id}").json()
    assert {Path(item["unit"]) for item in result["items"] if item["status"] == "success"} == expected_ready
    assert {Path(item["unit"]) for item in result["items"] if item["status"] == "conflict"} == expected_blocked
    assert result["summary"]["failed_count"] == 0
    for path, content in kept.items():
        assert path.read_bytes() == content
    for source, (destination, content) in moved.items():
        assert destination.read_bytes() == content
        assert not source.exists()
    assert not (work / "videos").exists()

    rescan = _preview(client, settings, selection)
    assert (rescan["summary"]["needed_moves"], rescan["summary"]["renamed_count"]) == (0, 0)
    assert {Path(row["unit"]) for row in rescan["units"] if row["status"] == "already_organized"} == expected_ready
    assert {Path(row["unit"]) for row in rescan["units"] if row["status"] == "blocked"} == expected_blocked


def test_batch_organizes_numbered_siblings_and_local_media_without_crossing_boundaries(tmp_path):
    client, settings, _ = _fixture(tmp_path)
    selection = settings.data_mount / "Else album"
    download = selection / "下载目录"
    author = selection / "2602" / "260216" / "作者A"
    titled_work = author / "NO.001"
    photo_container = selection / "时间难考证" / "照片"
    titled_photos = photo_container / "今日份自拍"
    unknown = selection / "新建文件夹"

    kept = {
        author / "videos" / "001.mp4": b"separate old wrapper",
    }
    moved = {
        unknown / "散图.jpg": (unknown / "P [1 5B]/001.jpg", b"photo"),
        unknown / "片段.mp4": (unknown / "V [1 4B]/001.mp4", b"clip"),
        download / "recap.mp4": (download / "001.mp4", b"parent video"),
        download / "1" / "clip.mp4": (download / "1" / "001.mp4", b"first package"),
        download / "2" / "clip.mp4": (download / "2" / "001.mp4", b"second package"),
        titled_work / "封面.jpg": (titled_work / "001.jpg", b"titled work"),
        photo_container / "a.jpg": (photo_container / "001.jpg", b"local picture one"),
        photo_container / "b.PNG": (photo_container / "002.PNG", b"local picture two"),
        titled_photos / "a.jpg": (titled_photos / "001.jpg", b"titled subgroup"),
    }
    for path, content in (kept | {source: data for source, (_, data) in moved.items()}).items():
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)
    for position in range(201):
        (author / f"clip-{position:03d}.mp4").write_bytes(b"x")

    expected_ready = {download, download / "1", download / "2", author, unknown,
                      titled_work, photo_container, titled_photos}
    preview = _preview(client, settings, selection)
    assert {Path(row["unit"]) for row in preview["units"] if row["status"] == "ready"} == expected_ready
    download_preview = next(row for row in preview["units"] if row["unit"] == str(download))
    assert download_preview["preserved_directory_paths"] == [str(download / "1"), str(download / "2")]
    author_preview = next(row for row in preview["units"] if row["unit"] == str(author))
    assert author_preview["totals"] == {"P": 0, "V": 201, "Other": 0}
    assert [group["count"] for group in author_preview["groups"]] == [50, 50, 50, 50, 1]

    batch_id = _batch(client, preview)
    assert _run_next(settings, batch_id)
    result = client.get(f"/api/media-organizer/batches/{batch_id}").json()
    assert {Path(item["unit"]) for item in result["items"] if item["status"] == "success"} == expected_ready
    assert result["summary"]["failed_count"] == 0
    for path, content in kept.items():
        assert path.read_bytes() == content
    for source, (destination, content) in moved.items():
        assert destination.read_bytes() == content
        assert not source.exists()
    assert len(list((author / "V [50 50B]").iterdir())) == 50
    assert (author / "V_4 [1 1B]" / "001.mp4").read_bytes() == b"x"

    rescan = _preview(client, settings, selection)
    assert (rescan["summary"]["needed_moves"], rescan["summary"]["renamed_count"]) == (0, 0)
    assert expected_ready <= {Path(row["unit"]) for row in rescan["units"]
                              if row["status"] == "already_organized"}
    assert rescan["summary"]["blocked_count"] == 0


def test_batch_organizes_default_named_photo_set_in_place_from_parent(tmp_path):
    client, settings, _ = _fixture(tmp_path)
    selection = settings.data_mount / "2611" / "261104" / "作者A" / "260930"
    folder = selection / "新建文件夹"
    folder.mkdir(parents=True)
    for position in range(1, 16):
        (folder / f"原照片-{position:02d}.JPG").write_bytes(f"image-{position}".encode())

    preview = _preview(client, settings, selection)
    assert [(row["unit"], row["status"], row["total_files"]) for row in preview["units"]] == [
        (str(folder), "ready", 15),
    ]
    batch_id = _batch(client, preview)
    assert _run_next(settings, batch_id)
    assert list(selection.iterdir()) == [folder]
    assert sorted(path.name for path in folder.iterdir()) == [f"{position:03d}.JPG" for position in range(1, 16)]
    assert [(folder / f"{position:03d}.JPG").read_bytes() for position in range(1, 16)] == [
        f"image-{position}".encode() for position in range(1, 16)
    ]

    rescan = _preview(client, settings, selection)
    assert rescan["summary"]["blocked_count"] == 0
    assert rescan["summary"]["already_organized_count"] == 1
    assert rescan["summary"]["needed_moves"] == rescan["summary"]["renamed_count"] == 0


def test_batch_rechecks_author_loose_files_when_a_work_appears_after_preview(tmp_path):
    client, settings, _ = _fixture(tmp_path)
    selection = settings.data_mount / "Else album"
    author = selection / "2602" / "260216" / "作者A"
    author.mkdir(parents=True)
    loose_video = author / "随手拍.mp4"
    loose_video.write_bytes(b"author level media")
    loose_picture = author / "散图.jpg"
    loose_picture.write_bytes(b"unassigned picture")

    preview = _preview(client, settings, selection)
    assert [(row["unit"], row["status"]) for row in preview["units"]] == [(str(author), "ready")]

    work_cover = author / "NO.001" / "封面.jpg"
    work_cover.parent.mkdir()
    work_cover.write_bytes(b"new work cover")
    batch_id = _batch(client, preview)
    assert _run_next(settings, batch_id)
    result = client.get(f"/api/media-organizer/batches/{batch_id}").json()
    assert [(item["unit"], item["status"]) for item in result["items"]] == [(str(author), "conflict")]
    assert loose_video.read_bytes() == b"author level media"
    assert loose_picture.read_bytes() == b"unassigned picture"
    assert work_cover.read_bytes() == b"new work cover"
    assert not (author / "001.mp4").exists()


def test_preview_conflict_and_stale_unit_leave_unrelated_unit_executable(tmp_path):
    client, settings, _ = _fixture(tmp_path)
    selection = settings.data_mount / "Else album"
    ambiguous = selection / "1"
    ambiguous.mkdir(parents=True)
    (ambiguous / "protected.jpg").write_bytes(b"protected")
    first, second = selection / "NO.001", selection / "NO.002"
    first.mkdir()
    second.mkdir()
    (first / "cover.JPG").write_bytes(b"cover")
    (second / "photo.JPG").write_bytes(b"photo")
    preview = _preview(client, settings, selection)
    assert preview["summary"]["ready_count"] == 2
    assert preview["summary"]["blocked_count"] == 1
    target = first / "001.JPG"
    target.write_bytes(b"foreign")
    batch_id = _batch(client, preview)
    assert _run_next(settings, batch_id)
    report = client.get(f"/api/media-organizer/batches/{batch_id}").json()
    assert {item["unit"]: item["status"] for item in report["items"]} == {
        str(ambiguous): "conflict", str(first): "conflict", str(second): "success",
    }
    response = client.get(f"/api/media-organizer/batches/{batch_id}", params={
        "status_filter": "conflict", "page": 2, "page_size": 1,
    })
    assert response.status_code == 200
    conflicts = response.json()
    assert conflicts["summary"] == report["summary"]
    assert conflicts["filtered_total"] == 2
    assert conflicts["items"] == [item for item in report["items"] if item["status"] == "conflict"][1:]
    assert client.get(f"/api/media-organizer/batches/{batch_id}", params={"status_filter": "other"}).status_code == 422
    assert target.read_bytes() == b"foreign"
    assert (first / "cover.JPG").read_bytes() == b"cover"
    assert (ambiguous / "protected.jpg").read_bytes() == b"protected"
    assert (second / "001.JPG").read_bytes() == b"photo"


def test_conflict_comparison_and_read_only_recheck_are_bound_to_the_original_unit(tmp_path):
    client, settings, _ = _fixture(tmp_path)
    selection = settings.data_mount / "Else/2610"
    first, second = (selection / "261015" / name / "V" for name in ("作者甲", "作者乙"))
    unaffected = selection / "NO.003"
    for folder in (first, second):
        (folder / "Video").mkdir(parents=True)
        (folder / "001.mp4").write_bytes(b"old")
        (folder / "Video/001.mov").write_bytes(b"original")
        (folder / "002.MOV").mkdir()
        (folder / "002.MOV/001.mp4").write_bytes(b"separate")
    unaffected.mkdir()
    (unaffected / "cover.JPG").write_bytes(b"another")
    preview = _preview(client, settings, selection)
    target = first / "002.MOV"
    batch_id = _batch(client, preview)
    assert _run_next(settings, batch_id)
    endpoint = f"/api/media-organizer/batches/{batch_id}/conflict"
    conflict = client.get(endpoint, params={"unit": str(first)})
    assert conflict.status_code == 200, conflict.text
    detail = conflict.json()
    assert detail["total"] == 2
    assert str(second) in (detail["next_unit"], detail["previous_unit"])
    assert detail["source"]["path"] == str(first / "Video/001.mov")
    assert detail["target"]["path"] == str(target) and detail["target"]["type"] == "directory"
    assert detail["target_directory"] == str(target) and detail["can_recheck"]

    assert client.get(endpoint, params={"unit": str(unaffected)}).status_code == 404
    assert client.post(f"{endpoint}/recheck", json={"unit": str(unaffected)}).status_code == 404
    blocked = client.post(f"{endpoint}/recheck", json={"unit": str(first)})
    assert blocked.status_code == 200, blocked.text
    assert blocked.json()["status"] == "blocked"
    target.rename(tmp_path / "retained-separate-directory")
    refreshed = client.post(f"{endpoint}/recheck", json={"unit": str(first)})
    assert refreshed.status_code == 200, refreshed.text
    assert refreshed.json()["status"] == "ready"
    assert (first / "Video/001.mov").read_bytes() == b"original" and not target.exists()
    original = client.get(f"/api/media-organizer/batches/{batch_id}").json()
    assert original["summary"]["conflict_count"] == 2


def test_conflict_comparison_does_not_read_a_replaced_symlink(tmp_path):
    client, settings, _ = _fixture(tmp_path)
    unit = settings.data_mount / "NO.001"
    unit.mkdir()
    source = unit / "cover.JPG"
    source.write_bytes(b"original")
    preview = _preview(client, settings, unit)
    target = unit / "001.JPG"
    target.write_bytes(b"occupied")
    batch_id = _batch(client, preview)
    assert _run_next(settings, batch_id)
    target.unlink()
    outside = tmp_path / "not-in-data.JPG"
    outside.write_bytes(b"must not be disclosed")
    target.symlink_to(outside)
    response = client.get(f"/api/media-organizer/batches/{batch_id}/conflict", params={"unit": str(unit)})
    assert response.status_code == 200, response.text
    assert response.json()["target"] is None
    assert response.json()["target_path"] is None and response.json()["source"] is None
    assert str(outside) not in response.text


def test_conflict_image_is_large_sanitized_and_bound_to_a_verified_side(tmp_path, monkeypatch):
    from app.batch import media_organizer_jobs

    client, settings, _ = _fixture(tmp_path)
    selection = settings.data_mount / "作品"
    unit, another = selection / "NO.001", selection / "NO.002"
    unit.mkdir(parents=True)
    another.mkdir()
    source = unit / "cover.JPG"
    exif = Image.Exif()
    exif[274] = 6
    exif[315] = "private camera owner"
    Image.new("RGB", (3000, 1500), "red").save(source, exif=exif)
    other = another / "001.JPG"
    Image.new("RGB", (64, 32), "green").save(other)
    preview = _preview(client, settings, selection)
    target = unit / "001.JPG"
    Image.new("RGB", (1600, 800), "blue").save(target)
    finish_unit = media_organizer_jobs._finish_unit

    def record_publication_conflict(row, *args, **kwargs):
        if row["unit"] != str(unit):
            return finish_unit(row, *args, **kwargs)
        return "conflict", "目标已存在", {"source_path": str(source), "target_path": str(target)}

    monkeypatch.setattr(media_organizer_jobs, "_finish_unit", record_publication_conflict)
    batch_id = _batch(client, preview)
    assert _run_next(settings, batch_id)
    endpoint = f"/api/media-organizer/batches/{batch_id}/conflict/image"
    response = client.get(endpoint, params={"unit": str(unit), "side": "source", "path": str(other)})
    assert response.status_code == 200, response.text[:300]
    assert response.headers["cache-control"] == "private, no-store"
    assert response.headers["x-image-format"] == "JPEG"
    assert response.headers["x-image-width"] == "1500"
    assert response.headers["x-image-height"] == "3000"
    with Image.open(BytesIO(response.content)) as image:
        assert image.format == "JPEG" and image.size == (1024, 2048)
        assert image.getpixel((10, 10))[0] > 240
        assert not image.getexif()
    assert client.get(endpoint, params={"unit": str(unit), "side": "target"}).status_code == 200
    assert client.get(endpoint, params={"unit": str(another), "side": "target"}).status_code == 404
    assert client.get(endpoint, params={"unit": str(unit), "side": str(other)}).status_code == 422
    target.unlink()
    target.symlink_to(other)
    assert client.get(endpoint, params={"unit": str(unit), "side": "target"}).status_code == 404
    client.cookies.clear()
    assert client.get(endpoint, params={"unit": str(unit), "side": "source"}).status_code == 401


def test_batch_groups_consecutive_skip_transactions_and_keeps_result_order(tmp_path):
    client, settings, _ = _fixture(tmp_path)
    selection = settings.data_mount / "Else album"
    units = [selection / f"NO.{index:03d}" for index in range(1, 114)]
    ready = {units[104], units[109]}
    for unit in units:
        unit.mkdir(parents=True)
        (unit / ("cover.JPG" if unit in ready else "001.JPG")).write_bytes(b"photo")

    preview = _preview(client, settings, selection)
    assert preview["summary"]["already_organized_count"] == 111
    assert preview["summary"]["ready_count"] == 2
    batch_id = _batch(client, preview)
    statements = []
    assert _run_next(settings, batch_id, trace_sql=statements.append)

    result_transactions = []
    results_in_transaction = 0
    for statement in statements:
        if statement.startswith("INSERT INTO task_events ") and "'media_organizer_unit_result'" in statement:
            results_in_transaction += 1
        elif statement == "COMMIT" and results_in_transaction:
            result_transactions.append(results_in_transaction)
            results_in_transaction = 0
    assert sum(result_transactions) == 113
    assert len(result_transactions) < 15
    assert max(result_transactions) <= 100
    assert {104, 105, 109, 110}.issubset(accumulate(result_transactions))

    route = f"/api/media-organizer/batches/{batch_id}"
    first_page = client.get(route, params={"page": 1, "page_size": 100}).json()
    last_page = client.get(route, params={"page": 2, "page_size": 100}).json()
    assert last_page["status"] == "completed"
    assert last_page["filtered_total"] == last_page["progress"]["current"] == last_page["progress"]["total"] == 113
    assert last_page["summary"] == {"success_count": 2, "skipped_count": 111, "conflict_count": 0, "failed_count": 0}
    assert [(row["unit"], row["status"]) for row in first_page["items"] + last_page["items"]] == [
        (str(unit), "success" if unit in ready else "skipped") for unit in units
    ]
    manifests = settings.reports_dir / "organizer-v1-executions" / batch_id
    assert {path.name for path in manifests.glob("*.json")} == {"104.json", "109.json"}


def test_resumed_batch_rejects_a_truncated_report_even_after_the_final_result(tmp_path, monkeypatch):
    from app.batch import media_organizer_jobs as jobs

    client, settings, _ = _fixture(tmp_path)
    unit = settings.data_mount / "NO.001"
    unit.mkdir()
    (unit / "cover.JPG").write_bytes(b"photo")
    preview = _preview(client, settings, unit)
    batch_id = _batch(client, preview)
    report_file = settings.reports_dir / "organizer-v1-previews" / preview["job_id"] / "units.jsonl"
    read_rows = jobs._rows

    def stop_at_eof(path):
        yield from read_rows(path)
        if path == report_file:
            raise SystemExit("Worker stopped before marking the batch complete")

    with monkeypatch.context() as patch:
        patch.setattr(jobs, "_rows", stop_at_eof)
        with pytest.raises(SystemExit):
            _run_next(settings, batch_id)
    route = f"/api/media-organizer/batches/{batch_id}"
    assert client.get(route).json()["progress"]["current"] == 1
    report_file.write_text("", encoding="utf-8")

    db, sessions = create_engine_and_session(settings.database_path)
    try:
        assert recover_interrupted_jobs(db, sessions, worker_id="organizer-test-worker")["recovered_requeued"] == 1
    finally:
        db.dispose()
    assert not _run_next(settings, batch_id)
    result = client.get(route).json()
    assert result["status"] == "failed"
    assert result["error"] == "目录预览报告不完整"
    assert result["summary"]["success_count"] == 1
    assert (unit / "001.JPG").read_bytes() == b"photo"


@pytest.mark.parametrize("phase", ["staging", "applied"])
def test_interrupted_worker_resumes_only_the_current_unit(tmp_path, monkeypatch, phase):
    from app.batch import media_package_execution as engine

    client, settings, _ = _fixture(tmp_path)
    selection = settings.data_mount / "Else album"
    first, skipped, second = selection / "NO.001", selection / "NO.002", selection / "NO.003"
    first.mkdir(parents=True)
    skipped.mkdir()
    second.mkdir()
    (first / "cover.webp").write_bytes(b"cover")
    (skipped / "001.JPG").write_bytes(b"photo")
    (second / "trailer.mp4").write_bytes(b"trailer")
    (second / "extra.mp4").write_bytes(b"extra")
    preview = _preview(client, settings, selection)
    batch_id = _batch(client, preview)
    move = engine._move_one
    execute = engine.execute_frozen_manifest

    def stop_while_staging(*args, **kwargs):
        result = move(*args, **kwargs)
        if args[0]["source"].startswith(str(second)):
            raise SystemExit("Worker stopped while staging")
        return result

    def stop_after_applying(manifest, **kwargs):
        result = execute(manifest, **kwargs)
        if manifest["package"] == str(second):
            raise SystemExit("Worker stopped before recording the result")
        return result

    with monkeypatch.context() as patch:
        if phase == "staging":
            patch.setattr(engine, "_move_one", stop_while_staging)
        else:
            patch.setattr(engine, "execute_frozen_manifest", stop_after_applying)
        with pytest.raises(SystemExit):
            _run_next(settings, batch_id)
    result_path = f"/api/media-organizer/batches/{batch_id}"
    interrupted_result = client.get(result_path).json()
    assert interrupted_result["summary"]["success_count"] == 1
    assert interrupted_result["summary"]["skipped_count"] == 1
    assert interrupted_result["progress"]["current"] == 2
    inode = (first / "001.webp").stat().st_ino
    published_inodes = (
        {name: (second / name).stat().st_ino for name in ("001.mp4", "002.mp4")}
        if phase == "applied" else {}
    )
    db, sessions = create_engine_and_session(settings.database_path)
    try:
        recovered = recover_interrupted_jobs(db, sessions, worker_id="organizer-test-worker")
        assert recovered["recovered_requeued"] == 1
    finally:
        db.dispose()
    assert _run_next(settings, batch_id)
    result = client.get(result_path).json()
    assert result["status"] == "completed"
    assert result["summary"]["success_count"] == 2
    assert [(row["unit"], row["status"]) for row in result["items"]] == [
        (str(first), "success"), (str(skipped), "skipped"), (str(second), "success"),
    ]
    assert (first / "001.webp").stat().st_ino == inode
    assert (second / "001.mp4").read_bytes() == b"extra"
    assert (second / "002.mp4").read_bytes() == b"trailer"
    assert all((second / name).stat().st_ino == inode for name, inode in published_inodes.items())


def test_fixed_luolcy_and_semantic_versions_are_separate_in_one_batch(tmp_path):
    client, settings, root = _fixture(tmp_path)
    package = root / "2611" / "261122" / "作者" / "作品"
    photos = package / "任意下载目录" / "原图"
    photos.mkdir(parents=True)
    (photos / "name.JPG").write_bytes(b"photo")
    empty = package / "任意下载目录" / "原本为空"
    empty.mkdir()
    (package.parent / "作者封面.webp").write_bytes(b"author")
    work = root.parent / "作品 B"
    for version in ("4K", "PT"):
        (work / version).mkdir(parents=True)
        (work / version / "movie.mp4").write_bytes(version.encode())

    preview = _preview(client, settings, root.parent)
    assert preview["summary"]["totals"] == {"P": 2, "V": 2, "Other": 0}
    assert preview["summary"]["needs_assignment_count"] == 0
    assert {unit["unit"]: unit["organizer_mode"] for unit in preview["units"]} == {
        str(package): "luolcy", str(package.parent): "luolcy",
        str(work / "4K"): "semantic", str(work / "PT"): "semantic",
    }
    package_unit = next(unit for unit in preview["units"] if unit["unit"] == str(package))
    mapping = client.get(f"/api/media-organizer/previews/{preview['job_id']}/mappings/{package_unit['mapping_id']}")
    assert mapping.json()["moves"][0]["target"] == str(package / "001.JPG")
    batch_id = _batch(client, preview)
    assert _run_next(settings, batch_id)
    result = client.get(f"/api/media-organizer/batches/{batch_id}").json()
    assert result["summary"]["success_count"] == 4, result
    assert result["summary"]["skipped_count"] == 0, result
    assert (package / "001.JPG").read_bytes() == b"photo"
    assert (package.parent / "001.webp").read_bytes() == b"author"
    assert empty.is_dir()
    assert not photos.exists()
    for version in ("4K", "PT"):
        assert (work / version / "001.mp4").read_bytes() == version.encode()


@pytest.mark.parametrize("stop_at", ["staging", "publication"])
def test_restart_finishes_its_own_interrupted_fuse_hardlink(tmp_path, monkeypatch, stop_at):
    from app.batch import media_package_execution as engine

    client, settings, _ = _fixture(tmp_path)
    unit = settings.data_mount / "NO.001"
    unit.mkdir()
    (unit / "original.JPG").write_bytes(b"media")
    job = _batch(client, _preview(client, settings, unit))
    real_link = os.link

    def unsupported_rename(*args, **kwargs):
        raise OSError(errno.EOPNOTSUPP, "rename no-replace unsupported")

    def interrupted_link(*args, **kwargs):
        real_link(*args, **kwargs)
        target_fd = kwargs.get("dst_dir_fd")
        if target_fd is None:
            return
        target = Path(os.readlink(f"/proc/self/fd/{target_fd}"))
        writing_stage = target.name.startswith(".nfc-media_package-stage-")
        if writing_stage == (stop_at == "staging"):
            raise SystemExit("Worker stopped after the hardlink, before unlink")

    monkeypatch.setattr(engine, "rename_noreplace_at", unsupported_rename)
    with monkeypatch.context() as patch:
        patch.setattr(os, "link", interrupted_link)
        with pytest.raises(SystemExit):
            _run_next(settings, job)
    db, sessions = create_engine_and_session(settings.database_path)
    try:
        assert recover_interrupted_jobs(db, sessions, worker_id="organizer-test-worker")["recovered_requeued"] == 1
    finally:
        db.dispose()
    assert _run_next(settings, job)
    report = client.get(f"/api/media-organizer/batches/{job}").json()
    assert report["summary"]["success_count"] == 1, report
    assert [(path.name, path.read_bytes()) for path in unit.iterdir()] == [("001.JPG", b"media")]


def test_batch_promotes_same_name_work_buckets_without_rebuilding_them(tmp_path):
    client, settings, _ = _fixture(tmp_path)
    selection = settings.data_mount / "作品"
    inner = selection / selection.name
    buckets = {"P [1 4B]": ("001.JPG", b"phot"), "V [1 4B]": ("001.MP4", b"clip")}
    for name, (filename, data) in buckets.items():
        bucket = inner / name
        bucket.mkdir(parents=True)
        (bucket / filename).write_bytes(data)
    original_ids = {name: (inner / name).stat().st_ino for name in buckets}

    preview = _preview(client, settings, selection)
    assert [(row["unit"], row["status"], row["renamed_count"]) for row in preview["units"]] == [
        (str(selection), "ready", 0),
    ]
    batch_id = _batch(client, preview)
    assert _run_next(settings, batch_id)
    result = client.get(f"/api/media-organizer/batches/{batch_id}").json()
    assert result["summary"]["success_count"] == 1
    assert not inner.exists()
    for name, (filename, data) in buckets.items():
        assert (selection / name).stat().st_ino == original_ids[name]
        assert (selection / name / filename).read_bytes() == data
    assert _preview(client, settings, selection)["summary"]["already_organized_count"] == 1


def test_batch_groups_leaf_photo_packs_and_author_date_categories(tmp_path):
    client, settings, _ = _fixture(tmp_path)
    day = settings.data_mount / "261103"
    work = day / "圣诞雪饼带视频"
    author = day / "作者A"
    dated = author / "261103"
    kept = author / "260321/001.mp4"
    moved = {
        work / "图包/cover.JPG": (work / "P [1 4B]/001.JPG", b"phot"),
        work / "clip.mp4": (work / "V [1 4B]/001.mp4", b"clip"),
        dated / "图片/cover.jpg": (dated / "P [1 4B]/001.jpg", b"date"),
        dated / "视频/clip.MP4": (dated / "V [1 4B]/001.MP4", b"vids"),
    }
    for path, content in ({source: data for source, (_, data) in moved.items()}
                          | {kept: b"original batch"}).items():
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)

    preview = _preview(client, settings, day)
    assert {row["unit"] for row in preview["units"] if row["status"] == "ready"} == {str(work), str(dated)}
    batch_id = _batch(client, preview)
    assert _run_next(settings, batch_id)
    result = client.get(f"/api/media-organizer/batches/{batch_id}").json()
    assert result["summary"] == {"success_count": 2, "skipped_count": 1, "conflict_count": 0, "failed_count": 0}
    for source, (destination, content) in moved.items():
        assert destination.read_bytes() == content
        assert not source.exists()
    assert not (work / "图包").exists()
    assert not (dated / "图片").exists()
    assert not (dated / "视频").exists()
    assert kept.read_bytes() == b"original batch"
    assert _preview(client, settings, day)["summary"]["already_organized_count"] == 3


@pytest.mark.parametrize(("relative", "moves"), [
    ("NO.017 粉红色制服", {
        "cover.jpg": ("P [1 4B]/001.jpg", b"phot"),
        "MOVIE/clip.MP4": ("V [1 4B]/001.MP4", b"clip"),
    }),
    ("NO.022 雷姆", {
        "IMG/cover.JPG": ("P [2 8B]/001.JPG", b"phot"),
        "P [1 4B]/001.jpg": ("P [2 8B]/002.jpg", b"prev"),
        "V [1 4B]/001.mp4": ("V [1 4B]/001.mp4", b"clip"),
    }),
    ("No.105 2024年09月 Fantia/03_2026_帖子", {
        "$1800_/cover.jpg": ("001.jpg", b"phot"),
    }),
    ("No.105 2024年09月 Fantia/17_1932_帖子", {
        "$1800_/cover.jpg": ("P [1 4B]/001.jpg", b"phot"),
        "$1800_🎬/clip.mp4": ("V [1 4B]/001.mp4", b"clip"),
    }),
    ("No.105 2024年09月 Fantia/27_1813_帖子", {
        "$1800_/cover.jpg": ("P [1 4B]/001.jpg", b"phot"),
        "$1800_🖤/clip.mp4": ("V [1 4B]/001.mp4", b"clip"),
    }),
    ("Fantia 合集/帖子标题", {
        "$2500_静止画/cover.JPG": ("P [1 4B]/001.JPG", b"phot"),
        "$2500_動画/clip.MP4": ("V [1 4B]/001.MP4", b"clip"),
    }),
    ("Fantia 合集/2023-12-28 帖子", {
        "無料&封面/001.jpg": ("001.jpg", b"free"),
        "無料&封面/002.jpg": ("002.jpg", b"cover"),
    }),
    ("Fantia 合集/20231228 帖子", {
        "無料＆封面/001.jpg": ("001.jpg", b"cover"),
    }),
    ("Fantia 合集/20220108 帖子 [2P1V-12B]", {
        "P [1 4B]/001.png": ("P [2 8B]/001.png", b"phot"),
        "V [1 4B]/001.mp4": ("V [1 4B]/001.mp4", b"clip"),
        "鐒℃枡/001.png": ("P [2 8B]/002.png", b"free"),
    }),
    ("Fantia 合集/2022-10-31 帖子", {
        "001.jpeg": ("001.jpeg", b"phot"),
        "鐒℃枡/001.jpeg": ("002.jpeg", b"free"),
    }),
    ("Fantia 合集/20220202 春の温泉♨️ [4P-16B]", {
        "春の温泉♨️_写真♨️ (1)/001.png": ("001.png", b"part"),
        "春の温泉♨️_写真♨️/001.png": ("002.png", b"phot"),
        "無料/001.png": ("003.png", b"free"),
        "無料/002.png": ("004.png", b"last"),
    }),
    ("Fantia 合集/20220311 帖子 [4P-16B]", {
        "写真1/001.jpeg": ("001.jpeg", b"phot"),
        "写真2/001.jpeg": ("002.jpeg", b"part"),
        "無料/001.jpeg": ("003.jpeg", b"free"),
        "無料/002.jpeg": ("004.jpeg", b"last"),
    }),
    ("Fantia 合集/20220312 帖子 [2P1V-12B]", {
        "写真1/001.jpeg": ("P [2 8B]/001.jpeg", b"phot"),
        "写真2/001.jpeg": ("P [2 8B]/002.jpeg", b"part"),
        "001.mp4": ("V [1 4B]/001.mp4", b"clip"),
    }),
    ("NO.180 千夏", {
        "GIF/motion.GiF": ("P [2 8B]/001.GiF", b"anim"),
        "P [1 4B]/001.jpg": ("P [2 8B]/002.jpg", b"phot"),
        "V [1 4B]/001.mp4": ("V [1 4B]/001.mp4", b"clip"),
    }),
    ("PoppaChan NO.032", {
        "P [1 4B]/001.jpg": ("P [2 8B]/001.jpg", b"phot"),
        "Selfies/cover.JPG": ("P [2 8B]/002.JPG", b"self"),
        "V [1 4B]/001.mp4": ("V [1 4B]/001.mp4", b"clip"),
    }),
    ("实体本补充 [1P 1V 8B]", {
        "cover.jpg": ("P [1 4B]/001.jpg", b"phot"),
        "sp/clip.MTS": ("V [1 4B]/001.MTS", b"clip"),
    }),
    ("作品 原版4K画质 [1P+2V／12B]", {
        "main.mp4": ("V [2 8B]/001.mp4", b"main"),
        "视图/cover.JPG": ("P [1 4B]/001.JPG", b"phot"),
        "视图/trailer.mp4": ("V [2 8B]/002.mp4", b"clip"),
    }),
    ("百度网盘/图片视频 [1P+2V 12B]", {
        "main.mp4": ("V [2 8B]/001.mp4", b"main"),
        "视图/P [1 4B]/001.JPG": ("P [1 4B]/001.JPG", b"phot"),
        "视图/V [1 4B]/001.mp4": ("V [2 8B]/002.mp4", b"clip"),
    }),
    ("作品 NO.059 [2P1V-12B]", {
        "P [1 4B]/001.jpg": ("P [2 8B]/002.jpg", b"phot"),
        "face/cover.JPG": ("P [2 8B]/001.JPG", b"face"),
        "V [1 4B]/001.mp4": ("V [1 4B]/001.mp4", b"clip"),
    }),
])
def test_batch_absorbs_confirmed_media_wrappers_into_their_work(tmp_path, relative, moves):
    client, settings, _ = _fixture(tmp_path)
    author = settings.data_mount / "Else/2611/261104/作者A"
    unit = author / relative
    for source, (_, payload) in moves.items():
        path = unit / source
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(payload)

    preview = _preview(client, settings, author)
    assert [(row["unit"], row["status"]) for row in preview["units"]] == [(str(unit), "ready")]
    assert {Path(move["target"]).relative_to(unit).as_posix() for move in preview["units"][0]["sample_moves"]} == {
        destination for destination, _ in moves.values()
    }
    batch_id = _batch(client, preview)
    assert _run_next(settings, batch_id)
    summary = client.get(f"/api/media-organizer/batches/{batch_id}").json()["summary"]
    assert summary == {"success_count": 1, "skipped_count": 0, "conflict_count": 0, "failed_count": 0}
    assert {path.relative_to(unit).as_posix(): path.read_bytes() for path in unit.rglob("*") if path.is_file()} == dict(
        moves.values()
    )
    final_parents = {Path(destination).parent for destination, _ in moves.values()}
    removed = {Path(source).parent for source in moves} - final_parents - {Path(".")}
    assert all(not (unit / folder).exists() for folder in removed)
    again = _preview(client, settings, author)
    assert [(row["unit"], row["status"]) for row in again["units"]] == [
        (str(unit), "already_organized"),
    ]


@pytest.mark.parametrize(("post_name", "free_folder", "video"), [
    ("17_2133_帖子", "$0_", False),
    ("12_1900_帖子", "$0_🍑", False),
    ("02_2037_帖子", "$0_", True),
    ("20220319 帖子", "無料", True),
    ("20220311 520", "無料", False),
    ("0709 帖子", "無料＆封面", True),
    ("2022-10-06 帖子", "無料", True),
    ("2023-06-29_2039_帖子", "$0_", False),
])
def test_fantia_dated_post_merges_cover_and_all_tiers_at_the_post_root(tmp_path, post_name, free_folder, video):
    client, settings, _ = _fixture(tmp_path)
    collection = settings.data_mount / "Else/Fantia 合集"
    post = collection / post_name
    sources = [
        (f"{free_folder}/001.jpg", b"free"),
        ("$1800_🌷/first.JPG", b"a"),
        ("$1800_🌷/second.jpg", b"bb"),
        ("001.jpeg", b"cover"),
    ]
    prefix = "P [4 12B]/" if video else ""
    inputs = {source: (f"{prefix}{index:03d}{Path(source).suffix}", payload)
              for index, (source, payload) in enumerate(sorted(sources), 1)}
    if video:
        inputs["$2500_🎬/clip.mp4"] = ("V [1 1B]/001.mp4", b"v")
    for relative, (_, payload) in inputs.items():
        path = post / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(payload)
    preview = _preview(client, settings, collection)
    assert {row["unit"]: row["status"] for row in preview["units"]} == {str(post): "ready"}
    moves = next(row["sample_moves"] for row in preview["units"] if row["unit"] == str(post))
    assert {Path(move["source"]).relative_to(post).as_posix():
            Path(move["target"]).relative_to(post).as_posix() for move in moves} == {
        source: target for source, (target, _) in inputs.items()
    }

    batch_id = _batch(client, preview)
    assert _run_next(settings, batch_id)
    result = client.get(f"/api/media-organizer/batches/{batch_id}").json()
    assert result["summary"] == {"success_count": 1, "skipped_count": 0, "conflict_count": 0, "failed_count": 0}, result
    assert {path.relative_to(post).as_posix(): path.read_bytes() for path in post.rglob("*") if path.is_file()} == dict(
        inputs.values()
    )
    assert not (post / free_folder).exists() and not list(post.glob("$*"))
    assert _preview(client, settings, collection)["summary"]["ready_count"] == 0


@pytest.mark.parametrize(("collection", "post_name", "sources"), [
    ("Fantia 合集", "20220311 帖子 [4P-12B]", ("写真1/001.jpg", "写真2/001.jpg", "無料/001.jpg")),
    ("Fantia 合集", "20220311 帖子 [3P-12B]", ("写真1/001.jpg", "写真3/001.jpg", "無料/001.jpg")),
    ("Fantia 合集", "20220311 帖子 [3P-12B]", (
        "原图无水印_写真/001.jpg", "原图无水印_写真 (1)/001.jpg", "無料/001.jpg",
    )),
    ("Fantia 合集", "20220311 帖子 [3P-12B]", (
        "No.002 外拍_写真/001.jpg", "No.002 外拍_写真 (1)/001.jpg", "無料/001.jpg",
    )),
    ("Fantia 合集", "20220311 帖子 [2P-8B]", ("2022.03.10 写真/001.jpg", "2022.03.10 写真 (1)/001.jpg")),
    ("Fantia 合集", "2022-10-31", ("無料/001.jpg", "$0_/001.jpg")),
    ("Fantia 合集", "2022-10-31 [3P-12B]", ("写真1/001.jpg", "写真2/001.jpg", "無料/001.jpg")),
    ("Fantia 合集", "2022-10-31_2039", ("無料/001.jpg", "$0_/001.jpg")),
    ("Fantia 合集", "2022-10-31 20:39 [3P-12B]", ("写真1/001.jpg", "写真2/001.jpg", "無料/001.jpg")),
    ("作品合集", "2022-10-31 帖子", ("無料/001.jpg", "$0_/001.jpg")),
    ("Fantia 合集", "2022-10-31 帖子", ("鐒℃枡A/001.jpg", "001.jpg")),
    ("Fantia 合集", "2023-12-28 帖子", ("無料&封面/001.mp4",)),
    ("Fantia 合集", "2023-12-28 帖子 [1P1V-8B]", ("無料&封面/001.mp4", "001.jpg")),
    ("Fantia 合集", "20220311 帖子 [1P1V-8B]", ("写真1/001.jpg", "001.mp4")),
    ("Fantia 合集", "20220311 帖子 [1P1V-8B]", ("23_1936_独立帖/001.mp4", "001.jpg")),
    ("Fantia 合集", "20220311 帖子 [2P2V-16B]", ("写真1/001.jpg", "写真2/001.jpg", "001.mp4")),
])
def test_fantia_keeps_unverified_folders_as_independent_units(tmp_path, collection, post_name, sources):
    client, settings, _ = _fixture(tmp_path)
    collection = settings.data_mount / "Else" / collection
    post = collection / post_name
    for relative in sources:
        path = post / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"test")
    preview = _preview(client, settings, collection)
    assert {(row["unit"], row["status"]) for row in preview["units"]} == {
        (str((post / relative).parent), "already_organized") for relative in sources
    }


@pytest.mark.parametrize(("post_name", "sources", "late_source"), [
    ("17_2133_帖子", ("$0_/001.jpg", "$1800_/001.jpg", "001.jpeg"), "23_1936_另一个帖子/001.jpg"),
    ("20220311 帖子 [3P-15B]", ("写真1/001.jpg", "写真2/001.jpg", "無料/001.jpg"), "写真1/002.jpg"),
])
def test_fantia_post_rejects_an_older_combined_plan_when_ownership_changes(tmp_path, post_name, sources, late_source):
    client, settings, _ = _fixture(tmp_path)
    post = settings.data_mount / "Else/Fantia 合集" / post_name
    for relative in sources:
        path = post / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"image")
    preview = _preview(client, settings, post)
    assert preview["summary"]["ready_count"] == 1
    added = post / late_source
    added.parent.mkdir(parents=True, exist_ok=True)
    added.write_bytes(b"added")

    batch_id = _batch(client, preview)
    assert _run_next(settings, batch_id)
    result = client.get(f"/api/media-organizer/batches/{batch_id}").json()
    assert result["summary"]["conflict_count"] == 1, result
    assert {path.relative_to(post).as_posix(): path.read_bytes() for path in post.rglob("*") if path.is_file()} == {
        **dict.fromkeys(sources, b"image"), late_source: b"added",
    }


@pytest.mark.parametrize(("filename", "luolcy"), [(".mov", False), (".MP4", True)])
def test_organizer_gives_a_video_named_only_by_its_extension_a_number(tmp_path, filename, luolcy):
    client, settings, root = _fixture(tmp_path)
    unit = (root / "2611/261123/作者/作品" if luolcy else settings.data_mount / "Else/作品")
    source = unit / "Other [1 5B]" / filename
    source.parent.mkdir(parents=True)
    source.write_bytes(b"video")
    target = unit / f"001{filename}"

    preview = _preview(client, settings, unit)
    row, = preview["units"]
    assert (row["status"], row["totals"]) == ("ready", {"P": 0, "V": 1, "Other": 0})
    assert {move["target"] for move in row["sample_moves"]} == {str(target)}
    batch_id = _batch(client, preview)
    assert _run_next(settings, batch_id)
    result = client.get(f"/api/media-organizer/batches/{batch_id}").json()
    assert result["summary"]["success_count"] == 1, result
    assert list(unit.iterdir()) == [target] and target.read_bytes() == b"video"
    assert _preview(client, settings, unit)["summary"]["ready_count"] == 0


def test_fantia_pair_resume_rechecks_a_retargeted_quarantine_link(tmp_path, monkeypatch):
    from app.batch import media_package_execution as engine

    client, settings, _ = _fixture(tmp_path)
    post = settings.data_mount / "Else/2611/261109/作者A/Fantia 合集/帖子"
    photo = post / "$1800_/cover.jpg"
    video = post / "$1800_🎬/clip.mp4"
    for path, content in [(photo, b"phot"), (video, b"clip")]:
        path.parent.mkdir(parents=True)
        path.write_bytes(content)
    isolated = settings.data_mount / "isolated"
    isolated.mkdir()
    quarantine = settings.data_mount / "quarantine-link"
    quarantine.symlink_to(isolated, target_is_directory=True)
    settings.quarantine_root = quarantine
    batch_id = _batch(client, _preview(client, settings, post))
    real_move = engine._move_one

    def stop_after_first_stage(row, **kwargs):
        assert row["source"] == str(photo)
        real_move(row, **kwargs)
        raise SystemExit("Worker stopped before staging the video")

    with monkeypatch.context() as patch:
        patch.setattr(engine, "_move_one", stop_after_first_stage)
        with pytest.raises(SystemExit):
            _run_next(settings, batch_id)
    quarantine.unlink()
    quarantine.symlink_to(video.parent, target_is_directory=True)

    db, sessions = create_engine_and_session(settings.database_path)
    try:
        recovered = recover_interrupted_jobs(db, sessions, worker_id="organizer-test-worker")
        assert recovered["recovered_requeued"] == 1
    finally:
        db.dispose()
    assert _run_next(settings, batch_id)
    summary = client.get(f"/api/media-organizer/batches/{batch_id}").json()["summary"]
    assert summary["conflict_count"] == 1, summary
    assert video.read_bytes() == b"clip"
    staged, = post.glob(".nfc-*/001.jpg")
    assert staged.read_bytes() == b"phot"


def test_grouped_batch_uses_sized_buckets_and_then_skips(tmp_path):
    client, settings, _ = _fixture(tmp_path)
    unit = settings.data_mount / "NO.001"
    misplaced = unit / "videos"
    misplaced.mkdir(parents=True)
    for index in range(201):
        (misplaced / f"image-{index:03d}.JPG").write_bytes(b"x")
    (unit / "clip.mp4").write_bytes(b"clip")
    (unit / "clip.srt").write_bytes(b"subtitle")
    preview = _preview(client, settings, unit)
    assert preview["summary"]["file_count"] == 203
    batch = _batch(client, preview)
    assert _run_next(settings, batch)
    report = client.get(f"/api/media-organizer/batches/{batch}").json()
    assert report["summary"]["success_count"] == 1, report
    assert set(path.name for path in unit.iterdir()) == {
        "P [200 200B]", "P_1 [1 1B]", "V [1 4B]", "Other [1 8B]",
    }
    assert len(list((unit / "P [200 200B]").iterdir())) == 200
    assert (unit / "P_1 [1 1B]" / "001.JPG").read_bytes() == b"x"
    assert (unit / "V [1 4B]" / "001.mp4").read_bytes() == b"clip"
    assert (unit / "Other [1 8B]" / "clip.srt").read_bytes() == b"subtitle"
    again = _preview(client, settings, unit)
    assert again["summary"]["already_organized_count"] == 1
    assert (again["summary"]["needed_moves"], again["summary"]["renamed_count"]) == (0, 0)


def test_completed_batch_reports_changed_dates_by_full_path_and_paginates_them(tmp_path):
    client, settings, _ = _fixture(tmp_path)
    root = settings.data_mount / "Else"
    luolcy = root / "Luolcy"
    scopes = (luolcy / "2611/261120", luolcy / "2610/261024", root / "2611/261123")
    for day in scopes:
        for name in ("作品甲", "作品乙"):
            unit = day / name
            unit.mkdir(parents=True)
            (unit / "封面.jpg").write_bytes(b"photo")
    skipped = root / "2611/261102/已整理"
    skipped.mkdir(parents=True)
    (skipped / "001.jpg").write_bytes(b"skip")

    preview = _preview(client, settings, root)
    batch_id = _batch(client, preview)
    assert _run_next(settings, batch_id)
    url = f"/api/media-organizer/batches/{batch_id}"
    response = client.get(url, params={"date_directory": str(scopes[2]), "page": 2, "page_size": 1})
    assert response.status_code == 200, response.text
    result = response.json()
    assert result["organized_months"] == [
        {"kind": "luolcy", "month": "2611", "directory": str(scopes[0].parent), "unit_count": 2,
         "days": [{"date": "261120", "directory": str(scopes[0]), "unit_count": 2}]},
        {"kind": "luolcy", "month": "2610", "directory": str(scopes[1].parent), "unit_count": 2,
         "days": [{"date": "261024", "directory": str(scopes[1]), "unit_count": 2}]},
        {"kind": "other", "month": "2611", "directory": str(scopes[2].parent), "unit_count": 2,
         "days": [{"date": "261123", "directory": str(scopes[2]), "unit_count": 2}]},
    ]
    assert result["filtered_total"] == 2
    assert len(result["items"]) == 1
    assert result["items"][0]["unit"].startswith(str(scopes[2]) + "/")
    assert result["summary"]["success_count"] == 6
    assert client.get(url, params={"date_directory": str(skipped.parent)}).json()["items"] == []


def test_full_rescan_compares_completed_batch_conflicts_to_new_preview(tmp_path):
    client, settings, _ = _fixture(tmp_path)
    root = settings.data_mount / "Else/2610"
    resolved, kept, added = (root / "261015" / name / "V" for name in ("作者甲", "作者乙", "作者丙"))
    ready = root / "NO.004"

    def occupy_target(unit):
        (unit / "Video").mkdir(parents=True)
        (unit / "001.mp4").write_bytes(b"old")
        (unit / "Video/001.mov").write_bytes(b"original")
        (unit / "002.MOV").mkdir()
        (unit / "002.MOV/001.mp4").write_bytes(b"separate")

    for unit in (resolved, kept):
        occupy_target(unit)
    ready.mkdir()
    (ready / "cover.jpg").write_bytes(b"photo")
    preview = _preview(client, settings, root)
    batch_id = _batch(client, preview)
    assert _run_next(settings, batch_id)
    (resolved / "002.MOV").rename(tmp_path / "retained-separate-directory")
    occupy_target(added)
    newest = _preview(client, settings, root)
    url = f"/api/media-organizer/batches/{batch_id}/rescan"
    params = {"preview_job_id": newest["job_id"]}
    comparison = client.get(url, params=params)
    assert comparison.status_code == 200, comparison.text
    result = comparison.json()
    assert result["counts"] == {"resolved": 1, "new": 1, "kept": 1}
    assert {row["unit"]: row["change"] for row in result["items"]} == {
        str(resolved): "resolved", str(kept): "kept", str(added): "new",
    }
    added_only = client.get(url, params={**params, "change_filter": "new", "page_size": 1}).json()
    assert added_only["filtered_total"] == 1
    assert added_only["items"][0]["unit"] == str(added)
    (added / "002.MOV").rename(tmp_path / "newly-resolved-target")
    later = _preview(client, settings, root)
    repeated = client.get(url, params={"preview_job_id": later["job_id"], "previous_preview_job_id": newest["job_id"]})
    assert repeated.status_code == 200, repeated.text
    assert repeated.json()["counts"] == {"resolved": 1, "new": 0, "kept": 1}
    assert repeated.json()["previous_finished_at"] == result["current_finished_at"]
    wrong_scope = _preview(client, settings, ready)
    assert client.get(url, params={"preview_job_id": wrong_scope["job_id"]}).status_code == 409


def test_running_preview_reports_real_scan_stage_directory_and_counts(tmp_path, monkeypatch):
    from itertools import count
    from types import SimpleNamespace

    from app.batch import media_organizer_jobs as jobs
    from app.batch import media_organizer_planner as planner

    client, settings, luolcy = _fixture(tmp_path)
    scope = settings.data_mount / "Else"
    ordinary = scope / "2611/261129/风景作品"
    package = luolcy / "2611/261129/作者/8G"
    for directory in (ordinary, package):
        directory.mkdir(parents=True)
        (directory / "封面.jpg").write_bytes(b"photo")
    queued = client.post("/api/media-organizer/previews", json={"selection": str(scope), "batch_flow": True})
    assert queued.status_code == 200, queued.text
    job_id = queued.json()["job_id"]
    url = f"/api/media-organizer/previews/{job_id}"
    assert client.get(url).json()["status"] == "queued"

    snapshots = {}
    heartbeat_clock = count()
    monkeypatch.setattr(jobs, "time", SimpleNamespace(monotonic=lambda: next(heartbeat_clock)))
    real_entries, real_row, real_report_file = planner._entries, jobs._preview_row, jobs._report_file

    def read_preview(phase):
        if phase not in snapshots:
            response = client.get(url)
            assert response.status_code == 200, response.text
            snapshots[phase] = response.json()

    def observe_entries(path, device):
        if path == scope:
            read_preview("semantic")
        return real_entries(path, device)

    def observe_row(record, report):
        if record["unit"] == str(package):
            read_preview("luolcy")
        return real_row(record, report)

    def observe_writing(path):
        if path.name == "summary.json":
            read_preview("writing")
        return real_report_file(path)

    monkeypatch.setattr(planner, "_entries", observe_entries)
    monkeypatch.setattr(jobs, "_preview_row", observe_row)
    monkeypatch.setattr(jobs, "_report_file", observe_writing)
    assert _run_next(settings, job_id)

    semantic, packages = snapshots["semantic"], snapshots["luolcy"]
    assert semantic["status"] == packages["status"] == "running"
    assert semantic["started_at"] and semantic["heartbeat_at"]
    assert semantic["progress"]["total"] == packages["progress"]["total"] == 0
    assert semantic["scan_progress"]["phase"] == "semantic"
    assert semantic["scan_progress"]["directory"] == str(scope)
    assert semantic["scan_progress"]["directories_scanned"] == 1
    assert packages["scan_progress"]["phase"] == "luolcy"
    assert packages["scan_progress"]["directory"] == str(package)
    assert packages["scan_progress"]["files_count"] >= 1
    assert packages["progress"]["current"] >= 1
    assert "等待" not in packages["progress"]["message"]
    assert snapshots["writing"]["scan_progress"]["phase"] == "writing"
    assert snapshots["writing"]["progress"]["total"] == 0

    completed = client.get(url).json()
    assert completed["status"] == "completed"
    assert completed["progress"]["current"] == completed["progress"]["total"] == completed["summary"]["unit_count"]
