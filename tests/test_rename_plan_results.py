from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.auth.dependencies import get_current_user
from app.config import Settings
from app.main import create_app
from app.models import BatchPlan, BatchPlanItem, User, WorkJob


PLAN_ID = "9007199254740801"
FIRST_ROW = "9007199254740993"
FAILED_ROW = "9007199254740994"
SKIPPED_ROW = "9007199254740995"
TASK_ID = "9007199254740997"
ORIGIN = {"Origin": "http://testserver"}


@pytest.fixture
def rename_report(tmp_path):
    data = (tmp_path / "data").resolve()
    data.mkdir()
    album = data / "海岸公路"
    album.mkdir()
    for name in ("001.jpg", "DSC_0434.jpg", "DSC_0435.jpg", "005.jpg"):
        (album / name).write_bytes(name.encode("utf-8"))
    app = create_app(Settings(
        config_dir=data / "config",
        data_mount=data,
        allowed_roots_raw=str(data),
        allow_mutation=False,
    ))
    user = User(id=1, username="viewer", password_hash="unused", role="user", is_active=True)
    app.dependency_overrides[get_current_user] = lambda: user
    with app.state.service.SessionLocal() as session:
        session.add_all([
            BatchPlan(id=PLAN_ID, name="批量改名", kind="rename", status="partial", expected_changes=3),
            BatchPlan(id="9007199254740802", name="另一个计划", kind="rename", status="partial"),
            BatchPlan(id="9007199254740803", name="移动计划", kind="move", status="partial"),
        ])
        session.flush()
        session.add_all([
            BatchPlanItem(id=FIRST_ROW, plan_id=PLAN_ID, sequence=1, operation="rename",
                          source_path=str(album / "DSC_0428.jpg"), target_path=str(album / "001.jpg"),
                          state="completed", reason="moved"),
            BatchPlanItem(id=FAILED_ROW, plan_id=PLAN_ID, sequence=2, operation="rename",
                          source_path=str(album / "DSC_0434.jpg"), target_path=str(album / "005.jpg"),
                          state="failed", reason="target already exists"),
            BatchPlanItem(id=SKIPPED_ROW, plan_id=PLAN_ID, sequence=3, operation="rename",
                          source_path=str(album / "DSC_0435.jpg"), target_path=str(album / "006.jpg"),
                          state="skipped", reason="target already exists"),
            BatchPlanItem(id="9007199254740996", plan_id="9007199254740802", sequence=1, operation="rename",
                          source_path=str(album / "DSC_0435.jpg"), target_path=str(album / "006.jpg"),
                          state="failed", reason="target already exists"),
            WorkJob(id="9007199254740991", kind="batch-plan-execute", status="failed",
                    state_json=f'{{"plan_id":{PLAN_ID}}}'),
            WorkJob(id=TASK_ID, kind="batch-plan-execute", status="failed",
                    state_json=f'{{"plan_id":"{PLAN_ID}"}}'),
            WorkJob(id="9007199254740998", kind="batch-plan-execute", status="failed",
                    state_json='{"plan_id":"9007199254740802"}'),
        ])
        session.commit()
    return TestClient(app), album


def test_rename_report_filters_globally_before_paginating_and_verifies_occupied_target(rename_report):
    client, album = rename_report
    response = client.get(f"/api/plans/{PLAN_ID}/rename-results?page_size=1&outcome=attention")
    assert response.status_code == 200, response.text
    result = response.json()
    assert result["summary"] == {"completed": 1, "failed": 1, "skipped": 1, "stale": 0, "pending": 0}
    assert result["scope"] == str(album)
    assert result["total"] == 2
    assert result["task_id"] == TASK_ID
    assert result["items"][0]["id"] == FAILED_ROW
    assert result["items"][0]["occupied_path"] == str(album / "005.jpg")
    next_page = client.get(f"/api/plans/{PLAN_ID}/rename-results?page=2&page_size=1&outcome=attention").json()
    assert next_page["items"][0]["id"] == SKIPPED_ROW
    assert next_page["items"][0]["occupied_path"] is None
    assert client.get("/api/plans/9007199254740803/rename-results").status_code == 404


