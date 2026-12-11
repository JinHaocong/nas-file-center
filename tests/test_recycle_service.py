import json
from pathlib import Path
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select

from app.auth.sessions import create_session
from app.config import Settings
from app.exceptions import StateConflictError
from app.main import create_app
from app.models import BatchPlan, BatchPlanItem, OperationJournal, User, WorkJob


@pytest.fixture
def recycle_api(tmp_path):
    root = tmp_path / "data"
    root.mkdir()
    settings = Settings(
        config_dir=tmp_path / "config",
        data_mount=root,
        allowed_roots_raw=str(root),
        quarantine_root=root / ".trash",
        allow_mutation=True,
        initial_admin_username="admin",
        initial_admin_password="AdminPassword123!",
    )
    app = create_app(settings)
    service = app.state.service
    client = TestClient(app, headers={"Origin": "http://testserver"})
    with service.SessionLocal() as session:
        user = session.scalar(select(User).where(User.username == "admin"))
        _, token = create_session(session, user_id=user.id, max_age_seconds=3600)
        session.commit()
    client.cookies.set(settings.session_cookie_name, token)
    return client, service, root


def _ready_plan(service, root, operation="quarantine"):
    source = root / "sample.bin"
    if operation == "rmdir_empty":
        source.mkdir()
    else:
        source.write_bytes(b"sample")
    plan = service.create_plan(name="recycle", kind="manual", items=[
        {"operation": operation, "source": str(source)},
    ])
    service.freeze_plan(plan.id)
    assert service.validate_plan(plan.id)["status"] == "ready"
    return plan.id, source


def _paused_job(service, plan_id, status, *, owner_id=None, progress=7, intent=None, binding=None, task_id=None):
    with service.SessionLocal() as session:
        recycle = {"status": status, "recycled_count": progress, "remaining_count": 24 - progress}
        if intent is not None:
            recycle["intent"] = intent
        if binding is not None:
            recycle["binding"] = binding
        job = WorkJob(
            id=task_id,
            kind="batch-plan-execute",
            status="paused",
            state_json=json.dumps({"plan_id": plan_id, "requested_by_user_id": owner_id}),
            checkpoint_json=json.dumps({"schema_version": 1, "recycle": recycle}),
            progress_current=progress,
            progress_total=24,
        )
        session.add(job)
        session.commit()
        return job.id


def test_missing_authorization_preflight_and_explicit_fallback(recycle_api):
    client, service, root = recycle_api
    plan_id, source = _ready_plan(service, root)
    preflight = client.get(f"/api/plans/{plan_id}/recycle-preflight")
    assert preflight.status_code == 200
    assert preflight.json()["status"] == "unavailable"
    assert preflight.json()["count"] == 1
    result = client.post(f"/api/plans/{plan_id}/execute", json={"recycle_destination": "quarantine"})
    assert result.status_code == 200
    assert result.json()["status"] == "queued"
    assert isinstance(result.json()["work_job_id"], str)
    with service.SessionLocal() as session:
        job = session.get(WorkJob, result.json()["work_job_id"])
        assert json.loads(job.state_json)["recycle_destination"] == "quarantine"
        assert json.loads(job.checkpoint_json)["recycle"] == {
            "status": "quarantine", "recycled_count": 0, "quarantined_count": 0,
            "remaining_count": 1, "renamed_directory_count": 0, "staged_recycle_count": 0,
        }
        assert job.progress_total == 1
    assert source.exists()


def test_preflight_ignores_nonrecycle_operation(recycle_api):
    client, service, root = recycle_api
    plan_id, _ = _ready_plan(service, root, "touch")
    assert client.get(f"/api/plans/{plan_id}/recycle-preflight").json() == {
        "status": "not_applicable", "count": 0, "directory_count": 0,
    }


@pytest.mark.parametrize("operation", ["quarantine", "rmdir_empty"])
def test_preflight_respects_mutation_and_empty_directory_gates(recycle_api, operation):
    client, service, root = recycle_api
    plan_id, source = _ready_plan(service, root, operation)
    service.settings.allow_mutation = operation == "rmdir_empty"
    service.settings.allow_delete = False
    endpoint = f"/api/plans/{plan_id}"
    assert client.get(f"{endpoint}/recycle-preflight").json() == {
        "status": "not_applicable", "count": 0, "directory_count": 0,
    }
    assert client.post(f"{endpoint}/execute", json={"recycle_destination": "quarantine"}).status_code == 409
    assert source.exists()


