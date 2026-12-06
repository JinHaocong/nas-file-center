"""Execute one frozen album month using no-clobber, resumable publication."""
from __future__ import annotations

from collections import defaultdict
from contextlib import ExitStack, contextmanager
import errno
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import stat
from time import monotonic
from typing import Callable
from unicodedata import normalize
from uuid import uuid4

from app.batch.file_rename import _DIRECTORY_FLAGS, _open_directory_nofollow
from app.batch.media_package_execution import MediaPackageExecutionConflict, _check_file, _identity
from app.batch.media_package_organizer import MAX_FILES_PER_GROUP, MAX_VIDEOS_PER_GROUP, _size_label
from app.filters.media_types import get_media_type
from app.fs_ops import rename_noreplace_at


_INBOX = "最近项目"
_LIVE = "实况照片"
_MONTH = re.compile(r"\d{4}-(?:0[1-9]|1[0-2])\Z")
_BUCKET = re.compile(r"(P|V|Other)(?:_[1-9]\d*)? \[\d+ [^/]+\]\Z")
_STAGE = re.compile(r"\.nfc-album-stage-[0-9a-f]{32}\Z")
_FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK


def _conflict(message: str, path: Path | None = None) -> None:
    raise MediaPackageExecutionConflict(message, source=str(path) if path is not None else None)


def _relative(value: str) -> Path:
    if not isinstance(value, str) or not value or "\0" in value:
        _conflict("相册整理路径无效")
    path = Path(value)
    if path.is_absolute() or path.as_posix() != value or not path.parts or ".." in path.parts:
        _conflict("相册整理路径无效", path)
    return path


def _binding(info: os.stat_result) -> list[int]:
    return [info.st_dev, info.st_ino]


def _key(name: str) -> str:
    return normalize("NFC", name).casefold()


def _entry(fd: int, name: str) -> os.stat_result | None:
    try:
        return os.stat(name, dir_fd=fd, follow_symlinks=False)
    except FileNotFoundError:
        return None


def _check_names(fd: int, paths: list[Path], *, album_pair: bool = False) -> None:
    """Reject pre-existing aliases, including a competing Live Photo ordinal."""
    present = os.listdir(fd)
    if album_pair:
        occupied = {_key(Path(name).stem) for name in present}
        names = {_key(path.stem) for path in paths}
    else:
        occupied = {_key(name) for name in present}
        names = {_key(path.name) for path in paths}
    if not occupied.isdisjoint(names):
        _conflict("相册整理目标已被占用", paths[0])


class _Tree:
    """Keep all file operations below the same no-follow album directory."""

    def __init__(self, root: Path, fd: int, fence: Callable[[], None]):
        self.root = root
        self.fd = fd
        self.identity = _binding(os.fstat(fd))
        self.fence = fence

    @contextmanager
    def directory(self, path: Path, *, create: bool = False):
        fd = os.dup(self.fd)
        try:
            for name in path.parts:
                if create and _entry(fd, name) is None:
                    os.fsync(fd)
                    self.fence()
                    os.mkdir(name, 0o755, dir_fd=fd)
                    os.fsync(fd)
                child = os.open(name, _DIRECTORY_FLAGS, dir_fd=fd)
                os.close(fd)
                fd = child
                if os.fstat(fd).st_dev != self.identity[0]:
                    _conflict("相册整理不能跨文件系统", path)
            yield fd
        finally:
            os.close(fd)

    def entry(self, path: Path) -> os.stat_result | None:
        try:
            with self.directory(path.parent) as fd:
                return _entry(fd, path.name)
        except FileNotFoundError:
            return None

    def verify_fd(self, path: Path, fd: int) -> None:
        with self.directory(path) as current:
            if _binding(os.fstat(fd)) != _binding(os.fstat(current)):
                _conflict("相册目录在整理时发生变化", path)

    def verify_root(self) -> None:
        fd = _open_directory_nofollow(self.root)
        try:
            if _binding(os.fstat(fd)) != self.identity:
                _conflict("相册根目录在整理时发生变化", self.root)
        finally:
            os.close(fd)


