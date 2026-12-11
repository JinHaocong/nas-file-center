from __future__ import annotations

import errno
import json
import os
from pathlib import Path
import subprocess

import pytest

from app.batch.zspace_recycle import ZSpaceRecycleClient
from app.config import Settings
from app.execution import native_recycle


@pytest.fixture
def client(tmp_path):
    return ZSpaceRecycleClient(Path("/opt/zspace-cli"), "cleanup", tmp_path.resolve(), "/pool/my/data")


def _identity(path):
    info = path.lstat()
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def _success(args, data=None):
    return subprocess.CompletedProcess(args, 0, stdout=json.dumps({"ok": True, "data": data or {}}).encode())


def _authorization_rejected(args, **kwargs):
    return subprocess.CompletedProcess(args, 1, stderr=b'{"ok":false,"error":{"code":"E_OAUTH"}}')


def _empty_identity(source):
    info = source.stat()
    return {"expected_device": info.st_dev, "expected_inode": info.st_ino}


def test_missing_native_configuration_requires_a_decision():
    settings = Settings(MEDIA_ORGANIZER_ZSPACE_CLI=None, MEDIA_ORGANIZER_ZSPACE_REMOTE_ROOT=None)
    with pytest.raises(native_recycle.RecycleUnavailable):
        native_recycle.native_client(settings)


def test_preflight_only_reads_the_configured_remote_root(client, monkeypatch):
    calls = []

    def cli(args, **kwargs):
        calls.append(args[5:])
        return _success(args, {"list": []})

    monkeypatch.setattr(subprocess, "run", cli)
    native_recycle.probe_native(client)
    assert len(calls) == 1
    assert calls[0][:3] == ["file", "list", "--params"]
    assert json.loads(calls[0][3]) == {"path": "/pool/my/data", "num": 1}


def test_preflight_authorization_rejection_is_unavailable(client, monkeypatch):
    monkeypatch.setattr(subprocess, "run", _authorization_rejected)
    with pytest.raises(native_recycle.RecycleUnavailable):
        native_recycle.probe_native(client)


@pytest.mark.parametrize("directory", [False, True])
def test_native_recycle_persists_intent_before_file_or_whole_folder_request(client, monkeypatch, directory):
    source = client.local_root / "source"
    trash = client.local_root / "trash"
    if directory:
        source.mkdir()
        (source / "kept.txt").write_text("keep", encoding="utf-8")
    else:
        source.write_text("keep", encoding="utf-8")
    intent = []
    staging = []

    def before_dispatch(path):
        assert staging == [path]
        assert path.parent == source.parent and path != source
        assert not source.exists()
        # A writer can recreate the old name while the request is prepared.
        replacement = source
        if directory:
            source.mkdir()
            replacement = source / "keep-latest.txt"
        replacement.write_text("replacement", encoding="utf-8")
        intent.append(path)

    def cli(args, **kwargs):
        assert intent == staging
        path = intent[0]
        assert json.loads(args[-2]) == {"paths": [f"/pool/my/data/{path.name}"]}
        path.rename(trash)
        return _success(args)

    monkeypatch.setattr(subprocess, "run", cli)
    recycle = native_recycle.recycle_directory if directory else native_recycle.recycle_file
    recycle(client, source, identity=_identity(source), fence=lambda: None,
            before_stage=staging.append, before_dispatch=before_dispatch)
    replacement = source / "keep-latest.txt" if directory else source
    assert replacement.read_text(encoding="utf-8") == "replacement"
    kept = trash / "kept.txt" if directory else trash
    assert kept.read_text(encoding="utf-8") == "keep"


def test_file_is_fenced_again_after_intent_writes(client, monkeypatch):
    source = client.local_root / "source"
    source.write_text("before", encoding="utf-8")
    monkeypatch.setattr(subprocess, "run", lambda *_args, **_kwargs: pytest.fail("unsafe delete"))
    with pytest.raises(native_recycle.RecycleSourceChanged):
        native_recycle.recycle_file(
            client, source, identity=_identity(source), fence=lambda: None,
            before_stage=lambda path: None,
            before_dispatch=lambda bound: bound.write_text("after", encoding="utf-8"),
        )
    assert source.read_text(encoding="utf-8") == "after"