def test_protected_source_has_no_fallback(recycle_api):
    client, service, root = recycle_api
    plan_id, source = _ready_plan(service, root)
    service.settings.config_dir = source.parent
    endpoint = f"/api/plans/{plan_id}"
    assert client.get(f"{endpoint}/recycle-preflight").status_code == 409
    assert client.post(f"{endpoint}/execute", json={"recycle_destination": "quarantine"}).status_code == 409
    assert source.exists()


def test_recycle_decision_resumes_same_job_and_keeps_progress(recycle_api):
    client, service, root = recycle_api
    plan_id, source = _ready_plan(service, root)
    job_id = _paused_job(service, plan_id, "awaiting", task_id=9_007_199_254_740_993)
    for action in ("resume", "cancel", "retry"):
        assert client.post(f"/api/tasks/{job_id}/{action}").status_code == 409
    response = client.post(f"/api/tasks/{job_id}/recycle-decision", json={"decision": "quarantine"})
    assert (response.status_code, response.json()["status"]) == (200, "queued")
    assert client.post(f"/api/tasks/{job_id}/recycle-decision", json={"decision": "stop"}).status_code == 409
    detail = client.get(f"/api/tasks/{job_id}").json()
    assert detail["id"] == str(job_id)
    assert detail["checkpoint"]["recycle"] == {
        "status": "quarantine", "recycled_count": 7, "remaining_count": 17,
    }
    assert detail["progress"]["current"] == 7
    assert source.exists()


def test_uncertain_recycle_refuses_both_disposition_choices(recycle_api):
    client, service, root = recycle_api
    plan_id, source = _ready_plan(service, root)
    job_id = _paused_job(service, plan_id, "uncertain", intent={"source": str(source)})
    for action in ("pause", "resume", "cancel", "retry"):
        assert client.post(f"/api/tasks/{job_id}/{action}").status_code == 409
    for decision in ("stop", "quarantine"):
        assert client.post(f"/api/tasks/{job_id}/recycle-decision", json={"decision": decision}).status_code == 409
    detail = client.get(f"/api/tasks/{job_id}").json()
    assert detail["status"] == "paused"
    assert "intent" not in detail["checkpoint"]["recycle"]
    assert source.exists()


def test_native_receipt_is_not_turned_into_undo_item(recycle_api):
    _, service, root = recycle_api
    with service.SessionLocal() as session:
        plan = BatchPlan(name="mixed", kind="manual", status="completed")
        session.add(plan)
        session.flush()
        session.add_all([
            OperationJournal(plan_id=plan.id, operation="quarantine", sequence=1,
                             before_json=json.dumps({"path": str(root / "photo.jpg")}),
                             after_json='{"recycle_destination":"native"}'),
            OperationJournal(plan_id=plan.id, operation="rename", sequence=2,
                             before_json=json.dumps({"path": str(root / "old.jpg")}),
                             after_json=json.dumps({"path": str(root / "new.jpg")})),
        ])
        session.commit()
        plan_id = plan.id

    undo = service.create_undo_plan(plan_id)
    assert undo["total_items"] == 1
    with service.SessionLocal() as session:
        item = session.scalar(select(BatchPlanItem).where(BatchPlanItem.plan_id == undo["id"]))
        assert item.operation == "rename"


def test_stop_leaves_untouched_plan_ready(recycle_api):
    client, service, root = recycle_api
    plan_id, source = _ready_plan(service, root)
    job_id = _paused_job(service, plan_id, "awaiting", progress=0)
    assert client.post(f"/api/tasks/{job_id}/recycle-decision", json={"decision": "stop"}).json()["status"] == "cancelled"
    assert service.plan_detail(plan_id)["status"] == "ready"
    assert source.exists()


def test_only_owner_or_admin_can_choose_destination(recycle_api):
    _, service, root = recycle_api
    plan_id, _ = _ready_plan(service, root)
    job_id = _paused_job(service, plan_id, "awaiting", owner_id=17)
    with pytest.raises(PermissionError):
        service.task_service.decide_recycle_destination(job_id, "quarantine", actor_id=18, is_admin=False)
    assert service.task_service.decide_recycle_destination(
        job_id, "quarantine", actor_id=17, is_admin=False,
    )["status"] == "queued"


