"""Private device-flow state shared by the API and PikPak readers."""

from __future__ import annotations

import fcntl
import json
import os
import re
import secrets
import stat
import tempfile
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path
from urllib.parse import parse_qs, urlsplit


class PikPakError(Exception):
    """Only messages defined here or in the adapter may reach the API."""

    def __init__(self, code: str, message: str):
        self.code = code
        super().__init__(message)


def invalid_reply() -> PikPakError:
    return PikPakError("PIKPAK_INVALID_RESPONSE", "PikPak 返回的数据不完整，请刷新后重试。")


def revoked() -> PikPakError:
    return PikPakError("PIKPAK_REVOKED", "PikPak 授权已失效，请重新连接。")


def _validate_challenge(data: dict) -> None:
    url = data.get("verification_uri")
    device, user = data.get("device_code"), data.get("user_code")
    interval, expires = data.get("interval"), data.get("expires_in")
    if (
        not isinstance(url, str)
        or not url.isascii()
        or len(url) > 2048
        or re.search(r"[\x00-\x20\x7f]", url)
        or not isinstance(device, str)
        or not re.fullmatch(r"[!-~]{1,4096}", device)
        or device.startswith("-")
        or not isinstance(user, str)
        or not re.fullmatch(r"[a-zA-Z0-9-]{4,64}", user)
        or type(interval) is not int
        or not 1 <= interval <= 60
        or type(expires) is not int
        or not 1 <= expires <= 3600
    ):
        raise invalid_reply()
    try:
        parsed = urlsplit(url)
        query = parse_qs(parsed.query, strict_parsing=True, max_num_fields=2)
    except ValueError:
        raise invalid_reply() from None
    if (
        parsed.scheme != "https"
        or parsed.netloc != "mypikpak.com"
        or parsed.path != "/drive/activate"
        or parsed.fragment
        or query.get("scope") != ["files:read"]
        or len(query.get("client_id", [])) != 1
        or not re.fullmatch(r"[a-zA-Z0-9_.-]{1,128}", query["client_id"][0])
    ):
        raise invalid_reply()


def _private_path(path: Path, *, directory: bool = False) -> bool:
    """Refuse symlinks, unexpected owners and group/world-accessible secrets."""
    try:
        info = path.lstat()
    except FileNotFoundError:
        return False
    expected = stat.S_ISDIR if directory else stat.S_ISREG
    if (
        info.st_uid != os.geteuid()
        or info.st_mode & 0o077
        or not expected(info.st_mode)
        or not directory
        and info.st_nlink != 1
    ):
        raise PikPakError("PIKPAK_STORAGE", "请检查 PikPak 授权目录的所有者和私有权限。")
    return True


