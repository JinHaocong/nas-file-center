"""COMPAT quarantine must never capture a file that replaced the anchored source."""
from __future__ import annotations

import hashlib
import os
from pathlib import Path

import pytest
from sqlalchemy import text

from app.db import create_engine_and_session, init_db
from app.models import QuarantineEntry, TaskLock, utcnow
from app.quarantine import engine as quarantine_engine
from app.quarantine.engine import execute_transactional_quarantine


@pytest.fixture
def session_factory(tmp_path):
    engine, SessionLocal = create_engine_and_session(tmp_path / "test.db")
    init_db(engine)
    return SessionLocal


def test_source_replaced_after_publication_is_left_in_place(tmp_path, session_factory, monkeypatch):
    data_dir = tmp_path / "data"
    data_dir.mkdir()
    q_dir = tmp_path / "quarantine"
    q_dir.mkdir()
    source = data_dir / "report.docx"
    original = b"VERSION-1"
    source.write_bytes(original)
    st = os.stat(source)
    public_target = q_dir / "report.docx"

    with session_factory() as session:
        session.execute(text("BEGIN IMMEDIATE"))
        session.add(TaskLock(id=1, locked=True, owner="worker-1", acquired_at=utcnow()))
        entry = QuarantineEntry(
            original_path=str(source),
            quarantine_path=str(public_target),
            state="preparing",
            size=len(original),
            content_hash=hashlib.sha256(original).hexdigest(),
            device=st.st_dev,
            inode=st.st_ino,
            mtime_ns=st.st_mtime_ns,
        )
        session.add(entry)
        session.commit()
        entry_id = entry.id

    real_link = os.link
    calls = {"n": 0}

    def link_then_user_saves(*args, **kwargs):
        real_link(*args, **kwargs)
        calls["n"] += 1
        if calls["n"] == 2:
            # Step 3 (public publication) just finished. The user's editor now
            # atomically saves a new version over the original path.
            tmp = data_dir / ".report.docx.tmp"
            tmp.write_bytes(b"VERSION-2-NEWEST")
            os.replace(tmp, source)

    monkeypatch.setattr(quarantine_engine.os, "link", link_then_user_saves)

    with pytest.raises(RuntimeError, match="different file"):
        execute_transactional_quarantine(session_factory, entry_id, "worker-1", [tmp_path])

    # The newest version stays where the user saved it.
    assert source.read_bytes() == b"VERSION-2-NEWEST"
    assert public_target.read_bytes() == original
    with session_factory() as session:
        entry = session.get(QuarantineEntry, entry_id)
        assert entry.state == "conflict"
        assert entry.tx_phase == "conflict"
        assert "different file" in (entry.last_error or "")
