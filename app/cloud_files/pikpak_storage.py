"""Descriptor-relative, no-clobber publication of individual PikPak downloads."""

from __future__ import annotations

import errno
import os
import stat
import sys
from collections.abc import Callable, Iterator
from contextlib import ExitStack, contextmanager, suppress
from pathlib import Path
from unicodedata import normalize

from app.batch.directory_compare import _open_directory_relative
from app.cloud_copy.handler import _protected, _reserved_parts, open_destination_parent
from app.config import Settings
from app.download_verification.webdav import segment
from app.fs_ops import probe_file_rename_noreplace_compat_at, rename_noreplace_at

from .configuration import CloudConfiguration


class PikPakStorageError(Exception):
    """Local failure suitable for display in the transfer ledger."""


class IncompleteDownload(PikPakStorageError):
    """A private, regular file was downloaded but did not match its expected size."""


class DestinationConflict(PikPakStorageError):
    """A regular file with the same name but a different size is already on the NAS.

    It may be a leftover from an interrupted copy or an older version, so it is
    never treated as already copied and never overwritten. The owner decides.
    """



@contextmanager
def _local_errors() -> Iterator[None]:
    """Keep raw OS paths out of the task and preserve errors raised by the CLI."""
    try:
        yield
    except OSError as exc:
        if exc.errno in (errno.ENOSPC, errno.EDQUOT):
            raise PikPakStorageError("NAS 可用空间不足。") from None
        raise PikPakStorageError("NAS 目录已变化或无法安全写入。") from None
    except (ValueError, RuntimeError):
        raise PikPakStorageError("NAS 路径无效或位于系统保留目录。") from None


def _stat(fd: int, name: str) -> os.stat_result:
    return os.stat(name, dir_fd=fd, follow_symlinks=False)


def _existing(fd: int, name: str, *, directory: bool) -> bool:
    """Match the cloud browser's canonical name policy for descendants too."""
    key = normalize("NFC", name).casefold()
    with os.scandir(fd) as entries:
        for entry in entries:
            if entry.name != name and normalize("NFC", entry.name).casefold() == key:
                raise PikPakStorageError("NAS 内已有大小写或字符形式不同的同名项目。")
    try:
        info = _stat(fd, name)
    except FileNotFoundError:
        return False
    expected = stat.S_ISDIR if directory else stat.S_ISREG
    if not expected(info.st_mode) or info.st_dev != os.fstat(fd).st_dev:
        raise PikPakStorageError("目标类型冲突或包含链接、特殊文件或其他挂载。")
    return True


def _existing_file(fd: int, name: str, size: int) -> bool:
    """True when the same regular file is already there; conflict when its size differs."""
    if not _existing(fd, name, directory=False):
        return False
    try:
        existing = _stat(fd, name).st_size
    except FileNotFoundError:
        # Removed between the two looks: treat it as absent. The final
        # no-replace link still refuses anything that appears later.
        return False
    if existing != size:
        raise DestinationConflict(
            f"NAS 已有同名文件，但大小不同（NAS {existing} 字节，云端 {size} 字节），没有覆盖，请先处理后再复制。"
        )
    return True


def _open_child(fd: int, name: str) -> int:
    if not _existing(fd, name, directory=True):
        os.mkdir(name, dir_fd=fd)
    child = _open_directory_relative(fd, (name,))
    try:
        if os.fstat(child).st_dev != os.fstat(fd).st_dev:
            raise PikPakStorageError("无法跨挂载写入 NAS。")
        return child
    except BaseException:
        os.close(child)
        raise


def _remove_stage(parent: int, name: str, stage: int) -> None:
    # Only retire names the CLI creates inside our own private directory.
    # A replaced directory or unexpected files must be left alone.
    for item in ("payload", "payload.part"):
        with suppress(FileNotFoundError):
            os.unlink(item, dir_fd=stage)
    if os.path.samestat(_stat(parent, name), os.fstat(stage)):
        os.rmdir(name, dir_fd=parent)


def _create_stage(parent: int) -> tuple[str, int]:
    token = ".nfc-pikpak-" + os.urandom(16).hex()
    os.mkdir(token, mode=0o700, dir_fd=parent)
    created = _stat(parent, token)
    if not stat.S_ISDIR(created.st_mode) or created.st_dev != os.fstat(parent).st_dev:
        raise PikPakStorageError("临时目录已变化。")
    try:
        stage = _open_directory_relative(parent, (token,))
    except OSError:
        if os.path.samestat(created, _stat(parent, token)):
            os.rmdir(token, dir_fd=parent)
        raise
    if not os.path.samestat(created, os.fstat(stage)):
        os.close(stage)
        raise PikPakStorageError("临时目录已变化。")
    return token, stage


