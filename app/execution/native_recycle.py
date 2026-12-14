"""Route explicitly authorized removals through the configured ZSpace client."""
from __future__ import annotations

import errno
import os
import re
import stat
from collections.abc import Callable, Sequence
from contextlib import contextmanager
from pathlib import Path

from app.batch.media_organizer_recycle import zspace_client
from app.batch.zspace_recycle import (
    RecycleSourceChanged,
    RecycleUnavailable,
    RecycleUncertain,
    ZSpaceRecycleClient,
)
from app.batch_utilities.empty_dir_quarantine import safe_open_parent_fd
from app.config import Settings
from app.fs_ops import (
    probe_directory_rename_noreplace_compat_at,
    probe_file_rename_noreplace_compat_at,
    rename_noreplace_at,
)
from app.path_safety import NATIVE_RECYCLE_STAGE_PREFIX, is_native_recycle_stage

_STAGE_NAME = re.compile(rf"{re.escape(NATIVE_RECYCLE_STAGE_PREFIX)}[0-9a-f]{{32}}(?:-.{{1,32}})?\Z")


def native_client(settings: Settings) -> ZSpaceRecycleClient:
    """Share the installation's official CLI profile and remote mapping."""
    try:
        client = zspace_client(settings)
    except (ValueError, OSError, RuntimeError) as exc:
        raise RecycleUnavailable("极空间回收映射配置无效") from exc
    if client is None:
        raise RecycleUnavailable("极空间回收授权尚未配置")
    return client


def probe_native(client: ZSpaceRecycleClient) -> None:
    """Require a successful read-only check of the same mapped share."""
    client.probe_recycle_root()


def _check_mapping(client: ZSpaceRecycleClient, source: Path) -> None:
    if is_native_recycle_stage(source):
        raise RecycleSourceChanged("暂存路径正在等待极空间回收核对")
    try:
        client.remote_path(source)
    except ValueError as exc:
        raise RecycleUnavailable(str(exc)) from exc


def recycle_file(
    client: ZSpaceRecycleClient,
    source: Path,
    *,
    identity: Sequence[int],
    fence: Callable[[], None],
    before_dispatch: Callable[[Path], None],
) -> None:
    """Recycle one already-validated regular file."""
    _recycle_original(
        client, source, identity=identity, directory=False, require_empty=False,
        fence=fence, before_dispatch=before_dispatch,
    )


def recycle_directory(
    client: ZSpaceRecycleClient,
    source: Path,
    *,
    identity: Sequence[int],
    fence: Callable[[], None],
    before_dispatch: Callable[[Path], None],
) -> None:
    """Recycle a whole directory when the frozen plan explicitly names it."""
    _recycle_original(
        client, source, identity=identity, directory=True, require_empty=False,
        fence=fence, before_dispatch=before_dispatch,
    )


def _stat_at(parent_fd: int, name: str) -> os.stat_result | None:
    try:
        return os.stat(name, dir_fd=parent_fd, follow_symlinks=False)
    except FileNotFoundError:
        return None


def _identity_matches(
    info: os.stat_result | None, device: int | None, inode: int | None, *, directory: bool,
) -> bool:
    expected_kind = stat.S_ISDIR if directory else stat.S_ISREG
    return bool(info and expected_kind(info.st_mode) and (info.st_dev, info.st_ino) == (device, inode))


def _bound_parent(source: Path, parent_fd: int) -> bool:
    opened = os.fstat(parent_fd)
    try:
        current = source.parent.stat(follow_symlinks=False)
        return (source.parent.resolve(strict=True) == source.parent
                and _identity_matches(current, opened.st_dev, opened.st_ino, directory=True))
    except (OSError, RuntimeError):
        return False


def _rename_sibling(parent_fd: int, source: str, target: str, *, directory: bool) -> None:
    """Only for restoring a private name created by an older release."""
    try:
        rename_noreplace_at(parent_fd, source, parent_fd, target)
    except OSError as exc:
        if exc.errno != errno.EOPNOTSUPP:
            raise
        probe = probe_directory_rename_noreplace_compat_at if directory else probe_file_rename_noreplace_compat_at
        if probe(parent_fd, parent_fd) is not True:
            raise
        # Keep the no-clobber guarantee when a FUSE mount only supports its
        # vendor rename. The positive probe uses the same parent and object kind.
        os.rename(source, target, src_dir_fd=parent_fd, dst_dir_fd=parent_fd)


@contextmanager
def _open_object(parent_fd: int, name: str, *, directory: bool, require_empty: bool = False):
    # Keep the inode alive across the namespace rename. O_PATH avoids opening a
    # raced device or FIFO on Linux. An empty directory additionally needs list access.
    flags = os.O_NOFOLLOW | (os.O_DIRECTORY if directory else os.O_NONBLOCK)
    flags |= os.O_RDONLY if require_empty else getattr(os, "O_PATH", os.O_RDONLY)
    descriptor = os.open(name, flags, dir_fd=parent_fd)
    try:
        yield descriptor
    finally:
        os.close(descriptor)


