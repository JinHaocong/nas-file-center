import json
from pathlib import Path

import pytest
from sqlalchemy import select

from app.batch.zspace_recycle import ZSpaceConnectionError, ZSpaceRecycleClient
from app.models import BatchPlanItem, OperationJournal, QuarantineEntry, WorkJob
from app.tasks.batch_recycle import BatchRecycleRoute
from app.tasks.context import JobContext
from app.tasks.handlers import get_handler
from app.tasks.state_machine import JobPauseRequested
from app.worker import process_work_job
from tests.test_gate2_worker_execution import _acquire_lease, _setup_app_and_service


def test_missing_authorization_pauses_before_any_plan_mutation(tmp_path):
    _, service, settings, root, _ = _setup_app_and_service(tmp_path)
    to_rename = root / "rename.txt"
    to_rename.write_text("first operation")
    to_recycle = root / "recycle.txt"
    to_recycle.write_text("second operation")
    plan = service.create_plan(
        name="Mixed cleanup", kind="manual",
        items=[
            {"operation": "rename", "source": str(to_rename), "target": str(root / "renamed.txt")},
            {"operation": "quarantine", "source": str(to_recycle)},
        ],
    )
    service.freeze_plan(plan.id)
    service.validate_plan(plan.id)
    queued = service.enqueue_plan_execution(plan.id)

    _acquire_lease(service, "native-recycle-worker")
    with service.SessionLocal() as session:
        job = session.get(WorkJob, queued["work_job_id"])
        job.status = "running"
        session.commit()
        context = JobContext(service.engine, service.SessionLocal, job.id, worker_id="native-recycle-worker")
        with pytest.raises(JobPauseRequested):
            get_handler(job.kind).run(job, context, settings)
        session.expire_all()
        assert job.status == "paused"
        recycle = json.loads(job.checkpoint_json)["recycle"]
        assert recycle["status"] == "awaiting"
        assert recycle["remaining_count"] == 1
        assert session.scalar(select(QuarantineEntry)) is None

    assert to_rename.read_text() == "first operation"
    assert to_recycle.read_text() == "second operation"


def _queue_plan(service, entries):
    plan = service.create_plan(name="Native recycle", kind="manual", items=entries)
    service.freeze_plan(plan.id)
    service.validate_plan(plan.id)
    return plan, service.enqueue_plan_execution(plan.id)["work_job_id"]


def _run(service, settings, job_id):
    worker_id = "test-native-recycle-worker"
    _acquire_lease(service, worker_id)
    with service.SessionLocal() as session:
        job = session.get(WorkJob, job_id)
        job.status = "running"
        session.commit()
        context = JobContext(service.engine, service.SessionLocal, job.id, worker_id=worker_id)
        get_handler(job.kind).run(job, context, settings)


def _fake_cli(monkeypatch, settings, root, delete):
    # Intercept only the native boundary. The real planner, worker, executor and database run.
    settings.media_organizer_zspace_cli = Path("/opt/zspace-cli")
    settings.media_organizer_zspace_remote_root = "/pool/my/storage"
    settings.data_mount = root

    def run(client, action, params, *, confirm=False):
        if action == "list":
            assert not confirm and params["path"] == client.remote_root
            return {"files": []}
        assert action == "delete" and confirm
        [remote] = params["paths"]
        path = root / Path(remote).relative_to(client.remote_root)
        return delete(path)

    monkeypatch.setattr(ZSpaceRecycleClient, "_run", run)