def _publish(stage: int, parent: int, name: str) -> None:
    """Use atomic no-replace, including the established FUSE compatibility path."""
    try:
        rename_noreplace_at(stage, "payload", parent, name)
        return
    except NotImplementedError:
        pass
    except OSError as exc:
        if exc.errno not in (errno.ENOSYS, errno.EOPNOTSUPP):
            raise
    try:
        # The private link goes away when the enclosing stage is removed.
        os.link("payload", name, src_dir_fd=stage, dst_dir_fd=parent, follow_symlinks=False)
    except OSError as exc:
        if exc.errno not in (errno.ENOSYS, errno.EOPNOTSUPP, errno.EPERM):
            raise
        if probe_file_rename_noreplace_compat_at(stage, parent) is not True:
            raise PikPakStorageError("NAS 不支持安全保存文件，未覆盖已有文件。") from None
        os.rename("payload", name, src_dir_fd=stage, dst_dir_fd=parent)


class PikPakStorage:
    def __init__(self, config: CloudConfiguration, settings: Settings, destination: str):
        self.config = config
        self.settings = settings
        self.destination = destination

    def _open_parent(self, stack: ExitStack, parts: tuple[str, ...]) -> tuple[Path, int]:
        if not self.settings.allow_mutation or self.config.local_root is None:
            raise PikPakStorageError("当前部署未开启 NAS 写入。")
        if not parts or any(segment(p) != p.strip() or "\x7f" in p or len(os.fsencode(p)) > 255 for p in parts):
            raise PikPakStorageError("文件或目录名称无效。")
        path, fd = stack.enter_context(
            open_destination_parent(
                self.config,
                self.settings,
                self.destination,
                parts[0],
            )
        )
        target = path.joinpath(*parts)
        if _reserved_parts(parts) or _protected(target, self.settings):
            raise PikPakStorageError("不能写入系统保留目录。")
        for name in parts[:-1]:
            fd = _open_child(fd, name)
            stack.callback(os.close, fd)
        return target, fd

    def ensure_directory(self, parts: tuple[str, ...]) -> None:
        with _local_errors(), ExitStack() as stack:
            _, parent = self._open_parent(stack, parts)
            os.close(_open_child(parent, parts[-1]))

    def save(
        self, parts: tuple[str, ...], size: int, download: Callable[[Path], None], *, cancelled: Callable[[], bool]
    ) -> bool:
        """True for a new file, False for the same-size regular file already at the destination.

        A same-name file of a different size raises DestinationConflict.
        """
        if type(size) is not int or size < 0:
            raise PikPakStorageError("云端文件大小无效。")
        if cancelled():
            raise PikPakStorageError("复制已取消。")
        with ExitStack() as stack:
            with _local_errors():
                target, parent = self._open_parent(stack, parts)
                if _existing_file(parent, target.name, size):
                    return False
                token, stage = _create_stage(parent)
                stack.callback(os.close, stage)
                # Linux: pass the bound directory descriptor through to the CLI.
                directory = (
                    Path("/proc/self/fd") / str(stage) if sys.platform == "linux" else target.parent / token
                )
            failed = True
            try:
                download(directory / "payload")
                with _local_errors():
                    result = self._finish(stage, parent, token, target, size, cancelled)
                failed = False
                return result
            finally:
                try:
                    with _local_errors():
                        _remove_stage(parent, token, stage)
                except Exception:
                    # Never let a cleanup failure replace the real download
                    # error: that turned retryable failures into fatal ones.
                    if not failed:
                        raise

    def _finish(
        self, stage: int, parent: int, token: str, target: Path, size: int, cancelled: Callable[[], bool]
    ) -> bool:
        if cancelled():
            raise PikPakStorageError("复制已取消。")
        # The parent may have moved during a long network operation. Do not
        # follow a replacement or silently recreate a missing parent.
        with open_destination_parent(self.config, self.settings, str(target.parent), target.name) as (_, live):
            if (
                not os.path.samestat(os.fstat(live), os.fstat(parent))
                or not os.path.samestat(_stat(live, token), os.fstat(stage))
                or not self.settings.allow_mutation
            ):
                raise PikPakStorageError("NAS 目标目录或临时目录已变化。")
            if _existing_file(live, target.name, size):
                return False
            info = _stat(stage, "payload")
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_dev != os.fstat(parent).st_dev:
                raise PikPakStorageError("下载临时文件类型或挂载异常。")
            if info.st_size != size:
                raise IncompleteDownload("下载文件大小与云端不符。")
            try:
                _publish(stage, live, target.name)
            except FileExistsError:
                if _existing_file(live, target.name, size):
                    return False
                raise
            return True
