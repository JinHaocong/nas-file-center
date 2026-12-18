"""Admin device UI → durable CLI jobs, with no external accounts or network."""

import time
from datetime import UTC, datetime
from threading import Event

import pytest
from fastapi.testclient import TestClient

from app.cloud_files.pikpak_cli import PikPakCLI, PikPakError
from app.cloud_files.pikpak_models import PikPakTransfer
from app.config import Settings
from app.main import create_app

BASE = "/api/cloud-files"
AUTH = BASE + "/pikpak/authorization"
JOBS = BASE + "/transfers"
SESSION = "a" * 32


def file(name, key):
    return {"name": name, "id": key, "kind": "file", "size": 4}


@pytest.fixture
def setup(tmp_path, monkeypatch):
    landing = tmp_path.resolve() / "data" / "Download"
    landing.mkdir(parents=True)
    settings = Settings(
        _env_file=None,
        CONFIG_DIR=tmp_path / "config",
        DATA_MOUNT=landing.parent,
        ALLOWED_ROOTS=str(landing.parent),
        QUARANTINE_ROOT=landing.parent / ".trash",
        ALLOW_MUTATION=True,
        CLOUD_COPY_LOCAL_ROOT=landing,
        INITIAL_ADMIN_USERNAME="admin",
        INITIAL_ADMIN_PASSWORD="test-password-123",
        PIKPAK_CLI_BINARY="/unused",
        PIKPAK_PROXY="socks5://warp:1080",
    )
    state = {
        "connection": SESSION,
        "downloads": [],
        "reading": Event(),
        "resume": Event(),
    }
    root = [
        file("a.jpg", "a"),
        file("b.mov", "b"),
        {"name": "素材", "id": "folder", "kind": "directory", "size": None},
    ]
    state["root"] = root
    state["folders"] = {
        "folder": [
            file("photo.jpg", "900719925474099399"),
            file("clip.mov", "clip"),
            {"name": "空", "id": "empty", "kind": "directory", "size": None},
        ],
        "empty": [],
    }

    def status(self):
        if state["connection"]:
            return {
                "status": "linked",
                "connection_id": state["connection"],
                "proxy": "WARP",
            }
        return {"status": "start", "proxy": "WARP"}

    def bound(self):
        if self._bound != state["connection"]:
            raise PikPakError("PIKPAK_REVOKED", "请重新连接。")

    def entries(self, parts):
        bound(self)
        assert parts == ()
        return root

    def children(self, key, **kwargs):
        bound(self)
        return state["folders"][key]

    def download(self, key, destination, *, cancelled, progress):
        bound(self)
        state["downloads"].append(key)
        if key == state.get("fail"):
            raise PikPakError("PIKPAK_NETWORK", "无法取得下载链接。")
        destination.write_bytes(b"test")
        progress(2)
        if key == state.get("block"):
            state["reading"].set()
            while not state["resume"].wait(0.02):
                if cancelled():
                    raise PikPakError("PIKPAK_CANCELLED", "已取消复制。")
        progress(4)

    monkeypatch.setattr(PikPakCLI, "status", status)
    monkeypatch.setattr(PikPakCLI, "connection_id", lambda self: state["connection"])
    monkeypatch.setattr(PikPakCLI, "entries", entries)
    monkeypatch.setattr(PikPakCLI, "children", children)
    monkeypatch.setattr(PikPakCLI, "download", download)
    return settings, landing, state


def login(client):
    client.headers["Origin"] = "http://testserver"
    assert (
        client.post(
            "/api/auth/login",
            json={"username": "admin", "password": "test-password-123"},
        ).status_code
        == 200
    )


@pytest.fixture
def service(setup):
    settings, landing, state = setup
    with TestClient(create_app(settings)) as client:
        login(client)
        yield client, landing, state
        state["resume"].set()


