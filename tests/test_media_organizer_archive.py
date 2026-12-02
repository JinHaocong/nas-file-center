"""Archive-layer recovery through the organizer preview and Worker."""

import errno
import json
import os
from pathlib import Path

import pytest

from app.db import create_engine_and_session
from app.tasks.recovery import recover_interrupted_jobs
from tests.test_media_organizer_batch import _batch, _preview, _run_next
from tests.test_media_package_execute_jobs import _fixture


def _put(path: Path, content: bytes = b"media") -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(content)


@pytest.mark.parametrize("with_volumes", [False, True])
def test_exact_duplicate_work_title_keeps_the_version_and_volume_boundaries(tmp_path, with_volumes):
    client, settings, _ = _fixture(tmp_path)
    author = settings.data_mount / "Else/2608/260806/作者"
    outer = author / ("特辑2 [2P+3V]" if with_volumes else "线下拍摄-无修无水印[1V]")
    inner = outer / outer.name
    _put(inner / "001.mp4", b"main")
    if with_volumes:
        for volume in ("1", "2"):
            _put(inner / volume / "P [1 1B]/001.jpg", b"p")
            _put(inner / volume / "V [1 1B]/001.mp4", b"v")
    separate = author / "线下拍摄-加长版[1V]/001.mp4"
    _put(separate, b"different version")

    preview = _preview(client, settings, author)
    assert preview["summary"]["ready_count"] == 1
    if with_volumes:
        row, = [row for row in preview["units"] if row["status"] == "ready"]
        response = client.get(f"/api/media-organizer/previews/{preview['job_id']}/directory-flows",
                              params={"unit": row["unit"], "cursor": row["mapping_cursor"]})
        assert response.status_code == 200, response.text
        assert {(edge["source"], edge["target"]): edge["counts"] for edge in response.json()["relations"]} == {
            (str(inner / "1"), str(outer / "1")): {"Directory": 1},
            (str(inner / "2"), str(outer / "2")): {"Directory": 1},
            (str(inner), str(outer)): {"V": 1},
        }
    job_id = _batch(client, preview)
    assert _run_next(settings, job_id)
    result = client.get(f"/api/media-organizer/batches/{job_id}").json()
    assert result["summary"]["success_count"] == 1, result
    assert (outer / "001.mp4").read_bytes() == b"main"
    assert not inner.exists()
    assert separate.read_bytes() == b"different version"
    if with_volumes:
        for volume in ("1", "2"):
            assert (outer / volume / "P [1 1B]/001.jpg").read_bytes() == b"p"
            assert (outer / volume / "V [1 1B]/001.mp4").read_bytes() == b"v"
    rescan = _preview(client, settings, author)
    assert rescan["summary"]["ready_count"] == rescan["summary"]["blocked_count"] == 0


def test_published_picture_buckets_lift_whole_without_absorbing_neighboring_media(tmp_path):
    client, settings, _ = _fixture(tmp_path)
    author = settings.data_mount / "Else/2604/260430/作者"
    shell = author / "图"
    for index in range(1, 201):
        _put(shell / f"P [200 200B]/{index:03}.jpg", b"p")
    _put(shell / "P_1 [1 1B]/001.jpg", b"q")
    _put(author / "001.mp4", b"separate video")
    _put(author / "独立拍摄/001.mp4", b"separate work")
    bucket_id = (shell / "P [200 200B]").stat().st_ino

    preview = _preview(client, settings, author)
    assert preview["summary"]["ready_count"] == 1
    assert preview["summary"]["file_count"] == 203
    job_id = _batch(client, preview)
    assert _run_next(settings, job_id)
    result = client.get(f"/api/media-organizer/batches/{job_id}").json()
    assert result["summary"]["success_count"] == 1, result
    assert not shell.exists()
    assert (author / "P [200 200B]").stat().st_ino == bucket_id
    assert (author / "P_1 [1 1B]/001.jpg").read_bytes() == b"q"
    assert (author / "001.mp4").read_bytes() == b"separate video"
    assert (author / "独立拍摄/001.mp4").read_bytes() == b"separate work"
    rescan = _preview(client, settings, author)
    assert rescan["summary"]["ready_count"] == rescan["summary"]["blocked_count"] == 0