class _MappedNativeClient:
    def __init__(self, root: Path):
        self.local_root = root

    def remote_path(self, path: Path) -> str:
        return f"/pool/my/{path.relative_to(self.local_root)}"

    def binding_id(self) -> str:
        return "native-test-binding"


def test_native_available_preflight_does_not_offer_fallback(recycle_api, monkeypatch):
    from app.execution import native_recycle

    client, service, root = recycle_api
    plan_id, source = _ready_plan(service, root)
    native = _MappedNativeClient(root)
    monkeypatch.setattr(native_recycle, "native_client", lambda settings: native)
    monkeypatch.setattr(native_recycle, "probe_native", lambda candidate: None)
    endpoint = f"/api/plans/{plan_id}"
    assert client.get(f"{endpoint}/recycle-preflight").json() == {
        "status": "available", "count": 1, "directory_count": 0,
    }
    assert client.post(f"{endpoint}/execute", json={"recycle_destination": "quarantine"}).status_code == 409
    assert client.post(f"{endpoint}/execute", json={"recycle_destination": "native"}).status_code == 200
    assert source.exists()


def _staged_intent(service, plan_id, native, source, phase):
    with service.SessionLocal() as session:
        item = session.scalar(select(BatchPlanItem).where(BatchPlanItem.plan_id == plan_id))
        item.state = "executing"
        item_id = item.id
        session.commit()
    parent_stat = source.parent.stat()
    source_stat = source.stat()
    staged = source.with_name(f".nfc-native-recycle-{uuid4().hex}-{source.name}")
    source.rename(staged)
    intent = {
        "item_id": str(item_id),
        "review_token": uuid4().hex,
        "phase": phase,
        "path": str(staged),
        "original_path": str(source),
        "remote_path": native.remote_path(staged),
        "parent_device": parent_stat.st_dev,
        "parent_inode": parent_stat.st_ino,
        "source_device": source_stat.st_dev,
        "source_inode": source_stat.st_ino,
        "is_directory": False,
    }
    return staged, intent, item_id


def test_review_requires_native_path_absence_before_recording_receipt(recycle_api, monkeypatch):
    from app.execution import native_recycle

    client, service, root = recycle_api
    plan_id, source = _ready_plan(service, root)
    native = _MappedNativeClient(root)
    monkeypatch.setattr(native_recycle, "native_client", lambda settings: native)
    staged, intent, item_id = _staged_intent(service, plan_id, native, source, "dispatched")
    job_id = _paused_job(service, plan_id, "uncertain", intent=intent, binding=native.binding_id())
    endpoint = f"/api/tasks/{job_id}/recycle-decision"
    payload = {"decision": "review_recycled", "review_token": intent["review_token"]}
    detail = client.get(f"/api/tasks/{job_id}").json()["checkpoint"]["recycle"]
    assert detail["review_available"] is True
    assert detail["review_remote_path"] == intent["remote_path"]
    assert detail["review_token"] == intent["review_token"]
    assert client.post(endpoint, json=payload).status_code == 409
    assert client.post(endpoint, json={**payload, "decision": "recover_staging"}).status_code == 409
    staged.unlink()
    assert client.post(endpoint, json={"decision": "review_recycled"}).status_code == 409
    assert client.post(endpoint, json={**payload, "review_token": uuid4().hex}).status_code == 409
    result = client.post(endpoint, json=payload)
    assert result.status_code == 200, result.text
    assert result.json()["status"] == "queued"
    receipt = result.json()["checkpoint"]["recycle"]
    assert receipt["staged_recycle_count"] == 1
    assert receipt.get("renamed_directory_count", 0) == 0
    assert client.post(endpoint, json=payload).status_code == 409
    with service.SessionLocal() as session:
        journal = session.scalar(select(OperationJournal).where(OperationJournal.plan_item_id == item_id))
        assert json.loads(journal.after_json)["reviewed"] is True
        assert session.get(BatchPlanItem, item_id).state == "completed"


