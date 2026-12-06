"""Album execution protects frozen files, numbered buckets, and pair boundaries."""
from __future__ import annotations

import errno
import os
from pathlib import Path

import pytest


def _identity(path: Path) -> list[int]:
    identity = path.stat()
    return [identity.st_dev, identity.st_ino, identity.st_size, identity.st_mtime_ns]


def _write(path: Path, data: bytes) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    return path


def _move(root: Path, source: str, target: str, data: bytes, *, pair: str | None = None) -> dict:
    return {
        "source": source,
        "target": target,
        "kind": "live" if pair else "P",
        "identity": _identity(_write(root / source, data)),
        "pair_id": pair,
    }


def _execute(root: Path, plan: dict, journal: Path, *, allow_fuse_compat: bool = False) -> None:
    from app.batch.album_organizer_execution import execute_album_month

    execute_album_month(root, {"month": "2026-12", "bucket_renames": [], **plan}, journal,
                        checkpoint=lambda: None, allow_fuse_compat=allow_fuse_compat)


def test_append_updates_bucket_label_and_leaves_unselected_inbox_files(tmp_path):
    root = tmp_path / "album"
    old = _write(root / "2026-12/P [1 4B]/001.JPG", b"kept")
    pending = _write(root / "最近项目/missing-pair.HEIC", b"review")
    plan = {
        "moves": [_move(root, "最近项目/upload/new.jpg", "2026-12/P [2 7B]/002.jpg", b"new")],
        "bucket_renames": [{
            "source": "2026-12/P [1 4B]", "target": "2026-12/P [2 7B]",
            "identity": _identity(old.parent)[:2], "entries": {old.name: _identity(old)},
        }],
    }

    _execute(root, plan, tmp_path / "journal")
    _execute(root, plan, tmp_path / "journal")

    assert (root / "2026-12/P [2 7B]/001.JPG").read_bytes() == b"kept"
    assert (root / "2026-12/P [2 7B]/002.jpg").read_bytes() == b"new"
    assert not old.parent.exists()
    assert not (root / "最近项目/upload/new.jpg").exists()
    assert pending.read_bytes() == b"review"
    assert (root / "最近项目").is_dir()


def test_pair_with_foreign_destination_preserves_both_sources(tmp_path):
    root = tmp_path / "album"
    moves = [
        _move(root, "最近项目/p.HEIC", "2026-12/实况照片/001.HEIC", b"photo", pair="pair"),
        _move(root, "最近项目/v.MOV", "2026-12/实况照片/001.MOV", b"video", pair="pair"),
    ]
    foreign = _write(root / moves[1]["target"], b"foreign")

    with pytest.raises((OSError, ValueError)):
        _execute(root, {"moves": moves}, tmp_path / "journal")

    assert foreign.read_bytes() == b"foreign"
    assert (root / moves[0]["source"]).read_bytes() == b"photo"
    assert (root / moves[1]["source"]).read_bytes() == b"video"
    assert not (root / moves[0]["target"]).exists()


def test_interrupted_pair_publication_retries_without_retiring_either_source_early(tmp_path, monkeypatch):
    root = tmp_path / "album"
    moves = [
        _move(root, "最近项目/p.HEIC", "2026-12/实况照片/001.HEIC", b"photo", pair="pair"),
        _move(root, "最近项目/v.MOV", "2026-12/实况照片/001.MOV", b"video", pair="pair"),
    ]

    class InterruptedProcess(BaseException):
        pass

    real_link = os.link

    def interrupt_second(source, target, *args, **kwargs):
        if str(target) == "001.MOV":
            raise InterruptedProcess
        return real_link(source, target, *args, **kwargs)

    with monkeypatch.context() as scoped:
        scoped.setattr(os, "link", interrupt_second)
        with pytest.raises(InterruptedProcess):
            _execute(root, {"moves": moves}, tmp_path / "journal")
    assert (root / moves[0]["source"]).read_bytes() == b"photo"
    assert (root / moves[1]["source"]).read_bytes() == b"video"

    _execute(root, {"moves": moves}, tmp_path / "journal")

    assert (root / moves[0]["target"]).read_bytes() == b"photo"
    assert (root / moves[1]["target"]).read_bytes() == b"video"
    assert not (root / moves[0]["source"]).exists()
    assert not (root / moves[1]["source"]).exists()