@pytest.mark.parametrize("late_target", ["P [1 1B]/occupant.txt", "another.jpg"])
def test_picture_bucket_lift_rejects_photos_added_after_preview(tmp_path, late_target):
    client, settings, _ = _fixture(tmp_path)
    author = settings.data_mount / "Else/2604/260430/作者"
    source = author / "图/P [1 1B]/001.jpg"
    _put(source, b"p")
    report = _preview(client, settings, author)
    assert report["summary"]["ready_count"] == 1
    _put(author / late_target, b"do not overwrite")

    job_id = _batch(client, report)
    assert _run_next(settings, job_id)
    result = client.get(f"/api/media-organizer/batches/{job_id}").json()
    assert result["summary"]["conflict_count"] == 1, result
    assert (author / late_target).read_bytes() == b"do not overwrite"
    assert source.read_bytes() == b"p"


@pytest.mark.parametrize("nested_volumes", [False, True])
def test_structural_lift_publishes_tree_when_fuse_cannot_rename_directories(tmp_path, monkeypatch, nested_volumes):
    from app.batch import media_organizer_archive

    client, settings, _ = _fixture(tmp_path)
    settings.media_package_fuse_compat_enabled = True
    author = settings.data_mount / "Else/2604/260430/作者"
    if nested_volumes:
        target = author / "特辑 [2P+3V]"
        wrapper = target / target.name
        payloads = {"1/P [1 1B]/001.jpg": b"p", "2/P [1 1B]/001.jpg": b"q", "001.mp4": b"v",
                    "1/V [1 1B]/001.mp4": b"v", "2/V [1 1B]/001.mp4": b"w"}
    else:
        target, wrapper = author, author / "图"
        payloads = {f"P [200 200B]/{index:03}.jpg": b"p" for index in range(1, 201)}
        payloads["P_1 [1 1B]/001.jpg"] = b"q"
        _put(author / "001.mp4", b"separate video")
        _put(author / "独立拍摄/001.mp4", b"separate work")
    for name, payload in payloads.items():
        _put(wrapper / name, payload)
    original_inodes = {name: (wrapper / name).stat().st_ino for name in payloads}
    report = _preview(client, settings, author)
    assert report["summary"]["ready_count"] == 1

    def unsupported(*args):
        raise OSError(errno.EOPNOTSUPP, "FUSE has no atomic directory rename")

    monkeypatch.setattr(media_organizer_archive, "rename_noreplace_at", unsupported)
    monkeypatch.setattr(media_organizer_archive, "probe_directory_rename_noreplace_compat_at", lambda *args: False)
    job_id = _batch(client, report)
    assert _run_next(settings, job_id)
    result = client.get(f"/api/media-organizer/batches/{job_id}").json()
    assert result["summary"]["success_count"] == 1, result
    assert not wrapper.exists()
    if not nested_volumes:
        payloads.update({"001.mp4": b"separate video", "独立拍摄/001.mp4": b"separate work"})
    assert {path.relative_to(target).as_posix(): path.read_bytes()
            for path in target.rglob("*") if path.is_file()} == payloads
    assert {name: (target / name).stat().st_ino for name in original_inodes} == original_inodes
    rescan = _preview(client, settings, author)
    assert rescan["summary"]["ready_count"] == rescan["summary"]["blocked_count"] == 0


@pytest.mark.parametrize("interruption", ["link", "unlink", "rmdir"])
def test_fuse_tree_lift_recovers_links_and_source_retirement(tmp_path, monkeypatch, interruption):
    from app.batch import media_organizer_archive

    client, settings, _ = _fixture(tmp_path)
    settings.media_package_fuse_compat_enabled = True
    outer = settings.data_mount / "作者/特辑 [2P]"
    wrapper = outer / outer.name
    _put(wrapper / "1/001.jpg", b"first")
    _put(wrapper / "2/001.jpg", b"second")
    original = (wrapper / "1/001.jpg").stat().st_ino
    preview = _preview(client, settings, outer)
    job_id = _batch(client, preview)

    def unsupported(*args):
        raise OSError(errno.EOPNOTSUPP, "FUSE has no atomic directory rename")

    monkeypatch.setattr(media_organizer_archive, "rename_noreplace_at", unsupported)
    monkeypatch.setattr(media_organizer_archive, "probe_directory_rename_noreplace_compat_at", lambda *args: False)
    filesystem_call = getattr(os, interruption)

    def interrupt(*args, **kwargs):
        name = "1" if interruption == "rmdir" else "001.jpg"
        if args[0] == name:
            filesystem_call(*args, **kwargs)
            raise SystemExit("interrupted tree lift")
        return filesystem_call(*args, **kwargs)

    with monkeypatch.context() as cut_power:
        cut_power.setattr(os, interruption, interrupt)
        with pytest.raises(SystemExit, match="interrupted tree lift"):
            _run_next(settings, job_id)
    assert (outer / "1/001.jpg").stat().st_ino == original
    assert (wrapper / "1/001.jpg").exists() == (interruption == "link")
    assert (wrapper / "1").exists() == (interruption != "rmdir")
    assert (wrapper / "2/001.jpg").read_bytes() == b"second"

    engine, sessions = create_engine_and_session(settings.database_path)
    try:
        assert recover_interrupted_jobs(engine, sessions, worker_id="organizer-test-worker")["recovered_requeued"] == 1
    finally:
        engine.dispose()

    assert _run_next(settings, job_id)
    result = client.get(f"/api/media-organizer/batches/{job_id}").json()
    assert result["summary"]["success_count"] == 1, result
    assert not wrapper.exists()
    assert sorted(path.relative_to(outer).as_posix() for path in outer.rglob("*") if path.is_file()) == [
        "1/001.jpg", "2/001.jpg",
    ]
    assert (outer / "1/001.jpg").read_bytes() == b"first"
    assert (outer / "2/001.jpg").read_bytes() == b"second"


