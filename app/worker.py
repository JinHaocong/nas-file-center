from __future__ import annotations

import json
import logging
import os
from pathlib import Path
import signal
import sqlite3
import threading
import time
from typing import Any

from sqlalchemy import select, text
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import sessionmaker

from app.config import Settings, get_settings
from app.db import create_engine_and_session, init_db
from app.maintenance.database import (
    MaintenanceConflict, MaintenanceRecoveryRequired, reclaim_idle_database_space,
    remove_verified_maintenance_backups,
)
from app.maintenance.history import archive_history_batch
from app.maintenance.organizer import purge_dismissed_organizer_logs
from app.scheduler.dispatch import run_scheduler_tick
from app.models import BatchPlanItem, ScanJob, WorkJob, utcnow
from app.tasks.context import JobContext
from app.tasks.handlers import get_handler
from app.tasks.logging import log_task_event
from app.tasks.recovery import (
    acquire_worker_ownership,
    assert_active_worker_lease,
    claim_next_job,
    generate_worker_id,
    recover_interrupted_jobs,
    renew_and_assert_worker_lease,
    update_worker_heartbeat,
    WorkerHeartbeatDatabaseBusy,
)
from app.tasks.state_machine import (
    JobCancelRequested,
    JobLeaseLost,
    JobPauseRequested,
    JobState,
    TERMINAL_STATES,
    validate_transition,
)
from app.tasks.sync import sync_batch_plan_status, sync_scan_job_status


logger = logging.getLogger(__name__)


def _build_incomplete_plan_error_text(
    plan_id: int,
    plan_status: str,
    items: list[BatchPlanItem],
) -> str:
    """Build a concise failure summary without mislabeling unexecuted validated rows."""

    failed_items = [item for item in items if item.state == "failed"]
    if failed_items:
        problem_items = failed_items[:3]
    else:
        problem_items = [item for item in items if item.state != "completed"][:3]

    parts = [f"Batch plan #{plan_id} finished with status {plan_status}"]
    if problem_items:
        parts.extend(
            f"item #{item.sequence} {item.operation}: {item.reason or item.state}"
            for item in problem_items
        )
    else:
        parts.append("inspect plan items for details")

    if failed_items:
        remaining_unexecuted = sum(
            1
            for item in items
            if item.state not in {"completed", "failed"}
        )
        if remaining_unexecuted:
            suffix = "item" if remaining_unexecuted == 1 else "items"
            parts.append(
                f"{remaining_unexecuted} remaining {suffix} were not executed after the fail-closed stop"
            )

    return "; ".join(parts)



_DB_BUSY_RETRY_SECONDS = 60.0


def _is_db_busy(exc: BaseException) -> bool:
    text_value = str(exc).lower()
    return isinstance(exc, (OperationalError, sqlite3.OperationalError)) and (
        "database is locked" in text_value or "database is busy" in text_value
    )


def _retry_on_db_busy(fn, *, budget_seconds: float = _DB_BUSY_RETRY_SECONDS):
    """Run a short write transaction, retrying SQLITE_BUSY with backoff."""
    deadline = time.monotonic() + budget_seconds
    delay = 0.25
    while True:
        try:
            return fn()
        except Exception as exc:
            if not _is_db_busy(exc) or time.monotonic() + delay > deadline:
                raise
            logger.warning("Database busy during job bookkeeping; retrying in %.2fs", delay)
            time.sleep(delay)
            delay = min(delay * 2, 5.0)


