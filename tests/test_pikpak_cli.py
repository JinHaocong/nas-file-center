"""Exercise the PikPak subprocess boundary without any network or real profile."""

import json
import os
import sys
import time
from pathlib import Path

import pytest

from app.cloud_files import pikpak_cli
from app.cloud_files.pikpak_cli import PikPakCLI, PikPakError
from app.config import Settings


@pytest.fixture
def cli(tmp_path, monkeypatch):
    binary = tmp_path / "fake-pikpak"
    binary.write_text(
        "#!"
        + sys.executable
        + "\n"
        + r"""
import json, os, sys, time
from pathlib import Path

home = Path(os.environ["PIKPAK_DIR"])
assert Path.cwd() == home == Path(os.environ["HOME"])
assert os.environ["HTTPS_PROXY"] == "socks5://warp:1080"
assert os.environ.get("PIKPAK_NO_LOG") == "1"
assert not os.getenv("PIKPAK_TOKEN")
assert sys.argv[-2:] == ["-F","json"]
args = sys.argv[1:-2]
credentials = home / ".credentials.json"
choice = Path("mode").read_text() if Path("mode").exists() else ""
if choice == "hang":
    time.sleep(10)
if choice == "fail":
    print("https://private.invalid/?access_token=SECRET", file=sys.stderr)
    sys.exit(1)
if args[:2] == ["auth","login"]:
    if "--continue" not in args:
        assert "-m" in args and "device" in args and "files:read" in args and "NAS File Center" in args
        uri = "https://mypikpak.com/drive/activate?client_id=cli&scope=files%3Aread"
        if choice: uri = choice
        print(json.dumps(dict(flow="device", device_code="SECRET", user_code="ABC123-456DEF",
                              verification_uri=uri, interval=2, expires_in=300)))
    else:
        assert args[2:] == ["--continue","SECRET"]
        if choice == "success":
            credentials.write_text("secret refresh data")
        print(json.dumps({"status":choice or "pending"}))
    sys.exit(0)
assert credentials.exists()
if choice.startswith("flaky:") and args[0] == "ls":
    count = Path("ls-count")
    seen = int(count.read_text()) if count.exists() else 0
    count.write_text(str(seen + 1))
    if seen < int(choice.split(":")[1]):
        code = "RATE_LIMITED" if seen % 2 == 0 else "DEADLINE_EXCEEDED"
        print(json.dumps({"error": {"code": code}}), file=sys.stderr)
        sys.exit(1)
    choice = ""
if choice == "revoked":
    print('{"error":{"code":"TOKEN_REFRESH_FAILED","message":"SECRET"}}', file=sys.stderr)
    sys.exit(1)
if choice == "limit":
    print('{"error":{"code":"CONNECTED_APPS_QUOTA_EXCEEDED"}}', file=sys.stderr)
    sys.exit(1)
if choice == "malformed":
    print("NOT_JSON SECRET")
    sys.exit(0)
if args[0]=="ls":
    assert "--raw" in args
    if choice.startswith("{"):
        print(choice)
    elif "--parent" in args:
        assert "zzfolder" in args
        if "--token=next" in args:
            print(json.dumps({"files":[{"name":"cover.jpg","id":"p2","kind":"drive#file","size":400}]}))
        else:
            print(json.dumps({"files":[{"name":"file.mov","id":"900719925474099399","kind":"drive#file",
                                     "size":"4294967296","parent_id":"zzfolder"}],"next_page_token":"next"}))
    else:
        print(json.dumps({"files":[{"name":"相册","id":"zzfolder","kind":"drive#folder"}]}))
elif args[0]=="download":
    assert args[1]=="900719925474099399" and args[2:5]==["--parallel",choice[8:] if choice.startswith("streams:") else "2","-o"]
    out = Path(args[-1])
    partial = out.with_name(out.name+".part")
    partial.write_bytes(b"123")
    if choice=="slow":
        Path("pid").write_text(str(os.getpid()))
        time.sleep(10)
    if choice=="stall":
        time.sleep(1.5)
    time.sleep(.36)
    with partial.open("ab") as f:
        f.write(b"456")
    partial.replace(out)
    print("{}")
else:
    sys.exit(1)
"""
    )
    binary.chmod(0o700)
    monkeypatch.setenv("PIKPAK_TOKEN", "unexpected")
    settings = Settings(
        _env_file=None,
        config_dir=tmp_path,
        pikpak_cli_binary=str(binary),
        pikpak_parallel=2,
        pikpak_proxy="socks5://warp:1080",
    )
    return PikPakCLI(settings)


