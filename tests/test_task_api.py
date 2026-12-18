from __future__ import annotations

import json
from pathlib import Path
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select

from app.auth.sessions import create_session
from app.config import Settings
from app.db import create_engine_and_session, init_db
from app.main import create_app
from app.models import AuditEvent, ScanJob, TaskEvent, User, WorkJob, utcnow
from app.tasks.recovery import acquire_worker_ownership
from app.tasks.state_machine import JobState


from app.tasks.handlers import TaskHandler, register_handler


@register_handler
class ResumableTestHandler(TaskHandler):
    job_type = "resumable-test"
    supports_pause = True
    supports_resume = True
    supports_cancel = True
    supports_retry = True


@pytest.fixture
def test_setup(tmp_path: Path):
    settings = Settings(config_dir=tmp_path)
    engine, SessionLocal = create_engine_and_session(settings.database_path)
    init_db(
        engine,
        db_path=settings.database_path,
        backups_dir=settings.backups_dir,
        initial_admin_username="admin",
        initial_admin_password="Password123!",
    )
    app = create_app(settings)
    client = TestClient(app)
    client.headers.update({"Origin": "http://testserver"})

    # Log in as admin
    with SessionLocal() as session:
        user = session.scalar(select(User).where(User.username == "admin"))
        _, token = create_session(session, user_id=user.id, max_age_seconds=86400)
        session.commit()
    client.cookies.set(settings.session_cookie_name, token)

    return {
        "settings": settings,
        "engine": engine,
        "SessionLocal": SessionLocal,
        "client": client,
    }


def test_task_list_and_detail(test_setup):
    client = test_setup["client"]
    SessionLocal = test_setup["SessionLocal"]

    with SessionLocal() as session:
        j1 = WorkJob(
            kind="index-root",
            status=JobState.QUEUED.value,
            progress_current=0,
            progress_total=100,
            state_json='{"root": "/data"}',
        )
        j2 = WorkJob(
            kind="fclones-scan",
            status=JobState.COMPLETED.value,
            progress_current=50,
            progress_total=50,
            state_json='{"roots": ["/data"]}',
        )
        session.add_all([j1, j2])
        session.commit()
        j1_id, j2_id = j1.id, j2.id

    # 1. List tasks
    resp = client.get("/api/tasks?page=1&page_size=10")
    assert resp.status_code == 200
    data = resp.json()
    assert data["total"] >= 2
    items = data["items"]
    ids = [item["id"] for item in items]
    assert j1_id in ids
    assert j2_id in ids

    # Check structure
    j1_item = next(i for i in items if i["id"] == j1_id)
    assert j1_item["job_type"] == "index-root"
    assert j1_item["status"] == "queued"
    assert j1_item["capabilities"]["supports_pause"] is False
    # A queued index job has not started, so it can be dropped (issue #30).
    assert j1_item["capabilities"]["supports_cancel"] is True
    assert j1_item["capabilities"]["supports_retry"] is True
    assert j1_item["progress"]["current"] == 0
    assert j1_item["progress"]["total"] == 100
    assert j1_item["progress"]["percent"] == 0.0

    # 2. Filter by status
    resp_filtered = client.get("/api/tasks?status=completed")
    assert resp_filtered.status_code == 200
    data_filtered = resp_filtered.json()
    assert all(i["status"] == "completed" for i in data_filtered["items"])

    # 3. Get task detail
    resp_detail = client.get(f"/api/tasks/{j1_id}")
    assert resp_detail.status_code == 200
    detail = resp_detail.json()
    assert detail["id"] == j1_id
    assert detail["job_type"] == "index-root"
    assert "checkpoint" in detail


