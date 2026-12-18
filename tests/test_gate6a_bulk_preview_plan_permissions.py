from __future__ import annotations

import hashlib
import os
from pathlib import Path

import pytest

from fastapi.testclient import TestClient
from sqlalchemy import func, select

from app.auth.password import hash_password
from app.config import Settings
from app.main import create_app
from app.models import BatchPlan, BatchPlanItem, QuarantineEntry, User, utcnow


def _setup_client(
    tmp_path: Path,
    *,
    allow_mutation: bool,
    allow_delete: bool = True,
) -> TestClient:
    data = tmp_path / "data"
    data.mkdir(parents=True, exist_ok=True)
    trash = data / ".nas-file-center-trash"
    trash.mkdir(parents=True, exist_ok=True)
    config = tmp_path / "config"
    config.mkdir(parents=True, exist_ok=True)

    app = create_app(
        Settings(
            config_dir=config,
            data_mount=data,
            allowed_roots_raw=str(data),
            quarantine_root=trash,
            initial_admin_username="admin",
            initial_admin_password="AdminPassword123!",
            allow_mutation=allow_mutation,
            allow_delete=allow_delete,
        )
    )
    client = TestClient(app)
    response = client.post(
        "/api/auth/login",
        json={"username": "admin", "password": "AdminPassword123!"},
        headers={"Origin": "http://testserver"},
    )
    assert response.status_code == 200
    return client


def _login_as_non_admin(client: TestClient) -> None:
    service = client.app.state.service
    with service.SessionLocal() as session:
        session.add(
            User(
                username="member",
                password_hash=hash_password("MemberPassword123!"),
                role="user",
                is_active=True,
            )
        )
        session.commit()

    response = client.post(
        "/api/auth/login",
        json={"username": "member", "password": "MemberPassword123!"},
        headers={"Origin": "http://testserver"},
    )
    assert response.status_code == 200
    assert response.json()["role"] == "user"


def _seed_active_entry(client: TestClient) -> int:
    service = client.app.state.service
    data = Path(service.settings.data_mount)
    trash = Path(service.settings.quarantine_root)
    payload = b"gate6a-restore-authority"

    with service.SessionLocal() as session:
        entry = QuarantineEntry(
            original_path=str(data / "restore.txt"),
            quarantine_path=str(trash / "pending-restore.txt"),
            state="active",
            tx_phase="active",
            active_attempt_generation=1,
            size=0,
            content_hash=None,
            mtime_ns=0,
            device=0,
            inode=0,
            created_at=utcnow(),
            updated_at=utcnow(),
        )
        session.add(entry)
        session.flush()

        attempt = trash / ".tx" / f"entry-{entry.id}" / "attempt-1"
        attempt.mkdir(parents=True, exist_ok=True)
        anchor = attempt / "anchor"
        captured = attempt / "captured_source"
        public_view = trash / f"restore.q-{entry.id}.txt"
        anchor.write_bytes(payload)
        os.link(anchor, captured)
        os.link(anchor, public_view)
        st = anchor.stat(follow_symlinks=False)

        entry.quarantine_path = str(public_view)
        entry.authoritative_anchor_path = str(anchor)
        entry.size = st.st_size
        entry.content_hash = hashlib.sha256(payload).hexdigest()
        entry.mtime_ns = st.st_mtime_ns
        entry.device = st.st_dev
        entry.inode = st.st_ino
        session.commit()
        return entry.id


def _counts(client: TestClient) -> tuple[int, int]:
    with client.app.state.service.SessionLocal() as session:
        return (
            session.scalar(select(func.count(BatchPlan.id))) or 0,
            session.scalar(select(func.count(BatchPlanItem.id))) or 0,
        )