def process_work_job(
    settings: Settings,
    work_job_id: int,
    session_factory: sessionmaker | None = None,
    engine: Any = None,
    worker_id: str | None = None,
) -> bool:
    if session_factory is None or engine is None:
        engine, session_factory = create_engine_and_session(settings.database_path)
        init_db(
            engine,
            db_path=settings.database_path,
            backups_dir=settings.backups_dir,
            initial_admin_username=settings.initial_admin_username,
            initial_admin_password=settings.initial_admin_password,
        )

    handler_finished = False
    try:
        with session_factory() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            now = utcnow()
            if worker_id is not None:
                assert_active_worker_lease(session, worker_id, now=now)

            work = session.get(WorkJob, work_job_id)
            if work is None:
                session.rollback()
                return False

            job_type = work.kind

            # Worker Preflight
            if work.status == JobState.CANCEL_REQUESTED.value:
                validate_transition(work.status, JobState.CANCELLED.value)
                work.status = JobState.CANCELLED.value
                work.finished_at = now
                work.error_text = "Cancelled by user"
                sync_scan_job_status(
                    session,
                    work,
                    "cancelled",
                    finished_at=now,
                    error_text="Cancelled by user",
                    cleanup_partial_results=True,
                )
                sync_batch_plan_status(
                    session,
                    work,
                    "cancelled",
                    finished_at=now,
                    error_text="Cancelled by user",
                )
                log_task_event(
                    session,
                    job_id=work_job_id,
                    event_type="cancelled",
                    message=f"Job #{work_job_id} cancelled prior to handler execution",
                    level="warning",
                )
                session.commit()
                return True

            if work.status in TERMINAL_STATES or work.status == JobState.PAUSED.value:
                session.rollback()
                return True

            if work.status == JobState.QUEUED.value:
                validate_transition(work.status, JobState.RUNNING.value)
                work.status = JobState.RUNNING.value
                work.started_at = work.started_at or now

            sync_scan_job_status(session, work, "running", started_at=work.started_at)
            sync_batch_plan_status(session, work, "running", started_at=work.started_at)
            work.heartbeat_at = now
            log_task_event(
                session,
                job_id=work_job_id,
                event_type="started",
                message=f"Job #{work_job_id} ({job_type}) started",
                level="info",
            )
            session.commit()

        handler = get_handler(job_type)
        if handler is None:
            with session_factory() as session:
                session.execute(text("BEGIN IMMEDIATE"))
                now = utcnow()
                if worker_id is not None:
                    assert_active_worker_lease(session, worker_id, now=now)

                work = session.get(WorkJob, work_job_id)
                if work:
                    work.status = JobState.FAILED.value
                    work.error_code = "UNKNOWN_JOB_TYPE"
                    work.error_text = f"Unsupported work job kind: {job_type}"
                    work.finished_at = now
                    log_task_event(
                        session,
                        job_id=work_job_id,
                        event_type="failed",
                        message=f"Unknown job type '{job_type}'",
                        level="error",
                        context={"error_code": "UNKNOWN_JOB_TYPE"},
                    )
                    sync_scan_job_status(
                        session,
                        work,
                        "failed",
                        finished_at=now,
                        error_text=work.error_text,
                        cleanup_partial_results=True,
                    )
                    sync_batch_plan_status(
                        session,
                        work,
                        "failed",
                        finished_at=now,
                        error_text=work.error_text,
                    )
                    session.commit()
            return False

        ctx = JobContext(engine, session_factory, work_job_id, worker_id=worker_id)

        with session_factory() as session:
            work = session.get(WorkJob, work_job_id)
            handler.run(work, ctx, settings)
        handler_finished = True

        # Finished cleanly -> completed under active lease. The handler's
        # work is already done; a busy database during this short write
        # must be retried, not turned into a job failure.
        def _finalize_success() -> None:
            with session_factory() as session:
                session.execute(text("BEGIN IMMEDIATE"))
                now = utcnow()
                if worker_id is not None:
                    assert_active_worker_lease(session, worker_id, now=now)

                work = session.get(WorkJob, work_job_id)
                if work and work.status == JobState.RUNNING.value:
                    sync_scan_job_status(session, work, "completed", finished_at=now)
                    linked_plan = sync_batch_plan_status(
                        session,
                        work,
                        "completed",
                        finished_at=now,
                    )

                    if (
                        linked_plan is not None
                        and linked_plan.status != "completed"
                    ):
                        validate_transition(work.status, JobState.FAILED.value)
                        work.status = JobState.FAILED.value
                        work.finished_at = now
                        work.heartbeat_at = now
                        plan_items = list(
                            session.scalars(
                                select(BatchPlanItem)
                                .where(BatchPlanItem.plan_id == linked_plan.id)
                                .order_by(BatchPlanItem.sequence)
                            )
                        )
                        work.error_text = _build_incomplete_plan_error_text(
                            linked_plan.id,
                            linked_plan.status,
                            plan_items,
                        )
                        work.error_code = "BATCH_PLAN_NOT_COMPLETED"
                        log_task_event(
                            session,
                            job_id=work_job_id,
                            event_type="failed",
                            message=work.error_text,
                            level="error",
                        )
                    else:
                        validate_transition(work.status, JobState.COMPLETED.value)
                        work.status = JobState.COMPLETED.value
                        work.finished_at = now
                        work.heartbeat_at = now
                        work.error_text = None
                        work.error_code = None
                        log_task_event(
                            session,
                            job_id=work_job_id,
                            event_type="completed",
                            message=f"Job #{work_job_id} completed successfully",
                            level="info",
                        )
                    session.commit()
                elif work and work.status == JobState.CANCEL_REQUESTED.value:
                    validate_transition(work.status, JobState.CANCELLED.value)
                    work.status = JobState.CANCELLED.value
                    work.finished_at = now
                    work.heartbeat_at = now
                    work.error_text = "Cancelled by user"

                    sync_scan_job_status(
                        session,
                        work,
                        "cancelled",
                        finished_at=now,
                        error_text="Cancelled by user",
                        cleanup_partial_results=True,
                    )
                    sync_batch_plan_status(
                        session,
                        work,
                        "cancelled",
                        finished_at=now,
                        error_text="Cancelled by user",
                    )

                    log_task_event(
                        session,
                        job_id=work_job_id,
                        event_type="cancelled",
                        message=f"Job #{work_job_id} cancelled (cancel requested prior to finalization)",
                        level="warning",
                    )
                    session.commit()

        _retry_on_db_busy(_finalize_success)
        return True

    except JobPauseRequested:
        with session_factory() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            work = session.get(WorkJob, work_job_id)
            if work:
                sync_batch_plan_status(session, work, "paused")
                session.commit()
        return True
    except JobCancelRequested:
        # Job safely cancelled at checkpoint boundary. Sync ScanJob if applicable under active lease.
        with session_factory() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            now = utcnow()
            if worker_id is not None:
                try:
                    assert_active_worker_lease(session, worker_id, now=now)
                except JobLeaseLost:
                    return False

            work = session.get(WorkJob, work_job_id)
            if work:
                sync_scan_job_status(
                    session,
                    work,
                    "cancelled",
                    finished_at=now,
                    error_text="Cancelled by user",
                    cleanup_partial_results=True,
                )
                sync_batch_plan_status(
                    session,
                    work,
                    "cancelled",
                    finished_at=now,
                    error_text="Cancelled by user",
                )
                session.commit()
        return True
    except JobLeaseLost:
        # Worker lease lost; another worker may have taken ownership or recovered this job.
        # Surrender immediately without mutating WorkJob status or database.
        return False
    except Exception as exc:
        if handler_finished and _is_db_busy(exc):
            # The work itself finished; only the closing bookkeeping could not
            # be written. Recording a failure here would mark a finished job
            # failed (and clear a finished scan's results). Leave it to
            # recovery, as when the lease is lost.
            logger.error(
                "Job #%s finished but its completion could not be recorded (database busy): %s",
                work_job_id,
                exc,
            )
            return False
        if _is_db_busy(exc):
            logger.warning("Job #%s finalization hit a busy database: %s", work_job_id, exc)
        def _record_failure() -> bool | None:
            with session_factory() as session:
                session.execute(text("BEGIN IMMEDIATE"))
                now = utcnow()
                if worker_id is not None:
                    try:
                        assert_active_worker_lease(session, worker_id, now=now)
                    except JobLeaseLost:
                        # Stale worker MUST NOT mutate database!
                        return False

                work = session.get(WorkJob, work_job_id)
                if work and work.status not in (JobState.CANCELLED.value, JobState.PAUSED.value):
                    from app.tasks.batch_recycle import mark_interrupted_native_recycle

                    if mark_interrupted_native_recycle(work):
                        sync_batch_plan_status(session, work, "paused")
                        log_task_event(session, job_id=work_job_id, event_type="paused",
                                       message=work.progress_message, level="warning")
                        session.commit()
                        return True
                    work.status = JobState.FAILED.value
                    work.finished_at = now
                    work.error_text = str(exc)
                    work.error_code = getattr(exc, "error_code", "EXECUTION_ERROR")
                    log_task_event(
                        session,
                        job_id=work_job_id,
                        event_type="failed",
                        message=f"Job #{work_job_id} failed: {exc}",
                        level="error",
                        context={"error": str(exc)},
                    )
                    sync_scan_job_status(
                        session,
                        work,
                        "failed",
                        finished_at=now,
                        error_text=str(exc),
                        cleanup_partial_results=True,
                    )
                    sync_batch_plan_status(
                        session,
                        work,
                        "failed",
                        finished_at=now,
                        error_text=str(exc),
                    )
                    session.commit()
            return None

        outcome = _retry_on_db_busy(_record_failure)
        if outcome is not None:
            return outcome
        return False