def _fast_forward(cli):
    session = cli._home / ".session.json"
    data = json.loads(session.read_bytes())
    data["next_poll"] = 0
    session.write_text(json.dumps(data))


def _link(cli):
    cli._home.mkdir(mode=0o700, exist_ok=True)
    (cli._home / "mode").write_text("")
    flow = cli.begin()
    _fast_forward(cli)
    (cli._home / "mode").write_text("success")
    result = cli.poll(flow["flow_id"])
    assert result["status"] == "linked"
    return result["connection_id"]


def test_device_flow_restarts_stays_private_and_rejects_old_handoff(cli):
    assert cli.status() == {"status": "start", "proxy": "WARP"}
    first = cli.begin()
    assert first["status"] == "guide" and first["user_code"] == "ABC123-456DEF"
    assert "SECRET" not in repr(first)
    assert cli._home.stat().st_mode & 0o777 == 0o700
    assert (cli._home / ".session.json").stat().st_mode & 0o777 == 0o600
    fresh = PikPakCLI(cli._settings)
    assert fresh.status() == first
    new = fresh.begin()
    assert new["flow_id"] != first["flow_id"]
    assert cli.poll(first["flow_id"])["status"] == "expired"
    cli.cancel_auth(first["flow_id"])
    assert cli.status() == new
    _fast_forward(cli)
    assert cli.poll(new["flow_id"]) == new
    assert cli.cancel_auth(new["flow_id"])["status"] == "start"
    assert not (cli._home / ".session.json").exists()
    conn = _link(cli)
    assert fresh.connection_id() == conn
    assert "SECRET" not in (cli._home / ".session.json").read_text()
    assert cli.disconnect()["status"] == "start"
    assert not (cli._home / ".credentials.json").exists()
    assert _link(fresh) != conn
    with pytest.raises(PikPakError) as exc:
        cli.bind(conn).entries(())
    assert exc.value.code == "PIKPAK_REVOKED"
    assert fresh.status()["status"] == "linked"


@pytest.mark.parametrize(
    "uri",
    [
        "http://mypikpak.com/drive/activate?client_id=cli&scope=files:read",
        "https://mypikpak.com@attacker.invalid/drive/activate?client_id=cli&scope=files:read",
        "https://mypikpak.com/drive/activate?client_id=cli&scope=files:write",
        "https://mypikpak.com/drive/activate?client_id=cli&scope=files:read&redirect=SECRET",
    ],
)
def test_rejects_untrusted_device_urls(cli, uri):
    cli._home.mkdir(mode=0o700)
    (cli._home / "mode").write_text(uri)
    with pytest.raises(PikPakError) as exc:
        cli.begin()
    assert exc.value.code == "PIKPAK_INVALID_RESPONSE" and "SECRET" not in str(exc.value)
    assert cli.status()["status"] == "start"


def test_expiry_denied_and_transport_failure(cli, monkeypatch):
    flow = cli.begin()
    _fast_forward(cli)
    (cli._home / "mode").write_text("denied")
    assert cli.poll(flow["flow_id"])["status"] == "denied"
    (cli._home / "mode").write_text("fail")
    assert cli.begin()["status"] == "network"
    (cli._home / "mode").write_text("")
    flow = cli.begin()
    now = time.time()
    monkeypatch.setattr(time, "time", lambda: now + 301)
    assert cli.poll(flow["flow_id"])["status"] == "expired"
    assert not (cli._home / ".session.json").exists()