class _Journal:
    """Atomically replace one step record before retiring any source binding."""

    def __init__(self, fd: int):
        self.fd = fd

    def read(self, name: str) -> dict | None:
        try:
            fd = os.open(name, _FILE_FLAGS, dir_fd=self.fd)
        except FileNotFoundError:
            return None
        with os.fdopen(fd, "r", encoding="utf-8") as stream:
            if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                _conflict("相册整理执行记录无效")
            return json.load(stream)

    def save(self, name: str, value: dict) -> None:
        temp = f".album-step-{uuid4().hex}"
        fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=self.fd)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as stream:
                json.dump(value, stream, ensure_ascii=False, separators=(",", ":"))
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temp, name, src_dir_fd=self.fd, dst_dir_fd=self.fd)
            os.fsync(self.fd)
        finally:
            if _entry(self.fd, temp) is not None:
                os.unlink(temp, dir_fd=self.fd)


def _verified_entries(tree: _Tree, path: Path, snapshot: dict | None, *,
                      allow_inode_drift: bool = False) -> list[int] | None:
    """Verify a frozen inventory and return the current directory binding."""
    present = tree.entry(path)
    if snapshot is None:
        if present is not None:
            _conflict("预览后的相册目录出现新文件夹", path)
        return None
    if present is None or not stat.S_ISDIR(present.st_mode):
        _conflict("预览后的相册目标目录已变化", path)
    current = _binding(present)
    expected_binding = snapshot["identity"]
    files = snapshot["entries"]
    folders = snapshot.get("reserved_dirs", {})
    drifted = current != expected_binding
    # On ZSpace FUSE a bucket can report a new inode after its children are
    # written. Only a complete, nonempty inventory can prove this job's output.
    if drifted and not (allow_inode_drift and current[0] == expected_binding[0] and files and not folders):
        _conflict("预览后的相册目标目录已变化", path)
    with tree.directory(path) as fd:
        if _binding(os.fstat(fd)) != current or set(os.listdir(fd)) != set(files) | set(folders):
            _conflict("预览后的相册目标目录内容已变化", path)
        for name, expected in files.items():
            _check_file(_entry(fd, name), expected, path / name)
        for name, expected in folders.items():
            actual = _entry(fd, name)
            if actual is None or not stat.S_ISDIR(actual.st_mode) or _binding(actual) != expected:
                _conflict("预览后的相册保留目录已变化", path / name)
        if drifted:
            tree.verify_fd(path, fd)
    return current


def _steps(month: Path, plan: dict) -> tuple[list[dict], list[list[dict]]]:
    moves = plan["moves"]
    sources, targets, pair_groups = set(), set(), defaultdict(list)
    groups = []
    for move in moves:
        source, target = _relative(move["source"]), _relative(move["target"])
        parent = target.parent.name
        pair = move.get("pair_id")
        label = _BUCKET.fullmatch(parent)
        expected = move["kind"]
        if (len(source.parts) < 2 or source.parts[0] != _INBOX or len(target.parts) != 3
                or target.parts[0] != month.name or source in sources or _key(str(target)) in targets
                or (expected == "live" and (not pair or parent != _LIVE))
                or (expected != "live" and (pair is not None or not label or label[1] != expected))):
            _conflict("相册整理方案超出已确认范围", source)
        sources.add(source)
        targets.add(_key(str(target)))
        if pair is not None:
            if pair not in pair_groups:
                groups.append(pair_groups[pair])
            pair_groups[pair].append(move)
        else:
            groups.append([move])
    for members in pair_groups.values():
        destinations = [Path(x["target"]) for x in members]
        if (len(members) != 2 or len({path.stem for path in destinations}) != 1
                or sum(get_media_type(path.suffix) == "video" for path in destinations) != 1):
            _conflict("实况照片必须成对移动")
    pair_names = {_key(Path(members[0]["target"]).stem) for members in pair_groups.values()}
    if len(pair_names) != len(pair_groups):
        _conflict("实况照片编号冲突")
    renames = plan["bucket_renames"]
    folders = {Path(x["target"]).parent for x in moves}
    old_folders, new_folders = set(), set()
    for rename in renames:
        source, target = _relative(rename["source"]), _relative(rename["target"])
        source_label, target_label = _BUCKET.fullmatch(source.name), _BUCKET.fullmatch(target.name)
        if (source.parent != month or target.parent != month or source == target or target not in folders
                or not source_label or not target_label or source_label.groups() != target_label.groups()
                or not rename["entries"] or source in old_folders or target in new_folders or source in folders):
            _conflict("相册整理分桶路径无效", source)
        old_folders.add(source)
        new_folders.add(target)
        for name in rename["entries"]:
            if len(_relative(name).parts) != 1 or _key(str(target / name)) in targets:
                _conflict("相册整理不能改写已有文件", target / name)
    for name in plan.get("destination_directories", {}):
        path = _relative(name)
        if path not in folders or path in new_folders:
            _conflict("相册整理目标目录范围无效", path)
    return renames, groups