def test_worker_records_file_and_empty_directory_in_native_recycle_only(tmp_path, monkeypatch):
    _, service, settings, root, _ = _setup_app_and_service(tmp_path)
    file = root / "file.txt"
    file.write_text("content")
    directory = root / "empty"
    directory.mkdir()
    dispatched = []

    def delete(path):
        dispatched.append(path)
        if path.is_dir():
            path.rmdir()
        else:
            path.unlink()
        return {}

    _fake_cli(monkeypatch, settings, root, delete)
    plan, job_id = _queue_plan(service, [
        {"operation": "quarantine", "source": str(file)},
        {"operation": "rmdir_empty", "source": str(directory)},
    ])
    worker_id = "test-native-recycle-worker"
    _acquire_lease(service, worker_id)
    assert process_work_job(
        settings, job_id, session_factory=service.SessionLocal, engine=service.engine, worker_id=worker_id,
    )

    assert not file.exists() and not directory.exists()
    assert dispatched[0].parent == file.parent
    assert dispatched[0].name.endswith("-file.txt")
    assert dispatched[1].parent == directory.parent
    assert dispatched[1].name.startswith(".nfc-native-recycle-")
    with service.SessionLocal() as session:
        assert session.scalar(select(QuarantineEntry)) is None
        job = session.get(WorkJob, job_id)
        assert job.status == "completed"
        assert json.loads(job.checkpoint_json)["recycle"]["renamed_directory_count"] == 1
        assert json.loads(job.checkpoint_json)["recycle"]["staged_recycle_count"] == 2
        entries = list(session.scalars(select(OperationJournal).where(
            OperationJournal.plan_id == plan.id).order_by(OperationJournal.sequence)))
        assert [json.loads(entry.after_json)["recycle_destination"] for entry in entries] == ["native", "native"]
        assert json.loads(entries[1].before_json)["path"] == str(directory)
    assert service.plan_detail(plan.id)["undo_available"] is False


def test_authorization_rejected_mid_plan_preserves_completed_native_rows(tmp_path, monkeypatch):
    client, service, settings, root, _ = _setup_app_and_service(tmp_path)
    first = root / "first.txt"
    remaining = root / "remaining.txt"
    first.write_text("first")
    remaining.write_text("remaining")
    dispatched = []

    def delete(path):
        dispatched.append(path)
        if path.name.endswith("-remaining.txt"):
            raise ZSpaceConnectionError("authorization_failed", "授权无法验证")
        path.unlink()
        return {}

    _fake_cli(monkeypatch, settings, root, delete)
    plan, job_id = _queue_plan(service, [
        {"operation": "quarantine", "source": str(first)},
        {"operation": "quarantine", "source": str(remaining)},
    ])
    with pytest.raises(JobPauseRequested):
        _run(service, settings, job_id)
    assert not first.exists() and remaining.exists()
    with service.SessionLocal() as session:
        job = session.get(WorkJob, job_id)
        recycle = json.loads(job.checkpoint_json)["recycle"]
        assert recycle["status"] == "awaiting"
        assert recycle["recycled_count"] == recycle["remaining_count"] == 1
        assert "intent" not in recycle
        assert session.scalar(select(QuarantineEntry)) is None

    response = client.post(f"/api/tasks/{job_id}/recycle-decision", json={"decision": "quarantine"})
    assert response.status_code == 200, response.text
    _run(service, settings, job_id)
    assert [path.name.rsplit("-", 1)[-1] for path in dispatched] == [first.name, remaining.name]
    assert not remaining.exists()
    with service.SessionLocal() as session:
        job = session.get(WorkJob, job_id)
        recycle = json.loads(job.checkpoint_json)["recycle"]
        assert recycle["status"] == "quarantine"
        assert recycle["recycled_count"] == recycle["quarantined_count"] == 1
        assert recycle["remaining_count"] == 0
        entry = session.scalar(select(QuarantineEntry))
        assert entry.original_path == str(remaining)
        assert Path(entry.quarantine_path).read_text() == "remaining"
    assert service.plan_detail(plan.id)["undo_available"] is True