def test_active_queue_prioritizes_running_tasks_and_keeps_paths_admin_only(test_setup):
    client = test_setup["client"]
    root = test_setup["settings"].allowed_roots[0]
    current_id = 9_007_199_254_740_993
    selection = str(root / "Else")
    with test_setup["SessionLocal"]() as session:
        session.add_all([
            WorkJob(id=current_id, kind="media-organizer-preview", status="running",
                    progress_current=6002, state_json=json.dumps({"selection": selection, "secret": "private"}),
                    checkpoint_json=json.dumps({"organizer_preview_scan": {"phase": "luolcy", "directory": "private"}})),
            WorkJob(id=current_id - 1, kind="index-root", status="queued",
                    state_json=json.dumps({"root": str(root / "摄影素材")})),
            WorkJob(id=current_id + 2, kind="index-root", status="completed"),
            WorkJob(id=current_id + 3, kind="index-root", status="queued",
                    checkpoint_json='{"_task_queue_dismissed":true}'),
        ])
        member = User(username="queue-member", password_hash="unused", role="member", is_active=True)
        session.add(member)
        session.flush()
        _, member_token = create_session(session, user_id=member.id, max_age_seconds=86400)
        session.commit()

    response = client.get("/api/tasks/queue")
    assert response.status_code == 200, response.text
    queue = response.json()
    assert queue["total"] == 2
    assert [task["id"] for task in queue["items"]] == [str(current_id), str(current_id - 1)]
    first = queue["items"][0]
    assert first["directory"] == selection
    assert first["scan_phase"] == "luolcy"
    assert first["progress"] == {"current": 6002, "total": 0, "percent": None}
    assert "private" not in response.text

    client.cookies.set(test_setup["settings"].session_cookie_name, member_token)
    member_queue = client.get("/api/tasks/queue").json()
    assert member_queue["total"] == 2
    assert all("directory" not in task for task in member_queue["items"])


@pytest.mark.parametrize("keyword", ["海岸", "整理媒体", "MEDIA-ORGANIZER-BATCH"])
def test_history_search_combines_filters_before_pagination(test_setup, keyword):
    client = test_setup["client"]
    root = test_setup["settings"].allowed_roots[0]
    older_id = 9_007_199_254_740_993
    with test_setup["SessionLocal"]() as session:
        session.add_all([
            WorkJob(id=older_id, kind="media-organizer-batch", status="completed",
                    state_json=json.dumps({"selection": str(root / "海岸公路")})),
            WorkJob(id=older_id + 1, kind="media-organizer-batch", status="completed",
                    state_json=json.dumps({"selection": str(root / "海岸栈道")})),
            WorkJob(id=older_id + 2, kind="media-organizer-batch", status="running",
                    state_json=json.dumps({"selection": str(root / "海岸码头")})),
            WorkJob(id=older_id + 3, kind="media-organizer-preview", status="completed",
                    state_json=json.dumps({"selection": str(root / "海岸码头")})),
            WorkJob(id=older_id + 4, kind="media-organizer-batch", status="completed",
                    state_json=json.dumps({"selection": str(root / "海岸码头")}),
                    checkpoint_json='{"_task_queue_dismissed":true}'),
        ])
        session.commit()

    params = {"q": keyword, "status": "completed", "job_type": "media-organizer-batch", "page_size": 1}
    first = client.get("/api/tasks", params=params).json()
    second = client.get("/api/tasks", params={**params, "page": 2}).json()
    assert first["total"] == second["total"] == 2
    assert [row["id"] for row in first["items"]] == [str(older_id + 1)]
    assert [row["id"] for row in second["items"]] == [str(older_id)]
    assert second["items"][0]["history_scopes"] == [str(root / "海岸公路")]


def test_history_search_matches_only_permitted_literal_values(test_setup):
    client = test_setup["client"]
    root = test_setup["settings"].allowed_roots[0]
    literal_scope = str(root / "100%_海岸")
    exact_id = 9_007_199_254_740_993
    with test_setup["SessionLocal"]() as session:
        session.add_all([
            WorkJob(id=exact_id, kind="index-root", state_json=json.dumps({"root": literal_scope, "token": "secret-marker"})),
            WorkJob(id=exact_id + 1, kind="index-root", state_json=json.dumps({"root": str(root / "100XY海岸")})),
            WorkJob(id=exact_id + 2, kind="archive-recovery", state_json=json.dumps({"root": literal_scope})),
            WorkJob(id=exact_id + 3, kind="index-root", state_json=json.dumps({"root": {"secret": literal_scope}})),
            WorkJob(id=exact_id + 4, kind="index-root", state_json=json.dumps({"root": f"{root}-private/100%_海岸"})),
            WorkJob(id=exact_id + 5, kind="index-root", state_json=json.dumps({"root": str(root / "../private/100%_海岸")})),
            WorkJob(id=exact_id + 6, kind="index-root", state_json='malformed older state'),
        ])
        member = User(username="history-member", password_hash="unused", role="member", is_active=True)
        session.add(member)
        session.flush()
        _, member_token = create_session(session, user_id=member.id, max_age_seconds=86400)
        session.commit()

    for keyword in ("%_海岸", "#" + str(exact_id)):
        admin_view = client.get("/api/tasks", params={"q": keyword}).json()
        assert admin_view["total"] == 1
        assert admin_view["items"][0]["id"] == str(exact_id)
        assert admin_view["items"][0]["history_scopes"] == [literal_scope]
    assert client.get("/api/tasks", params={"q": "secret-marker"}).json()["total"] == 0
    legacy = client.get("/api/tasks").json()
    assert next(row for row in legacy["items"] if row["id"] == exact_id).get("history_scopes") is None

    client.cookies.set(test_setup["settings"].session_cookie_name, member_token)
    assert client.get("/api/tasks", params={"q": "%_海岸"}).json()["total"] == 0
    member_view = client.get("/api/tasks", params={"q": "#" + str(exact_id)}).json()
    assert member_view["total"] == 1
    assert member_view["items"][0]["id"] == str(exact_id)
    assert "history_scopes" not in member_view["items"][0]