def test_empty_folder_with_arrival_after_staging_is_rolled_back(client, monkeypatch):
    source = client.local_root / "原目录"
    source.mkdir()
    staged = []
    monkeypatch.setattr(subprocess, "run", lambda *_args, **_kwargs: pytest.fail("must not recycle a nonempty directory"))

    def before_dispatch(path):
        assert staged == [path]
        assert not source.exists()
        (path / "late.txt").write_text("retain", encoding="utf-8")

    with pytest.raises(native_recycle.RecycleSourceChanged):
        native_recycle.recycle_empty_directory(
            client, source, **_empty_identity(source), fence=lambda: None,
            before_stage=staged.append, before_dispatch=before_dispatch,
        )
    assert (source / "late.txt").read_text(encoding="utf-8") == "retain"
    assert not staged[0].exists()


def test_empty_folder_rolls_back_a_definitive_authorization_error(client, monkeypatch):
    source = client.local_root / "原目录"
    source.mkdir()
    expected = _empty_identity(source)
    staged = []
    monkeypatch.setattr(subprocess, "run", _authorization_rejected)

    with pytest.raises(native_recycle.RecycleUnavailable):
        native_recycle.recycle_empty_directory(
            client, source, **expected, fence=lambda: None, before_stage=staged.append, before_dispatch=lambda path: None,
        )
    assert _empty_identity(source) == expected
    assert not staged[0].exists()


def test_timeout_keeps_the_staged_path_for_reconciliation(client, monkeypatch):
    source = client.local_root / "原目录"
    source.mkdir()
    expected = _empty_identity(source)
    calls = []
    paths = []

    def cli(args, **kwargs):
        calls.append(args)
        raise subprocess.TimeoutExpired(args, kwargs["timeout"])

    monkeypatch.setattr(subprocess, "run", cli)
    with pytest.raises(native_recycle.RecycleUncertain) as failure:
        native_recycle.recycle_empty_directory(
            client, source, **expected, fence=lambda: None,
            before_dispatch=paths.append, before_stage=paths.append,
        )
    assert len(calls) == 1
    assert not source.exists()
    assert failure.value.path.parent == source.parent
    assert paths == [failure.value.path, failure.value.path]
    assert _empty_identity(failure.value.path) == expected


@pytest.mark.parametrize("directory", [False, True])
def test_stage_only_recovery_restores_the_frozen_inode_without_dispatch(client, directory):
    source = client.local_root / "原目录"
    if directory:
        source.mkdir()
    else:
        source.write_text("keep", encoding="utf-8")
        os.link(source, source.with_name("hardlink"))
    expected = _empty_identity(source)
    stage = source.with_name(".nfc-native-recycle-0123456789abcdef0123456789abcdef")
    native_recycle.recover_staged_recycle(client, source, stage, **expected, fence=lambda: None, directory=directory)
    source.rename(stage)
    native_recycle.recover_staged_recycle(client, source, stage, **expected, fence=lambda: None, directory=directory)
    assert _empty_identity(source) == expected
    assert not stage.exists()


def test_uncertain_staging_error_does_not_offer_quarantine_fallback(client, monkeypatch):
    source = client.local_root / "原目录"
    source.mkdir()
    expected = _empty_identity(source)

    def rename_then_report_io_error(parent_fd, original, staged, *, directory):
        os.rename(original, staged, src_dir_fd=parent_fd, dst_dir_fd=parent_fd)
        raise OSError(errno.EIO, "FUSE interrupted")

    monkeypatch.setattr(native_recycle, "_rename_sibling", rename_then_report_io_error)
    with pytest.raises(native_recycle.RecycleUncertain) as failure:
        native_recycle.recycle_empty_directory(
            client, source, **expected, fence=lambda: None, before_stage=lambda path: None,
            before_dispatch=lambda path: pytest.fail("staging outcome must be checked before dispatch"),
        )
    assert _empty_identity(failure.value.path) == expected
    assert not source.exists()


def test_file_replacement_at_last_capture_boundary_is_never_sent_to_zspace(client, monkeypatch):
    source = client.local_root / "original.bin"
    source.write_bytes(b"old")
    saved_source = source.with_name("saved-original.bin")

    def replace_before_rename(parent_fd, original, staged, *, directory):
        # Move the initially reviewed inode away and place a replacement in the rename syscall's source slot.
        source.rename(saved_source)
        source.write_bytes(b"new")
        os.rename(original, staged, src_dir_fd=parent_fd, dst_dir_fd=parent_fd)

    monkeypatch.setattr(native_recycle, "_rename_sibling", replace_before_rename)
    monkeypatch.setattr(subprocess, "run", lambda *_args, **_kwargs: pytest.fail("unsafe native delete"))
    with pytest.raises(native_recycle.RecycleUncertain) as failure:
        native_recycle.recycle_file(
            client, source, identity=_identity(source), fence=lambda: None,
            before_stage=lambda path: None, before_dispatch=lambda path: pytest.fail("unsafe dispatch intent"),
        )
    assert saved_source.read_bytes() == b"old"
    assert failure.value.path.read_bytes() == b"new"