class DeviceSessions:
    """A durable random connection ID binds queued work to the authorized account.

    The flow ID may be returned to the admin. The separate device code is only
    handed to the official CLI. Readers share the lock across processes, so a
    disconnect cannot replace credentials underneath a running CLI command.
    """

    def __init__(self, home: Path, proxy: str, invoke: Callable[[list[str]], dict]):
        self._home = home
        self._credentials = home / ".credentials.json"
        self._session = home / ".session.json"
        self._invoke = invoke
        self._proxy_name = "直连"
        if proxy:
            try:
                parsed = urlsplit(proxy)
                if parsed.scheme not in ("http", "https", "socks5", "socks5h") or not parsed.hostname:
                    raise ValueError
                self._proxy_name = "WARP" if parsed.hostname == "warp" else "代理"
            except ValueError:
                raise PikPakError("PIKPAK_CONFIG", "请检查 PikPak 网络代理配置。") from None

    def _read(self) -> dict:
        if not _private_path(self._home, directory=True) or not _private_path(self._session):
            return {"status": "start"}
        try:
            if self._session.stat().st_size > 16384:
                raise ValueError
            data = json.loads(self._session.read_bytes())
            if not isinstance(data, dict) or data.get("status") not in ("guide", "linked", "revoked"):
                raise ValueError
            if data["status"] == "guide":
                if data["expiry"] <= time.time():
                    return {"status": "expired"}
                _validate_challenge(data)
                if not re.fullmatch("[a-f0-9]{32}", data["flow_id"]) or not isinstance(
                    data["next_poll"], (int, float)
                ):
                    raise ValueError
            elif data["status"] == "linked":
                if not _private_path(self._credentials):
                    return {"status": "revoked"}
                if not re.fullmatch("[a-f0-9]{32}", data["connection_id"]):
                    raise ValueError
            return data
        except FileNotFoundError:  # A different process completed a disconnect.
            return {"status": "start"}
        except (ValueError, KeyError, TypeError, RecursionError):
            raise PikPakError("PIKPAK_STORAGE", "PikPak 授权记录异常，请断开后重新连接。") from None

    def _write(self, data: dict) -> None:
        with tempfile.NamedTemporaryFile(dir=self._home, delete_on_close=False) as temp:
            temp.write(json.dumps(data).encode("utf-8"))
            temp.flush()
            os.replace(temp.name, self._session)

    def _secure_credentials(self) -> None:
        """Only accept the CLI's own, newly created, nonempty OAuth file."""
        try:
            fd = os.open(self._credentials, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except OSError:
            raise invalid_reply() from None
        try:
            info = os.fstat(fd)
            if (
                not stat.S_ISREG(info.st_mode)
                or info.st_nlink != 1
                or info.st_uid != os.geteuid()
                or not info.st_size
            ):
                raise invalid_reply()
            os.fchmod(fd, 0o600)
        finally:
            os.close(fd)

    @contextmanager
    def _lock(self, *, shared: bool = False) -> Iterator[None]:
        self._home.mkdir(mode=0o700, parents=True, exist_ok=True)
        _private_path(self._home, directory=True)
        fd = os.open(self._home / ".access.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        try:
            try:
                fcntl.flock(fd, (fcntl.LOCK_SH if shared else fcntl.LOCK_EX) | fcntl.LOCK_NB)
            except BlockingIOError:
                raise PikPakError("PIKPAK_BUSY", "PikPak 正在使用中，请稍后重试。") from None
            yield
        finally:
            os.close(fd)

    def _view(self, state: dict) -> dict:
        result = {"status": state["status"], "proxy": self._proxy_name}
        if state["status"] == "guide":
            result.update({key: state[key] for key in ("flow_id", "verification_uri", "user_code", "interval")})
            result["expires_at"] = datetime.fromtimestamp(state["expiry"], UTC).isoformat()
        elif state["status"] == "linked":
            result["connection_id"] = state["connection_id"]
        return result

    def status(self) -> dict:
        # Atomic snapshots avoid waiting for network activity or long transfers.
        return self._view(self._read())

    def connection_id(self) -> str:
        state = self._read()
        if state["status"] != "linked":
            raise revoked()
        return state["connection_id"]

    def begin(self) -> dict:
        with self._lock():
            state = self._read()
            if state["status"] == "linked":
                return self._view(state)
            self._session.unlink(missing_ok=True)
            self._credentials.unlink(missing_ok=True)
            try:
                data = self._invoke(
                    ["auth", "login", "-m", "device", "--scope", "files:read", "--label", "NAS File Center"]
                )
            except PikPakError as exc:
                if exc.code == "PIKPAK_NETWORK":
                    return self._view({"status": "network"})
                raise
            _validate_challenge(data)
            state = {
                key: data[key]
                for key in ("device_code", "user_code", "verification_uri", "interval", "expires_in")
            }
            now = time.time()
            state.update(
                status="guide",
                flow_id=secrets.token_hex(16),
                expiry=now + data["expires_in"],
                next_poll=now + data["interval"],
            )
            self._write(state)
            return self._view(state)

    def poll(self, flow_id: str) -> dict:
        with self._lock():
            state = self._read()
            if state["status"] == "linked":
                return self._view(state)
            if state["status"] == "expired":
                self._session.unlink(missing_ok=True)
            if state["status"] != "guide" or state["flow_id"] != flow_id:
                return self._view({"status": "expired"})
            if time.time() < state["next_poll"]:
                return self._view(state)
            try:
                response = self._invoke(["auth", "login", "--continue", state["device_code"]])
                status = response.get("status")
            except PikPakError as exc:
                if exc.code == "PIKPAK_NETWORK":
                    return self._view({"status": "network"})
                status = {"PIKPAK_EXPIRED": "expired", "PIKPAK_DENIED": "denied"}.get(exc.code)
                if not status:
                    raise
            if status == "success":
                self._secure_credentials()
                state = {"status": "linked", "connection_id": secrets.token_hex(16)}
            elif status in ("expired", "denied", "access_denied", "expired_token"):
                self._session.unlink(missing_ok=True)
                return self._view({"status": "expired" if "expired" in status else "denied"})
            elif status in ("pending", "slow_down", "authorization_pending"):
                if status == "slow_down":
                    state["interval"] = min(60, state["interval"] + 5)
                state["next_poll"] = time.time() + state["interval"]
            else:
                raise invalid_reply()
            self._write(state)
            return self._view(state)

    def cancel_auth(self, flow_id: str) -> dict:
        with self._lock():
            state = self._read()
            if state["status"] == "linked":
                return self._view(state)
            if state["status"] == "expired" or state.get("flow_id") == flow_id:
                self._session.unlink(missing_ok=True)
            return self._view({"status": "start"})

    def disconnect(self) -> dict:
        with self._lock():
            # As in 'auth logout', remove only local OAuth state. Preserve the
            # stable .device.json identity across logins, not the credential.
            self._credentials.unlink(missing_ok=True)
            self._session.unlink(missing_ok=True)
            return self._view({"status": "start"})