def test_fuse_tree_lift_does_not_adopt_an_empty_target_created_during_publication(tmp_path, monkeypatch):
    from app.batch import media_organizer_archive

    client, settings, _ = _fixture(tmp_path)
    settings.media_package_fuse_compat_enabled = True
    outer = settings.data_mount / "作者/特辑 [2P]"
    wrapper = outer / outer.name
    _put(wrapper / "1/001.jpg", b"first")
    _put(wrapper / "2/001.jpg", b"second")
    job_id = _batch(client, _preview(client, settings, outer))

    def unsupported(*args):
        raise OSError(errno.EOPNOTSUPP, "FUSE has no atomic directory rename")

    mkdir = os.mkdir
    foreign = []

    def add_foreign_target(name, *args, **kwargs):
        if name == "1" and kwargs.get("dir_fd") is not None:
            mkdir(name, *args, **kwargs)
            foreign.append((outer / "1").stat().st_ino)
        return mkdir(name, *args, **kwargs)

    monkeypatch.setattr(media_organizer_archive, "rename_noreplace_at", unsupported)
    monkeypatch.setattr(media_organizer_archive, "probe_directory_rename_noreplace_compat_at", lambda *args: False)
    monkeypatch.setattr(os, "mkdir", add_foreign_target)
    assert _run_next(settings, job_id)
    result = client.get(f"/api/media-organizer/batches/{job_id}").json()
    assert result["summary"]["conflict_count"] == 1, result
    assert foreign == [(outer / "1").stat().st_ino]
    assert not list((outer / "1").iterdir())
    assert (wrapper / "1/001.jpg").read_bytes() == b"first"
    assert (wrapper / "2/001.jpg").read_bytes() == b"second"