def payload(landing, *names):
    return {
        "provider": "pikpak",
        "connection_id": SESSION,
        "names": list(names),
        "destination": str(landing),
    }


def wait(client, key, expect="completed"):
    endpoint = JOBS + "/" + key
    deadline = time.monotonic() + 6
    while True:
        row = client.get(endpoint).json()
        if row.get("status") == expect:
            return row
        if time.monotonic() > deadline:
            pytest.fail(str(row))
        time.sleep(0.03)


def test_authorization_control_and_expired_connection(setup):
    settings, dest, state = setup
    with TestClient(create_app(settings)) as cli:
        assert cli.get(AUTH).status_code in (401, 403)
        login(cli)
        response = cli.get(AUTH)
        assert response.headers["Cache-Control"] == "no-store"
        assert response.json()["connection_id"] == SESSION
        assert cli.get(BASE + "/configuration").json()["pikpak"]["enabled"]
        assert cli.post(AUTH + "/start", headers={"Origin": "http://evil.invalid"}).status_code == 403
        bad = cli.post(AUTH + "/poll", json={"flow_id": "private-rejected-value"})
        assert bad.status_code == 422 and "private-rejected-value" not in bad.text
        p = {"provider": "pikpak", "connection_id": SESSION}
        entries = cli.get(BASE + "/entries", params=p).json()
        assert set(entries["items"][0]) == {"name", "size", "kind"}
        state["connection"] = "b" * 32
        for response in (
            cli.get(BASE + "/entries", params=p),
            cli.post(JOBS, json=payload(dest, "a.jpg")),
            cli.post(AUTH + "/disconnect", json={"connection_id": SESSION}),
        ):
            assert response.status_code == 409 and response.json()["error"]["code"] == "PIKPAK_REVOKED"
        assert not cli.get(JOBS).json()["items"]


def test_submission_visible_before_bytes_and_no_duplicate_writes(service):
    cli, dest, state = service
    # Explicitly keep the second task waiting while we test queue cancellation.
    assert cli.put(
        BASE + "/pikpak/limits",
        json={
            "tasks": 1,
            "files": 4,
            "streams": 2,
            "auto": True,
            "revision": 0,
        },
    ).is_success
    state["block"] = "a"
    first = cli.post(JOBS, json=payload(dest, "a.jpg"))
    assert first.status_code == 202
    key = first.json()["id"]
    assert first.json()["status"] == "queued"
    assert state["reading"].wait(5)
    assert wait(cli, key, "running")["bytes"] == 2
    assert cli.get(JOBS).json()["items"][0]["id"] == key
    assert cli.post(JOBS, json=payload(dest, "a.jpg")).status_code == 409
    assert cli.post(AUTH + "/disconnect", json={"connection_id": SESSION}).status_code == 409
    assert cli.delete(JOBS + "/" + key).status_code == 409
    second = cli.post(JOBS, json=payload(dest, "b.mov")).json()["id"]
    for job in (second, key):
        assert cli.post(JOBS + "/" + job + "/cancel").is_success
        assert wait(cli, job, "cancelled")["can_delete"]
    assert not list(dest.iterdir()) and state["downloads"] == ["a"]


def test_folder_reuse_progress_history_and_empty_directories(service):
    cli, dest, state = service
    (dest / "a.jpg").write_bytes(b"keep")
    assert cli.post(JOBS, json=payload(dest, "a.jpg")).json()["native_ids"] == []
    folder = dest / "素材"
    folder.mkdir()
    (folder / "clip.mov").write_bytes(b"new!")
    receipt = cli.post(JOBS, json=payload(dest, "a.jpg", "素材")).json()
    key = receipt["id"]
    row = wait(cli, key)
    assert row["progress"] == 100 and set(row["skipped_names"]) == {
        "a.jpg",
        "素材/clip.mov",
    }
    assert row["completion_statistics"] == {"files": 1, "bytes": 4}
    assert row["destination_directory"] == str(folder)
    assert row["files"][1]["skipped"]
    assert (folder / "空").is_dir() and not list(folder.rglob(".nfc-*"))
    assert state["downloads"] == ["900719925474099399"]
    assert cli.delete(JOBS + "/" + key).is_success
    assert cli.get(JOBS + "/" + key).status_code == 404
    assert (dest / "a.jpg").read_bytes() == b"keep" and (folder / "clip.mov").read_bytes() == b"new!"
    assert (folder / "photo.jpg").read_bytes() == b"test"