def test_unsupported_native_bucket_move_permits_verified_fallback_only_with_opt_in(tmp_path, monkeypatch):
    from app.batch import album_organizer_execution as execution

    root = tmp_path / "album"
    old = _write(root / "2026-12/P [1 4B]/001.JPG", b"kept")
    plan = {
        "moves": [_move(root, "最近项目/new.jpg", "2026-12/P [2 7B]/002.jpg", b"new")],
        "bucket_renames": [{
            "source": "2026-12/P [1 4B]", "target": "2026-12/P [2 7B]",
            "identity": _identity(old.parent)[:2], "entries": {old.name: _identity(old)},
        }],
    }

    def unsupported(*args, **kwargs):
        raise OSError(errno.EOPNOTSUPP, "rename unavailable")

    monkeypatch.setattr(execution, "rename_noreplace_at", unsupported)
    with pytest.raises((OSError, ValueError)):
        _execute(root, plan, tmp_path / "journal")
    assert old.read_bytes() == b"kept"
    assert (root / "最近项目/new.jpg").read_bytes() == b"new"

    _execute(root, plan, tmp_path / "journal", allow_fuse_compat=True)
    assert (root / "2026-12/P [2 7B]/001.JPG").read_bytes() == b"kept"
    assert not old.parent.exists()


def test_pair_link_error_rolls_back_its_new_target_and_retains_both_sources(tmp_path, monkeypatch):
    root = tmp_path / "album"
    moves = [
        _move(root, "最近项目/p.HEIC", "2026-12/实况照片/001.HEIC", b"photo", pair="pair"),
        _move(root, "最近项目/v.MOV", "2026-12/实况照片/001.MOV", b"video", pair="pair"),
    ]
    real_link = os.link

    def fail_second(source, target, *args, **kwargs):
        if target == "001.MOV":
            raise OSError(errno.EIO, "disk error")
        return real_link(source, target, *args, **kwargs)

    with monkeypatch.context() as scoped:
        scoped.setattr(os, "link", fail_second)
        with pytest.raises(OSError):
            _execute(root, {"moves": moves}, tmp_path / "journal")

    assert all((root / row["source"]).is_file() for row in moves)
    assert all(not (root / row["target"]).exists() for row in moves)


def test_resume_refuses_replaced_bucket_before_moving_later_file(tmp_path, monkeypatch):
    from app.batch import album_organizer_execution as execution

    root = tmp_path / "album"
    moves = [
        _move(root, "最近项目/one.jpg", "2026-12/P [1 3B]/001.jpg", b"one"),
        _move(root, "最近项目/two.jpg", "2026-12/P_1 [1 3B]/001.jpg", b"two"),
    ]
    real_save = execution._Journal.save

    def interrupt_next_step(journal, name, value):
        if name == "000001.json":
            raise RuntimeError("interrupted between groups")
        real_save(journal, name, value)

    with monkeypatch.context() as scoped:
        scoped.setattr(execution._Journal, "save", interrupt_next_step)
        with pytest.raises(RuntimeError, match="between groups"):
            _execute(root, {"moves": moves}, tmp_path / "journal")
    bucket = root / "2026-12/P [1 3B]"
    bucket.rename(bucket.with_name("replaced"))
    foreign = _write(bucket / "alien.jpg", b"untouched")

    with pytest.raises(ValueError):
        _execute(root, {"moves": moves}, tmp_path / "journal")

    assert (root / moves[1]["source"]).read_bytes() == b"two"
    assert not (root / moves[1]["target"]).exists()
    assert foreign.read_bytes() == b"untouched"


def test_pair_is_already_complete_at_destination_if_retirement_is_interrupted(tmp_path, monkeypatch):
    root = tmp_path / "album"
    moves = [
        _move(root, "最近项目/p.HEIC", "2026-12/实况照片/001.HEIC", b"photo", pair="pair"),
        _move(root, "最近项目/v.MOV", "2026-12/实况照片/001.MOV", b"video", pair="pair"),
    ]
    real_unlink = os.unlink

    class InterruptedProcess(BaseException):
        pass

    def interrupt_second(path, *args, **kwargs):
        if path == "v.MOV":
            raise InterruptedProcess
        return real_unlink(path, *args, **kwargs)

    with monkeypatch.context() as scoped:
        scoped.setattr(os, "unlink", interrupt_second)
        with pytest.raises(InterruptedProcess):
            _execute(root, {"moves": moves}, tmp_path / "journal")

    assert not (root / moves[0]["source"]).exists()
    assert (root / moves[1]["source"]).read_bytes() == b"video"
    assert (root / moves[0]["target"]).read_bytes() == b"photo"
    assert (root / moves[1]["target"]).read_bytes() == b"video"

    _execute(root, {"moves": moves}, tmp_path / "journal")

    assert not (root / moves[1]["source"]).exists()
    assert (root / moves[1]["target"]).read_bytes() == b"video"