def test_history_search_matches_linked_scan_description_and_orders_by_update(test_setup):
    client = test_setup["client"]
    root = test_setup["settings"].allowed_roots[0]
    roots = [str(root / name) for name in ("照片", "海岸")]
    with test_setup["SessionLocal"]() as session:
        scan = ScanJob(name="照片复查", mode="normal", roots_json=json.dumps(roots))
        session.add(scan)
        session.flush()
        state = json.dumps({"scan_job_id": scan.id, "roots": roots})
        session.add_all([
            WorkJob(id=11, kind="fclones-scan", state_json=state, heartbeat_at=utcnow()),
            WorkJob(id=12, kind="fclones-scan", state_json=state, created_at=utcnow().replace(year=2000)),
            WorkJob(id=13, kind="index-root", state_json=state),
        ])
        session.commit()

    view = client.get("/api/tasks", params={"q": "照片复查"}).json()
    assert view["total"] == 2
    assert [row["id"] for row in view["items"]] == ["11", "12"]
    assert all(row["history_description"] == "照片复查" for row in view["items"])
    assert view["items"][0]["history_scopes"] == roots
    assert client.get("/api/tasks", params={"q": "海岸"}).json()["total"] == 2


def test_history_search_hash_number_matches_only_the_exact_task_id(test_setup):
    client = test_setup["client"]
    root = test_setup["settings"].allowed_roots[0]
    with test_setup["SessionLocal"]() as session:
        session.add_all([
            WorkJob(id=123, kind="index-root"),
            WorkJob(id=1234, kind="index-root"),
            WorkJob(id=36, kind="index-root", state_json=json.dumps({"root": str(root / "#123")})),
        ])
        session.commit()

    exact = client.get("/api/tasks", params={"q": "#123"}).json()
    assert [row["id"] for row in exact["items"]] == ["123"]
    assert exact["total"] == 1
    partial = client.get("/api/tasks", params={"q": "123"}).json()
    assert {row["id"] for row in partial["items"]} == {"36", "123", "1234"}


def test_organizer_batch_and_preview_task_ids_remain_exact_and_cannot_be_retried(test_setup):
    client = test_setup["client"]
    preview_id = 9_007_199_254_741_011
    batch_id = preview_id + 1
    with test_setup["SessionLocal"]() as session:
        session.add_all([
            WorkJob(id=preview_id, kind="media-organizer-preview", status="completed",
                    state_json=json.dumps({"selection": "/fixture"})),
            WorkJob(id=batch_id, kind="media-organizer-batch", status="failed",
                    state_json=json.dumps({"preview_job_id": preview_id, "confirmation": "INTERNAL"})),
            TaskEvent(job_id=batch_id, event_type="unit_result", message="Organized",
                      context_json=json.dumps({"unit": "/fixture", "confirmation": "INTERNAL"})),
            WorkJob(id=12, kind="index-root", status="completed"),
        ])
        session.commit()

    listed = client.get("/api/tasks").json()["items"]
    assert [job["id"] for job in listed] == [str(batch_id), str(preview_id), 12]
    detail = client.get(f"/api/tasks/{batch_id}").json()
    assert detail["id"] == str(batch_id)
    assert detail["payload"] == {"preview_job_id": str(preview_id)}
    assert detail["capabilities"]["supports_retry"] is False
    assert client.get(f"/api/tasks/{batch_id}/logs").json()["items"][0]["context"] == {"unit": "/fixture"}
    assert client.post(f"/api/tasks/{batch_id}/retry").status_code == 409


