"""Persistent per-deployment concurrency bounds, independent of the CLI and the NAS."""

from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import event, update

from app.cloud_files.pikpak_auth import PikPakError
from app.cloud_files.pikpak_policy import ParallelPolicy, PikLimits, PikPakPolicy
from app.config import Settings
from app.db import create_engine_and_session
from app.models import User

URL = "/api/cloud-files/pikpak/limits"
DEFAULTS = {"tasks": 2, "files": 4, "streams": 2, "auto": True, "revision": 0}


@pytest.fixture
def settings(tmp_path):
    return Settings(
        _env_file=None,
        CONFIG_DIR=tmp_path / "config",
        DATA_MOUNT=tmp_path / "data",
        ALLOWED_ROOTS=str(tmp_path / "data"),
        INITIAL_ADMIN_USERNAME="admin",
        INITIAL_ADMIN_PASSWORD="test-password-123",
        PIKPAK_CLI_BINARY="/unused",
        PIKPAK_PARALLEL=2,
    )


@pytest.fixture
def policies(settings):
    engine, sessions = create_engine_and_session(settings.database_path)
    PikPakPolicy.__table__.create(engine)
    now = [1_000]

    def new():
        return ParallelPolicy(settings, sessions, clock=lambda: now[0])

    yield new, now, engine
    engine.dispose()


def test_defaults_follow_deployment_until_saved(policies, settings):
    new, _, _ = policies
    assert new().limits() == DEFAULTS
    settings.pikpak_parallel = 3
    policy = new()
    policy.report("PIKPAK_TIMEOUT")
    assert policy.limits() == {**DEFAULTS, "streams": 3}
    assert policy.save(PikLimits(**DEFAULTS)) == {**DEFAULTS, "revision": 1}
    settings.pikpak_parallel = 8
    assert new().limits() == {**DEFAULTS, "revision": 1}


def test_cross_process_singleton_creation_and_optimistic_revision(policies):
    new, _, _ = policies
    barrier = Barrier(2)

    def save(tasks):
        policy = new()
        limits = policy.limits()
        barrier.wait(timeout=10)
        try:
            return policy.save(PikLimits(**{**limits, "tasks": tasks}))
        except PikPakError as exc:
            return exc.code

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(save, [3, 6]))
    assert results.count("PIKPAK_CONFLICT") == 1
    assert new().limits() in results
    assert new().limits()["revision"] == 1


def test_rate_limit_drains_then_recovers_one_step_per_stable_interval(policies):
    new, now, _ = policies
    runner, api = new(), new()
    runner.report("PIKPAK_LIMIT")
    assert api.snapshot() == {**DEFAULTS, "effective_files": 2, "stage": "draining", "reason": "limit"}
    now[0] += 120
    assert runner.tick(3)["stage"] == "draining"
    assert runner.tick(2)["stage"] == "limited"
    now[0] += 59
    assert runner.tick(2)["effective_files"] == 2
    now[0] += 1
    assert new().tick(2) == {**DEFAULTS, "effective_files": 3, "stage": "recovering", "reason": "limit"}
    assert api.limits() == DEFAULTS
    now[0] += 60
    assert new().tick(3) == {**DEFAULTS, "effective_files": 4, "stage": "restored", "reason": None}
    now[0] += 30
    assert new().tick(4)["stage"] == "normal"


def test_consecutive_timeouts_and_unstable_network_during_recovery(policies):
    new, now, _ = policies
    runner = new()
    for code in ("PIKPAK_TIMEOUT", None, "PIKPAK_TIMEOUT", "PIKPAK_NETWORK", "PIKPAK_TIMEOUT"):
        runner.report(code)
        assert runner.tick(4)["stage"] == "normal"
    runner.report("PIKPAK_TIMEOUT")
    assert runner.tick(2)["reason"] == "timeout"
    now[0] += 55
    runner.report("PIKPAK_NETWORK")
    now[0] += 55
    assert runner.tick(2)["effective_files"] == 2
    now[0] += 5
    assert runner.tick(2)["effective_files"] == 3
    runner.report("PIKPAK_LIMIT")
    assert runner.tick(2)["effective_files"] == 2
    assert runner.snapshot()["reason"] == "limit"
    now[0] += 3600
    assert runner.tick(2)["effective_files"] == 3
    assert runner.tick(2)["effective_files"] == 3