@pytest.mark.parametrize("scenario", ["live", "resume", "empty_target", "changed_file", "changed_witness"])
def test_fuse_tree_lift_rechecks_the_frozen_files_when_the_target_inode_drifts(tmp_path, monkeypatch, scenario):
    from app.batch import media_organizer_archive, media_organizer_tree_lift

    client, settings, _ = _fixture(tmp_path)
    settings.media_package_fuse_compat_enabled = True
    outer = settings.data_mount / "作者/特辑 [2P]"
    wrapper = outer / outer.name
    _put(wrapper / "1/001.jpg", b"first")
    _put(wrapper / "2/001.jpg", b"second")
    original = (wrapper / "1/001.jpg").stat().st_ino
    job_id = _batch(client, _preview(client, settings, outer))
    inode_aliases = set()
    identity = media_organizer_tree_lift._identity
    link = os.link

    def unsupported(*args):
        raise OSError(errno.EOPNOTSUPP, "FUSE has no atomic directory rename")

    def live_identity(info):
        device, inode = identity(info)
        return [device, inode + 10**19 if (device, inode) in inode_aliases else inode]

    def link_with_reported_inode_change(source, target, *args, **kwargs):
        link(source, target, *args, **kwargs)
        if source == target == "001.jpg" and kwargs.get("dst_dir_fd") is not None:
            inode_aliases.add(tuple(identity(os.fstat(kwargs["dst_dir_fd"]))))
            if scenario != "live":
                raise SystemExit("interrupted after target inode changed")

    monkeypatch.setattr(media_organizer_archive, "rename_noreplace_at", unsupported)
    monkeypatch.setattr(media_organizer_archive, "probe_directory_rename_noreplace_compat_at", lambda *args: False)
    monkeypatch.setattr(media_organizer_tree_lift, "_identity", live_identity)
    if scenario != "live":
        with monkeypatch.context() as first_run:
            first_run.setattr(os, "link", link_with_reported_inode_change)
            with pytest.raises(SystemExit, match="interrupted after target inode changed"):
                _run_next(settings, job_id)
        target = outer / "1/001.jpg"
        if scenario in {"empty_target", "changed_file"}:
            target.unlink()
        if scenario == "changed_file":
            target.write_bytes(b"foreign")
        if scenario == "changed_witness":
            witness = target.parent / ".nfc-lift-owner.json"
            binding = json.loads(witness.read_bytes())
            binding[1] = "another-bucket"
            witness.write_text(json.dumps(binding, separators=(",", ":")), encoding="utf-8")
        engine, sessions = create_engine_and_session(settings.database_path)
        try:
            assert recover_interrupted_jobs(engine, sessions, worker_id="organizer-test-worker")["recovered_requeued"] == 1
        finally:
            engine.dispose()
        assert _run_next(settings, job_id)
    else:
        monkeypatch.setattr(os, "link", link_with_reported_inode_change)
        assert _run_next(settings, job_id)

    result = client.get(f"/api/media-organizer/batches/{job_id}").json()
    if scenario not in {"live", "resume"}:
        assert result["summary"]["conflict_count"] == 1, result["items"]
        assert (wrapper / "1/001.jpg").read_bytes() == b"first"
        assert (wrapper / "2/001.jpg").read_bytes() == b"second"
        assert (outer / "1/.nfc-lift-owner.json").exists()
        if scenario == "changed_file":
            assert (outer / "1/001.jpg").read_bytes() == b"foreign"
        elif scenario == "empty_target":
            assert not (outer / "1/001.jpg").exists()
        else:
            assert (outer / "1/001.jpg").stat().st_ino == original
        return
    assert result["summary"]["success_count"] == 1, result["items"]
    assert not wrapper.exists()
    assert (outer / "1/001.jpg").stat().st_ino == original
    assert (outer / "1/001.jpg").read_bytes() == b"first"
    assert (outer / "2/001.jpg").read_bytes() == b"second"
    assert not list(outer.rglob(".nfc-lift-owner.json"))


def test_duplicate_work_volume_lift_resumes_an_interrupted_video_hardlink(tmp_path, monkeypatch):
    from app.batch import media_package_execution

    client, settings, _ = _fixture(tmp_path)
    outer = settings.data_mount / "作者/特辑 [2P+1V]"
    inner = outer / outer.name
    _put(inner / "1/001.jpg", b"p")
    _put(inner / "2/001.jpg", b"q")
    source, target = inner / "001.mp4", outer / "001.mp4"
    _put(source, b"video")
    preview = _preview(client, settings, outer)
    assert preview["summary"]["ready_count"] == 1
    job_id = _batch(client, preview)
    link = os.link
    open_folder = media_package_execution._open_folder

    def unsupported_rename(*args):
        raise OSError(errno.EOPNOTSUPP, "simulated native file rename unavailable")

    def interrupt_after_video_link(src, dst, *args, **kwargs):
        link(src, dst, *args, **kwargs)
        if src == dst == source.name:
            raise SystemExit("video linked before source retirement")

    def refuse_reopened_parents(path):
        assert path not in {outer, inner}, "The lift must reuse the checked directory descriptors"
        return open_folder(path)

    monkeypatch.setattr(media_package_execution, "rename_noreplace_at", unsupported_rename)
    monkeypatch.setattr(media_package_execution, "_open_folder", refuse_reopened_parents)
    with monkeypatch.context() as patch:
        patch.setattr(os, "link", interrupt_after_video_link)
        with pytest.raises(SystemExit, match="video linked"):
            _run_next(settings, job_id)
    assert source.stat().st_ino == target.stat().st_ino
    engine, sessions = create_engine_and_session(settings.database_path)
    try:
        assert recover_interrupted_jobs(engine, sessions, worker_id="organizer-test-worker")["recovered_requeued"] == 1
    finally:
        engine.dispose()

    assert _run_next(settings, job_id)
    result = client.get(f"/api/media-organizer/batches/{job_id}").json()
    assert result["summary"]["success_count"] == 1, result
    assert not inner.exists()
    assert target.read_bytes() == b"video"
    assert (outer / "1/001.jpg").read_bytes() == b"p"
    assert (outer / "2/001.jpg").read_bytes() == b"q"


