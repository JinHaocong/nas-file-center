import json
from pathlib import Path
from uuid import uuid4

import pytest
from sqlalchemy import select

from app.batch.zspace_recycle import ZSpaceConnectionError, ZSpaceRecycleClient
from app.execution import native_recycle
from app.media_dedupe import EXECUTE_KIND as MEDIA_EXECUTE
from app.models import BatchPlanItem, OperationJournal, QuarantineEntry, WorkJob
from app.tasks.batch_recycle import BatchRecycleRoute, pending_recycle_paths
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


def _legacy_staged_job(service, settings, plan_id, job_id, source):
    """Seed an interrupted 2.0.29 checkpoint without calling the current dispatcher."""
    native = native_recycle.native_client(settings)
    parent, info = source.parent.stat(), source.stat()
    staged = source.with_name(f".nfc-native-recycle-{uuid4().hex}-{source.name}")
    source.rename(staged)
    with service.SessionLocal() as session:
        item = session.scalar(select(BatchPlanItem).where(BatchPlanItem.plan_id == plan_id))
        item.state = "executing"
        item.metadata_json = json.dumps({**json.loads(item.metadata_json), "execution": {"recycle_route": "native"}})
        job = session.get(WorkJob, job_id)
        job.status = "paused"
        job.checkpoint_json = json.dumps({
            "schema_version": 1, "plan_id": plan_id, "resume_mode": "reconcile_executing_items",
            "recycle": {
                "status": "uncertain", "binding": native.binding_id(), "remaining_count": 1,
                "recycled_count": 0, "pending_file": source.name,
                "intent": {
                    "item_id": str(item.id), "phase": "staging", "review_token": uuid4().hex,
                    "original_path": str(source), "path": str(staged), "remote_path": native.remote_path(staged),
                    "parent_device": parent.st_dev, "parent_inode": parent.st_ino,
                    "source_device": info.st_dev, "source_inode": info.st_ino, "is_directory": staged.is_dir(),
                },
            },
        })
        session.commit()
    return staged