def test_manual_settings_during_backoff_preserve_cooldown_and_can_disable_auto(policies):
    new, now, _ = policies
    runner = new()
    runner.report("PIKPAK_LIMIT")
    runner.tick(2)
    now[0] += 40
    runner.save(PikLimits(**{**runner.limits(), "files": 6}))
    assert runner.tick(2)["effective_files"] == 2
    now[0] += 20
    assert runner.tick(2)["effective_files"] == 3
    runner.report("PIKPAK_LIMIT")
    runner.tick(2)
    runner.save(PikLimits(**{**runner.limits(), "auto": False}))
    for signal in ("PIKPAK_LIMIT", "PIKPAK_TIMEOUT", "PIKPAK_TIMEOUT"):
        runner.report(signal)
        assert runner.tick(2)["effective_files"] == 6
        assert runner.snapshot()["stage"] == "normal"


def test_one_slot_always_available_and_repeated_limits_never_raise_budget(policies):
    new, now, _ = policies
    runner = new()
    runner.report("PIKPAK_LIMIT")
    runner.tick(2)
    runner.save(PikLimits(**{**runner.limits(), "files": 8}))
    runner.report("PIKPAK_LIMIT")
    assert runner.tick(2)["effective_files"] == 2
    runner.save(PikLimits(**{**runner.limits(), "files": 1}))
    runner.report("PIKPAK_LIMIT")
    now[0] += 90
    assert runner.tick(1)["effective_files"] == 1
    assert runner.tick(1)["stage"] == "normal"


def test_scheduler_does_not_hit_database_per_file_or_on_every_tick(policies, monkeypatch):
    new, _, engine = policies
    runner = new()
    calls = []
    event.listen(engine, "before_cursor_execute", lambda *_: calls.append(1))
    monkeypatch.setattr("app.cloud_files.pikpak_policy.monotonic", lambda: 1_000)
    runner.tick(0)
    assert calls
    calls.clear()
    for _ in range(100):
        runner.tick(2)
        runner.report(None)
    assert not calls
    runner.save(PikLimits(**{**DEFAULTS, "auto": False}))
    calls.clear()
    for _ in range(20):
        runner.report("PIKPAK_LIMIT")
        runner.report("PIKPAK_TIMEOUT")
    assert not calls


def test_runner_observes_another_process_saving_new_limits(policies, monkeypatch):
    new, now, _ = policies
    runner, api = new(), new()
    monkeypatch.setattr("app.cloud_files.pikpak_policy.monotonic", lambda: now[0])
    assert runner.tick(4)["effective_files"] == 4
    api.save(PikLimits(**{**DEFAULTS, "files": 5}))
    now[0] += 1
    assert runner.tick(4)["effective_files"] == 5
    runner.report("PIKPAK_LIMIT")
    assert runner.tick(3)["stage"] == "draining"
    assert runner.tick(2)["stage"] == "limited"
    assert api.snapshot()["effective_files"] == 2
    api.save(PikLimits(**{**api.limits(), "files": 2}))
    now[0] += 100
    assert runner.tick(2)["effective_files"] == 2
    assert runner.tick(2)["stage"] == "normal"


def test_admin_policy_api_validates_limits_and_prevents_stale_writes(settings):
    from app.main import create_app

    app = create_app(settings)
    with TestClient(app) as client:
        assert client.get(URL).status_code == 401
        client.headers["Origin"] = "http://testserver"
        assert client.post(
            "/api/auth/login", json={"username": "admin", "password": "test-password-123"}
        ).is_success
        assert client.get(URL).json() == DEFAULTS
        assert client.put(URL, json=DEFAULTS, headers={"Origin": "https://untrusted.invalid"}).status_code == 403
        for bad in (
            {"tasks": 0},
            {"tasks": 9},
            {"files": 17},
            {"files": 0},
            {"streams": 9},
            {"streams": 0},
            {"auto": "true"},
            {"auto": 1},
            {"files": True},
            {"tasks": 1.2},
            {"revision": -1},
            {"x": "unknown"},
        ):
            assert client.put(URL, json={**DEFAULTS, **bad}).status_code == 422
        updated = {**DEFAULTS, "tasks": 8, "files": 16, "streams": 8, "auto": False}
        assert client.put(URL, json=updated).json() == {**updated, "revision": 1}
        stale = client.put(URL, json=updated)
        assert stale.status_code == 409 and stale.json()["error"]["code"] == "PIKPAK_CONFLICT"
        assert client.get(URL).json() == {**updated, "revision": 1}
        settings.pikpak_cli_binary = ""
        assert client.get(URL).status_code == 503
        assert client.put(URL, json=DEFAULTS).status_code == 503
        settings.pikpak_cli_binary = "/unused"
        with app.state.service.SessionLocal.begin() as db:
            db.execute(update(User).values(role="member"))
        assert client.get(URL).status_code == 403
        assert client.put(URL, json=DEFAULTS).status_code == 403