def test_repeated_archive_promotes_whole_children_after_media_organization(tmp_path):
    client, settings, _ = _fixture(tmp_path)
    archive = settings.data_mount / "Else/2610/261001/作者/260617/old"
    wrapper = archive / "old"
    _put(wrapper / "部分下载/独立作品/封面.jpg", b"picture")
    _put(wrapper / "另一套/clip.mp4", b"movie")
    _put(archive / "独立旧合集/001.jpg", b"existing")

    report = _preview(client, settings, archive.parent)
    assert [r["unit"] for r in report["units"] if r["status"] == "ready"] == [
        str(wrapper / "另一套"), str(wrapper / "部分下载/独立作品"), str(wrapper),
    ]
    assert report["summary"]["file_count"] == 3
    structural, = (row for row in report["units"] if row["unit"] == str(wrapper))
    assert structural["sample_moves"] == [
        {"source": str(wrapper / child), "target": str(archive / child), "target_name": child,
         "kind": "Directory", "bytes": 0} for child in ("另一套", "部分下载")
    ]
    job_id = _batch(client, report)
    assert _run_next(settings, job_id)
    result = client.get(f"/api/media-organizer/batches/{job_id}").json()
    assert result["summary"]["success_count"] == 3, result
    assert (archive / "部分下载/独立作品/001.jpg").read_bytes() == b"picture"
    assert (archive / "另一套/001.mp4").read_bytes() == b"movie"
    assert (archive / "独立旧合集/001.jpg").read_bytes() == b"existing"
    assert not wrapper.exists()
    assert _preview(client, settings, archive.parent)["summary"]["ready_count"] == 0


@pytest.mark.parametrize("late_name", ["作品A", "作品a", "café", "cafe\u0301"])
def test_archive_rejects_late_targets_with_exact_or_folded_names(tmp_path, late_name):
    client, settings, _ = _fixture(tmp_path)
    archive = settings.data_mount / "old"
    wrapper = archive / "old"
    for name in ("作品A", "café"):
        _put(wrapper / name / "001.jpg", name.encode())
    report = _preview(client, settings, archive)
    assert report["summary"]["ready_count"] == 1
    _put(archive / late_name / "occupant.txt", b"do not overwrite")

    job_id = _batch(client, report)
    assert _run_next(settings, job_id)
    result = client.get(f"/api/media-organizer/batches/{job_id}").json()
    assert result["summary"]["conflict_count"] == 1, result
    assert (archive / late_name / "occupant.txt").read_bytes() == b"do not overwrite"
    assert (wrapper / "作品A/001.jpg").read_bytes() == "作品A".encode()
    assert (wrapper / "café/001.jpg").read_bytes() == "café".encode()


@pytest.mark.parametrize("blocked_by", ["direct-file", "symlink", "selection"])
def test_archive_wrapper_cannot_escape_boundaries(tmp_path, blocked_by):
    client, settings, _ = _fixture(tmp_path)
    archive = settings.data_mount / "old"
    wrapper = archive / "old"
    _put(wrapper / "作品A/001.jpg")
    if blocked_by == "direct-file":
        _put(wrapper / "保留说明.txt")
    if blocked_by == "symlink":
        target = settings.data_mount / "其他目录"
        target.mkdir()
        (wrapper / "作品A/不移动").symlink_to(target, target_is_directory=True)

    preview = _preview(client, settings, wrapper if blocked_by == "selection" else archive)
    assert all(row["operation"] != "promote_repeated_archive_children" for row in preview["units"])
    assert (wrapper / "作品A/001.jpg").read_bytes() == b"media"


