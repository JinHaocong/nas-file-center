"""Bounded, read-only adapter for the official PikPak CLI device flow."""

from __future__ import annotations

import json
import logging
import os
import re
import signal
import stat
import subprocess
import time
from collections.abc import Callable
from contextlib import contextmanager
from pathlib import Path
from selectors import EVENT_READ, DefaultSelector
from unicodedata import normalize

from app.cloud_copy.handler import _reserved_parts
from app.config import Settings
from app.download_verification.webdav import MAX_ENTRIES, WebDAVError, segment

from .pikpak_auth import DeviceSessions, PikPakError, invalid_reply, revoked

log = logging.getLogger(__name__)

_COMMAND_SECONDS = 35
# Building a large manifest runs one `ls` per directory page. A single slow or
# rate-limited page must not fail the whole copy, so those pages get a longer
# window and a few spaced retries. Interactive browsing keeps the short window.
_LIST_SECONDS = 90
_LIST_RETRY_DELAYS = (2, 5, 15, 30, 60)
_LIMIT_MIN_DELAY = 15
_TRANSIENT = frozenset({"PIKPAK_TIMEOUT", "PIKPAK_NETWORK", "PIKPAK_LIMIT"})
_STALL_SECONDS = 180
_MAX_JSON = 8 * 1024 * 1024
_ID = re.compile(r"[A-Za-z0-9_][a-zA-Z0-9_-]{0,255}")


def _timeout() -> PikPakError:
    return PikPakError("PIKPAK_TIMEOUT", "PikPak 响应超时，请检查网络连接后重试。")


def _failure(diagnostic: bytes) -> PikPakError:
    # -F json writes {error: {code, reason, ...}} to stderr. Match only
    # structured fields so file names and hints cannot change the policy or session.
    try:
        response = json.loads(diagnostic)
        error = response.get("error") if isinstance(response, dict) else None
        if not isinstance(error, dict):
            error = {}
    except (ValueError, RecursionError):
        error = {}
    code = str(error.get("code", "")).upper()
    if code in {
        "UNAUTHENTICATED",
        "UNAUTHORIZED",
        "TOKEN_EXPIRED",
        "TOKEN_REFRESH_FAILED",
        "INVALID_GRANT",
        "NOT_LOGGED_IN",
        "CREDENTIALS_ERROR",
        "TOKEN_REVOKED",
    }:
        return revoked()
    if code in {"ACCESS_DENIED", "AUTHORIZATION_DENIED", "DENIED"}:
        return PikPakError("PIKPAK_DENIED", "PikPak 未授予访问权限，请确认授权范围。")
    if code in {"EXPIRED_TOKEN", "DEVICE_CODE_EXPIRED", "EXPIRED"}:
        return PikPakError("PIKPAK_EXPIRED", "授权短码已过期，请重新获取。")
    if code in {"TRANSFER_QUOTA_EXCEEDED", "CONNECTED_APPS_QUOTA_EXCEEDED"}:
        return PikPakError("PIKPAK_QUOTA", "PikPak 传输配额已用尽，请查看已连接应用的限额。")
    if code in {"FILE_NOT_FOUND", "NOT_FOUND", "INVALID_FILE_ID", "INVALID_PARENT_ID"}:
        return PikPakError("PIKPAK_MISSING", "云端文件已变化，请刷新目录。")
    if code in {"FILESYSTEM_ERROR", "DISK_FULL"}:
        return PikPakError("PIKPAK_STORAGE", "无法写入 NAS，请检查目标目录和剩余空间。")
    if code in {"USAGE_ERROR", "INVALID_ARGUMENT"}:
        return PikPakError("PIKPAK_CONFIG", "请检查 PikPak CLI 版本和部署参数。")
    labels = {code, str(error.get("reason", "")).upper()}
    statuses = {str(error.get(key)) for key in ("http_status", "status_code", "status")}
    if "429" in statuses or labels & {"429", "RATE_LIMITED", "RATE_LIMIT_EXCEEDED", "TOO_MANY_REQUESTS"}:
        return PikPakError("PIKPAK_LIMIT", "PikPak 请求过于频繁，请稍后再试。")
    if statuses & {"408", "504"} or labels & {
        "408",
        "504",
        "TIMEOUT",
        "REQUEST_TIMEOUT",
        "NETWORK_TIMEOUT",
        "GATEWAY_TIMEOUT",
        "DEADLINE_EXCEEDED",
        "CONTEXT DEADLINE EXCEEDED",
        "I/O TIMEOUT",
    }:
        return _timeout()
    return PikPakError("PIKPAK_NETWORK", "暂时无法访问 PikPak，请检查网络连接后重试。")


