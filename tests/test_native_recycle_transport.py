from __future__ import annotations

import errno
import json
import os
import subprocess
from pathlib import Path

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
    def before_dispatch(path):
        assert path == source and path.exists()
        assert list(client.local_root.iterdir()) == [source]
        intent.append(path)

    def cli(args, **kwargs):
        assert intent == [source]
        assert json.loads(args[-2]) == {"paths": ["/pool/my/data/source"]}
        source.rename(trash)
        return _success(args)

    monkeypatch.setattr(subprocess, "run", cli)
    recycle = native_recycle.recycle_directory if directory else native_recycle.recycle_file
    recycle(client, source, identity=_identity(source), fence=lambda: None, before_dispatch=before_dispatch)
    assert not source.exists()
    kept = trash / "kept.txt" if directory else trash
    assert kept.read_text(encoding="utf-8") == "keep"


def test_file_is_fenced_again_after_intent_writes(client, monkeypatch):
    source = client.local_root / "source"
    source.write_text("before", encoding="utf-8")
    monkeypatch.setattr(subprocess, "run", lambda *_args, **_kwargs: pytest.fail("unsafe delete"))
    with pytest.raises(native_recycle.RecycleSourceChanged):
        native_recycle.recycle_file(
            client, source, identity=_identity(source), fence=lambda: None,
            before_dispatch=lambda bound: bound.write_text("after", encoding="utf-8"),
        )
    assert source.read_text(encoding="utf-8") == "after"


def test_empty_folder_with_arrival_during_intent_is_preserved(client, monkeypatch):
    source = client.local_root / "原目录"
    source.mkdir()
    monkeypatch.setattr(subprocess, "run", lambda *_args, **_kwargs: pytest.fail("must not recycle a nonempty directory"))

    def before_dispatch(path):
        assert path == source and source.exists()
        (path / "late.txt").write_text("retain", encoding="utf-8")

    with pytest.raises(native_recycle.RecycleSourceChanged):
        native_recycle.recycle_empty_directory(
            client, source, **_empty_identity(source), fence=lambda: None,
            before_dispatch=before_dispatch,
        )
    assert (source / "late.txt").read_text(encoding="utf-8") == "retain"
    assert list(client.local_root.iterdir()) == [source]


def test_empty_folder_is_untouched_on_definitive_authorization_error(client, monkeypatch):
    source = client.local_root / "原目录"
    source.mkdir()
    expected = _empty_identity(source)
    monkeypatch.setattr(subprocess, "run", _authorization_rejected)

    with pytest.raises(native_recycle.RecycleUnavailable):
        native_recycle.recycle_empty_directory(
            client, source, **expected, fence=lambda: None, before_dispatch=lambda path: None,
        )
    assert _empty_identity(source) == expected
    assert list(client.local_root.iterdir()) == [source]


def test_timeout_keeps_the_original_path_for_reconciliation(client, monkeypatch):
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
            before_dispatch=paths.append,
        )
    assert len(calls) == 1
    assert source.exists()
    assert failure.value.path == source
    assert paths == [source]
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


def test_replacement_during_intent_is_not_sent(client, monkeypatch):
    original = client.local_root / "original.bin"
    original.write_bytes(b"old")
    saved = client.local_root / "saved"

    def replace_after_intent(path):
        assert path == original
        original.rename(saved)
        original.write_bytes(b"new")

    monkeypatch.setattr(subprocess, "run", lambda *a, **k: pytest.fail("unsafe native delete"))
    with pytest.raises(native_recycle.RecycleSourceChanged):
        native_recycle.recycle_file(
            client, original, identity=_identity(original), fence=lambda: None, before_dispatch=replace_after_intent,
        )
    assert saved.read_bytes() == b"old" and original.read_bytes() == b"new"


@pytest.mark.parametrize("directory", [False, True])
def test_zfuse_dispatch_does_not_require_rename_or_hardlink(client, monkeypatch, directory):
    source = client.local_root / "原片"
    if directory:
        source.mkdir()
    else:
        source.write_bytes(b"original")
    calls = []

    def no_stage(*args, **kwargs):
        raise OSError(errno.EOPNOTSUPP, "unsupported on this file system")

    def cli(args, **kwargs):
        assert json.loads(args[-2]) == {"paths": ["/pool/my/data/原片"]}
        assert list(client.local_root.iterdir()) == [source]
        source.rmdir() if directory else source.unlink()
        calls.append(args)
        return _success(args)

    monkeypatch.setattr(os, "rename", no_stage)
    monkeypatch.setattr(os, "link", no_stage)
    monkeypatch.setattr(native_recycle, "rename_noreplace_at", no_stage)
    monkeypatch.setattr(subprocess, "run", cli)
    recycle = native_recycle.recycle_directory if directory else native_recycle.recycle_file
    recycle(client, source, identity=_identity(source), fence=lambda: None, before_dispatch=lambda path: None)
    assert len(calls) == 1 and not source.exists()


@pytest.mark.parametrize("partial", [False, True])
def test_single_request_for_two_paths_never_replays_a_partial_result(client, monkeypatch, partial):
    pair = [client.local_root / "IMG.HEIC", client.local_root / "IMG.MOV"]
    for path in pair:
        path.write_bytes(path.suffix.encode())
    events = []

    def cli(args, **kwargs):
        assert events == ["intent"]
        events.append("sent")
        assert json.loads(args[-2])["paths"] == ["/pool/my/data/IMG.HEIC", "/pool/my/data/IMG.MOV"]
        pair[0].unlink()
        if partial:
            return _authorization_rejected(args)
        pair[1].unlink()
        return _success(args)

    monkeypatch.setattr(subprocess, "run", cli)
    def attempt():
        client.recycle_files(pair, identities=[_identity(path) for path in pair], fence=lambda: None,
                             before_dispatch=lambda: events.append("intent"))
    if partial:
        with pytest.raises(native_recycle.RecycleUncertain):
            attempt()
    else:
        attempt()
    assert events == ["intent", "sent"]
    assert not pair[0].exists() and pair[1].exists() == partial


@pytest.mark.parametrize("code", ["E_PERMISSION", "E_API"])
def test_only_explicit_permission_rejection_allows_fallback_after_dispatch(client, monkeypatch, code):
    source = client.local_root / "original.bin"
    source.write_bytes(b"keep")

    def denied(args, **kwargs):
        payload = {"ok": False, "error": {"code": code, "message": "private diagnostics"}}
        return subprocess.CompletedProcess(args, 1, stderr=json.dumps(payload).encode())

    monkeypatch.setattr(subprocess, "run", denied)
    expected = native_recycle.RecycleUnavailable if code == "E_PERMISSION" else native_recycle.RecycleUncertain
    with pytest.raises(expected) as failure:
        native_recycle.recycle_file(
            client, source, identity=_identity(source), fence=lambda: None,
            before_dispatch=lambda path: None,
        )
    assert "private diagnostics" not in str(failure.value)
    assert source.read_bytes() == b"keep"
    assert list(client.local_root.iterdir()) == [source]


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