def test_same_name_different_size_is_a_conflict_not_a_skip(service):
    cli, dest, state = service
    (dest / "a.jpg").write_bytes(b"old")
    folder = dest / "素材"
    folder.mkdir()
    (folder / "clip.mov").write_bytes(b"pa")
    receipt = cli.post(JOBS, json=payload(dest, "a.jpg", "素材")).json()
    row = wait(cli, receipt["id"], "failed")
    by_name = {f["name"]: f for f in row["files"]}
    # Neither file is treated as already copied, and neither is overwritten.
    assert "a.jpg" not in row["skipped_names"] and "素材/clip.mov" not in row["skipped_names"]
    assert by_name["a.jpg"]["status"] == "failed" and "大小不同" in by_name["a.jpg"]["error"]
    assert by_name["素材/clip.mov"]["status"] == "failed"
    # Unrelated files in the same job still copy.
    assert by_name["素材/photo.jpg"]["status"] == "completed"
    assert row["can_retry"]
    assert (dest / "a.jpg").read_bytes() == b"old" and (folder / "clip.mov").read_bytes() == b"pa"
    assert (folder / "photo.jpg").read_bytes() == b"test"
    assert "a" not in state["downloads"] and "clip" not in state["downloads"]


def test_retry_downloads_only_incomplete_original_ids(service):
    cli, dest, state = service
    state["fail"] = "clip"
    key = cli.post(JOBS, json=payload(dest, "素材")).json()["id"]
    failed = wait(cli, key, "failed")
    assert failed["can_retry"] and failed["files"][0]["status"] == "completed"
    assert failed["files"][1]["status"] == "failed" and failed["bytes"] == 4
    assert sorted(state["downloads"][:2]) == ["900719925474099399", "clip"]
    assert state["downloads"][2:] == ["clip"]  # One automatic retry, after the first pass.
    state["connection"] = "b" * 32
    endpoint = JOBS + "/" + key + "/retry"
    assert cli.post(endpoint).status_code == 409
    state["connection"] = SESSION
    state["fail"] = None
    state["folders"]["folder"].append(file("new.jpg", "other"))
    result = cli.post(endpoint)
    assert result.status_code == 202
    assert wait(cli, result.json()["id"])["completion_statistics"] == {
        "files": 1,
        "bytes": 4,
    }
    assert cli.post(endpoint).status_code == 409
    assert state["downloads"][3:] == ["clip"]
    assert not (dest / "素材" / "new.jpg").exists()


def test_reserved_and_unsafe_destination_fail_closed(service):
    cli, dest, state = service
    assert cli.post(JOBS, json=payload(dest.parent, "a.jpg")).status_code == 422
    assert cli.post(JOBS, json=payload(dest, "../path")).status_code == 422
    state["folders"]["folder"].append(file(".nfc-internal", "bad"))
    key = cli.post(JOBS, json=payload(dest, "素材")).json()["id"]
    assert wait(cli, key, "failed")["can_retry"]
    assert not list(dest.iterdir())
    cli.app.state.settings.allow_mutation = False
    assert cli.post(JOBS, json=payload(dest, "b.mov")).status_code == 403
    assert cli.post(JOBS + "/" + key + "/retry").status_code == 403