def test_frozen_existing_live_bucket_rejects_late_external_addition(tmp_path):
    root = tmp_path / "album"
    existing = _write(root / "2026-12/实况照片/001.HEIC", b"existing")
    directory = existing.parent
    moves = [
        _move(root, "最近项目/p.HEIC", "2026-12/实况照片/002.HEIC", b"photo", pair="pair"),
        _move(root, "最近项目/v.MOV", "2026-12/实况照片/002.MOV", b"video", pair="pair"),
    ]
    plan = {
        "moves": moves,
        "destination_directories": {
            "2026-12/实况照片": {
                "identity": _identity(directory)[:2], "entries": {existing.name: _identity(existing)},
            },
        },
    }
    added = _write(directory / "004.HEIC", b"concurrent")

    with pytest.raises(ValueError):
        _execute(root, plan, tmp_path / "journal")

    assert added.read_bytes() == b"concurrent"
    assert all((root / move["source"]).is_file() for move in moves)
    assert all(not (root / move["target"]).exists() for move in moves)


def test_changed_source_during_append_preserves_original_bucket_label(tmp_path, monkeypatch):
    from app.batch import album_organizer_execution as execution

    root = tmp_path / "album"
    old = _write(root / "2026-12/P [1 4B]/001.JPG", b"kept")
    move = _move(root, "最近项目/new.jpg", "2026-12/P [2 7B]/002.jpg", b"new")
    incoming = root / move["source"]
    plan = {
        "moves": [move],
        "bucket_renames": [{
            "source": "2026-12/P [1 4B]", "target": "2026-12/P [2 7B]",
            "identity": _identity(old.parent)[:2], "entries": {old.name: _identity(old)},
        }],
    }
    real_save = execution._Journal.save

    def replace_after_preflight(journal, name, value):
        real_save(journal, name, value)
        if name == "scope.json":
            incoming.write_bytes(b"changed after preview")

    monkeypatch.setattr(execution._Journal, "save", replace_after_preflight)

    with pytest.raises(ValueError):
        _execute(root, plan, tmp_path / "journal")

    assert old.read_bytes() == b"kept"
    assert incoming.read_bytes() == b"changed after preview"
    assert not (root / "2026-12/P [2 7B]").exists()


@pytest.mark.parametrize("fuse", [False, True], ids=["stable-inode", "fuse-inode-drift"])
def test_interrupted_native_append_has_complete_new_bucket_and_resumes(
    tmp_path, monkeypatch, drift_bucket_inode, fuse,
):
    from app.batch import album_organizer_execution as execution

    root = tmp_path / "album"
    old = _write(root / "2026-12/P [1 4B]/001.JPG", b"kept")
    move = _move(root, "最近项目/new.jpg", "2026-12/P [2 7B]/002.jpg", b"new")
    plan = {
        "moves": [move],
        "bucket_renames": [{
            "source": "2026-12/P [1 4B]", "target": "2026-12/P [2 7B]",
            "identity": _identity(old.parent)[:2], "entries": {old.name: _identity(old)},
        }],
    }
    real_fsync = os.fsync
    real_rename = execution.rename_noreplace_at
    month_identity = _identity(old.parent.parent)[:2]
    renamed = False

    class InterruptedProcess(BaseException):
        pass

    def rename(*args):
        nonlocal renamed
        real_rename(*args)
        renamed = True
        if fuse:
            drift_bucket_inode((root / move["target"]).parent)

    def is_month(fd):
        info = os.fstat(fd)
        return [info.st_dev, info.st_ino] == month_identity

    def interrupt_after_rename(fd):
        if renamed and is_month(fd):
            raise InterruptedProcess
        real_fsync(fd)

    with monkeypatch.context() as scoped:
        scoped.setattr(execution, "rename_noreplace_at", rename)
        scoped.setattr(os, "fsync", interrupt_after_rename)
        with pytest.raises(InterruptedProcess):
            _execute(root, plan, tmp_path / "journal", allow_fuse_compat=fuse)
    assert old.read_bytes() == b"kept"
    assert (root / move["source"]).read_bytes() == b"new"
    assert (root / "2026-12/P [2 7B]/001.JPG").read_bytes() == b"kept"
    assert (root / move["target"]).read_bytes() == b"new"

    def fail_month_sync(fd):
        if is_month(fd):
            raise OSError(errno.EIO, "month fsync failed")
        real_fsync(fd)

    with monkeypatch.context() as scoped:
        scoped.setattr(os, "fsync", fail_month_sync)
        with pytest.raises(OSError, match="month fsync failed"):
            _execute(root, plan, tmp_path / "journal", allow_fuse_compat=fuse)
    assert old.read_bytes() == b"kept"
    assert (root / move["source"]).read_bytes() == b"new"

    _execute(root, plan, tmp_path / "journal", allow_fuse_compat=fuse)

    assert not old.exists()
    assert not (root / move["source"]).exists()
    assert (root / move["target"]).read_bytes() == b"new"