def _preflight(tree: _Tree, month: Path, plan: dict, renames: list[dict], groups: list[list[dict]]) -> None:
    for name, path in (("root_identity", Path()), ("inbox_identity", Path(_INBOX)), ("month_identity", month)):
        if name not in plan:
            continue
        actual = os.fstat(tree.fd) if not path.parts else tree.entry(path)
        expected = plan[name]
        if (actual is None) != (expected is None) or (actual is not None and _binding(actual) != expected):
            _conflict("相册目录在预览后发生变化", path)
    for path, snapshot in plan.get("destination_directories", {}).items():
        _verified_entries(tree, Path(path), snapshot)
    for rename in renames:
        _verified_entries(tree, Path(rename["source"]), rename)
        _verified_entries(tree, Path(rename["target"]), None)
    for group in groups:
        targets = []
        for row in group:
            source, target = Path(row["source"]), Path(row["target"])
            _check_file(tree.entry(source), row["identity"], source)
            targets.append(target)
        try:
            with tree.directory(targets[0].parent) as fd:
                _check_names(fd, targets, album_pair=bool(group[0].get("pair_id")))
        except FileNotFoundError:
            pass


def _digest(fd: int, name: str, identity: list[int], fence: Callable[[], None]) -> bytes:
    """Check the full stream while maintaining the Worker lease on large files."""
    with os.fdopen(os.open(name, _FILE_FLAGS, dir_fd=fd), "rb") as stream:
        _check_file(os.fstat(stream.fileno()), identity, Path(name))
        digest = hashlib.sha256()
        next_fence = monotonic() + 1
        while chunk := stream.read(1024 * 1024):
            digest.update(chunk)
            now = monotonic()
            if now >= next_fence:
                fence()
                next_fence = now + 1
        _check_file(os.fstat(stream.fileno()), identity, Path(name))
    _check_file(_entry(fd, name), identity, Path(name))
    return digest.digest()


def _publish_group(tree: _Tree, journal: _Journal, name: str, rows: list[dict], state: dict,
                   *, allow_fuse_compat: bool, retire: bool = True) -> dict:
    """Publish every target and fsync it before retiring any member of the group."""
    folder = Path(rows[0]["target"]).parent
    with ExitStack() as opened:
        target_fd = opened.enter_context(tree.directory(folder, create=True))
        folder_identity = _binding(os.fstat(target_fd))
        if state.get("target_directory", folder_identity) != folder_identity:
            _conflict("相册整理目标目录已被替换", folder)
        if "target_directory" not in state:
            _check_names(target_fd, [Path(row["target"]) for row in rows], album_pair=bool(rows[0].get("pair_id")))
            state["target_directory"] = folder_identity
            journal.save(name, state)
        parents = {}
        sources = []
        for row in rows:
            src = Path(row["source"])
            if src.parent not in parents:
                parents[src.parent] = opened.enter_context(tree.directory(src.parent))
            sources.append((src, Path(row["target"]), row["identity"], parents[src.parent]))

        aliases = state.setdefault("aliases", {})
        # Discover mounts that cannot persist directory changes before any
        # publication or source retirement.
        os.fsync(target_fd)
        for fd in parents.values():
            os.fsync(fd)
        if state["phase"] != "published":
            for src, _, expected, fd in sources:
                _check_file(_entry(fd, src.name), expected, src)
            _link_all(tree, journal, name, sources, folder, target_fd, state,
                      allow_fuse_compat=allow_fuse_compat)
            os.fsync(target_fd)
            state["phase"] = "published"
            journal.save(name, state)

        for src, dst, expected, fd in sources:
            _check_file(_entry(target_fd, dst.name), aliases.get(dst.name, expected), dst)
            current = _entry(fd, src.name)
            if current is not None:
                _check_file(current, expected, src)
        if not retire:
            return state
        for src, dst, expected, fd in sources:
            tree.fence()
            tree.verify_fd(src.parent, fd)
            tree.verify_fd(folder, target_fd)
            _check_file(_entry(target_fd, dst.name), aliases.get(dst.name, expected), dst)
            current = _entry(fd, src.name)
            if current is not None:
                _check_file(current, expected, src)
                os.unlink(src.name, dir_fd=fd)
        for fd in parents.values():
            os.fsync(fd)
    return state