@pytest.mark.parametrize("clear_history", [False, True])
def test_history_cleanup_keeps_batch_evidence_and_old_frozen_organizer_record(test_setup, clear_history):
    client = test_setup["client"]
    checkpoint = {"phase": "frozen", "frozen_job_id": 35, "manifest_checksum": "a" * 64}
    with test_setup["SessionLocal"]() as session:
        session.add_all([
            WorkJob(id=11, kind="media-organizer-preview", status="completed"),
            WorkJob(id=12, kind="media-organizer-preview", status="completed"),
            WorkJob(id=13, kind="media-organizer-batch", status="running",
                    state_json=json.dumps({"preview_job_id": 12})),
            WorkJob(id=14, kind="media-organizer-batch", status="completed",
                    state_json=json.dumps({"preview_job_id": 12})),
            WorkJob(id=35, kind="media-organizer-execute", status="failed",
                    state_json=json.dumps({"unit": "/fixture", "confirmation": "LEGACY"}),
                    checkpoint_json=json.dumps(checkpoint)),
            TaskEvent(job_id=14, event_type="unit_result", message="Organized"),
            TaskEvent(job_id=35, event_type="failed", message="Failed before publication"),
        ])
        session.commit()

    assert client.post("/api/tasks/35/retry").status_code == 409
    if clear_history:
        assert client.post("/api/tasks/clear-history", json={"statuses": ["completed", "failed"]}).status_code == 200
    else:
        for job_id in (11, 12, 14, 35):
            assert client.delete(f"/api/tasks/{job_id}").status_code == 200

    assert client.get("/api/tasks/11").status_code == 404
    for job_id in (12, 13, 14, 35):
        assert client.get(f"/api/tasks/{job_id}").status_code == 200
    assert client.get("/api/tasks/14/logs").json()["items"][0]["message"] == "Organized"
    assert client.get("/api/tasks/35/logs").json()["items"][0]["message"] == "Failed before publication"
    legacy_detail = client.get("/api/tasks/35").json()
    assert legacy_detail["payload"] == {"unit": "/fixture"}
    assert legacy_detail["checkpoint"] == {**checkpoint, "_task_queue_dismissed": True}
    assert [job["id"] for job in client.get("/api/tasks").json()["items"]] == ["13"]


def test_task_pause_and_resume_api(test_setup):
    client = test_setup["client"]
    SessionLocal = test_setup["SessionLocal"]

    with SessionLocal() as session:
        # Queued job
        j_queued = WorkJob(kind="resumable-test", status=JobState.QUEUED.value)
        # Running job
        j_running = WorkJob(kind="resumable-test", status=JobState.RUNNING.value)
        # Completed job
        j_completed = WorkJob(kind="resumable-test", status=JobState.COMPLETED.value)
        session.add_all([j_queued, j_running, j_completed])
        session.commit()
        q_id, r_id, c_id = j_queued.id, j_running.id, j_completed.id

    # 1. Pause queued job -> immediately paused
    res_pause_q = client.post(f"/api/tasks/{q_id}/pause")
    assert res_pause_q.status_code == 200
    assert res_pause_q.json()["pause_requested"] is False
    with SessionLocal() as session:
        assert session.get(WorkJob, q_id).status == JobState.PAUSED.value

    # 2. Pause running job -> sets pause_requested_at
    res_pause_r = client.post(f"/api/tasks/{r_id}/pause")
    assert res_pause_r.status_code == 200
    assert res_pause_r.json()["pause_requested"] is True
    assert client.get(f"/api/tasks/{r_id}").json()["pause_requested"] is True
    rows = client.get("/api/tasks?status=running").json()["items"]
    assert next(row for row in rows if row["id"] == r_id)["pause_requested"] is True
    assert client.post(f"/api/tasks/{r_id}/pause").json()["pause_requested"] is True
    with SessionLocal() as session:
        j = session.get(WorkJob, r_id)
        assert j.status == JobState.RUNNING.value
        assert j.pause_requested_at is not None
        assert len(list(session.scalars(select(TaskEvent).where(TaskEvent.job_id == r_id)))) == 1

    # 3. Pause terminal job -> 409 Conflict
    res_pause_c = client.post(f"/api/tasks/{c_id}/pause")
    assert res_pause_c.status_code == 409

    # 4. Resume paused job -> moves back to queued
    res_resume = client.post(f"/api/tasks/{q_id}/resume")
    assert res_resume.status_code == 200
    assert res_resume.json()["pause_requested"] is False
    with SessionLocal() as session:
        j = session.get(WorkJob, q_id)
        assert j.status == JobState.QUEUED.value
        assert j.pause_requested_at is None

    # 5. Resume non-paused job -> 409 Conflict
    res_resume_invalid = client.post(f"/api/tasks/{r_id}/resume")
    assert res_resume_invalid.status_code == 409