def _cancelled() -> PikPakError:
    return PikPakError("PIKPAK_CANCELLED", "已取消复制。")


def _pause(seconds: float, cancelled: Callable[[], bool] | None) -> None:
    deadline = time.monotonic() + seconds
    while (left := deadline - time.monotonic()) > 0:
        if cancelled and cancelled():
            raise _cancelled()
        time.sleep(min(0.25, left))


def _stop(proc: subprocess.Popen) -> None:
    if proc.poll() is not None:
        return
    for sig in (signal.SIGTERM, signal.SIGKILL):
        try:
            os.killpg(proc.pid, sig)
            proc.wait(timeout=2)
            return
        except ProcessLookupError:
            return
        except subprocess.TimeoutExpired:
            continue


def _byte_count(partial: Path, pid: int) -> int:
    # A .part may be sparse or preallocated. Do not treat the apparent size
    # or an out-of-order final chunk as a completed download.
    try:
        info = partial.lstat()
    except FileNotFoundError:
        return 0
    if not stat.S_ISREG(info.st_mode):
        raise PikPakError("PIKPAK_STORAGE", "下载临时文件类型异常。")
    allocated = min(info.st_size, info.st_blocks * 512)
    try:
        for line in Path(f"/proc/{pid}/io").read_text().splitlines():
            if line.startswith("wchar:"):
                return min(allocated, int(line.partition(":")[2]))
    except (ValueError, OSError):
        pass
    return allocated


def _collect(
    proc: subprocess.Popen,
    *,
    partial: Path | None = None,
    cancelled: Callable[[], bool] | None = None,
    progress: Callable[[int], None] | None = None,
    seconds: float | None = None,
) -> bytes:
    output, diagnostic = bytearray(), bytearray()
    window = _STALL_SECONDS if partial else (seconds or _COMMAND_SECONDS)
    began = active = reported = time.monotonic()
    previous = 0
    with DefaultSelector() as ready:
        ready.register(proc.stdout, EVENT_READ, output)
        ready.register(proc.stderr, EVENT_READ, diagnostic)
        while ready.get_map() or proc.poll() is None:
            now = time.monotonic()
            if cancelled and cancelled():
                raise _cancelled()
            if partial is not None and progress is not None:
                current = _byte_count(partial, proc.pid)
                advanced = current > previous
                if advanced:
                    previous, active = current, now
                if advanced or previous and now - reported >= 1:
                    # Keep a real zero-speed interval distinct from a missing poll.
                    progress(previous)
                    reported = now
            if now - active > window or now - began > 86400:
                raise _timeout()
            for key, _ in ready.select(0.25):
                data = os.read(key.fd, 65536)
                if not data:
                    ready.unregister(key.fd)
                elif key.data is output:
                    if len(output) + len(data) > _MAX_JSON:
                        raise invalid_reply()
                    output.extend(data)
                else:
                    diagnostic.extend(data)
                    del diagnostic[:-16384]
    if proc.returncode:
        raise _failure(bytes(diagnostic or output))
    return bytes(output)


def _entry(raw: dict) -> dict:
    if not isinstance(raw, dict):
        raise invalid_reply()
    name, key, kind = raw.get("name"), raw.get("id"), raw.get("kind")
    try:
        if (
            segment(name).strip() != name
            or len(name.encode("utf-8")) > 255
            or "\x7f" in name
            or not isinstance(key, str)
            or not _ID.fullmatch(key)
        ):
            raise invalid_reply()
    except (WebDAVError, UnicodeError):
        raise invalid_reply() from None
    if kind in ("drive#folder", "folder"):
        return {"id": key, "kind": "directory", "name": name, "size": None}
    size = raw.get("size")
    if isinstance(size, str) and re.fullmatch(r"[0-9]{1,19}", size):
        size = int(size)
    if kind not in ("drive#file", "file") or type(size) is not int or not 0 <= size < 2**63:
        raise invalid_reply()
    return {"id": key, "kind": "file", "name": name, "size": size}


