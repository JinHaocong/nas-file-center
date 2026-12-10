from __future__ import annotations

import errno
import json
from pathlib import Path
from uuid import uuid4

import pytest
from sqlalchemy import func, select

from app import fs_ops
from app.execution import executor
from app.models import BatchPlan, BatchPlanItem, IndexRoot, IndexedPath, User, WorkJob, utcnow
from app.service import FileCenterService
from app.tasks.recovery import acquire_worker_ownership, recover_interrupted_jobs
from app.worker import process_work_job
from tests.test_workflow_api import workflow_test_env  # noqa: F401 - shared local test fixture


def _workflow(env: dict, *, move_to: Path | None = None, step: dict | None = None) -> int:
    step = step or {"id": "rename", "type": "rename", "pattern": "movie", "replacement": "archived"}
    with env["service"].SessionLocal() as session:
        session.get(IndexRoot, env["root_id"]).last_indexed_at = utcnow()
        for indexed in session.scalars(select(IndexedPath).where(IndexedPath.root_key == str(env["media"]))):
            indexed.mtime_ns = Path(indexed.absolute_path).stat().st_mtime_ns
        if move_to is not None:
            move_to.mkdir()
            target = IndexRoot(root=str(move_to), last_indexed_at=utcnow())
            session.add(target)
            session.flush()
            step = {"id": "move", "type": "move", "destination_root_id": target.id}
        session.commit()
    response = env["admin_client"].post("/api/workflows", json={
        "name": "临时媒体归档",
        "definition": {
            "mode": "file",
            "steps": [
                {"id": "scan", "type": "scan", "root_ids": [env["root_id"]]},
                step,
            ],
        },
    })
    assert response.status_code == 201, response.text
    return response.json()["id"]


def _request(env: dict, digest: str = "a" * 64) -> dict:
    return {
        "revision": 1, "directory": str(env["media"]), "expected_compile_digest": digest,
        "request_id": str(uuid4()),
    }


def _confirm(env: dict, workflow_id: int, payload: dict, *, actor: str = "admin"):
    return env[f"{actor}_client"].post(f"/api/workflows/{workflow_id}/quick-run", json=payload)


def _ready_preview(env: dict, workflow_id: int) -> tuple[dict, str]:
    response = env["admin_client"].post(f"/api/workflows/{workflow_id}/preview", json={
        "revision": 1, "runtime_inputs": {"directory": str(env["media"])},
    })
    assert response.status_code == 200, response.text
    payload = _request(env, response.json()["compile_digest"])
    receipt = _confirm(env, workflow_id, payload)
    assert receipt.status_code == 202, receipt.text
    return payload, receipt.json()["job_id"]


def _process(service: FileCenterService, job_id: str, worker: str) -> bool:
    return process_work_job(service.settings, int(job_id), service.SessionLocal, service.engine, worker_id=worker)


def _take_lease(service: FileCenterService) -> str:
    worker = "test-quick-run-worker"
    assert acquire_worker_ownership(service.engine, service.SessionLocal, worker)
    return worker


