from __future__ import annotations

from types import SimpleNamespace

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from app.exceptions import StateConflictError
from app.models import Base, QuarantineEntry
from app.service import FileCenterService


def _session_factory(tmp_path):
    engine = create_engine(f"sqlite:///{tmp_path / 'db.sqlite'}")
    Base.metadata.create_all(engine)
    return sessionmaker(bind=engine, expire_on_commit=False)


def _entry(factory, state="active") -> int:
    with factory() as session:
        entry = QuarantineEntry(
            original_path="/data/a.txt",
            quarantine_path="/q/a.txt",
            size=1,
            state=state,
        )
        session.add(entry)
        session.commit()
        return entry.id


def test_only_one_claim_wins(tmp_path):
    factory = _session_factory(tmp_path)
    entry_id = _entry(factory)
    with factory() as first, factory() as second:
        first.get(QuarantineEntry, entry_id)
        second.get(QuarantineEntry, entry_id)
        FileCenterService._claim_quarantine_entry(first, entry_id, "restoring")
        with pytest.raises(StateConflictError):
            FileCenterService._claim_quarantine_entry(second, entry_id, "purging")
    with factory() as session:
        assert session.get(QuarantineEntry, entry_id).state == "restoring"


def test_claim_rejects_non_active_entry(tmp_path):
    factory = _session_factory(tmp_path)
    entry_id = _entry(factory, state="restored")
    with factory() as session:
        with pytest.raises(StateConflictError):
            FileCenterService._claim_quarantine_entry(session, entry_id, "purging")


def test_purge_of_a_missing_target_does_not_overwrite_a_concurrent_restore(tmp_path, monkeypatch):
    from app.config import Settings
    import app.quarantine.cleanup_gate as cleanup_gate

    data = tmp_path / "data"
    data.mkdir()
    trash = data / ".trash"
    trash.mkdir()
    svc = FileCenterService(Settings(
        config_dir=tmp_path / "config",
        data_mount=data,
        allowed_roots_raw=str(data),
        quarantine_root=trash,
        allow_mutation=True,
        allow_delete=True,
    ))
    with svc.SessionLocal() as session:
        entry = QuarantineEntry(
            original_path=str(data / "a.txt"),
            quarantine_path=str(trash / "a.txt"),
            size=1,
            state="active",
        )
        session.add(entry)
        session.commit()
        entry_id = entry.id

    def restore_claims_meanwhile(_entry):
        with svc.SessionLocal() as other:
            FileCenterService._claim_quarantine_entry(other, entry_id, "restoring")

    monkeypatch.setattr(cleanup_gate, "safe_quarantine_purge_guard", restore_claims_meanwhile)
    with pytest.raises(StateConflictError):
        svc.purge_quarantine_entry(entry_id, confirmation="DELETE", is_admin=True)
    with svc.SessionLocal() as session:
        assert session.get(QuarantineEntry, entry_id).state == "restoring"
