"""Read a bounded set of candidates from the index and verify them against today's mounts."""
from __future__ import annotations

from pathlib import Path
import stat
from typing import Literal

from sqlalchemy import and_, case, func, or_, select
from sqlalchemy.orm import Session, sessionmaker

from app.config import Settings
from app.filesystem_location import checked_entry_stat
from app.models import IndexedPath, IndexRoot

_BATCH_SIZE = 24
SearchFileType = Literal['any', 'image', 'video', 'document', 'other']
_FILE_SUFFIXES = {
    'image': '.jpg .jpeg .png .webp .heic .heif .avif .dng .gif .bmp .tif .tiff .svg .raw'.split(),
    'video': '.mp4 .mov .m4v .avi .webm .mkv .mpeg .flv .wmv .mts .m2ts'.split(),
    'document': '.doc .docx .xls .xlsx .ppt .pptx .pdf .txt .md .csv .rtf .odt .pages .numbers .key'.split(),
}


def _matches_file_type(file_type: SearchFileType):
    """Filter suffixes before the candidate budget, including index rows without suffix metadata."""
    suffixes = (_FILE_SUFFIXES[file_type] if file_type != 'other' else
                [suffix for group in _FILE_SUFFIXES.values() for suffix in group])
    missing = and_(IndexedPath.suffix == '', or_(*(
        func.lower(func.substr(IndexedPath.basename, -size)).in_([s for s in suffixes if len(s) == size])
        for size in sorted({len(s) for s in suffixes})
    )))
    match = or_(func.lower(IndexedPath.suffix).in_(suffixes), missing)
    return ~match if file_type == 'other' else match


def search_index(sessions: sessionmaker[Session], settings: Settings, query: str,
                 kind: Literal['all', 'directory', 'file'], limit: int,
                 file_type: SearchFileType = 'any') -> dict:
    words = list(dict.fromkeys(query.split()))
    if len(words) > 12 or '\0' in query:
        raise ValueError('请使用不超过 12 个关键词')
    allowed = settings.allowed_roots
    excluded = (settings.config_dir.resolve(), settings.quarantine_root.resolve())
    groups: dict[str, list[dict]] = {'directory': [], 'file': []}
    budget = min(96, max(32, limit * 4))
    base = (select(IndexedPath.id, IndexedPath.absolute_path, IndexedPath.is_dir)
            .join(IndexRoot, IndexRoot.root == IndexedPath.root_key))
    if file_type != 'any' and kind != 'directory':
        kind = 'file'
        base = base.where(_matches_file_type(file_type))
    remaining = {key: budget for key in groups if kind in ('all', key)}
    for word in words:
        base = base.where(IndexedPath.absolute_path.icontains(word, autoescape=True))

    # Rank before applying LIMIT. Keep the empty-query path on the descending primary-key scan.
    # For ranked queries one bounded read covers both verification budgets. Only a heavily
    # skewed result set needs a second read for the under-represented kind.
    rank = None
    if words:
        by_name = and_(*(IndexedPath.basename.icontains(word, autoescape=True) for word in words))
        term = query.strip().lower()
        rank = case((func.lower(IndexedPath.basename) == term, 3),
                    (func.lower(IndexedPath.stem) == term, 2), (by_name, 1), else_=0)
        base = base.add_columns(rank.label('priority')).order_by(rank.desc())
    base = base.order_by(IndexedPath.id.desc())
    before = None
    truncated = incomplete = False
    while remaining:
        statement = base
        if before is not None:
            earlier = IndexedPath.id < before.id
            if rank is not None:
                earlier = or_(rank < before.priority, and_(rank == before.priority, earlier))
            statement = statement.where(earlier)
        if len(remaining) == 1:
            statement = statement.where(IndexedPath.is_dir.is_('directory' in remaining))
        batch_size = sum(remaining.values()) + len(remaining) if words else _BATCH_SIZE
        with sessions() as session:
            candidates = session.execute(statement.limit(batch_size)).all()
        # Never hold a database read transaction across potentially slow NAS metadata checks.
        for candidate in candidates:
            group = 'directory' if candidate.is_dir else 'file'
            if group not in remaining:
                continue
            if not remaining[group]:
                incomplete = True
                del remaining[group]
                continue
            remaining[group] -= 1
            value = candidate.absolute_path
            info = checked_entry_stat(value, allowed=allowed, excluded=excluded)
            if info is None or stat.S_ISDIR(info.st_mode) != candidate.is_dir:
                continue
            if len(groups[group]) == limit:
                truncated = True
                del remaining[group]
                continue
            path = Path(value)
            groups[group].append({'name': path.name, 'path': str(path), 'type': group,
                                  'size': None if candidate.is_dir else info.st_size})
        if len(candidates) < batch_size:
            break
        before = candidates[-1]

    result = {'items': groups['directory'] + groups['file'], 'truncated': truncated or incomplete}
    if incomplete:
        result['incomplete'] = True
    return result
