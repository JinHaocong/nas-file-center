"""Translate pasted and copied paths using the deployment's mount aliases."""
from __future__ import annotations

import errno
import os
from pathlib import Path
import stat

from app.batch.file_rename import _DIRECTORY_FLAGS, _open_directory_nofollow
from app.config import Settings
from app.path_safety import is_native_recycle_stage

_UNAVAILABLE = frozenset((errno.ENOENT, errno.ENOTDIR, errno.EACCES, errno.EPERM, errno.ELOOP, errno.ENAMETOOLONG))


def _valid_input(value: str) -> bool:
    """Preserve literal filename spaces; reject ambiguous components before constructing a Path."""
    return (bool(value.strip()) and "//" not in value
            and not any(part in (".", "..") for part in value.split("/"))
            and not any(ord(char) < 32 or ord(char) == 127 for char in value))


def _can_browse(path: Path) -> bool:
    try:
        fd = _open_directory_nofollow(path)
    except OSError as exc:
        if exc.errno in _UNAVAILABLE:
            return False
        raise
    os.close(fd)
    return True


def _permitted(path: Path, allowed: list[Path], excluded: tuple[Path, ...]) -> bool:
    return any(path.is_relative_to(root) for root in allowed) and not any(path.is_relative_to(root) for root in excluded)


def checked_entry_stat(value: str, *, allowed: list[Path], excluded: tuple[Path, ...]) -> os.stat_result | None:
    """Check a literal entry against the current mounts, without following any path component."""
    if not value.startswith("/") or not _valid_input(value):
        return None
    path = Path(value)
    if is_native_recycle_stage(path) or not _permitted(path, allowed, excluded):
        return None
    # Resolve metadata relative to the checked parent. Never follow a link or open the file's contents.
    try:
        parent = _open_directory_nofollow(path.parent)
        try:
            name = path.name or "."
            info = os.stat(name, dir_fd=parent, follow_symlinks=False)
            if stat.S_ISDIR(info.st_mode):
                os.close(os.open(name, _DIRECTORY_FLAGS, dir_fd=parent))
            elif not stat.S_ISREG(info.st_mode) or value.endswith("/"):
                return None
            return info
        finally:
            os.close(parent)
    except OSError as exc:
        if exc.errno in _UNAVAILABLE:
            return None
        raise


def path_formats(value: str, settings: Settings) -> dict[str, str | None] | None:
    """Return the literal container path and its most specific configured NAS spelling."""
    info = checked_entry_stat(value, allowed=settings.allowed_roots,
                              excluded=(settings.config_dir.resolve(), settings.quarantine_root.resolve()))
    if info is None:
        return None
    path = Path(value)
    # If aliases share a root, max() keeps the first one in configuration order.
    mounts = ((alias, Path(root)) for alias, root in settings.directory_mount_aliases.items())
    folder = path if stat.S_ISDIR(info.st_mode) else path.parent
    match = max((mount for mount in mounts if folder.is_relative_to(mount[1])),
                key=lambda mount: len(mount[1].parts), default=None)
    nas_path = "/".join((match[0], *path.relative_to(match[1]).parts)) if match else None
    return {"container_path": str(path), "nas_path": nas_path}


def resolve_directory(value: str, scope: str | None, settings: Settings) -> list[dict]:
    """Return existing literal directory matches, constrained to the ordinary or embedded picker scope."""
    if not _valid_input(value) or (scope is not None and (not scope.startswith("/") or not _valid_input(scope))):
        return []

    allowed = settings.allowed_roots
    excluded = (settings.config_dir.resolve(), settings.quarantine_root.resolve())
    bounds = Path(scope) if scope else None
    aliases = {name.casefold(): (Path(root), name) for name, root in settings.directory_mount_aliases.items()}
    # Prefer an explicitly named mount when multiple allowed roots identify the same directory.
    roots: dict[Path, str | None] = {}
    for root, alias in aliases.values():
        roots.setdefault(root, alias)
    for root in allowed:
        roots.setdefault(root, None)

    path = Path(value)
    candidates: list[tuple[Path, Path, str | None]] = []
    if path.is_absolute():
        parents = [root for root in roots if path.is_relative_to(root)]
        if parents:
            root = max(parents, key=lambda parent: len(parent.parts))
            candidates.append((path, root, roots[root]))
    elif mount := aliases.get(path.parts[0].casefold()):
        root, alias = mount
        candidates.append((root.joinpath(*path.parts[1:]), root, alias))
    else:
        # An embedded picker (e.g. a cloud copy destination) also accepts a path relative to its own root.
        if bounds:
            roots.setdefault(bounds, None)
        candidates.extend((root / path, root, alias) for root, alias in roots.items())

    matches = []
    seen: set[Path] = set()
    for candidate, root, alias in candidates:
        if (candidate in seen or not _permitted(candidate, allowed, excluded)
                or (bounds and not candidate.is_relative_to(bounds))):
            continue
        seen.add(candidate)
        if _can_browse(candidate):
            matches.append({"path": str(candidate), "root": str(root), "alias": alias})
    return matches