def test_interrupted_run_is_not_silently_restarted(setup):
    settings, dest, state = setup
    app = create_app(settings)
    with app.state.service.SessionLocal.begin() as db:
        db.add(
            PikPakTransfer(
                id="a" * 32,
                connection_id=SESSION,
                created_at=datetime.now(UTC).isoformat(),
                destination=str(dest),
                names=["a.jpg"],
                selected=state["root"][:1],
                path="",
                status="running",
                claimed=True,
                proxy="WARP",
            )
        )
    with TestClient(app) as cli:
        login(cli)
        row = wait(cli, "pikpak." + "a" * 32, "failed")
        assert row["can_retry"] and not state["downloads"]


def eventually(condition):
    deadline = time.monotonic() + 7
    while time.monotonic() < deadline:
        if condition():
            return
        time.sleep(0.025)
    pytest.fail("did not reach the expected transfer state")


def controlled_files(monkeypatch, state, names):
    """Hold individual files until the test releases them, irrespective of completion order."""
    gates = {key: Event() for key in names}
    streams = {}
    state["root"][:] = [file(key, key) for key in names]

    def download(self, key, destination, *, cancelled, progress):
        assert self._bound == SESSION
        streams[key] = self._settings.pikpak_parallel
        state["downloads"].append(key)
        progress(1)
        while not gates[key].wait(0.015):
            if cancelled():
                raise PikPakError("PIKPAK_CANCELLED", "已取消复制。")
        if state.get("fail") == key:
            raise PikPakError(state.get("code", "PIKPAK_NETWORK"), "服务异常")
        destination.write_bytes(b"data")
        progress(4)

    monkeypatch.setattr(PikPakCLI, "download", download)
    return gates, streams


def submit_files(cli, dest, *names):
    result = cli.post(JOBS, json=payload(dest, *names))
    assert result.status_code == 202, result.text
    return result.json()["id"]


def test_parallel_budget_two_tasks_and_queued_promotion(service, monkeypatch):
    cli, dest, state = service
    gates, streams = controlled_files(monkeypatch, state, "abcdef")
    left = submit_files(cli, dest, "a", "b")
    right = submit_files(cli, dest, "c", "d", "e")
    queued = submit_files(cli, dest, "f")
    eventually(lambda: len(streams) == 4)
    assert streams == dict.fromkeys("abcd", 2)
    assert wait(cli, queued, "queued")["queue_position"] == 1
    view = cli.get(JOBS).json()
    assert view["pikpak"]["active_tasks"] == 2 and view["pikpak"]["active_files"] == 4
    assert sorted(len(row["running_files"]) for row in view["items"]) == [0, 2, 2]
    assert wait(cli, left, "running")["total_files"] == 2
    gates["a"].set()
    eventually(lambda: "e" in streams)
    assert "f" not in streams
    gates["b"].set()
    wait(cli, left)
    eventually(lambda: "f" in streams)
    assert wait(cli, queued, "running")["queue_position"] is None
    assert cli.post(JOBS + "/" + queued + "/cancel?waiting_only=true").status_code == 409
    assert cli.get(JOBS).json()["pikpak"]["active_files"] == 4
    for gate in gates.values():
        gate.set()
    wait(cli, right)
    wait(cli, queued)
    assert not list(dest.glob(".nfc-pikpak-*"))


def test_hot_limit_reduces_without_killing_active_downloads(service, monkeypatch):
    cli, dest, state = service
    gates, streams = controlled_files(monkeypatch, state, "abcdef")
    key = submit_files(cli, dest, *"abcdef")
    eventually(lambda: len(streams) == 4)
    assert streams == dict.fromkeys("abcd", 2)
    assert cli.put(
        BASE + "/pikpak/limits", json={"tasks": 2, "files": 2, "streams": 3, "auto": True, "revision": 0}
    ).is_success
    gates["d"].set()
    gates["b"].set()
    eventually(lambda: cli.get(JOBS + "/" + key).json()["completed_files"] == 2)
    assert set(streams) == set("abcd")
    assert cli.get(JOBS).json()["pikpak"]["active_files"] == 2
    gates["a"].set()
    eventually(lambda: "e" in streams)
    assert streams["e"] == 3 and "f" not in streams
    assert cli.post(JOBS + "/" + key + "/cancel").is_success
    wait(cli, key, "cancelled")
    assert sorted(f.name for f in dest.iterdir()) == list("abd")