class WorkerHeartbeatThread(threading.Thread):
    def __init__(
        self,
        engine: Any,
        session_factory: sessionmaker,
        worker_id: str,
        interval: float = 10.0,
        stop_event: threading.Event | None = None,
        lease_lost_event: threading.Event | None = None,
    ):
        super().__init__(name="WorkerHeartbeat", daemon=True)
        self.engine = engine
        self.session_factory = session_factory
        self.worker_id = worker_id
        self.interval = interval
        self.stop_event = stop_event or threading.Event()
        self.lease_lost_event = lease_lost_event

    def run(self) -> None:
        # SQLITE_BUSY is not a proof of lost ownership: retry quickly instead
        # of waiting another full heartbeat interval. Every real renewal still
        # checks the original 30s lease limit; no expired owner is resurrected.
        retry_interval = max(0.05, min(1.0, self.interval / 3.0))
        wait_seconds = self.interval
        contention_since: float | None = None
        last_busy_log_at = 0.0
        denial_reported = False
        while not self.stop_event.wait(wait_seconds):
            try:
                renewed = update_worker_heartbeat(
                    self.engine, self.session_factory,
                    worker_id=self.worker_id, raise_on_busy=True,
                )
                if not renewed:
                    if not denial_reported:
                        logger.warning(
                            "Worker %s heartbeat rejected: not current owner or lease expired; "
                            "task lease fencing remains active",
                            self.worker_id,
                        )
                    denial_reported = True
                    if self.lease_lost_event is not None:
                        self.lease_lost_event.set()
                else:
                    denial_reported = False
                    if contention_since is not None:
                        logger.info(
                            "Worker %s heartbeat resumed after %.2fs of SQLite writer contention",
                            self.worker_id, time.monotonic() - contention_since,
                        )
                contention_since = None
                wait_seconds = self.interval
            except WorkerHeartbeatDatabaseBusy:
                now = time.monotonic()
                if contention_since is None:
                    contention_since = now
                if now - last_busy_log_at >= 5.0:
                    logger.warning(
                        "Worker %s heartbeat waiting on SQLite writer (%.2fs elapsed); "
                        "will retry promptly, without extending lease",
                        self.worker_id, now - contention_since,
                    )
                    last_busy_log_at = now
                wait_seconds = retry_interval
            except Exception:
                # Unexpected errors are observable and the next heartbeat still
                # enforces the lease fence; never silently hide failures.
                logger.exception("Worker %s heartbeat thread raised an error", self.worker_id)
                wait_seconds = retry_interval