def test_task_list_reads_completed_organizer_result_counts_only_for_admins(test_setup):
    client = test_setup["client"]
    settings = test_setup["settings"]
    exact_id = 9007199254740993
    organizer_state = json.dumps({"organizer_flow": "recursive-batch-v1", "selection": "/fixture/trips"})
    archived = {"success_count": 12, "conflict_count": 0, "skipped_count": 1, "failed_count": 0}
    with test_setup["SessionLocal"]() as session:
        session.add_all([
            WorkJob(id=exact_id, kind="media-organizer-batch", status="completed", state_json=organizer_state),
            WorkJob(id=exact_id + 1, kind="media-organizer-batch", status="completed", state_json=organizer_state,
                    checkpoint_json=json.dumps({"organizer_archived_result": archived})),
            WorkJob(id=exact_id + 2, kind="media-organizer-batch", status="running", state_json=organizer_state),
            WorkJob(id=exact_id + 3, kind="media-organizer-batch", status="completed"),
        ])
        session.flush()
        session.add_all([
            TaskEvent(job_id=job_id, event_type="media_organizer_unit_result", message="result",
                      context_json=json.dumps({"status": status}))
            for job_id, status in ((exact_id, "success"), (exact_id, "conflict"),
                                   (exact_id, "failed"), (exact_id + 2, "conflict"), (exact_id + 3, "conflict"))
        ])
        member = User(username="task-member", password_hash="unused", role="member", is_active=True)
        session.add(member)
        session.flush()
        _, member_token = create_session(session, user_id=member.id, max_age_seconds=86400)
        session.commit()

    page = client.get("/api/tasks?page=2&page_size=2").json()
    rows = {row["id"]: row for row in page["items"]}
    assert rows[str(exact_id)]["organizer_result"] == {
        "success_count": 1, "conflict_count": 1, "skipped_count": 0, "failed_count": 1,
        "conflicts_available": True,
    }
    assert rows[str(exact_id + 1)]["organizer_result"] == {**archived, "conflicts_available": False}
    assert all("organizer_result" not in row for row in client.get("/api/tasks?page_size=2").json()["items"])

    client.cookies.set(settings.session_cookie_name, member_token)
    members_view = client.get("/api/tasks?page=2&page_size=2").json()["items"]
    assert len(members_view) == 2 and all("organizer_result" not in row for row in members_view)


def test_task_cancel_api(test_setup):
    client = test_setup["client"]
    SessionLocal = test_setup["SessionLocal"]

    with SessionLocal() as session:
        j_queued = WorkJob(kind="resumable-test", status=JobState.QUEUED.value)
        j_running = WorkJob(kind="resumable-test", status=JobState.RUNNING.value)
        j_completed = WorkJob(kind="resumable-test", status=JobState.COMPLETED.value)
        session.add_all([j_queued, j_running, j_completed])
        session.commit()
        q_id, r_id, c_id = j_queued.id, j_running.id, j_completed.id

    # 1. Cancel queued -> immediately cancelled
    res_q = client.post(f"/api/tasks/{q_id}/cancel")
    assert res_q.status_code == 200
    with SessionLocal() as session:
        j = session.get(WorkJob, q_id)
        assert j.status == JobState.CANCELLED.value
        assert j.finished_at is not None

    # 2. Cancel running -> cancel_requested
    res_r = client.post(f"/api/tasks/{r_id}/cancel")
    assert res_r.status_code == 200
    with SessionLocal() as session:
        j = session.get(WorkJob, r_id)
        assert j.status == JobState.CANCEL_REQUESTED.value
        assert j.cancel_requested_at is not None

    # 3. Cancel terminal -> 409
    res_c = client.post(f"/api/tasks/{c_id}/cancel")
    assert res_c.status_code == 409