def test_worker_records_file_and_empty_directory_in_native_recycle_only(tmp_path, monkeypatch):
    _, service, settings, root, _ = _setup_app_and_service(tmp_path)
    file = root / "旅行 01-文件.txt"
    file.write_text("content")
    directory = root / "空目录"
    directory.mkdir()
    folder = root / "合集（保留名称）"
    folder.mkdir()
    (folder / "nested.txt").write_text("nested file")
    dispatched = []

    def delete(path):
        with service.SessionLocal() as session:
            intent = json.loads(session.get(WorkJob, job_id).checkpoint_json)["recycle"]["intent"]
            assert intent["phase"] == "dispatched"
            assert intent["path"] == intent["original_path"] == str(path)
            assert intent["remote_path"] == "/pool/my/storage/" + path.name
        dispatched.append(path)
        if path == folder:
            path.rename(tmp_path / "simulated-recycle")
        elif path.is_dir():
            path.rmdir()
        else:
            path.unlink()
        return {}

    _fake_cli(monkeypatch, settings, root, delete)
    plan, job_id = _queue_plan(service, [
        {"operation": "quarantine", "source": str(file)},
        {"operation": "rmdir_empty", "source": str(directory)},
        {"operation": "quarantine", "source": str(folder)},
    ])
    worker_id = "test-native-recycle-worker"
    _acquire_lease(service, worker_id)
    assert process_work_job(
        settings, job_id, session_factory=service.SessionLocal, engine=service.engine, worker_id=worker_id,
    )

    assert dispatched == [file, directory, folder]
    assert not any(path.exists() for path in dispatched)
    assert (tmp_path / "simulated-recycle/nested.txt").read_text() == "nested file"
    with service.SessionLocal() as session:
        assert session.scalar(select(QuarantineEntry)) is None
        job = session.get(WorkJob, job_id)
        assert job.status == "completed"
        receipt = json.loads(job.checkpoint_json)["recycle"]
        assert receipt["recycled_count"] == 3
        assert receipt["renamed_directory_count"] == receipt["staged_recycle_count"] == 0
        assert "intent" not in receipt
        entries = list(session.scalars(select(OperationJournal).where(
            OperationJournal.plan_id == plan.id).order_by(OperationJournal.sequence)))
        for entry, path in zip(entries, dispatched, strict=True):
            receipt = json.loads(entry.after_json)
            assert receipt["recycle_destination"] == "native"
            assert receipt["remote_path"] == "/pool/my/storage/" + path.name
            assert json.loads(entry.before_json)["path"] == receipt["dispatched_path"] == str(path)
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
        if path == remaining:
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
    assert dispatched == [first, remaining]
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
    assert dispatched == [source]
    assert source.read_text() == "keep until confirmed"
    with service.SessionLocal() as session:
        job = session.get(WorkJob, job_id)
        recycle = json.loads(job.checkpoint_json)["recycle"]
        assert recycle["status"] == "uncertain"
        assert recycle["intent"]["path"] == recycle["intent"]["original_path"] == str(source)
        assert pending_recycle_paths(session) == {source}
        token = recycle["intent"]["review_token"]
        assert session.scalar(select(BatchPlanItem).where(BatchPlanItem.plan_id == plan.id)).state == "executing"
        assert session.scalar(select(QuarantineEntry)) is None

    detail = client.get(f"/api/tasks/{job_id}").json()["checkpoint"]["recycle"]
    assert detail["review_remote_path"] == "/pool/my/storage/pending.txt"
    assert detail["review_available"] and not detail.get("staging_recovery_available")

    def review():
        return client.post(f"/api/tasks/{job_id}/recycle-decision", json={
            "decision": "review_recycled", "review_token": token,
        })

    assert review().status_code == 409
    source.unlink()  # A delayed recycle becomes visible after the transport timed out.
    source.write_text("a replacement from another process")
    _, second_job_id = _queue_plan(service, [{"operation": "quarantine", "source": str(source)}])
    _run(service, settings, second_job_id)
    assert source.read_text() == "a replacement from another process"
    assert dispatched == [source]
    assert review().status_code == 409
    source.rename(tmp_path / "replacement")
    assert review().status_code == 200
    _run(service, settings, job_id)
    assert dispatched == [source]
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
    plan, job_id = _queue_plan(service, [{"operation": "rmdir_empty", "source": str(directory)}])
    staged = _legacy_staged_job(service, settings, plan.id, job_id, directory)
    assert not directory.exists() and not requested
    assert staged.name.startswith(".nfc-native-recycle-")
    _, separate_job_id = _queue_plan(service, [
        {"operation": "rename", "source": str(parent), "target": str(root / "renamed")},
    ])
    _run(service, settings, separate_job_id)
    assert staged.exists()
    assert not (root / "renamed").exists()

    _run(service, settings, job_id)
    assert requested == [directory]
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
        assert recycle["intent"]["phase"] == "dispatched"
        assert recycle["intent"]["path"] == str(source)
        assert Path(recycle["intent"]["path"]).read_text() == "recoverable contents"
        assert session.scalar(select(OperationJournal).where(OperationJournal.plan_id == plan.id)) is None


def test_ambiguous_authorization_failure_after_removal_never_switches_destination(tmp_path, monkeypatch):
    client, service, settings, root, _ = _setup_app_and_service(tmp_path)
    source = root / "ambiguous.mp4"
    source.write_bytes(b"payload")
    requested = []

    def remove_and_fail(path):
        requested.append(path)
        path.rename(tmp_path / "simulated-recycle")
        raise ZSpaceConnectionError("authorization_failed", "授权无法核实")

    _fake_cli(monkeypatch, settings, root, remove_and_fail)
    _, job_id = _queue_plan(service, [{"operation": "quarantine", "source": str(source)}])
    with pytest.raises(JobPauseRequested):
        _run(service, settings, job_id)
    detail = client.get(f"/api/tasks/{job_id}").json()["checkpoint"]["recycle"]
    assert detail["status"] == "uncertain" and detail["review_available"]
    assert requested == [source] and not source.exists()
    for decision in ("quarantine", "stop", "recover_staging"):
        response = client.post(f"/api/tasks/{job_id}/recycle-decision", json={
            "decision": decision, "review_token": detail["review_token"],
        })
        assert response.status_code == 409
    with service.SessionLocal() as session:
        assert pending_recycle_paths(session) == {source}
        assert session.scalar(select(OperationJournal)) is None
        assert session.scalar(select(QuarantineEntry)) is None