@pytest.mark.parametrize("target_changed", [False, True])
def test_quick_run_folds_only_confirmed_wrappers_after_scoped_preview(workflow_test_env, target_changed):
    env = workflow_test_env
    service = env["service"]
    service.settings.allow_mutation = True
    service.settings.allow_delete = False
    root = env["media"]
    scope = root / "collection"
    selected = scope / "first" / "keep.txt"
    unselected = scope / "second" / "other.txt"
    outside = root / "elsewhere" / "outside.txt"
    for file in (selected, unselected, outside):
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(file.name)

    admin = env["admin_client"]
    created = admin.post("/api/workflows", json={
        "name": "单子目录壳折叠",
        "definition": {"mode": "utility", "steps": [{
            "id": "collapse", "type": "single_child_wrapper_collapse",
            "root_id": env["root_id"], "subpath": "",
        }]},
    })
    assert created.status_code == 201, created.text
    workflow_id = created.json()["id"]
    # The saved scope also supports a legacy preview, but the new entry only considers the selected directory.
    preview = admin.post(f"/api/workflows/{workflow_id}/preview", json={
        "revision": 1, "utility_directory": str(scope),
    })
    assert preview.status_code == 200, preview.text
    result = preview.json()
    candidates = {Path(row["wrapper_path"]).name: row for row in result["utility_summary"]["candidates"]}
    assert candidates.keys() == {"first", "second"}
    payload = {**_request(env, result["compile_digest"]), "directory": str(scope),
               "selected_candidate_ids": [candidates["first"]["candidate_id"]]}
    receipt = _confirm(env, workflow_id, payload)
    assert receipt.status_code == 202, receipt.text
    assert _confirm(env, workflow_id, payload).json() == receipt.json()
    other = _confirm(env, workflow_id, {**payload, "selected_candidate_ids": [candidates["second"]["candidate_id"]]})
    assert other.status_code == 409
    assert selected.is_file() and not (scope / selected.name).exists()

    job_id = receipt.json()["job_id"]
    worker = _take_lease(service)
    if target_changed:
        (scope / selected.name).write_text("foreign")
        assert not _process(service, job_id, worker)
        status = admin.get(f"/api/tasks/{job_id}").json()
        assert status["error_code"] == "PREVIEW_CHANGED"
        assert (scope / selected.name).read_text() == "foreign"
        assert selected.read_text() == selected.name
        with service.SessionLocal() as session:
            assert session.scalar(select(func.count(BatchPlan.id))) == 0
    else:
        assert _process(service, job_id, worker)
        child_id = admin.get(f"/api/tasks/{job_id}").json()["checkpoint"]["execution_job_id"]
        assert _process(service, child_id, worker)
        assert (scope / selected.name).read_text() == selected.name
        assert not selected.parent.exists()
        receipt = admin.get(f"/api/workflows/quick-runs/{job_id}/result")
        assert receipt.status_code == 200, receipt.text
        assert receipt.json()["outcome"] == "completed"
        assert receipt.json()["moved_count"] == 1
    assert unselected.read_text() == unselected.name
    assert outside.read_text() == outside.name


def test_utility_confirmation_requires_an_explicit_nonempty_selection(workflow_test_env):
    env = workflow_test_env
    env["service"].settings.allow_mutation = True
    legacy_file = _workflow(env)
    payload = {**_request(env), "selected_candidate_ids": ["b" * 64]}
    response = _confirm(env, legacy_file, payload)
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "WORKFLOW_RUN_MODE"
    empty = _confirm(env, legacy_file, {**payload, "selected_candidate_ids": []})
    assert empty.status_code == 422


def test_quick_run_index_confirmation_reuses_job_and_keeps_file_execution_separate(workflow_test_env):
    env = workflow_test_env
    service = env["service"]
    service.settings.allow_mutation = True
    workflow_id = _workflow(env)
    directory = Path(env["media"]) / "new-directory"
    directory.mkdir()
    source = directory / "movie-new.mkv"
    source.write_bytes(b"original")
    original_mtime = source.stat().st_mtime_ns
    root = str(env["media"])
    endpoint = f"/api/workflows/{workflow_id}"
    admin = env["admin_client"]
    request = {"revision": 1, "runtime_inputs": {"directory": str(directory)}}
    missing = admin.post(endpoint + "/preview", json=request)
    assert missing.json()["error"]["code"] == "WORKFLOW_DIRECTORY_NOT_INDEXED"
    assert missing.json()["error"]["details"]["index_directory"] == root

    approved = {"revision": 1, "directory": str(directory), "index_directory": root}
    denied = admin.post(endpoint + "/quick-run/index", json={**approved, "index_directory": str(directory)})
    assert denied.status_code == 409
    queued = admin.post(endpoint + "/quick-run/index", json=approved)
    assert queued.status_code == 202, queued.text
    job_id = queued.json()["job_id"]
    assert isinstance(job_id, str)
    assert queued.json()["index_directory"] == root
    assert admin.post(endpoint + "/quick-run/index", json=approved).json() == queued.json()
    task = admin.get(f"/api/tasks/{job_id}").json()
    assert task["id"] == job_id and task["job_type"] == "index-root"

    assert _process(service, job_id, _take_lease(service))
    preview = admin.post(endpoint + "/preview", json=request)
    assert preview.status_code == 200, preview.text
    assert preview.json()["planned_operations_count"] == 1
    assert source.read_bytes() == b"original" and source.stat().st_mtime_ns == original_mtime
    assert not source.with_name("archived-new.mkv").exists()
    with service.SessionLocal() as session:
        assert session.scalar(select(func.count(BatchPlan.id))) == 0
        assert session.scalar(select(func.count(WorkJob.id))) == 1