def test_selected_recheck_keeps_frozen_destination_and_does_not_change_plan_or_files(rename_report):
    client, album = rename_report
    url = f"/api/plans/{PLAN_ID}/rename-results/recheck"
    blocked = client.post(url, json={"item_ids": [FAILED_ROW]}, headers=ORIGIN)
    assert blocked.status_code == 200, blocked.text
    assert blocked.json() == {"items": [{
        "id": FAILED_ROW, "source": str(album / "DSC_0434.jpg"), "target": str(album / "005.jpg"),
        "status": "blocked", "reason": "目标文件名已被占用", "occupied_path": str(album / "005.jpg"),
    }]}
    (album / "005.jpg").unlink()
    ready = client.post(url, json={"item_ids": [FAILED_ROW]}, headers=ORIGIN)
    assert ready.status_code == 200, ready.text
    assert [item["id"] for item in ready.json()["items"]] == [FAILED_ROW]
    assert ready.json()["items"][0] == {
        "id": FAILED_ROW, "source": str(album / "DSC_0434.jpg"), "target": str(album / "005.jpg"),
        "status": "ready", "reason": None, "occupied_path": None,
    }
    assert set(path.name for path in album.iterdir()) == {"001.jpg", "DSC_0434.jpg", "DSC_0435.jpg"}
    assert client.get(f"/api/plans/{PLAN_ID}").json()["status"] == "partial"
    assert client.get(f"/api/plans/{PLAN_ID}/rename-results").json()["summary"]["failed"] == 1


def test_recheck_rejects_nonselected_plan_rows_active_retry_and_unverified_symlink(rename_report):
    client, album = rename_report
    url = f"/api/plans/{PLAN_ID}/rename-results/recheck"
    for item_ids in ([FIRST_ROW], [FAILED_ROW, "9007199254740996"]):
        response = client.post(url, json={"item_ids": item_ids}, headers=ORIGIN)
        assert response.status_code == 409, response.text
    malformed = client.post(url, json={"item_ids": [9007199254740994]}, headers=ORIGIN)
    assert malformed.status_code == 422

    target = album / "005.jpg"
    target.unlink()
    target.symlink_to(album / "001.jpg")
    result = client.get(f"/api/plans/{PLAN_ID}/rename-results?outcome=attention").json()
    assert result["items"][0]["occupied_path"] is None
    response = client.post(url, json={"item_ids": [FAILED_ROW]}, headers=ORIGIN)
    assert response.json()["items"][0]["status"] == "blocked"
    assert response.json()["items"][0]["occupied_path"] is None

    with client.app.state.service.SessionLocal() as session:
        job = session.get(WorkJob, TASK_ID)
        job.status = "running"
        session.commit()
    assert client.post(url, json={"item_ids": [FAILED_ROW]}, headers=ORIGIN).status_code == 409


@pytest.mark.parametrize("reserved_part", ["config", ".nfc-stage"])
def test_reserved_paths_can_neither_be_rechecked_nor_opened(rename_report, reserved_part):
    client, album = rename_report
    reserved = album.parent / reserved_part
    reserved.mkdir(exist_ok=True)
    occupied = reserved / "private.jpg"
    occupied.write_text("protected")
    with client.app.state.service.SessionLocal() as session:
        row = session.get(BatchPlanItem, FAILED_ROW)
        row.target_path = str(occupied)
        session.commit()

    result = client.get(f"/api/plans/{PLAN_ID}/rename-results?outcome=attention").json()
    assert result["items"][0]["occupied_path"] is None
    response = client.post(f"/api/plans/{PLAN_ID}/rename-results/recheck",
                           json={"item_ids": [FAILED_ROW]}, headers=ORIGIN)
    assert response.json()["items"][0]["status"] == "blocked"
    assert response.json()["items"][0]["occupied_path"] is None
    assert occupied.read_text() == "protected"