def test_rejects_symlinked_home_and_permissive_state(cli, tmp_path):
    cli._home.symlink_to(tmp_path)
    with pytest.raises(PikPakError):
        cli.begin()
    cli._home.unlink()
    _link(cli)
    (cli._home / ".session.json").chmod(0o644)
    with pytest.raises(PikPakError):
        cli.status()


def test_multi_page_directory_path_and_large_id(cli):
    bound = cli.bind(_link(cli))
    files = bound.entries(("相册",))
    assert (
        files
        == bound.children("zzfolder")
        == [
            {"name": "file.mov", "kind": "file", "id": "900719925474099399", "size": 4294967296},
            {"name": "cover.jpg", "kind": "file", "id": "p2", "size": 400},
        ]
    )
    with pytest.raises(PikPakError):
        bound.entries(("相册", ".."))
    with pytest.raises(PikPakError):
        bound.children("--help")


@pytest.mark.parametrize(
    "change",
    [
        {"name": "../x"},
        {"name": "file\\x"},
        {"size": True},
        {"id": 900719925474099399},
        {"id": "--url-only"},
        {"size": "-1"},
        {"kind": "unknown"},
    ],
)
def test_malformed_entry_is_not_returned(cli, change):
    _link(cli)
    row = {"kind": "drive#file", "name": "x", "id": "zz", "size": 10}
    (cli._home / "mode").write_text(json.dumps({"files": [{**row, **change}]}))
    with pytest.raises(PikPakError) as exc:
        cli.entries(())
    assert exc.value.code == "PIKPAK_INVALID_RESPONSE"


def test_reserved_and_ambiguous_names(cli):
    _link(cli)
    row = {"kind": "drive#file", "name": ".nfc-work", "id": "zz", "size": 10}
    (cli._home / "mode").write_text(json.dumps({"files": [row]}))
    assert not cli.entries(())
    rows = [{**row, "name": "Å.txt"}, {**row, "name": "a\u030a.txt", "id": "yy"}]
    (cli._home / "mode").write_text(json.dumps({"files": rows}))
    with pytest.raises(PikPakError) as exc:
        cli.entries(())
    assert exc.value.code == "PIKPAK_AMBIGUOUS"


def test_safe_failure_codes_and_credentials(cli):
    _link(cli)
    for mode, code in (
        ("malformed", "PIKPAK_INVALID_RESPONSE"),
        ("fail", "PIKPAK_NETWORK"),
        ("limit", "PIKPAK_QUOTA"),
        ("revoked", "PIKPAK_REVOKED"),
    ):
        (cli._home / "mode").write_text(mode)
        with pytest.raises(PikPakError) as exc:
            cli.entries(())
        assert exc.value.code == code and "SECRET" not in str(exc.value)
    assert cli.status()["status"] == "revoked"
    with pytest.raises(PikPakError):
        cli.connection_id()


def test_download_to_inherited_directory_and_busy_disconnect(cli, tmp_path):
    bound = cli.bind(_link(cli))
    stage = tmp_path / "stage"
    stage.mkdir(mode=0o700)
    fd = os.open(stage, os.O_RDONLY | os.O_DIRECTORY)
    parent = Path("/proc/self/fd") / str(fd) if sys.platform == "linux" else stage
    progress = []

    def record(amount):
        progress.append(amount)
        assert cli.status()["status"] == "linked"
        with pytest.raises(PikPakError) as exc:
            cli.disconnect()
        assert exc.value.code == "PIKPAK_BUSY"

    try:
        bound.download("900719925474099399", parent / "payload", cancelled=lambda: False, progress=record)
        assert (stage / "payload").read_bytes() == b"123456"
        assert progress[0] == 3 and progress[-1] == 6
        with pytest.raises(PikPakError) as exc:
            bound.download("900719925474099399", parent / "payload", cancelled=lambda: False, progress=record)
        assert exc.value.code == "PIKPAK_STORAGE"
    finally:
        os.close(fd)