def test_quick_run_index_confirms_only_safe_literals_without_overwriting_child_index(workflow_test_env):
    env = workflow_test_env
    env["service"].settings.allow_mutation = True
    workflow_id = _workflow(env)
    endpoint = f"/api/workflows/{workflow_id}/quick-run/index"
    admin = env["admin_client"]
    sandbox = Path(env["media"]).parent
    outside = sandbox / "fresh"
    outside.mkdir()
    folder = outside / "child"
    folder.mkdir()
    symlink = sandbox / "alias"
    symlink.symlink_to(outside, target_is_directory=True)
    protected = outside / ".git"
    protected.mkdir()
    for target in (symlink, protected):
        response = admin.post(endpoint, json={"revision": 1, "directory": str(target), "index_directory": str(target)})
        assert response.status_code == 422
    response = admin.post(endpoint, json={"revision": 1, "directory": str(folder), "index_directory": str(folder)})
    assert response.status_code == 202, response.text
    overlaps = admin.post(endpoint, json={"revision": 1, "directory": str(outside), "index_directory": str(outside)})
    assert overlaps.status_code == 409 and overlaps.json()["error"]["code"] == "WORKFLOW_INDEX_ROOT_OVERLAP"


def test_quick_run_index_adopts_an_existing_task_without_losing_its_exact_id(workflow_test_env):
    env = workflow_test_env
    service = env["service"]
    service.settings.allow_mutation = True
    workflow_id = _workflow(env)
    directory = str(env["media"])
    job_id = 9_007_199_254_740_993
    with service.SessionLocal.begin() as session:
        session.add(WorkJob(id=job_id, kind="index-root", status="running",
                            state_json=json.dumps({"root": directory, "schedule_run_id": "55"})))

    admin = env["admin_client"]
    path = f"/api/workflows/{workflow_id}/quick-run/index"
    response = admin.post(path, json={"revision": 1, "directory": directory, "index_directory": directory})
    assert response.status_code == 202 and response.json()["job_id"] == str(job_id)
    task = admin.get(f"/api/tasks/{job_id}").json()
    assert task["id"] == str(job_id) and task["payload"]["schedule_run_id"] == "55"
    with service.SessionLocal() as session:
        assert session.scalar(select(func.count(WorkJob.id))) == 1


def test_quick_run_index_rejects_replaced_root_before_scanning(workflow_test_env):
    env = workflow_test_env
    service = env["service"]
    service.settings.allow_mutation = True
    workflow_id = _workflow(env)
    directory = Path(env["media"]).parent / "new-index"
    directory.mkdir()
    admin = env["admin_client"]
    endpoint = f"/api/workflows/{workflow_id}/quick-run/index"
    response = admin.post(endpoint, json={"revision": 1, "directory": str(directory), "index_directory": str(directory)})
    assert response.status_code == 202, response.text
    job_id = response.json()["job_id"]
    directory.rename(directory.with_name("original-index"))
    directory.mkdir()
    (directory / "movie-replacement.mkv").write_text("replacement")
    assert not _process(service, job_id, _take_lease(service))
    task = admin.get(f"/api/tasks/{job_id}").json()
    assert task["status"] == "failed" and "索引目录已变化" in task["error"]
    with service.SessionLocal() as session:
        assert not session.scalar(select(IndexedPath).where(IndexedPath.root_key == str(directory)))


