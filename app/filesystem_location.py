"""Resolve a pasted NAS folder name against the deployment's mount table, without listing its contents."""
from __future__ import annotations

import errno
import os
from pathlib import Path

from app.batch.file_rename import _open_directory_nofollow
from app.config import Settings


def _valid_input(value: str) -> bool:
    """Preserve literal filename spaces; reject ambiguous components before constructing a Path."""
    return (bool(value.strip()) and "//" not in value
            and not any(part in (".", "..") for part in value.split("/"))
            and not any(ord(char) < 32 or ord(char) == 127 for char in value))


def _can_browse(path: Path) -> bool:
    try:
        fd = _open_directory_nofollow(path)
    except OSError as exc:
        if exc.errno in (errno.ENOENT, errno.ENOTDIR, errno.EACCES, errno.EPERM, errno.ELOOP, errno.ENAMETOOLONG):
            return False
        raise
    os.close(fd)
    return True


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
        if (candidate in seen or not any(candidate.is_relative_to(parent) for parent in allowed)
                or (bounds and not candidate.is_relative_to(bounds))
                or any(candidate.is_relative_to(parent) for parent in excluded)):
            continue
        seen.add(candidate)
        if _can_browse(candidate):
            matches.append({"path": str(candidate), "root": str(root), "alias": alias})
    return matches