def test_cancel_and_timeout_reap_cli(cli, tmp_path, monkeypatch):
    _link(cli)
    (cli._home / "mode").write_text("slow")
    pid = cli._home / "pid"
    with pytest.raises(PikPakError) as exc:
        cli.download("900719925474099399", tmp_path / "out", cancelled=pid.exists, progress=lambda _: None)
    assert exc.value.code == "PIKPAK_CANCELLED"
    with pytest.raises(ProcessLookupError):
        os.kill(int(pid.read_text()), 0)
    (cli._home / "mode").write_text("hang")
    monkeypatch.setattr(pikpak_cli, "_COMMAND_SECONDS", 0.05)
    with pytest.raises(PikPakError) as timeout:
        cli.entries(())
    assert timeout.value.code == "PIKPAK_TIMEOUT"


def test_manifest_cancellation_and_reserved_entries(cli):
    _link(cli)
    reserved = {"kind": "drive#folder", "name": ".nfc-work", "id": "x"}
    (cli._home / "mode").write_text(json.dumps({"files": [reserved]}))
    assert not cli.entries(())
    assert cli.children("zzfolder")[0]["name"] == ".nfc-work"
    with pytest.raises(PikPakError) as exc:
        cli.children("zzfolder", cancelled=lambda: True)
    assert exc.value.code == "PIKPAK_CANCELLED"


def test_an_interruption_in_byte_progress_is_reported(cli, tmp_path):
    _link(cli)
    (cli._home / "mode").write_text("stall")
    observations = []
    cli.download("900719925474099399", tmp_path / "payload", cancelled=lambda: False, progress=observations.append)
    assert observations[:2] == [3, 3]
    assert observations[-1] == 6


def test_files_pin_stream_bound_while_preserving_their_original_authorization(cli, tmp_path):
    bound = cli.bind(_link(cli))
    eight = bound.with_parallel(8)
    assert eight._settings.pikpak_parallel == 8
    assert bound._settings.pikpak_parallel == cli._settings.pikpak_parallel == 2
    (cli._home / "mode").write_text("streams:8")
    eight.download("900719925474099399", tmp_path / "streamed", cancelled=lambda: False, progress=lambda _: None)
    assert (tmp_path / "streamed").read_bytes() == b"123456"
    cli.disconnect()
    _link(cli)
    with pytest.raises(PikPakError) as exc:
        eight.download("900719925474099399", tmp_path / "other", cancelled=lambda: False, progress=lambda _: None)
    assert exc.value.code == "PIKPAK_REVOKED"
    assert not (tmp_path / "other").exists()


@pytest.mark.parametrize("count", [True, 0, 9, 1.5, "2"])
def test_invalid_stream_count_is_not_forwarded_to_cli(cli, count):
    with pytest.raises(PikPakError) as exc:
        cli.with_parallel(count)
    assert exc.value.code == "PIKPAK_CONFIG"


@pytest.mark.parametrize(
    ("error", "expected"),
    [
        ({"code": "TOO_MANY_REQUESTS"}, "PIKPAK_LIMIT"),
        ({"code": "HTTP_ERROR", "http_status": 429}, "PIKPAK_LIMIT"),
        ({"code": "NETWORK_ERROR", "reason": "context deadline exceeded"}, "PIKPAK_TIMEOUT"),
        ({"code": "REQUEST_TIMEOUT"}, "PIKPAK_TIMEOUT"),
        ({"code": "HTTP_ERROR", "status_code": 504}, "PIKPAK_TIMEOUT"),
        ({"code": "NETWORK_ERROR", "message": "TIMEOUT 429"}, "PIKPAK_NETWORK"),
        ({"code": "CONNECTED_APPS_QUOTA_EXCEEDED", "status": 429}, "PIKPAK_QUOTA"),
    ],
)
def test_only_structured_limit_and_timeout_signals_change_concurrency(error, expected):
    error["hint"] = "SECRET"
    exc = pikpak_cli._failure(json.dumps({"error": error}).encode())
    assert exc.code == expected and "SECRET" not in str(exc)


