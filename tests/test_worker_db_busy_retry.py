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