def test_staging_recovery_queues_worker_with_same_intent_and_leaves_path_alone(recycle_api, monkeypatch):
    from app.execution import native_recycle

    client, service, root = recycle_api
    plan_id, source = _ready_plan(service, root)
    native = _MappedNativeClient(root)
    monkeypatch.setattr(native_recycle, "native_client", lambda settings: native)
    staged, intent, item_id = _staged_intent(service, plan_id, native, source, "staging")
    job_id = _paused_job(service, plan_id, "uncertain", intent=intent, binding=native.binding_id())
    endpoint = f"/api/tasks/{job_id}/recycle-decision"
    detail = client.get(f"/api/tasks/{job_id}").json()["checkpoint"]["recycle"]
    assert detail["staging_pending"] is True
    assert detail["staging_recovery_available"] is True
    assert "review_available" not in detail
    assert detail["review_remote_path"] == intent["remote_path"]
    assert detail["review_token"] == intent["review_token"]
    payload = {"decision": "recover_staging", "review_token": intent["review_token"]}
    assert client.post(endpoint, json={**payload, "decision": "review_recycled"}).status_code == 409
    assert client.post(endpoint, json={**payload, "review_token": uuid4().hex}).status_code == 409
    response = client.post(endpoint, json=payload)
    assert (response.status_code, response.json().get("status")) == (200, "queued"), response.text
    assert client.post(endpoint, json=payload).status_code == 409
    assert client.post(f"/api/tasks/{job_id}/cancel").status_code == 409
    with service.SessionLocal() as session:
        job = session.get(WorkJob, job_id)
        assert json.loads(job.checkpoint_json)["recycle"]["intent"] == intent
        assert json.loads(job.state_json)["recycle_destination"] == "native"
        assert session.scalar(select(OperationJournal).where(OperationJournal.plan_item_id == item_id)) is None
    assert not source.exists()
    assert staged.read_bytes() == b"sample"


def test_failed_task_with_pending_intent_preserves_task_and_plan(recycle_api):
    client, service, root = recycle_api
    plan_id, source = _ready_plan(service, root)
    job_id = _paused_job(service, plan_id, "uncertain", intent={"path": str(source)})
    with service.SessionLocal() as session:
        session.get(WorkJob, job_id).status = "failed"
        session.commit()
    assert client.post(f"/api/plans/{plan_id}/execute").status_code == 409
    with service.SessionLocal() as session:
        session.get(BatchPlan, plan_id).status = "failed"
        session.commit()
    assert client.delete(f"/api/tasks/{job_id}").status_code == 409
    assert client.delete(f"/api/plans/{plan_id}").status_code == 409
    for collection in ("tasks", "plans"):
        response = client.post(f"/api/{collection}/clear-history", json={"statuses": ["failed"]})
        assert response.status_code == 200
        assert response.json()["deleted_count"] == 0
    assert source.exists()


def test_sync_quarantine_requires_an_explicit_choice(recycle_api):
    _, service, root = recycle_api
    plan_id, source = _ready_plan(service, root)
    with pytest.raises(StateConflictError):
        service.execute_plan(plan_id)
    assert source.exists()


@pytest.mark.parametrize("overlap", ["source", "target", "ancestor"])
def test_sync_plan_cannot_mutate_other_tasks_pending_recycle_paths(recycle_api, overlap):
    _, service, root = recycle_api
    folder = root / "uploads"
    folder.mkdir()
    plan_id, source = _ready_plan(service, folder)
    staged = source.with_name(f".nfc-native-recycle-{uuid4().hex}-{source.name}")
    _paused_job(service, plan_id, "uncertain", intent={"original_path": str(source), "path": str(staged)})
    if overlap == "source":
        item = {"operation": "touch", "source": str(source)}
    elif overlap == "ancestor":
        item = {"operation": "rename", "source": str(folder), "target": str(root / "renamed")}
    else:
        source.rename(staged)
        replacement = root / "replacement.bin"
        replacement.write_bytes(b"replacement")
        item = {"operation": "rename", "source": str(replacement), "target": str(source)}
    other_plan = service.create_plan(name="other", kind="manual", items=[item])
    service.freeze_plan(other_plan.id)
    assert service.validate_plan(other_plan.id)["status"] == "ready"
    with pytest.raises(StateConflictError, match="等待极空间回收核对"):
        service.execute_plan(other_plan.id)
    assert Path(item["source"]).exists()
    assert service.plan_detail(other_plan.id)["status"] == "ready"