def test_login_timeout_remains_a_network_state(cli, monkeypatch):
    cli._home.mkdir(mode=0o700)
    (cli._home / "mode").write_text("hang")
    monkeypatch.setattr(pikpak_cli, "_COMMAND_SECONDS", 0.05)
    assert cli.begin() == {"status": "network", "proxy": "WARP"}


@pytest.fixture
def quick_retries(monkeypatch):
    monkeypatch.setattr(pikpak_cli, "_LIST_RETRY_DELAYS", (0, 0, 0, 0, 0))
    monkeypatch.setattr(pikpak_cli, "_LIMIT_MIN_DELAY", 0)


def test_manifest_listing_retries_a_slow_or_rate_limited_page(cli, quick_retries):
    bound = cli.bind(_link(cli))
    count = cli._home / "ls-count"
    # Three failed attempts in a row (rate limit, then timeout) still finish.
    (cli._home / "mode").write_text("flaky:3")
    rows = bound.children("zzfolder")
    assert [row["id"] for row in rows] == ["900719925474099399", "p2"]
    assert count.read_text() == "5"
    # Interactive browsing still answers at once instead of waiting.
    count.unlink()
    (cli._home / "mode").write_text("flaky:1")
    with pytest.raises(PikPakError) as exc:
        bound.entries(())
    assert exc.value.code == "PIKPAK_LIMIT"
    assert count.read_text() == "1"


def test_manifest_listing_gives_up_after_the_retry_budget(cli, quick_retries):
    bound = cli.bind(_link(cli))
    (cli._home / "mode").write_text("flaky:99")
    with pytest.raises(PikPakError) as exc:
        bound.children("zzfolder")
    assert exc.value.code in ("PIKPAK_LIMIT", "PIKPAK_TIMEOUT")
    assert (cli._home / "ls-count").read_text() == str(len(pikpak_cli._LIST_RETRY_DELAYS) + 1)


def test_manifest_listing_does_not_retry_account_errors_and_stops_on_cancel(cli, monkeypatch):
    bound = cli.bind(_link(cli))
    monkeypatch.setattr(pikpak_cli, "_LIST_RETRY_DELAYS", (60, 60))
    (cli._home / "mode").write_text("limit")
    began = time.monotonic()
    with pytest.raises(PikPakError) as exc:
        bound.children("zzfolder")
    assert exc.value.code == "PIKPAK_QUOTA"
    count = cli._home / "ls-count"
    (cli._home / "mode").write_text("flaky:99")
    with pytest.raises(PikPakError) as exc:
        bound.children("zzfolder", cancelled=count.exists)
    assert exc.value.code == "PIKPAK_CANCELLED"
    assert time.monotonic() - began < 20


def test_manifest_listing_has_a_longer_window_than_browsing(cli, monkeypatch):
    _link(cli)
    (cli._home / "mode").write_text("hang")
    monkeypatch.setattr(pikpak_cli, "_COMMAND_SECONDS", 0.05)
    monkeypatch.setattr(pikpak_cli, "_LIST_SECONDS", 0.3)
    monkeypatch.setattr(pikpak_cli, "_LIST_RETRY_DELAYS", ())
    began = time.monotonic()
    with pytest.raises(PikPakError) as exc:
        cli.children("zzfolder")
    assert exc.value.code == "PIKPAK_TIMEOUT"
    assert time.monotonic() - began >= 0.3