def test_failed_out_of_order_files_only_retry_missing_ids_after_restart(setup, monkeypatch):
    settings, dest, state = setup
    gates, streams = controlled_files(monkeypatch, state, "abcd")
    state["fail"] = "a"
    with TestClient(create_app(settings)) as cli:
        login(cli)
        key = submit_files(cli, dest, *"abcd")
        eventually(lambda: len(streams) == 4)
        for k in "bcd":
            gates[k].set()
        eventually(lambda: cli.get(JOBS + "/" + key).json()["completed_files"] == 3)
        current = cli.get(JOBS + "/" + key).json()
        assert current["files"][0]["status"] == "running" and current["bytes"] == 13
        gates["a"].set()
        row = wait(cli, key, "failed")
        assert row["bytes"] == 12
        assert [f["status"] for f in row["files"]] == ["failed", "completed", "completed", "completed"]
        assert sorted(state["downloads"]) == list("aabcd")
    state["fail"] = None
    with TestClient(create_app(settings)) as cli:
        login(cli)
        new = cli.post(JOBS + "/" + key + "/retry").json()["id"]
        assert wait(cli, new)["completion_statistics"] == {"files": 1, "bytes": 4}
        assert state["downloads"][5:] == ["a"]
        assert cli.delete(JOBS + "/" + key).is_success
        assert sorted(p.name for p in dest.iterdir()) == list("abcd")


def test_rate_limit_stops_replenishment_then_uses_two_slots(service, monkeypatch):
    cli, dest, state = service
    monkeypatch.setattr("app.cloud_files.pikpak_scheduler._RETRY_DELAY", 0.15)
    gates, streams = controlled_files(monkeypatch, state, "abcdef")
    state.update(fail="a", code="PIKPAK_LIMIT")
    key = submit_files(cli, dest, *"abcdef")
    eventually(lambda: len(streams) == 4)
    gates["a"].set()
    eventually(lambda: cli.get(JOBS).json()["pikpak"]["stage"] == "draining")
    state["fail"] = None
    gates["a"].clear()
    gates["b"].set()
    eventually(lambda: cli.get(JOBS).json()["pikpak"]["stage"] == "limited")
    assert set(state["downloads"]) == set("abcd")
    gates["c"].set()
    eventually(lambda: "e" in streams)
    info = cli.get(JOBS).json()["pikpak"]
    assert info["effective_files"] == info["active_files"] == 2
    assert "f" not in streams and state["downloads"].count("a") == 1
    for item in gates.values():
        item.set()
    assert wait(cli, key)["completed_files"] == 6
    assert sorted(state["downloads"]) == list("aabcdef")
    assert state["downloads"][-1] == "a"


@pytest.mark.parametrize("code", ["PIKPAK_NETWORK", "PIKPAK_MISSING", "PIKPAK_TIMEOUT", "PIKPAK_INCOMPLETE"])
def test_failure_refills_slot_and_retries_only_after_the_first_pass(service, monkeypatch, code):
    cli, dest, state = service
    assert cli.put(
        BASE + "/pikpak/limits",
        json={"tasks": 4, "files": 6, "streams": 4, "auto": True, "revision": 0},
    ).is_success
    gates, streams = controlled_files(monkeypatch, state, "abcdefghij")
    state.update(fail="a", code=code)
    key = submit_files(cli, dest, *"abcdefghij")
    eventually(lambda: len(streams) == 6)
    gates["a"].set()
    eventually(lambda: "g" in streams)
    first = cli.get(JOBS + "/" + key).json()
    assert first["files"][0]["status"] == "failed"
    assert len(first["running_files"]) == 6 and first["status"] == "running"
    assert first["files"][0]["error"] and first["files"][0]["bytes"] == 0
    state["fail"] = None
    for name in "bcdefghi":
        gates[name].set()
    eventually(lambda: "j" in streams and cli.get(JOBS + "/" + key).json()["completed_files"] == 8)
    assert sorted(state["downloads"]) == list("abcdefghij")
    gates["j"].set()
    final = wait(cli, key)
    assert final["completed_files"] == 10 and final["bytes"] == 40
    assert final["error"] is None and all(f["status"] == "completed" for f in final["files"])
    assert final["progress"] == 100 and state["downloads"][10:] == ["a"]
    assert not list(dest.glob(".nfc-pikpak-*"))