def test_new_bucket_stays_unpublished_if_one_source_changes_after_preflight(tmp_path, monkeypatch):
    from app.batch import album_organizer_execution as execution

    root = tmp_path / "album"
    moves = [
        _move(root, "最近项目/one.jpg", "2026-12/P [2 6B]/001.jpg", b"one"),
        _move(root, "最近项目/two.jpg", "2026-12/P [2 6B]/002.jpg", b"two"),
    ]
    real_save = execution._Journal.save

    def replace_second_source(journal, name, value):
        real_save(journal, name, value)
        if name == "scope.json":
            (root / moves[1]["source"]).write_bytes(b"changed after preview")

    monkeypatch.setattr(execution._Journal, "save", replace_second_source)
    with pytest.raises(ValueError):
        _execute(root, {"moves": moves}, tmp_path / "journal")

    assert (root / moves[0]["source"]).read_bytes() == b"one"
    assert (root / moves[1]["source"]).read_bytes() == b"changed after preview"
    assert not (root / "2026-12/P [2 6B]").exists()


def test_fuse_append_recovers_when_links_expose_different_inodes(tmp_path, monkeypatch):
    from app.batch import album_organizer_execution as execution

    root = tmp_path / "album"
    old = _write(root / "2026-12/P [1 4B]/001.JPG", b"kept")
    move = _move(root, "最近项目/new.jpg", "2026-12/P [2 7B]/002.jpg", b"new")
    plan = {
        "moves": [move],
        "bucket_renames": [{
            "source": "2026-12/P [1 4B]", "target": "2026-12/P [2 7B]",
            "identity": _identity(old.parent)[:2], "entries": {old.name: _identity(old)},
        }],
    }
    real_save = execution._Journal.save

    class InterruptedProcess(BaseException):
        pass

    def unsupported(*args, **kwargs):
        raise OSError(errno.EOPNOTSUPP, "native rename unavailable")

    def link_appears_as_different_inode(source, target, *, src_dir_fd, dst_dir_fd, follow_symlinks):
        assert not follow_symlinks
        info = os.stat(source, dir_fd=src_dir_fd, follow_symlinks=False)
        with os.fdopen(os.open(source, os.O_RDONLY, dir_fd=src_dir_fd), "rb") as stream:
            data = stream.read()
        fd = os.open(target, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600, dir_fd=dst_dir_fd)
        with os.fdopen(fd, "wb") as stream:
            stream.write(data)
        os.utime(target, ns=(info.st_atime_ns, info.st_mtime_ns), dir_fd=dst_dir_fd, follow_symlinks=False)

    def interrupt_at_fallback_publish(journal, name, value):
        real_save(journal, name, value)
        if name == "000000.json" and value["phase"] == "published":
            raise InterruptedProcess

    monkeypatch.setattr(execution, "rename_noreplace_at", unsupported)
    monkeypatch.setattr(os, "link", link_appears_as_different_inode)
    with monkeypatch.context() as scoped:
        scoped.setattr(execution._Journal, "save", interrupt_at_fallback_publish)
        with pytest.raises(InterruptedProcess):
            _execute(root, plan, tmp_path / "journal", allow_fuse_compat=True)

    assert old.read_bytes() == b"kept"
    assert (root / move["source"]).read_bytes() == b"new"
    assert (root / "2026-12/P [2 7B]/001.JPG").read_bytes() == b"kept"
    assert (root / move["target"]).read_bytes() == b"new"

    _execute(root, plan, tmp_path / "journal", allow_fuse_compat=True)

    assert not old.parent.exists()
    assert not (root / move["source"]).exists()
    assert sorted(path.name for path in (root / "2026-12").iterdir()) == ["P [2 7B]"]