class PikPakCLI(DeviceSessions):
    def __init__(self, settings: Settings, *, connection_id: str | None = None):
        self._settings = settings
        self._bound = connection_id
        super().__init__(settings.config_dir.absolute() / "pikpak", settings.pikpak_proxy, self._json)

    def bind(self, connection_id: str) -> PikPakCLI:
        if not connection_id:
            raise revoked()
        return PikPakCLI(self._settings, connection_id=connection_id)

    def with_parallel(self, count: int) -> PikPakCLI:
        """Pin one download's stream count without mutating the shared deployment settings."""
        if type(count) is not int or not 1 <= count <= 8:
            raise PikPakError("PIKPAK_CONFIG", "单文件连接数必须为 1 至 8 的整数。")
        settings = self._settings.model_copy(update={"pikpak_parallel": count})
        return PikPakCLI(settings, connection_id=self._bound)

    @contextmanager
    def _reader(self):
        with self._lock(shared=True):
            current = self.connection_id()
            if self._bound is not None and self._bound != current:
                raise revoked()
            try:
                yield
            except PikPakError as exc:
                if exc.code == "PIKPAK_REVOKED":
                    # Concurrent readers all belong to this generation. The
                    # exclusive auth operations cannot publish a new one yet.
                    self._write({"status": "revoked"})
                raise

    def _environment(self) -> dict[str, str]:
        home = str(self._home)
        env = {
            "HOME": home,
            "PIKPAK_DIR": home,
            "TMPDIR": home,
            "LANG": "C.UTF-8",
            "NO_COLOR": "1",
            "PATH": os.defpath,
            "PIKPAK_NO_LOG": "1",
            "PIKPAK_NO_UPDATE_NOTIFIER": "1",
            "PIKPAK_NO_SKILL_SYNC": "1",
            "PIKPAK_CREDENTIALS": str(self._credentials),
        }
        if os.path.lexists(self._home / ".pat.json"):
            raise PikPakError("PIKPAK_STORAGE", "PikPak 独立授权目录不能包含其他访问令牌。")
        proxy = self._settings.pikpak_proxy
        if proxy:
            env.update(HTTP_PROXY=proxy, HTTPS_PROXY=proxy)
        return env

    def _run(self, args: list[str], *, pass_fds: tuple[int, ...] = (), **monitor) -> bytes:
        try:
            proc = subprocess.Popen(
                [self._settings.pikpak_cli_binary, *args, "-F", "json"],
                cwd=self._home,
                env=self._environment(),
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                pass_fds=pass_fds,
                start_new_session=True,
                umask=0o077,
            )
        except OSError:
            raise PikPakError("PIKPAK_CONFIG", "无法启动 PikPak 官方 CLI，请检查部署。") from None
        with proc:
            try:
                return _collect(proc, **monitor)
            finally:
                _stop(proc)

    def _json(
        self, args: list[str], *, cancelled: Callable[[], bool] | None = None, seconds: float | None = None
    ) -> dict:
        try:
            data = json.loads(self._run(args, cancelled=cancelled, seconds=seconds))
        except PikPakError as exc:
            if args[:1] == ["auth"] and exc.code == "PIKPAK_TIMEOUT":
                raise PikPakError("PIKPAK_NETWORK", str(exc)) from None
            raise
        except (ValueError, RecursionError):
            raise invalid_reply() from None
        if not isinstance(data, dict):
            raise invalid_reply()
        return data

    def _page(self, args: list[str], cancelled: Callable[[], bool] | None, patient: bool) -> dict:
        if not patient:
            return self._json(args, cancelled=cancelled)
        for attempt, delay in enumerate((*_LIST_RETRY_DELAYS, None), 1):
            try:
                return self._json(args, cancelled=cancelled, seconds=_LIST_SECONDS)
            except PikPakError as exc:
                if exc.code not in _TRANSIENT or delay is None:
                    raise
                if exc.code == "PIKPAK_LIMIT":
                    delay = max(delay, _LIMIT_MIN_DELAY)
                log.warning("PikPak listing attempt %d failed (%s), retrying in %ss", attempt, exc.code, delay)
                _pause(delay, cancelled)
        raise AssertionError("unreachable")

    def _list(
        self, folder_id: str | None, cancelled: Callable[[], bool] | None = None, *, patient: bool = False
    ) -> list[dict]:
        if folder_id is not None and (not isinstance(folder_id, str) or not _ID.fullmatch(folder_id)):
            raise invalid_reply()
        args = ["ls", "--raw", "--limit", "200"]
        if folder_id:
            args += ["--parent", folder_id]
        names, ids, tokens = set(), set(), set()
        rows = []
        token = ""
        while True:
            if cancelled and cancelled():
                raise _cancelled()
            data = self._page(args + (["--token=" + token] if token else []), cancelled, patient)
            files, token = data.get("files"), data.get("next_page_token")
            if not isinstance(files, list) or len(ids) + len(files) > MAX_ENTRIES:
                raise invalid_reply()
            for raw in files:
                row = _entry(raw)
                if folder_id and raw.get("parent_id", folder_id) != folder_id:
                    raise invalid_reply()
                key = normalize("NFC", row["name"]).casefold()
                if key in names or row["id"] in ids:
                    raise PikPakError("PIKPAK_AMBIGUOUS", "云端目录有同名或重复条目，无法安全复制。")
                names.add(key)
                ids.add(row["id"])
                rows.append(row)
            if token is None or token == "":
                return rows
            if (
                not isinstance(token, str)
                or token in tokens
                or not files
                or len(tokens) >= 2000
                or not re.fullmatch(r"[!-~]{1,4096}", token)
            ):
                raise invalid_reply()
            tokens.add(token)

    def children(self, folder_id: str, *, cancelled: Callable[[], bool] | None = None) -> list[dict]:
        """Return the entire inventory. The manifest builder rejects reserved descendants."""
        with self._reader():
            return self._list(folder_id, cancelled, patient=True)

    def entries(self, parts: tuple[str, ...]) -> list[dict]:
        if _reserved_parts(parts):
            raise PikPakError("PIKPAK_MISSING", "不能浏览系统保留目录。")
        with self._reader():
            parent = None
            for part in parts:
                parent = next(
                    (
                        row["id"]
                        for row in self._list(parent)
                        if row["kind"] == "directory" and row["name"] == part
                    ),
                    None,
                )
                if parent is None:
                    raise PikPakError("PIKPAK_MISSING", "云端目录已变化，请从根目录重新选择。")
            return [entry for entry in self._list(parent) if not _reserved_parts((entry["name"],))]

    def download(
        self, file_id: str, destination: Path, *, cancelled: Callable[[], bool], progress: Callable[[int], None]
    ) -> None:
        if not isinstance(file_id, str) or not _ID.fullmatch(file_id) or not destination.is_absolute():
            raise invalid_reply()
        # Keep the caller's pinned directory alive inside the CLI process.
        fd_path = re.fullmatch(r"(?:/proc/self/fd|/dev/fd)/([0-9]+)", str(destination.parent))
        fds = (int(fd_path[1]),) if fd_path else ()
        partial = destination.with_name(destination.name + ".part")
        with self._reader():
            if cancelled():
                raise PikPakError("PIKPAK_CANCELLED", "已取消复制。")
            if os.path.lexists(destination) or os.path.lexists(partial):
                raise PikPakError("PIKPAK_STORAGE", "下载暂存位置已占用。")
            self._run(
                ["download", file_id, "--parallel", str(self._settings.pikpak_parallel), "-o", str(destination)],
                pass_fds=fds,
                partial=partial,
                cancelled=cancelled,
                progress=progress,
            )
            try:
                result = destination.lstat()
                if stat.S_ISREG(result.st_mode) and result.st_nlink == 1:
                    progress(result.st_size)
                    return
            except FileNotFoundError:
                pass
            raise PikPakError("PIKPAK_INCOMPLETE", "未取得完整的下载文件。")
