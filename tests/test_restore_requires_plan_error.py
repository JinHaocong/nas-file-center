"""Only a transactional entry maps to RESTORE_REQUIRES_PLAN; a disk EACCES does not."""
from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient

from app.config import Settings
from app.exceptions import RestoreRequiresPlanError
from app.main import create_app


def _client(tmp_path: Path):
    data = tmp_path / "data"
    data.mkdir()
    config = tmp_path / "config"
    config.mkdir()
    settings = Settings(
        _env_file=None,
        CONFIG_DIR=str(config),
        DATA_MOUNT=str(data),
        ALLOWED_ROOTS=str(data),
        QUARANTINE_ROOT=str(data / ".trash"),
        INITIAL_ADMIN_USERNAME="admin",
        INITIAL_ADMIN_PASSWORD="AdminPassword123!",
    )
    app = create_app(settings)
    client = TestClient(app, raise_server_exceptions=False)
    client.headers["Origin"] = "http://testserver"
    assert client.post("/api/auth/login", json={"username": "admin", "password": "AdminPassword123!"}).status_code == 200
    return app, client


def test_transactional_entry_points_to_the_bulk_plan(tmp_path, monkeypatch):
    app, client = _client(tmp_path)

    def refuse(*_a, **_k):
        raise RestoreRequiresPlanError("Transactional restore requires valid worker authority")

    monkeypatch.setattr(app.state.service, "restore_quarantine_entry", refuse)
    res = client.post("/api/quarantine/1/restore", json={})
    assert res.status_code == 409
    assert res.json()["detail"]["code"] == "RESTORE_REQUIRES_PLAN"


def test_disk_permission_error_is_not_reported_as_needing_a_plan(tmp_path, monkeypatch):
    app, client = _client(tmp_path)

    def eacces(*_a, **_k):
        raise PermissionError(13, "Permission denied")

    monkeypatch.setattr(app.state.service, "restore_quarantine_entry", eacces)
    res = client.post("/api/quarantine/1/restore", json={})
    assert res.status_code != 409
