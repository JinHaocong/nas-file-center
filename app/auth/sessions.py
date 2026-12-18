from __future__ import annotations

from datetime import datetime, timedelta, timezone
import hashlib
import secrets
from sqlalchemy import delete, or_, select, update
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session as DbSession, joinedload

from app.models import Session, User, utcnow


# Writing last_seen_at on every authenticated request competes with the Worker
# for SQLite's single write lock while the UI polls every few seconds. A
# coarser timestamp is enough for "last active" display.
LAST_SEEN_WRITE_INTERVAL = timedelta(seconds=60)
# Expired or revoked sessions are kept this long for audit, then dropped.
SESSION_RETENTION = timedelta(days=7)


def _as_utc(value: datetime | None) -> datetime | None:
    if value is None:
        return None
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value


def purge_stale_sessions(db_session: DbSession, *, now: datetime | None = None) -> int:
    """Delete sessions that expired or were revoked more than SESSION_RETENTION ago."""
    cutoff = (now or utcnow()) - SESSION_RETENTION
    result = db_session.execute(
        delete(Session).where(
            or_(
                Session.expires_at < cutoff,
                Session.revoked_at < cutoff,
            )
        ),
        execution_options={"synchronize_session": False},
    )
    return int(result.rowcount or 0)


def hash_token(raw_token: str) -> str:
    return hashlib.sha256(raw_token.encode("utf-8")).hexdigest()


def create_session(
    db_session: DbSession,
    user_id: int,
    max_age_seconds: int,
    ip_address: str | None = None,
    user_agent: str | None = None,
) -> tuple[Session, str]:
    raw_token = secrets.token_urlsafe(32)
    token_hash = hash_token(raw_token)
    expires_at = utcnow() + timedelta(seconds=max_age_seconds)

    session_obj = Session(
        user_id=user_id,
        token_hash=token_hash,
        expires_at=expires_at,
        ip_address=ip_address,
        user_agent=user_agent,
    )
    db_session.add(session_obj)
    purge_stale_sessions(db_session)
    db_session.commit()
    db_session.refresh(session_obj)
    return session_obj, raw_token


def get_valid_session(db_session: DbSession, raw_token: str) -> Session | None:
    if not raw_token:
        return None
    token_hash = hash_token(raw_token)
    now = utcnow()

    def load() -> Session | None:
        found = db_session.scalar(
            select(Session)
            .options(joinedload(Session.user))
            .where(
                Session.token_hash == token_hash,
                Session.revoked_at.is_(None),
                Session.expires_at > now,
            )
        )
        if found is None or not found.user.is_active:
            return None
        return found

    session_obj = load()
    if session_obj is not None:
        last_seen = _as_utc(session_obj.last_seen_at)
        if last_seen is None or now - last_seen >= LAST_SEEN_WRITE_INTERVAL:
            session_obj.last_seen_at = now
            try:
                db_session.commit()
            except OperationalError:
                # A busy database must not fail an otherwise valid request;
                # the timestamp is advisory and will be written next time.
                # Load again with the same checks: whatever held the lock may
                # have revoked this session or disabled the user.
                db_session.rollback()
                session_obj = load()
    return session_obj


def revoke_session(db_session: DbSession, session_id: int, user_id: int) -> bool:
    session_obj = db_session.scalar(
        select(Session).where(
            Session.id == session_id,
            Session.user_id == user_id,
            Session.revoked_at.is_(None),
        )
    )
    if session_obj is None:
        return False
    session_obj.revoked_at = utcnow()
    db_session.commit()
    return True


def revoke_user_sessions(db_session: DbSession, user_id: int, except_session_id: int | None = None) -> int:
    query = (
        update(Session)
        .where(
            Session.user_id == user_id,
            Session.revoked_at.is_(None),
        )
        .values(revoked_at=utcnow())
    )
    if except_session_id is not None:
        query = query.where(Session.id != except_session_id)
    result = db_session.execute(query)
    db_session.commit()
    return result.rowcount