def test_timeout_does_not_freeze_another_job_and_cancel_discards_deferred_retry(service, monkeypatch):
    cli, dest, state = service
    monkeypatch.setattr("app.cloud_files.pikpak_scheduler._RETRY_DELAY", 120)
    gates, streams = controlled_files(monkeypatch, state, "abcde")
    state.update(fail="a", code="PIKPAK_TIMEOUT")
    first = submit_files(cli, dest, *"abcd")
    eventually(lambda: len(streams) == 4)
    second = submit_files(cli, dest, "e")
    gates["a"].set()
    eventually(lambda: "e" in streams)
    assert state["downloads"].count("a") == 1
    assert cli.post(JOBS + "/" + first + "/cancel").is_success
    wait(cli, first, "cancelled")
    gates["e"].set()
    wait(cli, second)
    assert sorted(state["downloads"]) == list("abcde")
    assert [p.name for p in dest.iterdir()] == ["e"]


def test_wrong_size_only_retries_the_incomplete_file(service, monkeypatch):
    cli, dest, state = service
    assert cli.put(
        BASE + "/pikpak/limits",
        json={
            "tasks": 1,
            "files": 1,
            "streams": 1,
            "auto": True,
            "revision": 0,
        },
    ).is_success

    def download(self, key, destination, *, cancelled, progress):
        state["downloads"].append(key)
        destination.write_bytes(b"bad" if key == "a" else b"good")

    monkeypatch.setattr(PikPakCLI, "download", download)
    key = submit_files(cli, dest, "a.jpg", "b.mov")
    failed = wait(cli, key, "failed")
    assert state["downloads"] == ["a", "b", "a"]
    assert "大小" in failed["files"][0]["error"] and failed["completed_files"] == 1
    assert failed["bytes"] == 4 and failed["can_retry"]
    assert [p.name for p in dest.iterdir()] == ["b.mov"] and (dest / "b.mov").read_bytes() == b"good"


def test_multiple_failures_continue_through_retry_and_release_next_task(service, monkeypatch):
    cli, dest, state = service
    assert cli.put(
        BASE + "/pikpak/limits",
        json={
            "tasks": 1,
            "files": 1,
            "streams": 1,
            "auto": True,
            "revision": 0,
        },
    ).is_success
    state["root"][:] = [file(k, k) for k in "abcde"]
    release = Event()

    def download(self, key, destination, *, cancelled, progress):
        state["downloads"].append(key)
        if key == "a":
            assert release.wait(5)
        if key == "a" or (key == "b" and state["downloads"].count("b") == 1):
            raise PikPakError("PIKPAK_NETWORK", "下载失败")
        destination.write_bytes(b"data")

    monkeypatch.setattr(PikPakCLI, "download", download)
    key = submit_files(cli, dest, *"abcd")
    second = submit_files(cli, dest, "e")
    release.set()
    failed = wait(cli, key, "failed")
    wait(cli, second)
    assert state["downloads"] == list("abcdabe")
    assert [v["status"] for v in failed["files"]] == ["failed", "completed", "completed", "completed"]
    assert failed["can_retry"] and failed["completed_files"] == 3 and failed["bytes"] == 12
    assert sorted(p.name for p in dest.iterdir()) == list("bcde")