@pytest.mark.parametrize("mtime_ns", [None, 1_600_000_000_000_000_000])
def test_quick_run_touch_uses_the_requested_time_instead_of_the_frozen_source(workflow_test_env, mtime_ns):
    env = workflow_test_env
    service = env["service"]
    service.settings.allow_mutation = True
    workflow_id = _workflow(env, step={"id": "touch", "type": "touch", "touch_now": mtime_ns is None,
                                      "mtime_ns": mtime_ns})
    source = Path(env["media"]) / "movie1.mkv"
    previous = source.stat().st_mtime_ns
    _, job_id = _ready_preview(env, workflow_id)
    worker = _take_lease(service)
    assert _process(service, job_id, worker)
    child_id = env["admin_client"].get(f"/api/tasks/{job_id}").json()["checkpoint"]["execution_job_id"]
    assert _process(service, child_id, worker)
    if mtime_ns is None:
        assert source.stat().st_mtime_ns > previous
    else:
        assert source.stat().st_mtime_ns == mtime_ns


def test_quick_run_confirmation_only_enqueues_and_is_idempotent_per_actor(workflow_test_env):
    env = workflow_test_env
    env["service"].settings.allow_mutation = True
    workflow_id = _workflow(env)
    payload = _request(env)
    first = _confirm(env, workflow_id, payload)
    duplicate = _confirm(env, workflow_id, payload)
    altered = _confirm(env, workflow_id, {**payload, "expected_compile_digest": "b" * 64})
    member = _confirm(env, workflow_id, payload, actor="member")

    assert first.status_code == duplicate.status_code == member.status_code == 202
    assert altered.status_code == 409
    assert first.json() == duplicate.json()
    assert isinstance(first.json()["job_id"], str)
    assert first.json()["job_id"] != member.json()["job_id"]
    with env["service"].SessionLocal() as session:
        jobs = list(session.scalars(select(WorkJob)))
        assert len(jobs) == 2
        assert {job.kind for job in jobs} == {"workflow-quick-run"}
        assert {job.status for job in jobs} == {"queued"}
        assert all(json.loads(job.checkpoint_json)["phase"] == "generate_plan" for job in jobs)
        assert session.scalar(select(func.count(BatchPlan.id))) == 0


def test_quick_run_rejects_read_only_deployment(workflow_test_env):
    env = workflow_test_env
    env["service"].settings.allow_mutation = False
    workflow_id = _workflow(env)
    result = _confirm(env, workflow_id, _request(env))
    assert result.status_code == 403
    with env["service"].SessionLocal() as session:
        assert session.scalar(select(func.count(WorkJob.id))) == 0


