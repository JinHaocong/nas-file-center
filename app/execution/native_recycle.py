"""Route explicitly authorized removals through the configured ZSpace client."""
from __future__ import annotations

from collections.abc import Callable, Sequence
from contextlib import contextmanager
import errno
import os
from pathlib import Path
import re
import stat
from uuid import uuid4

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
    before_stage: Callable[[Path], None],
) -> None:
    """Recycle one already-validated regular file."""
    _recycle_staged(
        client, source, identity=identity, directory=False, require_empty=False,
        fence=fence, before_stage=before_stage, before_dispatch=before_dispatch,
    )


def recycle_directory(
    client: ZSpaceRecycleClient,
    source: Path,
    *,
    identity: Sequence[int],
    fence: Callable[[], None],
    before_dispatch: Callable[[Path], None],
    before_stage: Callable[[Path], None],
) -> None:
    """Recycle a whole directory when the frozen plan explicitly names it."""
    _recycle_staged(
        client, source, identity=identity, directory=True, require_empty=False,
        fence=fence, before_stage=before_stage, before_dispatch=before_dispatch,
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


def _stage_path(source: Path, parent_fd: int) -> Path:
    prefix = f"{NATIVE_RECYCLE_STAGE_PREFIX}{uuid4().hex}"
    try:
        limit = os.fpathconf(parent_fd, "PC_NAME_MAX")
    except (OSError, ValueError):
        limit = 255
    # Retain a recognizable part of the original name without splitting a UTF-8 character.
    suffix = source.name[:32]
    while suffix and len(os.fsencode(f"{prefix}-{suffix}")) > limit:
        suffix = suffix[:-1]
    return source.with_name(f"{prefix}-{suffix}" if suffix else prefix)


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
    before_stage: Callable[[Path], None],
) -> None:
    """Recycle an empty folder only while its identity and emptiness remain valid."""
    _recycle_staged(
        client, source, identity=(expected_device, expected_inode), directory=True, require_empty=True,
        fence=fence, before_stage=before_stage, before_dispatch=before_dispatch,
    )


def _capture(
    client: ZSpaceRecycleClient,
    source: Path,
    *,
    identity: Sequence[int | None],
    directory: bool,
    require_empty: bool,
    fence: Callable[[], None],
    before_stage: Callable[[Path], None],
) -> tuple[Path, tuple[int, ...]]:
    """Move the frozen inode to a private same-parent name before using a path-only API."""
    staged = None
    moved = False
    try:
        with safe_open_parent_fd(source, [client.local_root]) as (parent_fd, leaf):
            fence()
            with _open_object(parent_fd, leaf, directory=directory, require_empty=require_empty) as descriptor:
                frozen = _bound_snapshot(parent_fd, leaf, descriptor, identity, directory=directory, require_empty=require_empty)
                staged = _stage_path(source, parent_fd)
                before_stage(staged)
                fence()
                if not _bound_parent(source, parent_fd):
                    raise RecycleSourceChanged("回收路径的父目录已变化")
                _bound_snapshot(parent_fd, leaf, descriptor, frozen, directory=directory, require_empty=require_empty)
                try:
                    _rename_sibling(parent_fd, leaf, staged.name, directory=directory)
                except (OSError, NotImplementedError) as exc:
                    # A failing FUSE call can have changed the namespace. Check
                    # both names before allowing a different destination.
                    try:
                        prior = _stat_at(parent_fd, leaf)
                        staged_missing = _stat_at(parent_fd, staged.name) is None
                    except OSError as check_error:
                        raise RecycleUncertain(staged, "无法核对暂存结果") from check_error
                    if _identity_matches(prior, *frozen[:2], directory=directory) and staged_missing:
                        raise RecycleUnavailable("当前存储无法安全暂存项目") from exc
                    raise RecycleUncertain(staged, "暂存结果待核对") from exc

                moved = True
                # Rename can advance ctime. The other frozen fields and the open
                # descriptor must still bind the newly named entry.
                captured = _bound_snapshot(
                    parent_fd, staged.name, descriptor, frozen[:4], directory=directory, require_empty=require_empty,
                )
                return staged, captured
    except (RecycleUnavailable, RecycleUncertain):
        raise
    except (RecycleSourceChanged, FileNotFoundError, FileExistsError, NotADirectoryError, ValueError) as exc:
        if moved:
            recover_staged_recycle(
                client, source, staged, expected_device=identity[0], expected_inode=identity[1],
                fence=fence, directory=directory,
            )
        if isinstance(exc, RecycleSourceChanged):
            raise
        raise RecycleSourceChanged("待回收路径或其父目录已变化") from exc
    except (OSError, NotImplementedError) as exc:
        if moved:
            raise RecycleUncertain(staged, "暂存结果待核对") from exc
        raise RecycleUnavailable("当前存储无法安全暂存项目") from exc


def _recycle_staged(
    client: ZSpaceRecycleClient,
    source: Path,
    *,
    identity: Sequence[int | None],
    directory: bool,
    require_empty: bool,
    fence: Callable[[], None],
    before_stage: Callable[[Path], None],
    before_dispatch: Callable[[Path], None],
) -> None:
    _check_mapping(client, source)
    staged, captured = _capture(
        client, source, identity=identity, directory=directory, require_empty=require_empty,
        fence=fence, before_stage=before_stage,
    )
    try:
        client.recycle(
            staged, identity=captured, fence=fence, before_dispatch=before_dispatch,
            directory=directory, require_empty=require_empty,
        )
    except (RecycleUnavailable, RecycleSourceChanged):
        recover_staged_recycle(
            client, source, staged, expected_device=captured[0], expected_inode=captured[1],
            fence=fence, directory=directory,
        )
        raise
