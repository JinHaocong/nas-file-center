"""Inspect and remove confirmed empty buckets produced by the media organizer."""
from __future__ import annotations

import os
import re
from pathlib import Path
from typing import Callable

from app.batch.file_rename import _open_directory_nofollow
from app.batch.media_organizer_recycle import _mount_identity
from app.execution.utility_structural_cleanup import UtilityStructuralCleanupResult, remove_authorized_empty_wrapper
from app.filters.excludes import DEFAULT_EXCLUDE_DIR_NAMES

CLEANUP_EMPTY_MEDIA_BUCKET = "cleanup_empty_media_bucket"
_GENERATED_BUCKET = re.compile(
    r"(?:(?P<media>[PV])(?:_[1-9][0-9]*)?|(?P<other>Other)) "
    r"\[[1-9][0-9]* (?:[0-9]+B|[1-9][0-9]*(?:\.[1-9])?[KMGT]iB)\]"
)
_EXCLUDED = frozenset(name.casefold() for name in DEFAULT_EXCLUDE_DIR_NAMES)


def generated_bucket_kind(path: Path) -> str | None:
    match = _GENERATED_BUCKET.fullmatch(path.name)
    if match is None or any(part.casefold() in _EXCLUDED or part.casefold().startswith(".nfc-")
                            for part in path.parts):
        return None
    return match["media"] or match["other"]


def snapshot_empty_bucket(path: Path, device: int) -> list[int] | None:
    """Check physical emptiness, including files omitted from the recycle projection."""
    try:
        fd = _open_directory_nofollow(path)
        try:
            info = os.fstat(fd)
            if info.st_dev != device:
                return None
            with os.scandir(fd) as entries:
                if next(entries, None) is None:
                    return [int(info.st_dev), int(info.st_ino), int(info.st_ctime_ns)]
        finally:
            os.close(fd)
    except OSError:
        pass
    return None


def remove_reviewed_empty_bucket(path: Path, selection: Path, identity: list[int],
                                 fence: Callable[[], None]) -> UtilityStructuralCleanupResult:
    """Retire one preview-approved bucket with a lease and same-mount check."""
    root_fd = _open_directory_nofollow(selection)
    try:
        mount = _mount_identity(root_fd)
    finally:
        os.close(root_fd)

    def before_rmdir(parent_fd: int, bucket_fd: int) -> bool:
        if (_mount_identity(parent_fd) != mount or _mount_identity(bucket_fd) != mount
                or os.fstat(bucket_fd).st_ctime_ns != identity[2]):
            return False
        fence()
        # Confirm the parent name still points to the opened directory after the lease check.
        current_fd = _open_directory_nofollow(path.parent)
        try:
            parent, current = os.fstat(parent_fd), os.fstat(current_fd)
            return ((parent.st_dev, parent.st_ino) == (current.st_dev, current.st_ino)
                    and _mount_identity(current_fd) == mount
                    and os.fstat(bucket_fd).st_ctime_ns == identity[2])
        finally:
            os.close(current_fd)

    return remove_authorized_empty_wrapper(
        path, allowed_roots=[selection], expected_device=identity[0], expected_inode=identity[1],
        before_rmdir=before_rmdir,
    )