@pytest.mark.parametrize("code", ["PIKPAK_REVOKED", "PIKPAK_STORAGE", "PIKPAK_QUOTA", "PIKPAK_CONFIG"])
def test_account_and_storage_failures_stop_the_batch(service, monkeypatch, code):
    cli, dest, state = service
    gates, streams = controlled_files(monkeypatch, state, "abcdef")
    state.update(fail="a", code=code)
    key = submit_files(cli, dest, *"abcdef")
    eventually(lambda: len(streams) == 4)
    gates["a"].set()
    eventually(lambda: cli.get(JOBS + "/" + key).json()["files"][0]["status"] == "failed")
    for gate in gates.values():
        gate.set()
    failed = wait(cli, key, "failed")
    assert sorted(state["downloads"]) == list("abcd")
    assert failed["completed_files"] == 3 and failed["can_retry"]
    assert failed["files"][-1]["status"] == "cancelled"


def test_legacy_serial_receipt_and_retry_survive_additive_upgrade(setup):
    """An interrupted 2.0.32 download has a cursor but no per-file progress table."""
    from sqlalchemy import text

    settings, dest, state = setup
    app = create_app(settings)
    source = state["root"][:2]
    previous = "d" * 32
    (dest / "a.jpg").write_bytes(b"keep")
    with app.state.service.SessionLocal.begin() as db:
        db.add(
            PikPakTransfer(
                id=previous,
                connection_id=SESSION,
                created_at=datetime.now(UTC).isoformat(),
                destination=str(dest),
                names=[f["name"] for f in source],
                selected=source,
                path="",
                status="running",
                claimed=True,
                proxy="WARP",
                manifest={"dirs": [], "files": source},
                cursor=1,
                total=8,
                copied=4,
            )
        )
    with app.state.service.engine.begin() as db:
        db.execute(text("DROP TABLE pikpak_parts"))
        db.execute(text("ALTER TABLE pikpak_transfers DROP COLUMN file_count"))
    app.state.service.engine.dispose()
    with TestClient(create_app(settings)) as cli:
        login(cli)
        key = "pikpak." + previous
        row = wait(cli, key, "failed")
        assert [f["status"] for f in row["files"]] == ["completed", "failed"]
        assert list(settings.backups_dir.glob("*.db"))
        retry = cli.post(JOBS + "/" + key + "/retry").json()["id"]
        assert wait(cli, retry)["completion_statistics"] == {"files": 1, "bytes": 4}
        assert state["downloads"] == ["b"] and (dest / "a.jpg").read_bytes() == b"keep"


def test_a_busy_database_during_claim_and_dispatch_is_retried(service, monkeypatch):
    """One busy write while claiming or starting a file must not fail the transfer."""
    from sqlalchemy.exc import OperationalError
    import sqlite3

    from app.cloud_files import pikpak_scheduler

    cli, dest, _state = service
    real = pikpak_scheduler._retry_busy
    seen = {"claim": 0, "start": 0}

    def busy_once(fn, *args, **kwargs):
        name = getattr(fn, "__name__", "")
        if name in seen:
            seen[name] += 1
            first = {"done": False}

            def flaky():
                if not first["done"]:
                    first["done"] = True
                    raise OperationalError("UPDATE", {}, sqlite3.OperationalError("database is locked"))
                return fn()

            return real(flaky, *args, **kwargs)
        return real(fn, *args, **kwargs)

    monkeypatch.setattr(pikpak_scheduler, "_retry_busy", busy_once)
    key = submit_files(cli, dest, "a.jpg", "b.mov")
    wait(cli, key)
    assert seen["claim"] >= 1 and seen["start"] >= 2
    assert sorted(p.name for p in dest.iterdir()) == ["a.jpg", "b.mov"]
