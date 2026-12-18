from __future__ import annotations

import sqlite3

import pytest
from sqlalchemy.exc import OperationalError

from app import worker


def _busy() -> OperationalError:
    return OperationalError("COMMIT", {}, sqlite3.OperationalError("database is locked"))


def test_busy_bookkeeping_is_retried_until_it_succeeds(monkeypatch):
    monkeypatch.setattr(worker.time, "sleep", lambda _s: None)
    attempts = {"n": 0}

    def flaky():
        attempts["n"] += 1
        if attempts["n"] < 3:
            raise _busy()
        return "done"

    assert worker._retry_on_db_busy(flaky) == "done"
    assert attempts["n"] == 3


def test_non_busy_errors_are_not_retried(monkeypatch):
    monkeypatch.setattr(worker.time, "sleep", lambda _s: None)
    attempts = {"n": 0}

    def broken():
        attempts["n"] += 1
        raise ValueError("real bug")

    with pytest.raises(ValueError):
        worker._retry_on_db_busy(broken)
    assert attempts["n"] == 1


def test_busy_retry_budget_is_bounded(monkeypatch):
    clock = {"t": 0.0}
    monkeypatch.setattr(worker.time, "monotonic", lambda: clock["t"])

    def fake_sleep(seconds):
        clock["t"] += seconds

    monkeypatch.setattr(worker.time, "sleep", fake_sleep)

    def always_busy():
        raise _busy()

    with pytest.raises(OperationalError):
        worker._retry_on_db_busy(always_busy, budget_seconds=10)
    assert clock["t"] <= 10


def test_finished_job_is_not_marked_failed_when_its_completion_cannot_be_written(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient

    from app.config import Settings
    from app.main import create_app

    data = tmp_path / "data"
    data.mkdir()
    (data / "photos").mkdir()
    (data / "photos" / "a.txt").write_text("a", encoding="utf-8")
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
    client = TestClient(create_app(settings))
    client.headers["Origin"] = "http://testserver"
    assert client.post("/api/auth/login", json={"username": "admin", "password": "AdminPassword123!"}).status_code == 200
    job_id = client.post("/api/indexes", json={"root": str(data / "photos")}).json()["work_job_id"]

    def finalization_stays_busy(fn, **_kwargs):
        raise _busy()

    monkeypatch.setattr(worker, "_retry_on_db_busy", finalization_stays_busy)
    assert worker.process_work_job(settings, job_id) is False
    detail = client.get(f"/api/work-jobs/{job_id}").json()
    assert detail["status"] == "running"