def _link_all(tree: _Tree, journal: _Journal, name: str, sources: list[tuple], folder: Path,
              target_fd: int, state: dict, *, allow_fuse_compat: bool) -> None:
    aliases = state["aliases"]
    for _, dst, expected, _ in sources:
        if (target := _entry(target_fd, dst.name)) is not None:
            _check_file(target, aliases.get(dst.name, expected), dst)
    created = []
    try:
        for src, dst, expected, fd in sources:
            if _entry(target_fd, dst.name) is not None:
                continue
            tree.fence()
            tree.verify_fd(src.parent, fd)
            tree.verify_fd(folder, target_fd)
            _check_file(_entry(fd, src.name), expected, src)
            os.link(src.name, dst.name, src_dir_fd=fd, dst_dir_fd=target_fd, follow_symlinks=False)
            target = _entry(target_fd, dst.name)
            observed = _identity(target) if target is not None and stat.S_ISREG(target.st_mode) else []
            if observed != expected:
                # NAS mounts may return a different inode for a successful link.
                if (not allow_fuse_compat or (observed[:1] + observed[2:]) != (expected[:1] + expected[2:])
                        or _digest(fd, src.name, expected, tree.fence)
                        != _digest(target_fd, dst.name, observed, tree.fence)):
                    _conflict("无法验证相册目标文件与来源一致", dst)
                aliases[dst.name] = observed
                journal.save(name, state)
            created.append((src, dst, expected, fd, observed))
    except (OSError, MediaPackageExecutionConflict):
        # No source has been retired. Undo only links verified in this attempt.
        for src, dst, expected, fd, observed in reversed(created):
            tree.fence()
            tree.verify_fd(src.parent, fd)
            tree.verify_fd(folder, target_fd)
            _check_file(_entry(fd, src.name), expected, src)
            _check_file(_entry(target_fd, dst.name), observed, dst)
            os.unlink(dst.name, dir_fd=target_fd)
            aliases.pop(dst.name, None)
        if created:
            os.fsync(target_fd)
            journal.save(name, state)
        raise


def _bucket_moves(row: dict) -> list[dict]:
    if row["source"] is None:
        return row["incoming"]
    source, target = Path(row["source"]), Path(row["target"])
    existing = [{"source": str(source / filename), "target": str(target / filename), "identity": expected}
                for filename, expected in sorted(row["entries"].items())]
    return existing + row["incoming"]


def _check_bucket_size(row: dict) -> None:
    proposed = _bucket_moves(row)
    label, summary = Path(row["target"]).name.split(" ", 1)
    count = len(proposed)
    limit = MAX_VIDEOS_PER_GROUP if label.startswith("V") else MAX_FILES_PER_GROUP
    try:
        size = sum(move["identity"][2] for move in proposed)
    except (IndexError, TypeError) as error:
        raise MediaPackageExecutionConflict("相册分类桶文件身份无效") from error
    if not 1 <= count <= limit or summary != f"[{count} {_size_label(size)}]":
        _conflict("相册分类桶数量或大小与预览不符", Path(row["target"]))


def _output_inventory(rows: list[dict], state: dict) -> dict:
    aliases = state.get("aliases", {})
    return {"identity": state["target_directory"], "entries": {
        Path(row["target"]).name: aliases.get(Path(row["target"]).name, row["identity"]) for row in rows
    }}


def _remove_bound_directory(tree: _Tree, path: Path, expected: list[int]) -> None:
    with tree.directory(path.parent) as fd:
        tree.fence()
        current = _entry(fd, path.name)
        if current is None:
            return
        if not stat.S_ISDIR(current.st_mode) or _binding(current) != expected:
            _conflict("相册整理暂存目录身份已变化", path)
        os.rmdir(path.name, dir_fd=fd)
        os.fsync(fd)