def test_direct_interruption_before_dispatch_keeps_name_and_never_prompts_staging(tmp_path, monkeypatch):
    _, service, settings, root, _ = _setup_app_and_service(tmp_path)
    source = root / "原名-01.jpg"
    source.write_bytes(b"original")
    requests = []

    def delete(path):
        requests.append(path)
        path.unlink()
        return {}

    _fake_cli(monkeypatch, settings, root, delete)
    _, job_id = _queue_plan(service, [{"operation": "quarantine", "source": str(source)}])

    def crash_before_dispatch(client, path, **kwargs):
        assert path == source
        raise KeyboardInterrupt

    with monkeypatch.context() as patch:
        patch.setattr(ZSpaceRecycleClient, "recycle", crash_before_dispatch)
        with pytest.raises(KeyboardInterrupt):
            _run(service, settings, job_id)
    assert source.read_bytes() == b"original" and not requests
    with service.SessionLocal() as session:
        assert not pending_recycle_paths(session)
        assert session.scalar(select(OperationJournal)) is None
    _run(service, settings, job_id)
    assert requests == [source]


def test_pending_media_pair_protects_both_sources_and_legacy_names(tmp_path, monkeypatch):
    _, service, settings, root, _ = _setup_app_and_service(tmp_path)
    still, motion = root / "still.jpg", root / "motion.mov"
    legacy_folder, legacy_stage = root / ".nfc-live-1", root / ".nfc-native-recycle-1"
    still.write_bytes(b"still")
    motion.write_bytes(b"motion")
    pending = {
        "files": [{"path": str(still)}, {"path": str(motion)}],
        "paths": [str(still), str(motion)], "remote_paths": ["/pool/remote/old-name"],
        "original_path": str(legacy_folder), "path": str(legacy_stage),
    }
    with service.SessionLocal() as session:
        job = WorkJob(kind=MEDIA_EXECUTE, status="failed", checkpoint_json=json.dumps({"intent": pending}))
        session.add(job)
        session.commit()
        assert pending_recycle_paths(session) == {still, motion, legacy_folder, legacy_stage}
        assert not pending_recycle_paths(session, exclude_job_id=job.id)
    _fake_cli(monkeypatch, settings, root, lambda path: pytest.fail(f"unexpected dispatch {path}"))
    _, job_id = _queue_plan(service, [
        {"operation": "quarantine", "source": str(still)},
        {"operation": "quarantine", "source": str(motion)},
    ])
    _run(service, settings, job_id)
    assert still.read_bytes() == b"still" and motion.read_bytes() == b"motion"
    with service.SessionLocal() as session:
        assert session.scalar(select(OperationJournal)) is None
        assert session.scalar(select(QuarantineEntry)) is None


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

    staged = _legacy_staged_job(service, settings, plan.id, job_id, source)

    detail = client.get(f"/api/tasks/{job_id}").json()["checkpoint"]["recycle"]
    assert detail["staging_recovery_available"] is True
    assert not detail.get("review_available")
    assert not requested
    decision = client.post(f"/api/tasks/{job_id}/recycle-decision", json={
        "decision": "recover_staging", "review_token": detail["review_token"],
    })
    assert decision.status_code == 200, decision.text
    assert staged.exists() and not source.exists()
    with service.SessionLocal() as session:
        assert session.scalar(select(OperationJournal).where(OperationJournal.plan_id == plan.id)) is None

    assert run_job()
    assert requested == [source]
    assert not source.exists()


@pytest.mark.parametrize("changed", ["mapping", "mutation", "scope"])
def test_legacy_recovery_requires_unchanged_mapping_and_authorized_source(tmp_path, monkeypatch, changed):
    _, service, settings, root, _ = _setup_app_and_service(tmp_path)
    source = root / "original.jpg"
    source.write_bytes(b"media")
    _fake_cli(monkeypatch, settings, root, lambda path: pytest.fail(f"unexpected dispatch {path}"))
    plan, job_id = _queue_plan(service, [{"operation": "quarantine", "source": str(source)}])
    staged = _legacy_staged_job(service, settings, plan.id, job_id, source)
    if changed == "mapping":
        settings.media_organizer_zspace_remote_root = "/other/user/storage"
    elif changed == "mutation":
        settings.allow_mutation = False
    else:
        settings.allowed_roots_raw = str(root / "different")
    with pytest.raises(JobPauseRequested):
        _run(service, settings, job_id)
    assert staged.read_bytes() == b"media" and not source.exists()
    with service.SessionLocal() as session:
        assert pending_recycle_paths(session) == {source, staged}
        assert session.scalar(select(OperationJournal)) is None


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