def test_restore_bulk_plan_requires_allow_mutation(tmp_path: Path) -> None:
    client = _setup_client(tmp_path, allow_mutation=False)
    entry_id = _seed_active_entry(client)

    preview = client.post(
        "/api/quarantine/bulk-preview",
        json={"action": "restore", "entry_ids": [entry_id], "conflict_policy": "skip"},
        headers={"Origin": "http://testserver"},
    )
    assert preview.status_code == 200
    assert preview.json()["eligible_count"] == 1
    before = _counts(client)

    response = client.post(
        "/api/quarantine/bulk-plan",
        json={
            "action": "restore",
            "entry_ids": [entry_id],
            "conflict_policy": "skip",
            "expected_preview_digest": preview.json()["preview_digest"],
        },
        headers={"Origin": "http://testserver"},
    )

    assert response.status_code == 403
    assert response.json()["error"]["code"] == "MUTATION_DISABLED"
    assert _counts(client) == before


@pytest.mark.skip(reason='Gate6-A v0.3.6 COMPAT permanent purge release path is deferred after B10; the inode-truncating purge core was removed, so bulk permanent purge stays disabled and fails closed')
def test_purge_bulk_plan_requires_delete_confirmation_token(tmp_path: Path) -> None:
    client = _setup_client(tmp_path, allow_mutation=True)
    entry_id = _seed_active_entry(client)

    preview = client.post(
        "/api/quarantine/bulk-preview",
        json={"action": "purge", "entry_ids": [entry_id]},
        headers={"Origin": "http://testserver"},
    )
    assert preview.status_code == 200
    assert preview.json()["eligible_count"] == 1
    before = _counts(client)

    response = client.post(
        "/api/quarantine/bulk-plan",
        json={
            "action": "purge",
            "entry_ids": [entry_id],
            "expected_preview_digest": preview.json()["preview_digest"],
        },
        headers={"Origin": "http://testserver"},
    )

    assert response.status_code == 422
    assert _counts(client) == before


@pytest.mark.skip(reason='Gate6-A v0.3.6 COMPAT permanent purge release path is deferred after B10; the inode-truncating purge core was removed, so bulk permanent purge stays disabled and fails closed')
def test_purge_bulk_plan_requires_allow_delete(tmp_path: Path) -> None:
    client = _setup_client(tmp_path, allow_mutation=True, allow_delete=False)
    entry_id = _seed_active_entry(client)

    preview = client.post(
        "/api/quarantine/bulk-preview",
        json={"action": "purge", "entry_ids": [entry_id]},
        headers={"Origin": "http://testserver"},
    )
    assert preview.status_code == 200
    assert preview.json()["eligible_count"] == 1
    before = _counts(client)

    response = client.post(
        "/api/quarantine/bulk-plan",
        json={
            "action": "purge",
            "entry_ids": [entry_id],
            "confirmation": "DELETE",
            "expected_preview_digest": preview.json()["preview_digest"],
        },
        headers={"Origin": "http://testserver"},
    )

    assert response.status_code == 403
    assert response.json()["error"]["code"] == "DELETE_DISABLED"
    assert _counts(client) == before


@pytest.mark.skip(reason='Gate6-A v0.3.6 COMPAT permanent purge release path is deferred after B10; the inode-truncating purge core was removed, so bulk permanent purge stays disabled and fails closed')
def test_purge_bulk_plan_requires_admin_user(tmp_path: Path) -> None:
    client = _setup_client(tmp_path, allow_mutation=True, allow_delete=True)
    entry_id = _seed_active_entry(client)
    _login_as_non_admin(client)

    preview = client.post(
        "/api/quarantine/bulk-preview",
        json={"action": "purge", "entry_ids": [entry_id]},
        headers={"Origin": "http://testserver"},
    )
    assert preview.status_code == 200
    assert preview.json()["eligible_count"] == 1
    before = _counts(client)

    response = client.post(
        "/api/quarantine/bulk-plan",
        json={
            "action": "purge",
            "entry_ids": [entry_id],
            "confirmation": "DELETE",
            "expected_preview_digest": preview.json()["preview_digest"],
        },
        headers={"Origin": "http://testserver"},
    )

    assert response.status_code == 403
    assert response.json()["error"]["code"] == "ADMIN_REQUIRED"
    assert _counts(client) == before
