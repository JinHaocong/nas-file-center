from __future__ import annotations

import json

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from app.models import Base, BatchPlan, BatchPlanItem, WorkJob
from app.tasks.sync import sync_batch_plan_status


@pytest.fixture
def session(tmp_path):
    engine = create_engine(f"sqlite:///{tmp_path / 'db.sqlite'}")
    Base.metadata.create_all(engine)
    with sessionmaker(bind=engine)() as db:
        yield db


def _plan(db, status, item_states):
    plan = BatchPlan(name="p", kind="rename", status=status)
    db.add(plan)
    db.flush()
    for index, state in enumerate(item_states):
        db.add(BatchPlanItem(plan_id=plan.id, sequence=index + 1, operation="rename",
                             source_path=f"/data/{index}", state=state))
    job = WorkJob(kind="batch-plan-execute", status="running", state_json=json.dumps({"plan_id": plan.id}))
    db.add(job)
    db.flush()
    return plan, job


def test_cancelling_before_any_item_ran_returns_plan_to_ready(session):
    plan, job = _plan(session, "executing", ["planned", "planned"])
    sync_batch_plan_status(session, job, "cancelled")
    assert plan.status == "ready"


def test_all_items_failed_is_failed_not_partial(session):
    plan, job = _plan(session, "executing", ["failed", "failed"])
    sync_batch_plan_status(session, job, "failed")
    assert plan.status == "failed"


def test_some_completed_is_partial(session):
    plan, job = _plan(session, "executing", ["completed", "failed"])
    sync_batch_plan_status(session, job, "failed")
    assert plan.status == "partial"


def test_stale_set_by_handler_is_kept(session):
    plan, job = _plan(session, "stale", ["completed", "planned"])
    sync_batch_plan_status(session, job, "failed")
    assert plan.status == "stale"
