from __future__ import annotations

import hashlib
import json
import os
import re
import stat
import subprocess
import time
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from pathlib import Path

_CLI_TIMEOUT = 12
_CONFIRM_TIMEOUT = 5.0
_CLI_ENV = ("PATH", "HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "TMPDIR", "LANG", "LC_ALL",
            "SSL_CERT_FILE", "SSL_CERT_DIR", "HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY")
_AUTHORIZATION_ERRORS = frozenset({"E_OAUTH", "E_NOT_LOGGED_IN"})


class ZSpaceRecycleError(OSError):
    """The official recycle operation did not reach a confirmed outcome."""


class RecycleUnavailable(ZSpaceRecycleError):
    """The recycle operation was not submitted or was explicitly rejected."""


class RecycleSourceChanged(ZSpaceRecycleError):
    """The source failed its identity or emptiness check before submission."""


class RecycleUncertain(ZSpaceRecycleError):
    """Do not replay or use another destination until this path is reconciled."""

    def __init__(self, path: Path, message: str):
        super().__init__(message)
        self.path = path


class ZSpaceConnectionError(ZSpaceRecycleError):
    """A classified CLI failure with a safe message for local callers."""

    def __init__(self, status: str, message: str):
        super().__init__(message)
        self.status = status


def _valid_parts(parts: Sequence[str]) -> bool:
    return all(part not in {"", ".", ".."} and part.casefold() != ".recycle"
               and "\\" not in part and all(ord(char) >= 32 for char in part) for part in parts)


def _identity(info: os.stat_result, include_ctime: bool) -> tuple[int, ...]:
    identity = (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns)
    return (*identity, info.st_ctime_ns) if include_ctime else identity