def _remove_bucket_stage(tree: _Tree, stage: Path, stage_inventory: dict, target: Path, published: dict) -> None:
    if tree.entry(stage) is None:
        return
    with tree.directory(stage) as fd:
        names = set(os.listdir(fd))
        if _binding(os.fstat(fd)) != stage_inventory["identity"] or not names <= set(stage_inventory["entries"]):
            _conflict("相册整理暂存文件已变化", stage)
        for name in sorted(names):
            tree.fence()
            tree.verify_fd(stage, fd)
            _check_file(tree.entry(target / name), published["entries"][name], target / name)
            _check_file(_entry(fd, name), stage_inventory["entries"][name], stage / name)
            os.unlink(name, dir_fd=fd)
        os.fsync(fd)
    _remove_bound_directory(tree, stage, stage_inventory["identity"])


def _remove_empty_unpublished_bucket(tree: _Tree, path: Path, state: dict) -> bool:
    """Retract a newly named FUSE bucket only when its frozen publication never completed."""
    if state["phase"] == "published" or "target_directory" not in state:
        return False
    with tree.directory(path) as fd:
        if _binding(os.fstat(fd)) != state["target_directory"] or os.listdir(fd):
            return False
    _remove_bound_directory(tree, path, state.pop("target_directory"))
    state.pop("aliases", None)
    return True


def _verify_sources(tree: _Tree, rows: list[dict]) -> None:
    for move in rows:
        path = Path(move["source"])
        _check_file(tree.entry(path), move["identity"], path)


def _publish_bucket(tree: _Tree, journal: _Journal, name: str, row: dict, rows: list[dict], state: dict,
                    *, allow_fuse_compat: bool) -> dict:
    """Verify the entire bucket in a hidden stage before advertising its count."""
    source = Path(row["source"]) if row["source"] is not None else None
    target = Path(row["target"])
    if "stage" not in state:
        state["stage"] = f".nfc-album-stage-{uuid4().hex}"
        journal.save(name, state)
    if not _STAGE.fullmatch(state["stage"]):
        _conflict("相册整理暂存路径无效", target)
    stage = target.with_name(state["stage"])
    stage_record = f"{name}.stage"
    stage_state = journal.read(stage_record)
    staged = [{**move, "target": str(stage / Path(move["target"]).name)} for move in rows]
    stage_present = tree.entry(stage)
    final_present = tree.entry(target)

    if state["phase"] != "published" and not state.get("fallback") and final_present is not None:
        # A native rename may have completed before the journal write. The full stage
        # inventory must now be present at the final name.
        if stage_present is not None or not stage_state or stage_state["phase"] != "published":
            _conflict("相册分类桶目标已被占用", target)
        with tree.directory(target.parent) as fd:
            binding = _verified_entries(tree, target, _output_inventory(staged, stage_state),
                                        allow_inode_drift=allow_fuse_compat)
            tree.verify_fd(target.parent, fd)
            # A visible rename may not have been synced before the interruption.
            os.fsync(fd)
        state.update(phase="published", target_directory=binding,
                     aliases=stage_state.get("aliases", {}))
        journal.save(name, state)

    if state["phase"] != "published":
        if source is not None:
            _verified_entries(tree, source, row)
        _verify_sources(tree, rows)
        if stage_present is not None and not stage_state:
            _conflict("无法核实中断时创建的相册整理暂存目录", stage)
        if not stage_state or stage_state["phase"] != "published":
            stage_state = _publish_group(tree, journal, stage_record, staged, stage_state or {"phase": "pending"},
                                         allow_fuse_compat=allow_fuse_compat, retire=False)
        stage_inventory = _output_inventory(staged, stage_state)
        binding = _verified_entries(tree, stage, stage_inventory, allow_inode_drift=allow_fuse_compat)
        if stage_inventory["identity"] != binding:
            stage_inventory["identity"] = stage_state["target_directory"] = binding
            journal.save(stage_record, stage_state)

        if not state.get("fallback"):
            with tree.directory(target.parent) as fd:
                os.fsync(fd)
                tree.fence()
                tree.verify_fd(target.parent, fd)
                _verified_entries(tree, stage, stage_inventory)
                _verify_sources(tree, rows)
                try:
                    rename_noreplace_at(fd, stage.name, fd, target.name)
                except OSError as exc:
                    if exc.errno != errno.EOPNOTSUPP or not allow_fuse_compat:
                        raise
                    state["fallback"] = True
                    journal.save(name, state)
                else:
                    os.fsync(fd)
                    binding = _verified_entries(tree, target, stage_inventory, allow_inode_drift=allow_fuse_compat)
                    state.update(phase="published", target_directory=binding,
                                 aliases=stage_state.get("aliases", {}))
                    journal.save(name, state)
        if state.get("fallback"):
            _verify_sources(tree, rows)
            from_stage = [{"source": move["target"], "target": final["target"],
                           "identity": stage_inventory["entries"][Path(move["target"]).name]}
                          for move, final in zip(staged, rows, strict=True)]
            _validate_destination(tree, target, state.get("target_directory"))
            aliases = state.setdefault("aliases", {})
            for filename, expected in stage_inventory["entries"].items():
                aliases.setdefault(filename, expected)
            journal.save(name, state)
            try:
                state = _publish_group(tree, journal, name, from_stage, state,
                                       allow_fuse_compat=allow_fuse_compat, retire=False)
            except (OSError, MediaPackageExecutionConflict):
                if _remove_empty_unpublished_bucket(tree, target, state):
                    journal.save(name, state)
                raise

    published = _output_inventory(rows, state)
    binding = _verified_entries(tree, target, published, allow_inode_drift=allow_fuse_compat)
    if published["identity"] != binding:
        published["identity"] = state["target_directory"] = binding
        journal.save(name, state)
    if source is None:
        _publish_group(tree, journal, name, rows, state, allow_fuse_compat=allow_fuse_compat)
    elif tree.entry(source) is not None:
        _validate_destination(tree, source, row["identity"])
        with tree.directory(source) as fd:
            if not set(os.listdir(fd)) <= set(row["entries"]):
                _conflict("相册分类桶中出现未经确认的文件", source)
        _publish_group(tree, journal, name, rows, state, allow_fuse_compat=allow_fuse_compat)
        _remove_bound_directory(tree, source, row["identity"])
    elif any(tree.entry(Path(move["source"])) is not None for move in rows):
        _conflict("相册分类桶来源在提交前发生变化", source)
    if state.get("fallback") and stage_state is not None:
        _remove_bucket_stage(tree, stage, _output_inventory(staged, stage_state), target, published)
    return state