def test_unsupported_atomic_file_capture_keeps_original_and_allows_a_decision(client, monkeypatch):
    source = client.local_root / "original.bin"
    source.write_bytes(b"keep")

    def unsupported(*args):
        raise OSError(errno.EOPNOTSUPP, "FUSE does not support RENAME_NOREPLACE")

    monkeypatch.setattr(native_recycle, "rename_noreplace_at", unsupported)
    monkeypatch.setattr(subprocess, "run", lambda *_args, **_kwargs: pytest.fail("unsafe native delete"))
    with pytest.raises(native_recycle.RecycleUnavailable):
        native_recycle.recycle_file(
            client, source, identity=_identity(source), fence=lambda: None,
            before_stage=lambda path: None, before_dispatch=lambda path: pytest.fail("unsafe dispatch intent"),
        )
    assert source.read_bytes() == b"keep"


def test_file_capture_on_compat_mount_uses_verified_plain_no_clobber_rename(client, monkeypatch):
    source = client.local_root / "original.bin"
    source.write_bytes(b"keep")
    trash = client.local_root / "trash"
    staged, dispatched = [], []
    local_rename = os.rename

    def unsupported(*args):
        raise OSError(errno.EOPNOTSUPP, "FUSE does not support RENAME_NOREPLACE")

    def vendor_rename(src, dst, *, src_dir_fd=None, dst_dir_fd=None):
        try:
            os.stat(dst, dir_fd=dst_dir_fd, follow_symlinks=False)
        except FileNotFoundError:
            local_rename(src, dst, src_dir_fd=src_dir_fd, dst_dir_fd=dst_dir_fd)
        else:
            raise FileExistsError(errno.EEXIST, "Plain rename does not clobber existing targets")

    def cli(args, **kwargs):
        assert dispatched == staged
        local_rename(staged[0], trash)
        return _success(args)

    monkeypatch.setattr(native_recycle, "rename_noreplace_at", unsupported)
    monkeypatch.setattr(os, "rename", vendor_rename)
    monkeypatch.setattr(subprocess, "run", cli)
    native_recycle.recycle_file(
        client, source, identity=_identity(source), fence=lambda: None,
        before_stage=staged.append, before_dispatch=dispatched.append,
    )
    assert trash.read_bytes() == b"keep"
    assert set(client.local_root.iterdir()) == {trash}


@pytest.mark.parametrize("code", ["E_PERMISSION", "E_API"])
def test_only_explicit_permission_rejection_allows_fallback_after_dispatch(client, monkeypatch, code):
    source = client.local_root / "original.bin"
    source.write_bytes(b"keep")
    staged = []

    def denied(args, **kwargs):
        payload = {"ok": False, "error": {"code": code, "message": "private diagnostics"}}
        return subprocess.CompletedProcess(args, 1, stderr=json.dumps(payload).encode())

    monkeypatch.setattr(subprocess, "run", denied)
    expected = native_recycle.RecycleUnavailable if code == "E_PERMISSION" else native_recycle.RecycleUncertain
    with pytest.raises(expected) as failure:
        native_recycle.recycle_file(
            client, source, identity=_identity(source), fence=lambda: None,
            before_stage=staged.append, before_dispatch=lambda path: None,
        )
    assert "private diagnostics" not in str(failure.value)
    current = source if code == "E_PERMISSION" else staged[0]
    absent = staged[0] if code == "E_PERMISSION" else source
    assert current.read_bytes() == b"keep"
    assert not absent.exists()


def test_stage_only_recovery_never_overwrites_a_replacement(client):
    source = client.local_root / "原目录"
    source.mkdir()
    expected = _empty_identity(source)
    stage = source.with_name(".nfc-native-recycle-0123456789abcdef0123456789abcdef")
    source.rename(stage)
    source.mkdir()
    (source / "latest.txt").write_text("keep", encoding="utf-8")
    with pytest.raises(native_recycle.RecycleUncertain) as failure:
        native_recycle.recover_staged_recycle(client, source, stage, **expected, fence=lambda: None, directory=True)
    assert failure.value.path == stage
    assert (source / "latest.txt").read_text(encoding="utf-8") == "keep"
    assert _empty_identity(stage) == expected
