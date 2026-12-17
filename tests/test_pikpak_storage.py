import errno
import os
import subprocess
import sys
from pathlib import Path

import pytest

from app.cloud_files import pikpak_storage
from app.cloud_files.configuration import read_configuration
from app.cloud_files.pikpak_storage import DestinationConflict, PikPakStorage, PikPakStorageError
from app.config import Settings


@pytest.fixture
def landing(tmp_path):
    directory = tmp_path.resolve() / "Download"
    directory.mkdir()
    settings = Settings(
        _env_file=None,
        ALLOW_MUTATION=True,
        ALLOWED_ROOTS=str(directory),
        CONFIG_DIR=directory / "config",
        QUARANTINE_ROOT=directory / "trash",
        MEDIA_PACKAGE_ROOT=directory / "private",
        CLOUD_COPY_LOCAL_ROOT=directory,
    )
    return directory, PikPakStorage(read_configuration(None, settings), settings, str(directory))


def write(path: Path):
    assert not path.exists()
    assert path.parent.stat().st_mode & 0o077 == 0
    if sys.platform == "linux":
        assert path.is_relative_to("/proc/self/fd")
    partial = path.with_suffix(".part")
    partial.write_bytes(b"123")
    partial.rename(path)


def active():
    return False


def unexpected(_):
    pytest.fail("invalid or occupied path must never be downloaded")


def test_new_nested_file_existing_file_and_empty_directory(landing):
    root, storage = landing
    parts = ("相册", "海边", "v1.mp4")
    assert storage.save(parts, 3, write, cancelled=active)
    assert root.joinpath(*parts).read_bytes() == b"123"
    # Same name and size: already copied, reused without downloading.
    assert not storage.save(parts, 3, unexpected, cancelled=active)
    assert root.joinpath(*parts).read_bytes() == b"123"
    # Same name, different size: a leftover or older version is a conflict,
    # never "already copied" and never overwritten.
    with pytest.raises(DestinationConflict, match="大小不同"):
        storage.save(parts, 10, unexpected, cancelled=active)
    assert root.joinpath(*parts).read_bytes() == b"123"
    storage.ensure_directory(("相册", "空目录"))
    storage.ensure_directory(("相册", "空目录"))
    assert (root / "相册" / "空目录").is_dir()
    assert storage.save(("empty.mp4",), 0, lambda p: p.touch(), cancelled=active)
    assert (root / "empty.mp4").is_file()
    assert not list(root.rglob(".nfc-*"))


@pytest.mark.parametrize(
    "parts",
    [
        (),
        ("..",),
        (".",),
        ("",),
        ("a/b",),
        ("a\\b",),
        (" /",),
        ("a", "a "),
        ("a", "x" * 256),
        ("a", ".nfc-internal", "x"),
        ("a", "#recycle", "x"),
        ("config", "secret"),
        ("trash",),
        ("\x7f",),
        ("private", "file"),
        ("ok", "..", "path"),
        ("/tmp", "file"),
    ],
)
def test_unsafe_descendants_rejected_before_creating_directories(landing, parts):
    root, storage = landing
    with pytest.raises(PikPakStorageError):
        storage.save(parts, 3, unexpected, cancelled=active)
    with pytest.raises(PikPakStorageError):
        storage.ensure_directory(parts)
    assert not list(root.iterdir())


def test_links_name_conflicts_and_invalid_destination_are_never_followed(landing):
    root, storage = landing
    outside = root.parent / "other"
    outside.mkdir()
    (root / "link").symlink_to(outside, target_is_directory=True)
    (root / "file").symlink_to(outside / "file")
    (root / "folder").mkdir()
    (root / "folder" / "Фото").write_bytes(b"kept")
    os.mkfifo(root / "fifo")
    for parts in (("link", "target"), ("file",), ("fifo",), ("folder",), ("folder", "фото")):
        with pytest.raises(PikPakStorageError):
            storage.save(parts, 3, unexpected, cancelled=active)
    assert (root / "folder" / "Фото").read_bytes() == b"kept"
    for dest in (outside, root / "link"):
        with pytest.raises(PikPakStorageError):
            PikPakStorage(storage.config, storage.settings, str(dest)).ensure_directory(("new",))
    assert not list(outside.iterdir())


def test_cli_failure_or_cancel_does_not_leak_partial_files(landing):
    root, storage = landing
    error = RuntimeError("test error")

    def fail(path):
        path.with_suffix(".part").write_bytes(b"in progress")
        raise error

    with pytest.raises(RuntimeError) as caught:
        storage.save(("movie.mp4",), 3, fail, cancelled=active)
    assert caught.value is error
    with pytest.raises(PikPakStorageError, match="取消"):
        storage.save(("movie.mp4",), 3, unexpected, cancelled=lambda: True)
    flags = iter([False, True])
    with pytest.raises(PikPakStorageError, match="取消"):
        storage.save(("movie.mp4",), 3, write, cancelled=flags.__next__)
    with pytest.raises(PikPakStorageError, match="大小"):
        storage.save(("movie.mp4",), 4, write, cancelled=active)
    assert not list(root.iterdir())


def test_existing_file_created_during_copy_is_preserved(landing):
    root, storage = landing

    def race(path):
        write(path)
        (root / "target").write_bytes(b"321")

    assert not storage.save(("target",), 3, race, cancelled=active)
    assert (root / "target").read_bytes() == b"321"
    assert not list(root.glob(".nfc-*"))


def test_different_size_file_created_during_copy_is_a_conflict(landing):
    root, storage = landing

    def race(path):
        write(path)
        (root / "target").write_bytes(b"keep")

    with pytest.raises(DestinationConflict):
        storage.save(("target",), 3, race, cancelled=active)
    assert (root / "target").read_bytes() == b"keep"
    assert not list(root.glob(".nfc-*"))