def recover_running_jobs(settings: Settings) -> int:
    """Legacy compatibility function for recovering running jobs on startup."""
    engine, SessionLocal = create_engine_and_session(settings.database_path)
    init_db(
        engine,
        db_path=settings.database_path,
        backups_dir=settings.backups_dir,
        initial_admin_username=settings.initial_admin_username,
        initial_admin_password=settings.initial_admin_password,
    )
    worker_id = generate_worker_id()
    if acquire_worker_ownership(engine, SessionLocal, worker_id=worker_id):
        stats = recover_interrupted_jobs(engine, SessionLocal, worker_id=worker_id)
        return stats["recovered_requeued"] + stats["failed_interrupted"] + stats["cancelled"]
    return 0


def _cleanup_transaction_residue_after_recovery(
    settings: Settings,
    session_factory: sessionmaker,
    worker_id: str,
) -> None:
    """Best-effort retirement of NFC-owned terminal transaction metadata."""
    try:
        from app.quarantine.transaction_residue import cleanup_terminal_transaction_residue

        stats = cleanup_terminal_transaction_residue(
            settings=settings,
            session_factory=session_factory,
            worker_id=worker_id,
        )
        if any(stats.values()):
            logger.info("Retired terminal transaction residue: %s", stats)
    except Exception:
        # Residue cleanup is maintenance only. Unknown or unsafe artifacts are
        # intentionally retained; a cleanup failure must never stop the Worker.
        logger.exception("Terminal transaction residue cleanup failed closed")


def _cleanup_archive_after_recovery(settings: Settings, session_factory: sessionmaker, worker_id: str) -> None:
    """Finish only registered archive staging cleanup after Worker lease recovery."""
    try:
        from app.archive_recovery.integration import cleanup_recovery_after_worker_restart
        cleanup_recovery_after_worker_restart(settings, session_factory, worker_id)
    except Exception:
        logger.exception("Archive recovery temporary cleanup failed closed")