def _bind_month(tree: _Tree, journal: _Journal, month: Path, expected: list[int] | None) -> list[int]:
    """Remember the created or reviewed month binding before adding any buckets."""
    state = journal.read("month.json")
    current = tree.entry(month)
    if state is not None and "identity" in state:
        expected = state["identity"]
    if expected is not None:
        if current is None or not stat.S_ISDIR(current.st_mode) or _binding(current) != expected:
            _conflict("相册月份目录在整理时发生变化", month)
        return expected
    if state is None:
        if current is not None:
            _conflict("相册月份目录在整理时被占用", month)
        journal.save("month.json", {"phase": "pending"})
    elif current is not None:
        _conflict("无法核实中断时创建的月份目录", month)
    with tree.directory(month, create=True) as fd:
        if os.listdir(fd):
            _conflict("相册月份目录在创建时被占用", month)
        expected = _binding(os.fstat(fd))
    journal.save("month.json", {"identity": expected})
    return expected


def _validate_destination(tree: _Tree, path: Path, expected: list[int] | None) -> None:
    current = tree.entry(path)
    if expected is not None:
        if current is None or not stat.S_ISDIR(current.st_mode) or _binding(current) != expected:
            _conflict("相册整理目标目录已被替换", path)
    elif current is not None:
        _conflict("相册整理目标目录已被占用", path)


def _record_result(tree: _Tree, folder: Path, rows: list[dict], state: dict, layouts: dict) -> None:
    """Build the expected final inventory exclusively from the preview and journal."""
    stamp = state["target_directory"]
    _validate_destination(tree, folder, stamp)
    layout = layouts.setdefault(str(folder), {"identity": stamp, "entries": {}, "reserved_dirs": {}})
    expected = {Path(row["target"]).name: row["identity"] for row in rows}
    for name, original in expected.items():
        target = folder / name
        published = state.get("aliases", {}).get(name, original)
        _check_file(tree.entry(target), published, target)
        layout["entries"][name] = published