def _stat_identity(info: os.stat_result) -> tuple[int, ...]:
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def _bound_snapshot(
    parent_fd: int,
    name: str,
    descriptor: int,
    identity: Sequence[int | None],
    *,
    directory: bool,
    require_empty: bool = False,
) -> tuple[int, ...]:
    opened = os.fstat(descriptor)
    captured = _stat_identity(opened)
    current = _stat_at(parent_fd, name)
    if (
        not _identity_matches(current, opened.st_dev, opened.st_ino, directory=directory)
        or _stat_identity(current) != captured
        or captured[:len(identity)] != tuple(identity)
    ):
        raise RecycleSourceChanged("待回收路径已变化，需重新预览")
    if require_empty and os.listdir(descriptor):
        raise RecycleSourceChanged("目录不再为空，已保留目录内容")
    return captured


def recover_staged_recycle(
    client: ZSpaceRecycleClient,
    original: Path,
    staged: Path,
    *,
    expected_device: int | None,
    expected_inode: int | None,
    fence: Callable[[], None],
    directory: bool,
) -> None:
    """Restore a staged object without overwriting a replacement at the original path."""
    if original.parent != staged.parent or not _STAGE_NAME.fullmatch(staged.name):
        raise RecycleUncertain(staged, "无法确认暂存路径")
    try:
        _check_mapping(client, original)
        with safe_open_parent_fd(original, [client.local_root]) as (parent_fd, leaf):
            fence()
            if not _bound_parent(original, parent_fd):
                raise RecycleUncertain(staged, "原父目录已变化，暂存结果待核对")
            prior = _stat_at(parent_fd, leaf)
            parked = _stat_at(parent_fd, staged.name)
            if parked is None and _identity_matches(prior, expected_device, expected_inode, directory=directory):
                return
            if prior is not None or not _identity_matches(parked, expected_device, expected_inode, directory=directory):
                raise RecycleUncertain(staged, "无法安全将暂存项目退回原处")

            identity = expected_device, expected_inode
            with _open_object(parent_fd, staged.name, directory=directory) as descriptor:
                _bound_snapshot(parent_fd, staged.name, descriptor, identity, directory=directory)
                _rename_sibling(parent_fd, staged.name, leaf, directory=directory)
                _bound_snapshot(parent_fd, leaf, descriptor, identity, directory=directory)
                if not _bound_parent(original, parent_fd) or _stat_at(parent_fd, staged.name) is not None:
                    raise RecycleUncertain(staged, "暂存项目退回结果待核对")
    except RecycleUncertain:
        raise
    except (OSError, ValueError, NotImplementedError) as exc:
        raise RecycleUncertain(staged, "无法安全将暂存项目退回原处") from exc


def recycle_empty_directory(
    client: ZSpaceRecycleClient,
    source: Path,
    *,
    expected_device: int | None,
    expected_inode: int | None,
    fence: Callable[[], None],
    before_dispatch: Callable[[Path], None],
) -> None:
    """Recycle an empty folder only while its identity and emptiness remain valid."""
    _recycle_original(
        client, source, identity=(expected_device, expected_inode), directory=True, require_empty=True,
        fence=fence, before_dispatch=before_dispatch,
    )


def _recycle_original(
    client: ZSpaceRecycleClient,
    source: Path,
    *,
    identity: Sequence[int | None],
    directory: bool,
    require_empty: bool,
    fence: Callable[[], None],
    before_dispatch: Callable[[Path], None],
) -> None:
    """Submit the reviewed path without renaming it or creating a replacement link."""
    _check_mapping(client, source)
    if len(identity) not in ((2, 4, 5) if directory else (4, 5)) or None in identity:
        raise RecycleSourceChanged("回收项目的文件身份不完整")

    def bound_identity(expected):
        try:
            with safe_open_parent_fd(source, [client.local_root]) as (parent_fd, leaf):
                if not _bound_parent(source, parent_fd):
                    raise RecycleSourceChanged("回收路径的父目录已变化")
                with _open_object(parent_fd, leaf, directory=directory, require_empty=require_empty) as fd:
                    return _bound_snapshot(parent_fd, leaf, fd, expected, directory=directory,
                                           require_empty=require_empty)
        except RecycleSourceChanged:
            raise
        except (OSError, ValueError, NotImplementedError) as exc:
            raise RecycleSourceChanged("无法安全核对原路径，请重新预览") from exc

    fence()
    captured = bound_identity(identity)

    def remember(path: Path) -> None:
        # Re-open after persisting the intent. The external API is path-only,
        # so the final local identity check cannot lock the name on the NAS.
        before_dispatch(path)
        bound_identity(captured)

    client.recycle(
        source, identity=captured, fence=fence, before_dispatch=remember,
        directory=directory, require_empty=require_empty,
    )
