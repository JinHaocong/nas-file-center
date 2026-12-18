from __future__ import annotations

import sqlite3

import pytest
from sqlalchemy.exc import OperationalError

from app.cloud_files import pikpak_scheduler


def _busy():
    return OperationalError("UPDATE", {}, sqlite3.OperationalError("database is locked"))


def test_bookkeeping_survives_a_short_lock(monkeypatch):
    monkeypatch.setattr(pikpak_scheduler.time, "sleep", lambda _s: None)
    calls = {"n": 0}

    def write():
        calls["n"] += 1
        if calls["n"] < 3:
            raise _busy()
        return "ok"

    assert pikpak_scheduler._retry_busy(write) == "ok"


def test_bookkeeping_gives_up_after_bounded_attempts(monkeypatch):
    monkeypatch.setattr(pikpak_scheduler.time, "sleep", lambda _s: None)
    calls = {"n": 0}

    def write():
        calls["n"] += 1
        raise _busy()

    with pytest.raises(OperationalError):
        pikpak_scheduler._retry_busy(write, attempts=4)
    assert calls["n"] == 4


def test_other_database_errors_are_not_retried(monkeypatch):
    monkeypatch.setattr(pikpak_scheduler.time, "sleep", lambda _s: None)

    def write():
        raise OperationalError("SELECT", {}, sqlite3.OperationalError("no such table: x"))

    with pytest.raises(OperationalError):
        pikpak_scheduler._retry_busy(write)


def test_retry_pauses_wake_on_the_stop_event(monkeypatch):
    def no_sleep(_s):
        raise AssertionError("must wait on the stop event, not time.sleep")

    monkeypatch.setattr(pikpak_scheduler.time, "sleep", no_sleep)
    waits = []

    class Stop:
        def wait(self, seconds):
            waits.append(seconds)
            return False

    calls = {"n": 0}

    def write():
        calls["n"] += 1
        if calls["n"] < 3:
            raise _busy()
        return "ok"

    assert pikpak_scheduler._retry_busy(write, stop=Stop()) == "ok"
    assert waits == [0.5, 1.0]