@pytest.fixture
def drift_bucket_inode(monkeypatch):
    """Simulate ZSpace reporting a new inode while the directory files stay intact."""
    from app.batch import album_organizer_execution as execution

    original_binding = execution._binding
    reported_inodes = {}

    def binding(info):
        device, inode = original_binding(info)
        return [device, reported_inodes.get((device, inode), inode)]

    def drift(path):
        key = tuple(_identity(path)[:2])
        reported_inodes[key] = reported_inodes.get(key, key[1]) + 1_000_000_000

    monkeypatch.setattr(execution, "_binding", binding)
    return drift


@pytest.mark.parametrize("fallback", [False, True], ids=["rename", "fallback"])
def test_fuse_album_accepts_directory_inode_drift_after_bucket_writes(
    tmp_path, monkeypatch, drift_bucket_inode, fallback,
):
    from app.batch import album_organizer_execution as execution

    root = tmp_path / "album"
    old = _write(root / "2026-12/P [1 4B]/001.JPG", b"kept")
    move = _move(root, "最近项目/new.jpg", "2026-12/P [2 7B]/002.jpg", b"new")
    target = (root / move["target"]).parent
    plan = {
        "moves": [move],
        "bucket_renames": [{
            "source": "2026-12/P [1 4B]", "target": "2026-12/P [2 7B]",
            "identity": _identity(old.parent)[:2], "entries": {old.name: _identity(old)},
        }],
    }
    real_save = execution._Journal.save
    real_rename = execution.rename_noreplace_at
    drifted = set()

    def save(journal, name, value):
        real_save(journal, name, value)
        if name in drifted or value.get("phase") != "published":
            return
        if name == "000000.json.stage":
            drift_bucket_inode(next(target.parent.glob(".nfc-album-stage-*")))
        if name == "000000.json" and fallback:
            drift_bucket_inode(target)
        drifted.add(name)

    def rename(*args):
        if fallback:
            raise OSError(errno.EOPNOTSUPP, "native rename unavailable")
        real_rename(*args)
        drift_bucket_inode(target)

    monkeypatch.setattr(execution._Journal, "save", save)
    monkeypatch.setattr(execution, "rename_noreplace_at", rename)
    _execute(root, plan, tmp_path / "journal", allow_fuse_compat=True)
    _execute(root, plan, tmp_path / "journal", allow_fuse_compat=True)

    assert (target / "001.JPG").read_bytes() == b"kept"
    assert (target / "002.jpg").read_bytes() == b"new"
    assert not old.parent.exists()
    assert not (root / move["source"]).exists()
    assert sorted(path.name for path in target.parent.iterdir()) == [target.name]


@pytest.mark.parametrize("damage", [pytest.param(None, id="intact"), "unknown", "missing", "replaced", "disabled"])
def test_album_recovers_completed_stage_only_with_verified_inventory(
    tmp_path, monkeypatch, drift_bucket_inode, damage,
):
    from app.batch import album_organizer_execution as execution

    root = tmp_path / "album"
    move = _move(root, "最近项目/new.jpg", "2026-12/P [1 3B]/001.jpg", b"new")
    plan = {"moves": [move]}
    journal_dir = tmp_path / "journal"
    real_save = execution._Journal.save

    def interrupt_after_stage(journal, name, value):
        real_save(journal, name, value)
        if name == "000000.json.stage" and value["phase"] == "published":
            raise RuntimeError("interrupted after staging")

    with monkeypatch.context() as scoped:
        scoped.setattr(execution._Journal, "save", interrupt_after_stage)
        with pytest.raises(RuntimeError, match="interrupted after staging"):
            _execute(root, plan, journal_dir, allow_fuse_compat=True)

    stage = next((root / "2026-12").glob(".nfc-album-stage-*"))
    drift_bucket_inode(stage)
    if damage == "unknown":
        _write(stage / "foreign.jpg", b"foreign")
    if damage == "missing":
        (stage / "001.jpg").unlink()
    if damage == "replaced":
        replacement = _write(root / "replacement.jpg", b"new")
        mtime = move["identity"][3]
        os.utime(replacement, ns=(mtime, mtime))
        replacement.replace(stage / "001.jpg")

    if damage is None:
        _execute(root, plan, journal_dir, allow_fuse_compat=True)
        assert (root / move["target"]).read_bytes() == b"new"
        assert not (root / move["source"]).exists()
        assert not stage.exists()
    else:
        with pytest.raises(ValueError):
            _execute(root, plan, journal_dir, allow_fuse_compat=damage != "disabled")
        assert (root / move["source"]).read_bytes() == b"new"
        assert not (root / move["target"]).exists()
        assert stage.is_dir()