@pytest.mark.parametrize("edit_published_child", [False, True])
def test_archive_resumes_after_its_first_directory_was_published(tmp_path, monkeypatch, edit_published_child):
    from app.batch import media_organizer_archive as implementation

    client, settings, _ = _fixture(tmp_path)
    archive = settings.data_mount / "old"
    wrapper = archive / "old"
    _put(wrapper / "first/001.jpg", b"first")
    _put(wrapper / "second/001.jpg", b"second")
    report = _preview(client, settings, archive)
    assert report["summary"]["ready_count"] == 1
    job_id = _batch(client, report)
    rename = implementation.rename_noreplace_at

    def stop_after_first_move(*args):
        rename(*args)
        raise SystemExit("interruption after publication")

    with monkeypatch.context() as mock:
        mock.setattr(implementation, "rename_noreplace_at", stop_after_first_move)
        with pytest.raises(SystemExit, match="interruption"):
            _run_next(settings, job_id)

    assert (archive / "first/001.jpg").read_bytes() == b"first"
    assert (wrapper / "second/001.jpg").read_bytes() == b"second"
    if edit_published_child:
        _put(archive / "first/unseen.jpg", b"not included in the confirmed batch")
    engine, sessions = create_engine_and_session(settings.database_path)
    try:
        recovery = recover_interrupted_jobs(engine, sessions, worker_id="organizer-test-worker")
        assert recovery["recovered_requeued"] == 1, recovery
    finally:
        engine.dispose()
    assert _run_next(settings, job_id)
    result = client.get(f"/api/media-organizer/batches/{job_id}").json()
    if edit_published_child:
        assert result["summary"]["conflict_count"] == 1, result
        assert (archive / "first/unseen.jpg").read_bytes() == b"not included in the confirmed batch"
        assert (wrapper / "second/001.jpg").read_bytes() == b"second"
        assert not (archive / "second").exists()
        return
    assert result["summary"]["success_count"] == 1, result
    assert (archive / "first/001.jpg").read_bytes() == b"first"
    assert (archive / "second/001.jpg").read_bytes() == b"second"
    assert not wrapper.exists()


@pytest.mark.parametrize("change", ["add", "remove", "replace"])
def test_archive_rejects_a_changed_file_inventory_at_freeze(tmp_path, change):
    client, settings, _ = _fixture(tmp_path)
    archive = settings.data_mount / "old"
    wrapper = archive / "old"
    existing = wrapper / "first/001.jpg"
    _put(existing, b"existing")
    report = _preview(client, settings, archive)
    assert report["summary"]["ready_count"] == 1
    extra = wrapper / "first/unseen.jpg"
    if change == "add":
        _put(extra, b"new")
    elif change == "remove":
        existing.unlink()
    else:
        _put(extra, b"same size")
        extra.replace(existing)
    job_id = _batch(client, report)

    assert _run_next(settings, job_id)

    result = client.get(f"/api/media-organizer/batches/{job_id}").json()
    assert result["summary"]["conflict_count"] == 1, result
    assert (wrapper / "first").is_dir()
    assert not (archive / "first").exists()
    if change == "add":
        assert extra.read_bytes() == b"new"
    if change == "remove":
        assert not existing.exists()
    if change == "replace":
        assert existing.read_bytes() == b"same size"


def test_archive_stays_in_place_when_a_preceding_descendant_plan_conflicts(tmp_path):
    client, settings, _ = _fixture(tmp_path)
    archive = settings.data_mount / "old"
    wrapper = archive / "old"
    path = wrapper / "first/old-name.jpg"
    _put(path)
    report = _preview(client, settings, archive)
    assert report["summary"]["ready_count"] == 2
    _put(path, b"changed after the media preview")

    job_id = _batch(client, report)
    assert _run_next(settings, job_id)
    result = client.get(f"/api/media-organizer/batches/{job_id}").json()
    assert result["summary"]["conflict_count"] == 1, result
    assert result["summary"]["skipped_count"] == 1, result
    assert "子目录" in result["items"][-1]["reason"]
    assert path.read_bytes() == b"changed after the media preview"
    assert not (archive / "first").exists()


def test_archive_rechecks_target_after_fuse_capability_probe(tmp_path, monkeypatch):
    from app.batch import media_organizer_archive as implementation

    client, settings, _ = _fixture(tmp_path)
    settings.media_package_fuse_compat_enabled = True
    archive = settings.data_mount / "old"
    wrapper = archive / "old"
    _put(wrapper / "first/001.jpg", b"first")
    report = _preview(client, settings, archive)
    job_id = _batch(client, report)

    def unsupported(*args):
        raise OSError(errno.EOPNOTSUPP, "simulated native rename unavailable")

    def probe(*args):
        _put(archive / "first/foreign.txt", b"do not overwrite")
        return True

    monkeypatch.setattr(implementation, "rename_noreplace_at", unsupported)
    monkeypatch.setattr(implementation, "probe_directory_rename_noreplace_compat_at", probe)
    assert _run_next(settings, job_id)
    result = client.get(f"/api/media-organizer/batches/{job_id}").json()
    assert result["summary"]["conflict_count"] == 1, result
    assert (wrapper / "first/001.jpg").read_bytes() == b"first"
    assert (archive / "first/foreign.txt").read_bytes() == b"do not overwrite"