def test_uncertain_request_keeps_intent_and_does_not_dispatch_again(tmp_path, monkeypatch):
    client, service, settings, root, _ = _setup_app_and_service(tmp_path)
    source = root / "pending.txt"
    source.write_text("keep until confirmed")
    dispatched = []

    def delete(path):
        dispatched.append(path)
        raise ZSpaceConnectionError("unreachable", "命令超时")

    _fake_cli(monkeypatch, settings, root, delete)
    plan, job_id = _queue_plan(service, [{"operation": "quarantine", "source": str(source)}])
    with pytest.raises(JobPauseRequested):
        _run(service, settings, job_id)
    for action, body in [("resume", None), ("recycle-decision", {"decision": "quarantine"})]:
        response = client.post(f"/api/tasks/{job_id}/{action}", json=body)
        assert response.status_code == 409, response.text

    # Recovering an interrupted Worker must not treat the source as a new request.
    with pytest.raises(JobPauseRequested):
        _run(service, settings, job_id)
    assert not source.exists()
    [staged] = dispatched
    assert staged.read_text() == "keep until confirmed"
    with service.SessionLocal() as session:
        job = session.get(WorkJob, job_id)
        recycle = json.loads(job.checkpoint_json)["recycle"]
        assert recycle["status"] == "uncertain"
        token = recycle["intent"]["review_token"]
        assert session.scalar(select(BatchPlanItem).where(BatchPlanItem.plan_id == plan.id)).state == "executing"
        assert session.scalar(select(QuarantineEntry)) is None

    source.write_text("a replacement from another process")
    _, second_job_id = _queue_plan(service, [{"operation": "quarantine", "source": str(source)}])
    _run(service, settings, second_job_id)
    assert source.read_text() == "a replacement from another process"
    assert dispatched == [staged]
    source.unlink()

    def review():
        return client.post(f"/api/tasks/{job_id}/recycle-decision", json={
            "decision": "review_recycled", "review_token": token,
        })

    assert review().status_code == 409
    staged.unlink()  # A delayed recycle becomes visible after the transport timed out.
    assert review().status_code == 200
    _run(service, settings, job_id)
    assert dispatched == [staged]
    with service.SessionLocal() as session:
        entry = session.scalar(select(OperationJournal).where(OperationJournal.plan_id == plan.id))
        assert json.loads(entry.after_json)["reviewed"] is True
        assert session.scalar(select(QuarantineEntry)) is None


def test_worker_recovers_empty_directory_staged_before_dispatch(tmp_path, monkeypatch):
    _, service, settings, root, _ = _setup_app_and_service(tmp_path)
    parent = root / "surrounding"
    directory = parent / "empty"
    directory.mkdir(parents=True)
    requested = []

    def delete(path):
        requested.append(path)
        path.rmdir()
        return {}

    _fake_cli(monkeypatch, settings, root, delete)
    _, job_id = _queue_plan(service, [{"operation": "rmdir_empty", "source": str(directory)}])

    def crash_before_dispatch(*args, **kwargs):
        raise KeyboardInterrupt

    with monkeypatch.context() as patch:
        patch.setattr(ZSpaceRecycleClient, "recycle", crash_before_dispatch)
        with pytest.raises(KeyboardInterrupt):
            _run(service, settings, job_id)

    assert not directory.exists() and not requested
    [staged] = list(parent.iterdir())
    assert staged.name.startswith(".nfc-native-recycle-")
    _, separate_job_id = _queue_plan(service, [
        {"operation": "rename", "source": str(parent), "target": str(root / "renamed")},
    ])
    _run(service, settings, separate_job_id)
    assert staged.exists()
    assert not (root / "renamed").exists()

    _run(service, settings, job_id)
    assert len(requested) == 1
    assert not list(parent.iterdir())


def test_worker_general_failure_preserves_dispatched_request_as_paused(tmp_path, monkeypatch):
    _, service, settings, root, _ = _setup_app_and_service(tmp_path)
    source = root / "pending.txt"
    source.write_text("recoverable contents")

    def delete(path):
        raise ZSpaceConnectionError("unreachable", f"Timed out for {path.name}")

    _fake_cli(monkeypatch, settings, root, delete)
    plan, job_id = _queue_plan(service, [{"operation": "quarantine", "source": str(source)}])

    def cannot_persist_ordinary_pause(self, *args, **kwargs):
        raise RuntimeError("simulated transient database error before recording pause")

    monkeypatch.setattr(BatchRecycleRoute, "_pause", cannot_persist_ordinary_pause)
    worker_id = "test-native-recycle-worker"
    _acquire_lease(service, worker_id)
    assert process_work_job(
        settings, job_id, session_factory=service.SessionLocal, engine=service.engine, worker_id=worker_id,
    )

    with service.SessionLocal() as session:
        job = session.get(WorkJob, job_id)
        recycle = json.loads(job.checkpoint_json)["recycle"]
        assert job.status == "paused" and recycle["status"] == "uncertain"
        assert Path(recycle["intent"]["path"]).read_text() == "recoverable contents"
        assert session.scalar(select(OperationJournal).where(OperationJournal.plan_id == plan.id)) is None