def test_parent_substituted_or_moved_prevents_publication(landing):
    root, storage = landing
    other = root.parent / "moved"

    def replace(path):
        write(path)
        (root / "dest").rename(other)
        (root / "dest").mkdir()

    with pytest.raises(PikPakStorageError):
        storage.save(("dest", "target"), 3, replace, cancelled=active)
    assert not list((root / "dest").iterdir())
    assert not list(other.iterdir())


def test_disable_writes_before_or_during_download(landing):
    root, storage = landing

    def disable(path):
        write(path)
        storage.settings.allow_mutation = False

    with pytest.raises(PikPakStorageError):
        storage.save(("target",), 3, disable, cancelled=active)
    with pytest.raises(PikPakStorageError):
        storage.save(("target",), 3, unexpected, cancelled=active)
    with pytest.raises(PikPakStorageError):
        storage.ensure_directory(("new",))
    assert not list(root.iterdir())


def test_child_process_can_write_private_stage(landing):
    root, storage = landing

    def download(path):
        # Use the same descriptor inheritance as the official CLI adapter.
        fds = (int(path.parent.name),) if sys.platform == "linux" else ()
        subprocess.run(
            [sys.executable, "-c", "import sys;open(sys.argv[1], 'xb').write(b'abc')", str(path)],
            pass_fds=fds,
            check=True,
        )

    assert storage.save(("child.txt",), 3, download, cancelled=active)
    assert (root / "child.txt").read_bytes() == b"abc"


def test_invalid_stage_bytes_are_never_published(landing):
    root, storage = landing
    victim = root / "kept"
    victim.write_bytes(b"old")
    for writer in [lambda p: p.symlink_to(victim), lambda p: os.link(victim, p), lambda p: os.mkfifo(p)]:
        with pytest.raises(PikPakStorageError):
            storage.save(("target",), 3, writer, cancelled=active)
    assert list(root.iterdir()) == [victim]
    assert victim.read_bytes() == b"old"


def test_cleanup_does_not_follow_substituted_stage(landing):
    root, storage = landing

    def replace(path):
        write(path)
        folder = next(root.glob(".nfc-pikpak-*"))
        folder.rename(root / "moved")
        folder.mkdir()
        (folder / "payload").write_bytes(b"keep")

    with pytest.raises(PikPakStorageError):
        storage.save(("target",), 3, replace, cancelled=active)
    assert not (root / "target").exists()
    assert next(root.glob(".nfc-pikpak-*/payload")).read_bytes() == b"keep"
    assert not list((root / "moved").iterdir())


def test_stage_open_error_is_sanitized_and_empty_stage_removed(landing, monkeypatch):
    root, storage = landing

    def unavailable(*args):
        raise OSError(errno.EACCES, "sensitive path")

    monkeypatch.setattr(pikpak_storage, "_open_directory_relative", unavailable)
    with pytest.raises(PikPakStorageError) as caught:
        storage.save(("target",), 3, unexpected, cancelled=active)
    assert "sensitive" not in str(caught.value)
    assert not list(root.iterdir())


def test_no_clobber_link_fallback_and_target_race(landing, monkeypatch):
    root, storage = landing

    def unsupported(*args):
        raise OSError(errno.EOPNOTSUPP, "not supported")

    monkeypatch.setattr(pikpak_storage, "rename_noreplace_at", unsupported)
    assert storage.save(("linked",), 3, write, cancelled=active)
    assert (root / "linked").read_bytes() == b"123"
    assert (root / "linked").stat().st_nlink == 1

    def race(*args):
        (root / "target").write_bytes(b"321")
        unsupported()

    monkeypatch.setattr(pikpak_storage, "rename_noreplace_at", race)
    assert not storage.save(("target",), 3, write, cancelled=active)
    assert (root / "target").read_bytes() == b"321"
    assert not list(root.glob(".nfc-*"))

    def race_other_size(*args):
        (root / "other").write_bytes(b"keep")
        unsupported()

    monkeypatch.setattr(pikpak_storage, "rename_noreplace_at", race_other_size)
    with pytest.raises(DestinationConflict):
        storage.save(("other",), 3, write, cancelled=active)
    assert (root / "other").read_bytes() == b"keep"
    assert not list(root.glob(".nfc-*"))


@pytest.mark.parametrize("result", [True, False, None])
def test_non_linking_mount_requires_positive_no_clobber_probe(landing, monkeypatch, result):
    root, storage = landing

    def unsupported(*args, **kwargs):
        raise OSError(errno.EOPNOTSUPP, "not supported")

    monkeypatch.setattr(pikpak_storage, "rename_noreplace_at", unsupported)
    monkeypatch.setattr(os, "link", unsupported)
    monkeypatch.setattr(pikpak_storage, "probe_file_rename_noreplace_compat_at", lambda *_: result)
    if result:
        assert storage.save(("target",), 3, write, cancelled=active)
        assert (root / "target").read_bytes() == b"123"
    else:
        with pytest.raises(PikPakStorageError, match="不支持"):
            storage.save(("target",), 3, write, cancelled=active)
        assert not (root / "target").exists()
    assert not list(root.glob(".nfc-*"))


def test_cleanup_failure_does_not_hide_the_download_error(landing, monkeypatch):
    _root, storage = landing

    def boom(*_args):
        raise OSError(errno.EIO, "cleanup failed")

    monkeypatch.setattr(pikpak_storage, "_remove_stage", boom)

    def failing(_path):
        raise RuntimeError("network dropped")

    with pytest.raises(RuntimeError, match="network dropped"):
        storage.save(("x.bin",), 3, failing, cancelled=active)