@dataclass(frozen=True)
class ZSpaceRecycleClient:
    executable: Path
    profile: str
    local_root: Path
    remote_root: str
    cli_home: Path | None = None

    def __post_init__(self) -> None:
        if not self.executable.is_absolute() or not self.local_root.is_absolute():
            raise ValueError("极空间命令和容器映射根必须使用绝对路径")
        if self.local_root.anchor != "/" or not self.local_root.parts[1:] or not _valid_parts(self.local_root.parts[1:]):
            raise ValueError("容器映射根无效")
        if not self.remote_root.startswith("/") or not _valid_parts(self.remote_root[1:].split("/")):
            raise ValueError("极空间映射根无效")
        if not re.fullmatch(r"[A-Za-z0-9._-]{1,64}", self.profile) or self.profile.endswith("."):
            raise ValueError("极空间授权 profile 名称无效")
        home = self.cli_home
        if home is None and os.environ.get("ZSPACE_CLI_HOME"):
            home = Path(os.environ["ZSPACE_CLI_HOME"])
        if home is not None and not home.is_absolute():
            raise ValueError("极空间授权目录必须使用绝对路径")
        object.__setattr__(self, "cli_home", home)

    def remote_path(self, source: Path) -> str:
        """Translate a descendant without resolving it into a different share."""
        if not source.is_relative_to(self.local_root):
            raise ValueError("文件超出极空间映射范围")
        relative = source.relative_to(self.local_root)
        if not relative.parts or not _valid_parts(relative.parts):
            raise ValueError("极空间文件路径无效")
        return self.remote_root + "/" + relative.as_posix()

    def _run(self, action: str, params: dict, *, confirm: bool = False):
        args = ["file", action, "--params", json.dumps(params, ensure_ascii=False)]
        if confirm:
            args.append("--yes")
        return self.run_cli(*args)

    def cli_arguments(self, *args: str) -> list[str]:
        return [str(self.executable), "--profile", self.profile, "--timeout", str(_CLI_TIMEOUT), *args]

    def cli_environment(self) -> dict[str, str]:
        # The official CLI needs its runtime and credential location, never the application's secrets.
        env = {key: os.environ[key] for key in _CLI_ENV if key in os.environ}
        if self.cli_home is not None:
            env["ZSPACE_CLI_HOME"] = str(self.cli_home)
        return env

    def run_cli(self, *args: str):
        try:
            result = subprocess.run(
                self.cli_arguments(*args), env=self.cli_environment(), stdin=subprocess.DEVNULL,
                capture_output=True, check=False, timeout=_CLI_TIMEOUT + 3,
            )
        except subprocess.TimeoutExpired:
            raise ZSpaceConnectionError("unreachable", "极空间命令超时，回收结果待核对") from None
        except OSError:
            raise RecycleUnavailable("无法启动极空间官方命令") from None
        if result.returncode != 0:
            # Only recognize explicit codes. CLI diagnostics can contain sensitive paths or credentials.
            for raw in (result.stderr, result.stdout):
                try:
                    failure = json.loads(raw or b"null")
                except (ValueError, RecursionError):
                    continue
                detail = failure.get("error") if isinstance(failure, dict) and failure.get("ok") is False else None
                code = detail.get("code") if isinstance(detail, dict) else None
                if isinstance(code, str) and code in _AUTHORIZATION_ERRORS:
                    raise ZSpaceConnectionError("authorization_failed", "极空间授权无法验证，请到设置检查回收授权")
                if code == "E_PERMISSION" and args[:2] == ("file", "delete"):
                    raise RecycleUnavailable("极空间拒绝当前授权执行回收")
                if code in ("E_NETWORK", "E_TIMEOUT"):
                    raise ZSpaceConnectionError("unreachable", "暂时无法连接极空间，回收结果待核对")
            raise ZSpaceRecycleError("极空间命令未返回成功")
        try:
            payload = json.loads(result.stdout)
        except (TypeError, ValueError):
            raise ZSpaceRecycleError("极空间命令返回了无法验证的结果") from None
        if not isinstance(payload, dict) or payload.get("ok") is not True or "data" not in payload:
            raise ZSpaceRecycleError("极空间命令未确认成功")
        return payload["data"]

    def binding_id(self) -> str:
        """Freeze the configured destination for the lifetime of the preview."""
        home = [str(self.cli_home)] if self.cli_home is not None else [
            str(Path.home()), os.environ.get("XDG_CONFIG_HOME", ""),
        ]
        config = [str(self.executable), self.profile, str(self.local_root), self.remote_root, *home]
        # Version the fingerprint so older recycle previews must be renewed.
        return "config-v1:" + hashlib.sha256(json.dumps(config).encode("utf-8")).hexdigest()

    def probe_recycle_root(self) -> None:
        """Check live read access to the configured NAS root without requesting a mutation."""
        try:
            result = self._run("list", {"path": self.remote_root, "num": 1})
        except ZSpaceRecycleError as exc:
            raise RecycleUnavailable("极空间当前无法验证授权或访问回收映射目录") from exc
        if not isinstance(result, (dict, list)):
            raise RecycleUnavailable("极空间未确认回收映射目录可用")

    def _local_identity(
        self, path: Path, *, directory: bool, include_ctime: bool, require_empty: bool = False
    ) -> tuple[int, ...] | None:
        try:
            if path.parent.resolve(strict=True) != path.parent:
                raise ZSpaceRecycleError("回收文件的父目录已变化")
            try:
                info = path.lstat()
            except FileNotFoundError:
                return None
            expected_kind = stat.S_ISDIR if directory else stat.S_ISREG
            if not expected_kind(info.st_mode):
                raise ZSpaceRecycleError("回收路径已不再指向原目录" if directory else "回收路径已不再指向原普通文件")
            identity = _identity(info, include_ctime)
            if require_empty:
                flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
                fd = os.open(path, flags)
                try:
                    if _identity(os.fstat(fd), include_ctime) != identity or os.listdir(fd):
                        raise ZSpaceRecycleError("目录已变化或不再为空，已保留目录内容")
                finally:
                    os.close(fd)
            return identity
        except ZSpaceRecycleError:
            raise
        except (OSError, RuntimeError):
            raise ZSpaceRecycleError("无法核对回收文件原路径") from None

    def recycle(
        self,
        source: Path,
        *,
        identity: Sequence[int],
        fence: Callable[[], None],
        before_dispatch: Callable[[Path], None] | None = None,
        directory: bool = False,
        require_empty: bool = False,
    ) -> None:
        """Send the verified original path once, after persisting any required intent."""
        self._recycle_paths(
            (source,), (tuple(identity),), fence=fence, directory=directory, require_empty=require_empty,
            before_dispatch=(lambda: before_dispatch(source)) if before_dispatch is not None else None,
        )

    def recycle_files(
        self,
        sources: Sequence[Path],
        *,
        identities: Sequence[Sequence[int]],
        fence: Callable[[], None],
        before_dispatch: Callable[[], None],
    ) -> None:
        """Submit both components of a Live Photo together. Partial success requires review."""
        paths = tuple(sources)
        frozen = tuple(map(tuple, identities))
        if (len(paths) != 2 or len(frozen) != 2 or paths[0].parent != paths[1].parent
                or paths[0] == paths[1] or frozen[0][:2] == frozen[1][:2]):
            raise RecycleSourceChanged("实况照片配对信息无效")
        self._recycle_paths(paths, frozen, fence=fence, directory=False, require_empty=False,
                            before_dispatch=before_dispatch)

    def _recycle_paths(
        self,
        sources: tuple[Path, ...],
        identities: tuple[tuple[int, ...], ...],
        *,
        fence: Callable[[], None],
        directory: bool,
        require_empty: bool,
        before_dispatch: Callable[[], None] | None,
    ) -> None:
        try:
            remote = [self.remote_path(source) for source in sources]
        except ValueError as exc:
            raise RecycleUnavailable(str(exc)) from exc
        if any(len(row) not in (4, 5) or any(type(value) is not int for value in row) for row in identities):
            raise RecycleSourceChanged("回收文件身份不完整")

        def observe():
            return tuple(self._local_identity(
                source, directory=directory, include_ctime=len(expected) == 5, require_empty=require_empty,
            ) for source, expected in zip(sources, identities, strict=True))

        def verify_before_dispatch() -> None:
            try:
                current = observe()
            except ZSpaceRecycleError as exc:
                raise RecycleSourceChanged(str(exc)) from exc
            if current != identities:
                raise RecycleSourceChanged("回收文件已变化，需重新预览")

        fence()
        verify_before_dispatch()
        if before_dispatch is not None:
            before_dispatch()
            fence()
            verify_before_dispatch()

        try:
            self._run("delete", {"paths": remote}, confirm=True)
        except ZSpaceRecycleError as exc:
            denied = isinstance(exc, RecycleUnavailable) or (
                isinstance(exc, ZSpaceConnectionError) and exc.status == "authorization_failed"
            )
            if denied:
                # Never offer a second destination if a remote batch may
                # already have removed one of the reviewed originals.
                try:
                    unchanged = observe() == identities
                except ZSpaceRecycleError:
                    unchanged = False
                if unchanged:
                    raise RecycleUnavailable(str(exc)) from exc
            raise RecycleUncertain(sources[0], str(exc)) from exc

        deadline = time.monotonic() + _CONFIRM_TIMEOUT
        while True:
            try:
                current = observe()
            except ZSpaceRecycleError as exc:
                raise RecycleUncertain(sources[0], str(exc)) from exc
            if all(info is None for info in current):
                fence()
                return
            for source, info, expected in zip(sources, current, identities, strict=True):
                if info is not None and info != expected:
                    raise RecycleUncertain(source, "回收期间原路径已被替换，结果待核对")
            if time.monotonic() >= deadline:
                raise RecycleUncertain(sources[0], "极空间已接收请求，原文件仍在，回收结果待核对")
            time.sleep(0.1)