def test_staging_only_recovery_requeues_without_claiming_a_remote_receipt(tmp_path, monkeypatch):
    client, service, settings, root, _ = _setup_app_and_service(tmp_path)
    source = root / "staged.txt"
    source.write_text("keep this inode")
    requested = []

    def delete(path):
        requested.append(path)
        path.unlink()
        return {}

    _fake_cli(monkeypatch, settings, root, delete)
    plan, job_id = _queue_plan(service, [{"operation": "quarantine", "source": str(source)}])
    worker_id = "test-native-recycle-worker"
    _acquire_lease(service, worker_id)

    def run_job():
        return process_work_job(
            settings, job_id, session_factory=service.SessionLocal, engine=service.engine, worker_id=worker_id,
        )

    def fail_before_dispatch(*args, **kwargs):
        raise RuntimeError("temporary I/O failure before dispatch")

    with monkeypatch.context() as patch:
        patch.setattr(ZSpaceRecycleClient, "recycle", fail_before_dispatch)
        assert run_job()

    detail = client.get(f"/api/tasks/{job_id}").json()["checkpoint"]["recycle"]
    assert detail["staging_recovery_available"] is True
    assert not detail.get("review_available")
    assert not requested
    decision = client.post(f"/api/tasks/{job_id}/recycle-decision", json={
        "decision": "recover_staging", "review_token": detail["review_token"],
    })
    assert decision.status_code == 200, decision.text
    with service.SessionLocal() as session:
        assert session.scalar(select(OperationJournal).where(OperationJournal.plan_id == plan.id)) is None

    assert run_job()
    assert len(requested) == 1
    assert not source.exists()


def test_native_recycle_preserves_empty_directory_without_delete_permission(tmp_path, monkeypatch):
    _, service, settings, root, _ = _setup_app_and_service(tmp_path)
    directory = root / "empty"
    directory.mkdir()

    def unexpected_delete(path):
        pytest.fail(f"Disabled cleanup dispatched {path}")

    _fake_cli(monkeypatch, settings, root, unexpected_delete)
    settings.allow_delete = False
    plan = service.create_plan(
        name="Disabled cleanup", kind="manual",
        items=[{"operation": "rmdir_empty", "source": str(directory)}],
    )
    service.freeze_plan(plan.id)
    service.validate_plan(plan.id)
    assert service.plan_recycle_preflight(plan.id)["status"] == "not_applicable"
    job_id = service.enqueue_plan_execution(plan.id)["work_job_id"]
    _run(service, settings, job_id)
    assert directory.is_dir()


def test_protected_configuration_descendant_cannot_use_native_or_fallback(tmp_path, monkeypatch):
    client, service, settings, root, _ = _setup_app_and_service(tmp_path)
    settings.config_dir = root / "application-config"
    settings.config_dir.mkdir()
    config_file = settings.config_dir / "protected.txt"
    config_file.write_text("configuration")
    _fake_cli(monkeypatch, settings, root, lambda path: pytest.fail(f"Dispatched {path}"))
    plan = service.create_plan(
        name="Protected path", kind="manual",
        items=[{"operation": "quarantine", "source": str(config_file)}],
    )
    service.freeze_plan(plan.id)
    service.validate_plan(plan.id)
    assert client.get(f"/api/plans/{plan.id}/recycle-preflight").status_code == 409
    response = client.post(f"/api/plans/{plan.id}/execute", json={"recycle_destination": "quarantine"})
    assert response.status_code == 409
    assert config_file.read_text() == "configuration"
