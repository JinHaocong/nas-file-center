"""A slot that fell while the Worker was busy is still dispatched once."""
from __future__ import annotations

from pathlib import Path

from sqlalchemy import func, select

from app.models import Schedule, ScheduleRun, WorkJob
from app.scheduler.dispatch import run_scheduler_tick
from app.scheduler.schema import ScheduleCreate

from tests.test_scheduler_s2 import UTC, _dt, _env, _register_root


def _hourly(service, admin_id, root_id, *, cron="0 * * * *"):
    payload = ScheduleCreate.model_validate({
        "name": "hourly index",
        "target": {"type": "index_root", "root_id": root_id},
        "cron_expression": cron,
        "timezone": "UTC",
    })
    return service.create_schedule(admin_id, payload, now_utc=_dt(11, 30))


def test_hourly_slot_missed_by_busy_worker_is_dispatched_late(tmp_path: Path):
    settings, _, SessionLocal, service, data_dir, admin_id = _env(tmp_path)
    root_id = _register_root(SessionLocal, data_dir / "photos")
    _hourly(service, admin_id, root_id)

    # The 12:00 slot fell while a long scan held the Worker; it ticks at 12:17.
    result = run_scheduler_tick(SessionLocal, settings, owner="worker-a", now_utc=_dt(12, 17, 3))
    assert result.dispatched == 1
    assert result.missed_skipped == 0
    with SessionLocal() as session:
        run = session.scalar(select(ScheduleRun))
        assert run.scheduled_for_utc.replace(tzinfo=UTC) == _dt(12, 0)
        assert session.scalar(select(func.count()).select_from(WorkJob)) == 1
        schedule = session.scalar(select(Schedule))
        assert schedule.next_scheduled_for_utc.replace(tzinfo=UTC) == _dt(13, 0)


def test_slot_older_than_half_interval_is_still_skipped(tmp_path: Path):
    settings, _, SessionLocal, service, data_dir, admin_id = _env(tmp_path)
    root_id = _register_root(SessionLocal, data_dir / "photos")
    _hourly(service, admin_id, root_id)

    result = run_scheduler_tick(SessionLocal, settings, owner="worker-a", now_utc=_dt(12, 45))
    assert result.dispatched == 0
    assert result.missed_skipped == 1
    with SessionLocal() as session:
        assert session.scalar(select(func.count()).select_from(ScheduleRun)) == 0


def test_only_the_most_recent_missed_slot_runs(tmp_path: Path):
    settings, _, SessionLocal, service, data_dir, admin_id = _env(tmp_path)
    root_id = _register_root(SessionLocal, data_dir / "photos")
    _hourly(service, admin_id, root_id, cron="*/15 * * * *")

    # 11:45, 12:00 and 12:15 were all missed; only 12:15 may run.
    result = run_scheduler_tick(SessionLocal, settings, owner="worker-a", now_utc=_dt(12, 20))
    assert result.dispatched == 1
    with SessionLocal() as session:
        runs = list(session.scalars(select(ScheduleRun)))
        assert [r.scheduled_for_utc.replace(tzinfo=UTC) for r in runs] == [_dt(12, 15)]
