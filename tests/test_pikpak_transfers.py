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
    (folder / "clip.mov").write_bytes(b"old")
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
    assert (dest / "a.jpg").read_bytes() == b"keep" and (folder / "clip.mov").read_bytes() == b"old"
    assert (folder / "photo.jpg").read_bytes() == b"test"


def test_retry_downloads_only_incomplete_original_ids(service):
    cli, dest, state = service
    state["fail"] = "clip"
    key = cli.post(JOBS, json=payload(dest, "素材")).json()["id"]
    failed = wait(cli, key, "failed")
    assert failed["can_retry"] and failed["files"][0]["status"] == "completed"
    assert failed["files"][1]["status"] == "failed" and failed["bytes"] == 4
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
    assert state["downloads"] == ["900719925474099399", "clip", "clip"]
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
