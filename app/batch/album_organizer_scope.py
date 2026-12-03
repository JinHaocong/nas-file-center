"""Shared scope checks for the ordinary and album organizer entry points."""
from __future__ import annotations

import os
from pathlib import Path
import re

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.batch.file_rename import _open_directory_nofollow
from app.config import Settings
from app.models import AlbumOrganizerRoot
from app.path_safety import require_allowed_path, require_unreserved_path

ALBUM_INBOX = "最近项目"
ALBUM_PREVIEW_KIND = "album-organizer-preview"
ALBUM_BATCH_KIND = "album-organizer-batch"
ALBUM_PREVIEW_REPORTS = "album-organizer-previews"
ALBUM_EXECUTION_REPORTS = "album-organizer-executions"
MONTH_PATTERN = r"^[0-9]{4}-(0[1-9]|1[0-2])$"


def album_scope(value: str, settings: Settings) -> tuple[Path, list[int]]:
    """Require a physical album and inbox on the same allowed filesystem."""
    from app.batch.media_organizer_planner import is_reserved_workspace

    root = Path(value)
    if (not root.is_absolute() or "\0" in value or str(root) != value
            or os.path.normpath(value) != value or is_reserved_workspace(root)):
        raise ValueError("请选择允许访问的相册根目录")
    config = settings.config_dir.resolve()
    for path in (root, root / ALBUM_INBOX):
        if require_allowed_path(path, settings.allowed_roots) != path:
            raise ValueError("相册根目录和「最近项目」必须是实际目录")
        require_unreserved_path(path, settings.quarantine_root)
        if path.is_relative_to(config):
            raise ValueError("相册目录不能位于应用配置目录")
    for protected in (config, settings.quarantine_root.resolve()):
        if protected.is_relative_to(root):
            relative = protected.relative_to(root)
            if relative.parts and (relative.parts[0] == ALBUM_INBOX or re.fullmatch(MONTH_PATTERN, relative.parts[0])):
                raise ValueError("相册归档范围与应用的保留目录重叠")
    try:
        root_fd = _open_directory_nofollow(root)
        try:
            root_info = os.fstat(root_fd)
            inbox_fd = os.open(ALBUM_INBOX, os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY, dir_fd=root_fd)
            try:
                inbox_info = os.fstat(inbox_fd)
            finally:
                os.close(inbox_fd)
        finally:
            os.close(root_fd)
    except OSError as exc:
        raise ValueError("相册根目录下需要有可访问的「最近项目」目录") from exc
    if root_info.st_dev != inbox_info.st_dev:
        raise ValueError("相册根目录和「最近项目」必须位于同一文件系统")
    return root, [root_info.st_dev, root_info.st_ino, inbox_info.st_ino]


def overlaps(left: Path, right: Path) -> bool:
    """Detect a shared organizer subtree even when a broader directory was picked."""
    return left.is_relative_to(right) or right.is_relative_to(left)


def require_ordinary_scope(session: Session, selection: Path) -> None:
    """Keep registered album files out of the single-file organizer."""
    for value in session.scalars(select(AlbumOrganizerRoot.path)):
        if overlaps(selection, Path(value)):
            raise ValueError(f"整理范围包含已登记的相册目录「{value}」，请切换到「相册整理」")
