from __future__ import annotations

from datetime import timedelta

from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker

from app.auth import sessions as auth_sessions
from app.models import Base, Session, User, utcnow


def _db(tmp_path):
    engine = create_engine(f"sqlite:///{tmp_path / 'db.sqlite'}")
    Base.metadata.create_all(engine)
    return sessionmaker(bind=engine, expire_on_commit=False)()


def _user(db):
    user = User(username="alice", password_hash="x", role="admin", is_active=True)
    db.add(user)
    db.commit()
    return user


def test_last_seen_is_written_at_most_once_a_minute(tmp_path):
    db = _db(tmp_path)
    user = _user(db)
    row, token = auth_sessions.create_session(db, user.id, 3600)
    first = auth_sessions._as_utc(row.last_seen_at)

    again = auth_sessions.get_valid_session(db, token)
    assert again is not None
    assert auth_sessions._as_utc(again.last_seen_at) == first

    row.last_seen_at = utcnow() - timedelta(minutes=5)
    db.commit()
    later = auth_sessions.get_valid_session(db, token)
    assert auth_sessions._as_utc(later.last_seen_at) > utcnow() - timedelta(seconds=30)


def test_login_drops_long_expired_and_revoked_sessions(tmp_path):
    db = _db(tmp_path)
    user = _user(db)
    now = utcnow()
    db.add_all([
        Session(user_id=user.id, token_hash="old-expired", expires_at=now - timedelta(days=30)),
        Session(user_id=user.id, token_hash="old-revoked", expires_at=now + timedelta(days=1),
                revoked_at=now - timedelta(days=30)),
        Session(user_id=user.id, token_hash="recently-expired", expires_at=now - timedelta(hours=1)),
    ])
    db.commit()

    auth_sessions.create_session(db, user.id, 3600)

    remaining = set(db.scalars(select(Session.token_hash)))
    assert "old-expired" not in remaining
    assert "old-revoked" not in remaining
    assert "recently-expired" in remaining
    assert len(remaining) == 2


def test_busy_last_seen_write_does_not_revive_a_session_revoked_meanwhile(tmp_path, monkeypatch):
    import sqlite3

    from sqlalchemy.exc import OperationalError

    db = _db(tmp_path)
    user = _user(db)
    row, token = auth_sessions.create_session(db, user.id, 3600)
    row.last_seen_at = utcnow() - timedelta(minutes=5)
    db.commit()
    other = sessionmaker(bind=db.get_bind())()
    real_commit = db.commit

    def revoke_elsewhere_then_fail():
        db.rollback()
        target = other.get(Session, row.id)
        target.revoked_at = utcnow()
        other.commit()
        monkeypatch.setattr(db, "commit", real_commit)
        raise OperationalError("COMMIT", {}, sqlite3.OperationalError("database is locked"))

    monkeypatch.setattr(db, "commit", revoke_elsewhere_then_fail)
    assert auth_sessions.get_valid_session(db, token) is None
