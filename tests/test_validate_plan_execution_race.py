"""validate_plan must not overwrite a plan that started executing meanwhile."""
from __future__ import annotations

import json
from pathlib import Path

import pytest
from sqlalchemy import select

from app.config import Settings
from app.exceptions import StateConflictError
from app.models import BatchPlan, BatchPlanItem, WorkJob, utcnow
from app.service import FileCenterService


def _service(tmp_path: Path):
    data = tmp_path / "data"
    data.mkdir()
    trash = data / ".trash"
    trash.mkdir()
    settings = Settings(
        config_dir=tmp_path / "config",
        data_mount=data,
        allowed_roots_raw=str(data),
        quarantine_root=trash,
        allow_mutation=True,
        allow_delete=True,
    )
    return FileCenterService(settings), data


def test_validation_result_is_discarded_if_execution_started(tmp_path: Path):
    svc, data = _service(tmp_path)
    src = data / "a.txt"
    src.write_text("hello", encoding="utf-8")
    plan = svc.create_plan(
        name="race",
        kind="organize",
        items=[{"operation": "rename", "source": str(src), "target": str(data / "b.txt")}],
    )
    svc.freeze_plan(plan.id)

    def start_execution_mid_validation(_done: int, _total: int) -> None:
        with svc.SessionLocal() as session:
            if session.scalar(select(WorkJob).where(WorkJob.id == 900)) is not None:
                return
            session.add(WorkJob(
                id=900, kind="batch-plan-execute", status="running",
                state_json=json.dumps({"plan_id": plan.id}), created_at=utcnow(),
            ))
            session.get(BatchPlan, plan.id).status = "executing"
            session.commit()

    with pytest.raises(StateConflictError, match="started executing"):
        svc.validate_plan(plan.id, progress_callback=start_execution_mid_validation)

    with svc.SessionLocal() as session:
        assert session.get(BatchPlan, plan.id).status == "executing"
        item = session.scalar(select(BatchPlanItem).where(BatchPlanItem.plan_id == plan.id))
        assert item.state != "validated"


def test_validation_of_deleted_plan_is_a_clean_key_error(tmp_path: Path):
    svc, data = _service(tmp_path)
    src = data / "a.txt"
    src.write_text("hello", encoding="utf-8")
    plan = svc.create_plan(
        name="gone",
        kind="organize",
        items=[{"operation": "rename", "source": str(src), "target": str(data / "b.txt")}],
    )
    svc.freeze_plan(plan.id)

    def delete_plan(_done: int, _total: int) -> None:
        with svc.SessionLocal() as session:
            for row in session.scalars(select(BatchPlanItem).where(BatchPlanItem.plan_id == plan.id)):
                session.delete(row)
            obj = session.get(BatchPlan, plan.id)
            if obj is not None:
                session.delete(obj)
            session.commit()

    with pytest.raises(KeyError):
        svc.validate_plan(plan.id, progress_callback=delete_plan)


def test_validation_result_is_discarded_if_an_execution_finished_meanwhile(tmp_path: Path):
    svc, data = _service(tmp_path)
    src = data / "a.txt"
    src.write_text("hello", encoding="utf-8")
    other = data / "c.txt"
    other.write_text("world", encoding="utf-8")
    plan = svc.create_plan(
        name="finished",
        kind="organize",
        items=[
            {"operation": "rename", "source": str(src), "target": str(data / "b.txt")},
            {"operation": "rename", "source": str(other), "target": str(data / "d.txt")},
        ],
    )
    svc.freeze_plan(plan.id)
    svc.validate_plan(plan.id)

    def finish_execution_mid_validation(done: int, _total: int) -> None:
        if done != 1:
            return
        with svc.SessionLocal() as session:
            rows = list(session.scalars(
                select(BatchPlanItem).where(BatchPlanItem.plan_id == plan.id).order_by(BatchPlanItem.sequence)
            ))
            rows[0].state = "completed"
            rows[1].state = "failed"
            session.get(BatchPlan, plan.id).status = "partial"
            session.commit()

    with pytest.raises(StateConflictError, match="changed while it was being validated"):
        svc.validate_plan(plan.id, progress_callback=finish_execution_mid_validation)

    with svc.SessionLocal() as session:
        assert session.get(BatchPlan, plan.id).status == "partial"
        states = [row.state for row in session.scalars(
            select(BatchPlanItem).where(BatchPlanItem.plan_id == plan.id).order_by(BatchPlanItem.sequence)
        )]
        assert states == ["completed", "failed"]