@pytest.mark.parametrize("interruption", ["after_draft", "after_enqueue"])
def test_quick_run_resumes_without_duplicate_plans_or_execution(workflow_test_env, monkeypatch, interruption):
    env = workflow_test_env
    service = env["service"]
    service.settings.allow_mutation = True
    workflow_id = _workflow(env)
    payload, queued_id = _ready_preview(env, workflow_id)
    worker = _take_lease(service)

    with monkeypatch.context() as patch:
        if interruption == "after_draft":
            def interrupted_freeze(*args, **kwargs):
                raise SystemExit("simulated Worker crash after committing draft")

            patch.setattr(FileCenterService, "freeze_plan", interrupted_freeze)
        else:
            enqueue = FileCenterService.enqueue_plan_execution

            def interrupted_enqueue(*args, **kwargs):
                enqueue(*args, **kwargs)
                raise SystemExit("simulated Worker crash after committing execution")

            patch.setattr(FileCenterService, "enqueue_plan_execution", interrupted_enqueue)
        with pytest.raises(SystemExit):
            _process(service, queued_id, worker)

    recovery = recover_interrupted_jobs(service.engine, service.SessionLocal, worker_id=worker)
    assert recovery["recovered_requeued"] == 1
    assert _process(service, queued_id, worker)
    detail = env["admin_client"].get(f"/api/tasks/{queued_id}").json()
    assert detail["status"] == "completed"
    assert detail["checkpoint"]["phase"] == "queued"
    child_id = detail["checkpoint"]["execution_job_id"]
    assert isinstance(child_id, str)
    assert env["admin_client"].get(f"/api/tasks/{child_id}").json()["id"] == child_id
    assert env["admin_client"].get(f"/api/workflows/{workflow_id}/latest-run").json()["id"] == child_id
    assert _confirm(env, workflow_id, payload).json() == {"job_id": queued_id}
    with service.SessionLocal() as session:
        assert session.scalar(select(func.count(BatchPlan.id))) == 1
        assert session.scalar(select(func.count(WorkJob.id)).where(WorkJob.kind == "batch-plan-execute")) == 1
    assert _process(service, child_id, worker)
    assert (Path(env["media"]) / "archived1.mkv").read_text() == "movie data 1"
    assert env["admin_client"].delete(f"/api/tasks/{queued_id}").status_code == 200
    assert _confirm(env, workflow_id, payload).status_code == 409


def test_quick_run_with_stale_digest_does_not_create_or_execute_plan(workflow_test_env):
    env = workflow_test_env
    service = env["service"]
    service.settings.allow_mutation = True
    workflow_id = _workflow(env)
    receipt = _confirm(env, workflow_id, _request(env))
    assert receipt.status_code == 202, receipt.text
    job_id = receipt.json()["job_id"]
    assert not _process(service, job_id, _take_lease(service))
    detail = env["admin_client"].get(f"/api/tasks/{job_id}").json()
    assert detail["status"] == "failed"
    assert detail["checkpoint"]["phase"] == "generate_plan"
    assert detail["error_code"] == "PREVIEW_CHANGED"
    with service.SessionLocal() as session:
        assert session.scalar(select(func.count(BatchPlan.id))) == 0
        assert session.scalar(select(func.count(WorkJob.id))) == 1


def test_quick_run_rechecks_the_actor_before_preparing(workflow_test_env):
    env = workflow_test_env
    service = env["service"]
    service.settings.allow_mutation = True
    workflow_id = _workflow(env)
    receipt = _confirm(env, workflow_id, _request(env), actor="member")
    assert receipt.status_code == 202, receipt.text
    with service.SessionLocal() as session:
        member = session.scalar(select(User).where(User.username == "member1"))
        member.is_active = False
        session.commit()

    job_id = receipt.json()["job_id"]
    assert not _process(service, job_id, _take_lease(service))
    task = env["admin_client"].get(f"/api/tasks/{job_id}").json()
    assert task["error_code"] == "WORKFLOW_RUN_FORBIDDEN"
    with service.SessionLocal() as session:
        assert session.scalar(select(func.count(BatchPlan.id))) == 0