def _group_destinations(renames: list[dict], groups: list[list[dict]]) -> tuple[list[dict], list[list[dict]]]:
    """Keep numbered destinations whole; the fixed-name Live directory receives pairs."""
    buckets = {row["target"]: {**row, "incoming": []} for row in renames}
    pairs = []
    for group in groups:
        if group[0]["kind"] == "live":
            pairs.append(group)
        else:
            folder = str(Path(group[0]["target"]).parent)
            bucket = buckets.setdefault(folder, {"source": None, "target": folder, "incoming": []})
            bucket["incoming"].extend(group)
    return list(buckets.values()), pairs


def execute_album_month(root: Path, month_plan: dict, journal_dir: Path, *,
                        checkpoint: Callable[[], None], allow_fuse_compat: bool = False) -> None:
    """Apply reviewed paths exactly, retaining the inbox and all unapproved files."""
    month = _relative(month_plan["month"])
    if not _MONTH.fullmatch(str(month)) or journal_dir.is_relative_to(root):
        _conflict("相册整理月份或执行记录路径无效")
    renames, groups = _steps(month, month_plan)
    if not groups:
        return
    buckets, pairs = _group_destinations(renames, groups)
    for bucket in buckets:
        _check_bucket_size(bucket)
    raw = json.dumps(month_plan, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    with ExitStack() as opened:
        album_fd = _open_directory_nofollow(root)
        opened.callback(os.close, album_fd)
        tree = _Tree(root, album_fd, checkpoint)
        with tree.directory(Path(_INBOX)) as inbox:
            inbox_identity = _binding(os.fstat(inbox))
        journal_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        journal_fd = _open_directory_nofollow(journal_dir)
        opened.callback(os.close, journal_fd)
        lock_fd = os.open("lock", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600, dir_fd=journal_fd)
        opened.callback(os.close, lock_fd)
        fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        journal = _Journal(journal_fd)
        binding = {"version": 1, "root": str(root), "identity": tree.identity, "inbox": inbox_identity,
                   "plan": hashlib.sha256(raw.encode()).hexdigest()}
        saved = journal.read("scope.json")
        if saved is None:
            _preflight(tree, month, month_plan, renames, groups)
            folders = {Path(group[0]["target"]).parent for group in groups}
            saved = {"binding": binding, "month": _directory_identity(tree, month),
                     "destinations": {str(p): _directory_identity(tree, p) for p in folders}}
            journal.save("scope.json", saved)
        elif saved["binding"] != binding:
            _conflict("相册整理执行记录与已确认预览不符")

        month_identity = _bind_month(tree, journal, month, saved["month"])
        destinations = saved["destinations"]
        layouts = {}
        for folder, snapshot in month_plan.get("destination_directories", {}).items():
            if snapshot is not None:
                layouts[folder] = {**snapshot, "entries": dict(snapshot["entries"])}
        for index, step in enumerate([*buckets, *pairs]):
            name = f"{index:06d}.json"
            tree.verify_root()
            _validate_destination(tree, month, month_identity)
            with tree.directory(Path(_INBOX)) as inbox:
                if _binding(os.fstat(inbox)) != inbox_identity:
                    _conflict("备份入口在整理时发生变化")
            state = journal.read(name)
            is_bucket = index < len(buckets)
            folder = Path(step["target"]) if is_bucket else Path(step[0]["target"]).parent
            rows = _bucket_moves(step) if is_bucket else step
            if state is not None and state["phase"] == "done":
                _record_result(tree, folder, rows, state, layouts)
                destinations[str(folder)] = state["target_directory"]
                continue
            if not is_bucket:
                expected = destinations[str(folder)] or (state or {}).get("target_directory")
                _validate_destination(tree, folder, expected)
            if state is None:
                state = {"phase": "pending"}
                journal.save(name, state)
            if is_bucket:
                state = _publish_bucket(tree, journal, name, step, rows, state, allow_fuse_compat=allow_fuse_compat)
            else:
                state = _publish_group(tree, journal, name, step, state, allow_fuse_compat=allow_fuse_compat)
            journal.save(name, {**state, "phase": "done"})
            destinations[str(folder)] = state["target_directory"]
            _record_result(tree, folder, rows, state, layouts)
        for folder, layout in layouts.items():
            _verified_entries(tree, Path(folder), layout)


def _directory_identity(tree: _Tree, path: Path) -> list[int] | None:
    current = tree.entry(path)
    if current is None:
        return None
    if not stat.S_ISDIR(current.st_mode):
        _conflict("相册整理路径不是目录", path)
    return _binding(current)