def test_queued_index_job_can_be_cancelled_but_not_a_running_one(test_setup):
    client = test_setup["client"]
    SessionLocal = test_setup["SessionLocal"]

    with SessionLocal() as session:
        queued = WorkJob(kind="index-root", status=JobState.QUEUED.value, state_json='{"root": "/data"}')
        running = WorkJob(kind="index-root", status=JobState.RUNNING.value, state_json='{"root": "/data2"}')
        session.add_all([queued, running])
        session.commit()
        q_id, r_id = queued.id, running.id

    listed = {item["id"]: item for item in client.get("/api/tasks").json()["items"]}
    assert listed[q_id]["capabilities"]["supports_cancel"] is True
    assert listed[r_id]["capabilities"]["supports_cancel"] is False

    assert client.post(f"/api/tasks/{q_id}/cancel").status_code == 200
    with SessionLocal() as session:
        assert session.get(WorkJob, q_id).status == JobState.CANCELLED.value

    assert client.post(f"/api/tasks/{r_id}/cancel").status_code == 409
    with SessionLocal() as session:
        assert session.get(WorkJob, r_id).status == JobState.RUNNING.value

def test_task_retry_api(test_setup):
    client = test_setup["client"]
    SessionLocal = test_setup["SessionLocal"]

    with SessionLocal() as session:
        j_failed = WorkJob(
            kind="index-root",
            status=JobState.FAILED.value,
            state_json='{"root": "/data"}',
            progress_current=5,
            progress_total=10,
            error_code="TEST_ERROR",
            error_text="Something went wrong",
        )
        j_completed = WorkJob(kind="index-root", status=JobState.COMPLETED.value)
        session.add_all([j_failed, j_completed])
        session.commit()
        f_id, c_id = j_failed.id, j_completed.id

    # 1. Retry failed job -> creates new queued job
    resp = client.post(f"/api/tasks/{f_id}/retry")
    assert resp.status_code == 200
    data = resp.json()
    new_job = data["job"]
    assert new_job["id"] != f_id
    assert new_job["status"] == "queued"
    assert new_job["retry_of"] == f_id
    assert new_job["progress"]["current"] == 0
    assert new_job["error"] is None

    # Verify original job remained failed
    with SessionLocal() as session:
        orig = session.get(WorkJob, f_id)
        assert orig.status == JobState.FAILED.value

    # 2. Retry non-failed job -> 409
    resp_invalid = client.post(f"/api/tasks/{c_id}/retry")
    assert resp_invalid.status_code == 409


def test_task_cleanup_and_logs(test_setup):
    client = test_setup["client"]
    SessionLocal = test_setup["SessionLocal"]

    with SessionLocal() as session:
        j_comp = WorkJob(kind="index-root", status=JobState.COMPLETED.value)
        j_run = WorkJob(kind="index-root", status=JobState.RUNNING.value)
        session.add_all([j_comp, j_run])
        session.commit()
        c_id, r_id = j_comp.id, j_run.id

        # Add task event and audit event
        ev = TaskEvent(job_id=c_id, event_type="test", message="Test event", level="info")
        audit = AuditEvent(operation="test_op", result="success", details_json="{}")
        session.add_all([ev, audit])
        session.commit()
        audit_id = audit.id

    # 1. Get task logs
    resp_logs = client.get(f"/api/tasks/{c_id}/logs")
    assert resp_logs.status_code == 200
    logs = resp_logs.json()
    assert logs["total"] >= 1
    assert logs["items"][0]["event_type"] == "test"

    # 2. Delete running job -> 409
    res_del_run = client.delete(f"/api/tasks/{r_id}")
    assert res_del_run.status_code == 409

    # 3. Delete terminal job -> 200, cascades task_events, preserves audit_events
    res_del_comp = client.delete(f"/api/tasks/{c_id}")
    assert res_del_comp.status_code == 200

    with SessionLocal() as session:
        assert session.get(WorkJob, c_id) is None
        events = list(session.scalars(select(TaskEvent).where(TaskEvent.job_id == c_id)))
        assert len(events) == 0
        # Audit event preserved!
        assert session.get(AuditEvent, audit_id) is not None


def test_worker_status_api(test_setup):
    client = test_setup["client"]
    engine = test_setup["engine"]
    SessionLocal = test_setup["SessionLocal"]

    acquire_worker_ownership(engine, SessionLocal, worker_id="worker-test-api")

    resp = client.get("/api/tasks/worker")
    assert resp.status_code == 200
    data = resp.json()
    assert data["status"] in ("online", "stale", "offline")
    assert data["worker_id"] == "worker-test-api"
    assert "heartbeat_at" in data
    assert "heartbeat_age_seconds" in data