def test_quick_run_exposes_validation_failure_without_enqueuing(workflow_test_env, monkeypatch):
    env = workflow_test_env
    service = env["service"]
    service.settings.allow_mutation = True
    workflow_id = _workflow(env)
    _payload, job_id = _ready_preview(env, workflow_id)
    source = env["media"] / "movie1.mkv"
    verify = FileCenterService.validate_plan

    def change_source_before_validation(instance, *args, **kwargs):
        source.write_text("external edit after freezing")
        return verify(instance, *args, **kwargs)

    monkeypatch.setattr(FileCenterService, "validate_plan", change_source_before_validation)
    assert not _process(service, job_id, _take_lease(service))
    detail = env["admin_client"].get(f"/api/tasks/{job_id}").json()
    assert detail["status"] == "failed"
    assert detail["error_code"] == "WORKFLOW_RUN_VALIDATION_FAILED"
    assert "movie1.mkv" in detail["error"]
    assert detail["checkpoint"]["phase"] == "validate"
    assert "execution_job_id" not in detail["checkpoint"]
    assert env["admin_client"].get(f"/api/workflows/quick-runs/{job_id}/result").json() is None
    assert source.read_text() == "external edit after freezing"
    assert not (env["media"] / "archived1.mkv").exists()


@pytest.mark.parametrize("occupied", [False, True])
def test_quick_run_receipt_uses_terminal_items_and_actual_destination(workflow_test_env, monkeypatch, occupied):
    env = workflow_test_env
    service = env["service"]
    service.settings.allow_mutation = True
    destination = env["media"].parent / "已归档"
    workflow_id = _workflow(env, move_to=destination)
    _payload, job_id = _ready_preview(env, workflow_id)
    worker = _take_lease(service)
    client = env["admin_client"]
    result_url = f"/api/workflows/quick-runs/{job_id}/result"

    waiting = client.get(result_url)
    assert waiting.status_code == 200, waiting.text
    assert waiting.json() is None
    assert env["member_client"].get(result_url).status_code == 404
    assert env["unauth_client"].get(result_url).status_code == 401

    assert _process(service, job_id, worker)
    checkpoint = client.get(f"/api/tasks/{job_id}").json()["checkpoint"]
    child_id = checkpoint["execution_job_id"]
    assert client.get(result_url).json() is None

    # Exercise a filesystem error at the execution boundary, after validation passed.
    execute = executor.execute_item
    rename = fs_ops.rename_noreplace

    def execute_with_occupied_target(item, *args, **kwargs):
        if occupied and item.source.name == "movie2.mkv":
            item.target.mkdir()
        return execute(item, *args, **kwargs)

    def rename_without_permission(source, target):
        if not occupied and source.name == "movie2.mkv":
            raise PermissionError(errno.EACCES, "test permission denied", str(source))
        return rename(source, target)

    monkeypatch.setattr("app.tasks.handlers_base.execute_item", execute_with_occupied_target)
    monkeypatch.setattr(fs_ops, "rename_noreplace", rename_without_permission)
    _process(service, child_id, worker)
    response = client.get(result_url)
    assert response.status_code == 200, response.text
    result = response.json()
    assert result["execution_job_id"] == child_id
    assert result["plan_id"] == checkpoint["plan_id"]
    assert result["outcome"] == "partial"
    assert result["moved_count"] == 1
    assert result["renamed_count"] == 0
    assert result["skipped_count"] == (1 if occupied else 0)
    assert result["failed_count"] == (0 if occupied else 1)
    assert result["unprocessed_count"] == 0
    assert result["result_directory"] == str(destination.resolve())
    assert [row["source"] for row in result["failed_items"]] == ([] if occupied else [str(env["media"] / "movie2.mkv")])
    assert client.get(result_url, params={"page": 2}).json()["failed_items"] == []
    assert (destination / "movie1.mkv").read_text() == "movie data 1"
    assert (env["media"] / "movie2.mkv").read_text() == "movie data 2"
    if not occupied:
        retry = client.post(f"/api/tasks/{child_id}/retry")
        assert retry.status_code == 200, retry.text
        with service.SessionLocal() as session:
            item = session.get(BatchPlanItem, result["failed_items"][0]["id"])
            item.reason = "Reason after the first execution"
            item.source_path = str(destination / "movie2.mkv")
            session.commit()
        assert client.get(result_url).json()["failed_items"] == result["failed_items"]

    destination.rename(destination.with_name("新归档"))
    assert client.get(result_url).json()["result_directory"] is None