def worker_loop(
    settings: Settings | None = None,
    *,
    poll_seconds: float = 2.0,
    heartbeat_interval: float = 10.0,
    stop_event: threading.Event | None = None,
) -> None:
    settings = settings or get_settings()
    engine, SessionLocal = create_engine_and_session(settings.database_path)
    init_db(
        engine,
        db_path=settings.database_path,
        backups_dir=settings.backups_dir,
        initial_admin_username=settings.initial_admin_username,
        initial_admin_password=settings.initial_admin_password,
    )

    worker_id = generate_worker_id()
    stop_event = stop_event or threading.Event()
    heartbeat_stop_event = threading.Event()
    lease_lost_event = threading.Event()

    def _sig_handler(signum, frame):
        if stop_event:
            stop_event.set()

    try:
        signal.signal(signal.SIGTERM, _sig_handler)
        signal.signal(signal.SIGINT, _sig_handler)
    except (ValueError, AttributeError):
        pass

    acquired = acquire_worker_ownership(engine, SessionLocal, worker_id=worker_id)
    logger.info(
        "Worker started worker_id=%s pid=%s owner_acquired=%s "
        "heartbeat_interval=%.2fs lease_timeout=30s",
        worker_id, os.getpid(), acquired, heartbeat_interval,
    )

    heartbeat_thread = WorkerHeartbeatThread(
        engine,
        SessionLocal,
        worker_id=worker_id,
        interval=heartbeat_interval,
        # Keep heartbeats alive while the current task unwinds after SIGTERM.
        # Stop the heartbeat only when the main Worker loop actually exits.
        stop_event=heartbeat_stop_event,
        lease_lost_event=lease_lost_event,
    )
    heartbeat_thread.start()

    if acquired:
        stats = recover_interrupted_jobs(engine, SessionLocal, worker_id=worker_id)
        if any(stats.values()):
            logger.warning("Worker %s recovered interrupted tasks: %s", worker_id, stats)
        _cleanup_transaction_residue_after_recovery(settings, SessionLocal, worker_id)
        _cleanup_archive_after_recovery(settings, SessionLocal, worker_id)

    last_scheduler_tick_minute = None
    next_report_cleanup = 0.0
    next_report_marker_prune = 0.0
    next_history_archive = 0.0
    next_idle_maintenance = 0.0
    space_recovery_available = True
    auto_archive = getattr(settings, "history_archive_auto_enabled", False)

    def fence_reports():
        renew_and_assert_worker_lease(SessionLocal, worker_id)

    def fence_maintenance(session):
        assert_active_worker_lease(session, worker_id, now=utcnow())

    try:
        while True:
            if stop_event.is_set():
                break

            if lease_lost_event.is_set():
                logger.warning(
                    "Worker %s released task ownership after a confirmed lease denial; "
                    "new ownership must be acquired before any further work",
                    worker_id,
                )
                acquired = False
                lease_lost_event.clear()

            if not acquired:
                acquired = acquire_worker_ownership(engine, SessionLocal, worker_id=worker_id)
                if not acquired:
                    time.sleep(poll_seconds)
                    continue
                stats = recover_interrupted_jobs(engine, SessionLocal, worker_id=worker_id)
                if any(stats.values()):
                    logger.warning("Worker %s recovered interrupted tasks: %s", worker_id, stats)
                _cleanup_transaction_residue_after_recovery(settings, SessionLocal, worker_id)
                _cleanup_archive_after_recovery(settings, SessionLocal, worker_id)

            scheduler_now = utcnow()
            scheduler_minute = scheduler_now.replace(second=0, microsecond=0)
            if scheduler_minute != last_scheduler_tick_minute:
                # The Worker owns ticking; API processes never start a scheduler
                # background timer. A failed tick must remain retryable during
                # the same UTC minute: ScheduleRun's unique slot identity is the
                # durable duplicate-dispatch fence.
                try:
                    run_scheduler_tick(
                        SessionLocal,
                        settings,
                        owner=worker_id,
                        now_utc=scheduler_now,
                    )
                except Exception:
                    # Scheduler failure is fail-closed for dispatch and must not
                    # terminate the existing WorkJob worker loop. Do not mark
                    # this minute complete so the next loop can retry it.
                    logger.exception(
                        "Scheduler tick failed for %s; retrying within the current minute",
                        scheduler_minute.isoformat(),
                    )
                else:
                    last_scheduler_tick_minute = scheduler_minute

            if time.monotonic() >= next_report_cleanup:
                from app.batch.organizer_report_cleanup import process_pending_reports, prune_missing_report_markers

                try:
                    process_pending_reports(SessionLocal, settings, fence_reports)
                    if time.monotonic() >= next_report_marker_prune:
                        next_report_marker_prune = time.monotonic() + 30
                        prune_missing_report_markers(SessionLocal, settings, fence_reports)
                except JobLeaseLost:
                    acquired = False
                    continue
                except Exception:
                    logger.exception("Organizer report cleanup will retry")
                next_report_cleanup = time.monotonic() + poll_seconds

            if auto_archive and time.monotonic() >= next_history_archive:
                archive_delay = 3600
                try:
                    archived = archive_history_batch(
                        settings, SessionLocal, "operation_journal", fence=fence_maintenance,
                    )
                except JobLeaseLost:
                    acquired = False
                    continue
                except MaintenanceConflict:
                    archive_delay = 60
                except (OperationalError, OSError, ValueError):
                    logger.exception("Operation journal archive batch failed")
                    archive_delay = 60
                else:
                    if archived["rows"]:
                        logger.info("Archived %s operation journal rows", archived["rows"])
                        archive_delay = 60
                next_history_archive = time.monotonic() + archive_delay

            try:
                claimed_id = claim_next_job(engine, SessionLocal, worker_id=worker_id)
            except JobLeaseLost:
                acquired = False
                continue

            if claimed_id is None:
                if time.monotonic() >= next_idle_maintenance:
                    next_idle_maintenance = time.monotonic() + 60
                    try:
                        remove_verified_maintenance_backups(settings.backups_dir)
                    except OSError:
                        logger.exception("Verified temporary backup cleanup will retry")
                    try:
                        purged = purge_dismissed_organizer_logs(
                            SessionLocal, settings, fence=fence_maintenance,
                        )
                        if purged["rows"]:
                            logger.info("Purged %s log rows for dismissed organizer tasks", purged["rows"])
                        if space_recovery_available:
                            reclaim_idle_database_space(
                                settings.database_path, fence=fence_reports,
                            )
                    except JobLeaseLost:
                        acquired = False
                        continue
                    except MaintenanceRecoveryRequired:
                        space_recovery_available = False
                        logger.exception("Database space recovery requires inspection")
                    except (MaintenanceConflict, OperationalError, sqlite3.Error, OSError, ValueError):
                        logger.exception("Idle database maintenance will retry")
                time.sleep(poll_seconds)
                continue

            try:
                success = process_work_job(
                    settings,
                    claimed_id,
                    session_factory=SessionLocal,
                    engine=engine,
                    worker_id=worker_id,
                )
                if success is False:
                    acquired = False
                else:
                    # Retire completed metadata while the lease is still ours;
                    # later purge/move jobs may already have removed its target.
                    _cleanup_transaction_residue_after_recovery(settings, SessionLocal, worker_id)
            except JobLeaseLost:
                acquired = False
            except Exception:
                # Individual job failures do not terminate the worker container,
                # but they must be visible: an exception that escaped
                # process_work_job usually means its failure bookkeeping also
                # failed, and the job may still be marked running. Drop
                # ownership so the next acquisition runs interrupted-job
                # recovery for it.
                logger.exception("Worker %s failed while processing job #%s", worker_id, claimed_id)
                acquired = False
    finally:
        logger.info("Worker stopping worker_id=%s pid=%s", worker_id, os.getpid())
        try:
            from app.scheduler.service import release_scheduler_lease

            release_scheduler_lease(SessionLocal, worker_id)
        except Exception:
            logger.warning("Could not release scheduler lease on shutdown", exc_info=True)
        stop_event.set()
        heartbeat_stop_event.set()
        heartbeat_thread.join(timeout=1.0)


if __name__ == "__main__":
    # Keep normal application logs at WARNING, but record Worker lifecycle
    # events and successful heartbeat recovery at INFO for NAS diagnostics.
    logging.basicConfig(
        level=logging.WARNING,
        format="%(asctime)s %(levelname)s [%(name)s] %(message)s",
    )
    logger.setLevel(logging.INFO)
    worker_loop()
