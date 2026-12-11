from __future__ import annotations

from uuid import uuid4

import pytest
from sqlalchemy import select

from app.models import BatchPlan, IndexRoot, WorkJob, utcnow
from tests.test_workflow_api import workflow_test_env  # noqa: F401
from tests.test_workflow_quick_run import _process, _take_lease


@pytest.fixture
def recovery(workflow_test_env):
    env = workflow_test_env
    service = env["service"]
    service.settings.allow_mutation = True
    scope = env["media"] / "checked"
    child = scope / "wrapper" / "sample.txt"
    child.parent.mkdir(parents=True)
    child.write_text("sample")
    response = env["admin_client"].post("/api/workflows", json={
        "name": "目录工具索引补建",
        "definition": {"mode": "utility", "steps": [{
            "id": "collapse", "type": "single_child_wrapper_collapse", "root_id": env["root_id"], "subpath": "",
        }]},
    })
    assert response.status_code == 201, response.text
    workflow_id = response.json()["id"]
    assert env["admin_client"].delete(f"/api/indexes/{env['root_id']}").status_code == 200
    return env, scope, child, f"/api/workflows/{workflow_id}"


def prepare(client, endpoint, scope):
    return client.post(endpoint + "/quick-run/index", json={
        "revision": 1, "directory": str(scope), "index_directory": str(scope), "utility_recovery": True,
    })


def test_missing_root_recovery_resumes_preview_and_requires_separate_execution(recovery):
    env, scope, child, endpoint = recovery
    admin = env["admin_client"]
    service = env["service"]
    worker = _take_lease(service)
    preview_params = {"revision": 1, "utility_directory": str(scope)}
    missing = admin.post(endpoint + "/preview", json=preview_params)
    assert missing.status_code == 422
    assert missing.json()["error"]["code"] == "WORKFLOW_UTILITY_INDEX_REQUIRED"
    assert missing.json()["error"]["details"]["index_directory"] == str(scope)

    first = prepare(admin, endpoint, scope)
    assert first.status_code == 202, first.text
    assert prepare(admin, endpoint, scope).json() == first.json()
    job_id = first.json()["job_id"]
    recovered = {**preview_params, "utility_index_job_id": job_id}
    assert admin.post(endpoint + "/preview", json=recovered).status_code == 409
    assert _process(service, job_id, worker)
    res = admin.post(endpoint + "/preview", json=recovered)
    assert res.status_code == 200, res.text
    preview = res.json()
    assert preview["utility_summary"]["scope_path"] == str(scope)
    assert child.is_file()
    assert not (scope / child.name).exists()
    with service.SessionLocal() as db:
        assert list(db.scalars(select(BatchPlan))) == []
        assert list(db.scalars(select(WorkJob.kind))) == ["index-root"]
        assert db.scalar(select(IndexRoot.id)) != env["root_id"]

    ordinary = admin.post(endpoint + "/preview", json=preview_params)
    assert ordinary.status_code == 422
    assert ordinary.json()["error"]["code"] == "WORKFLOW_UTILITY_INDEX_REQUIRED"
    assert env["member_client"].post(endpoint + "/preview", json=recovered).status_code in {403, 409}
    other = scope / "other"
    other.mkdir()
    wrong = admin.post(endpoint + "/preview", json={**recovered, "utility_directory": str(other)})
    assert wrong.status_code in {403, 409}
    other.rmdir()

    confirm = admin.post(endpoint + "/quick-run", json={
        "revision": 1, "directory": str(scope), "utility_index_job_id": job_id,
        "expected_compile_digest": preview["compile_digest"], "request_id": str(uuid4()),
        "selected_candidate_ids": preview["utility_summary"]["selected_candidate_ids"],
    })
    assert confirm.status_code == 202, confirm.text
    run_id = confirm.json()["job_id"]
    assert _process(service, run_id, worker)
    child_job = admin.get(f"/api/tasks/{run_id}").json()["checkpoint"]["execution_job_id"]
    assert _process(service, child_job, worker)
    result = admin.get(f"/api/workflows/quick-runs/{run_id}/result").json()
    assert result["outcome"] == "completed" and result["moved_count"] == 1
    assert not child.parent.exists()
    assert (scope / child.name).read_text() == "sample"


def test_recovery_rejects_conflicting_scope_and_preserves_an_existing_covering_index(recovery):
    env, scope, child, endpoint = recovery
    admin = env["admin_client"]
    service = env["service"]
    with service.SessionLocal.begin() as db:
        db.add(IndexRoot(root=str(scope.parent), last_indexed_at=utcnow()))
    bad = admin.post(endpoint + "/quick-run/index", json={
        "revision": 1, "directory": str(scope), "index_directory": str(scope.parent), "utility_recovery": True,
    })
    assert bad.status_code == 409
    receipt = prepare(admin, endpoint, scope)
    assert receipt.status_code == 202, receipt.text
    job_id = receipt.json()["job_id"]
    assert admin.get(f"/api/tasks/{job_id}").json()["status"] == "completed"
    preview = admin.post(endpoint + "/preview", json={
        "revision": 1, "utility_directory": str(scope), "utility_index_job_id": job_id,
    })
    assert preview.status_code == 200, preview.text
    assert preview.json()["utility_summary"]["scope_path"] == str(scope)
    with service.SessionLocal() as db:
        assert list(db.scalars(select(IndexRoot.root))) == [str(scope.parent)]
    assert child.is_file()


def test_recovery_cannot_confirm_after_the_selected_directory_was_replaced(recovery):
    env, scope, child, endpoint = recovery
    admin = env["admin_client"]
    service = env["service"]
    receipt = prepare(admin, endpoint, scope)
    assert receipt.status_code == 202, receipt.text
    job_id = receipt.json()["job_id"]
    assert _process(service, job_id, _take_lease(service))
    reviewed = admin.post(endpoint + "/preview", json={
        "revision": 1, "utility_directory": str(scope), "utility_index_job_id": job_id,
    })
    assert reviewed.status_code == 200, reviewed.text
    renamed = scope.rename(scope.with_name("original"))
    scope.mkdir()
    replacement = scope / "replacement.txt"
    replacement.write_text("unrelated")

    response = admin.post(endpoint + "/quick-run", json={
        "revision": 1, "directory": str(scope), "utility_index_job_id": job_id,
        "expected_compile_digest": reviewed.json()["compile_digest"], "request_id": str(uuid4()),
        "selected_candidate_ids": reviewed.json()["utility_summary"]["selected_candidate_ids"],
    })
    assert response.status_code == 409
    assert response.json()["error"]["code"] == "WORKFLOW_UTILITY_INDEX_INVALID"
    assert replacement.read_text() == "unrelated"
    assert (renamed / child.relative_to(scope)).read_text() == "sample"
    with service.SessionLocal() as db:
        assert list(db.scalars(select(WorkJob.kind))) == ["index-root"]
