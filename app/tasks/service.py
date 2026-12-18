from datetime import datetime
import inspect
import json
from typing import Any, Literal
from sqlalchemy import Integer, String, case, cast, delete, func, or_, select, text
from sqlalchemy.orm import Session, aliased, sessionmaker

from app.batch.album_organizer_scope import ALBUM_BATCH_KIND, ALBUM_PREVIEW_KIND
from app.batch.organizer_report_cleanup import (
    RESULT as ORGANIZER_RESULT_EVENT, archived_result, is_report_task, preview_unavailable,
    report_reclaimed, report_task_filter, request_report_cleanup,
)
from app.config import Settings
from app.exceptions import StateConflictError
from app.maintenance.task_journal_cleanup import purge_released_task_journals, remember_task_journals
from app.media_dedupe import EXECUTE_KIND as MEDIA_EXECUTE, MEDIA_TASKS
from app.media_dedupe.cleanup import clear_media_tasks, clear_preview_cache
from app.models import BatchPlan, BatchPlanItem, ScanJob, TaskEvent, WorkJob, WorkerState, utcnow
from app.tasks.handlers import get_job_capabilities
from app.tasks.history import history_description, history_match, history_scopes
from app.tasks.logging import log_task_event
from app.tasks.recovery import compute_worker_status
from app.tasks.recycle_review import authorize_staging_recovery, record_reviewed_recycle, reviewable_recycle_intent
from app.tasks.state_machine import (
    JobState,
    JobTransitionError,
    TERMINAL_STATES,
    validate_transition,
)
from app.tasks.sync import sync_batch_plan_status, sync_scan_job_status
from app.workflows.quick_run import QUICK_RUN_KIND

RETRY_WHITELISTS: dict[str, set[str]] = {
    "index-root": {"root", "workflow_index_preparation", "workflow_index_identity"},
    "fclones-scan": {
        "scan_job_id",
        "roots",
        "isolate",
        "min_size",
        "name_patterns",
        "exclude_patterns",
    },
    "batch-plan-execute": {"plan_id"},
    "media-analysis": {"root_keys"},
}

_ORGANIZER_PREVIEW = "media-organizer-preview"
_ORGANIZER_BATCH = "media-organizer-batch"
_LEGACY_ORGANIZER_HISTORY = ("media-organizer-execute", "media-organizer-cleanup")
_NEW_ORGANIZER_TASKS = (_ORGANIZER_PREVIEW, _ORGANIZER_BATCH, ALBUM_PREVIEW_KIND, ALBUM_BATCH_KIND)
_ORGANIZER_TASKS = (*_NEW_ORGANIZER_TASKS, *_LEGACY_ORGANIZER_HISTORY)


# Job kinds whose queued/paused jobs can be cancelled even though the running
# handler cannot be interrupted. Their progress is derived from the WorkJob
# itself, so dropping a job that never started leaves nothing behind.
_CANCEL_WHILE_WAITING_KINDS = frozenset({"index-root"})

def _task_capabilities(kind: str) -> dict[str, bool]:
    caps = get_job_capabilities(kind)
    if kind in _LEGACY_ORGANIZER_HISTORY:
        return dict.fromkeys(caps, False)
    if kind in _NEW_ORGANIZER_TASKS:
        caps["supports_retry"] = False
    return caps


def _task_json(raw: str | None) -> dict:
    try:
        data = json.loads(raw or "{}")
    except (TypeError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def public_task_id(job: WorkJob) -> int | str:
    """Keep exact IDs for workflows, organizers, and recycle routing."""
    if job.kind in (*_NEW_ORGANIZER_TASKS, QUICK_RUN_KIND, *MEDIA_TASKS):
        return str(job.id)
    if job.kind == "batch-plan-execute":
        state = _task_json(job.state_json)
        if (
            "workflow_quick_run_job_id" in state or "recycle_destination" in state
            or "recycle" in _task_json(job.checkpoint_json)
        ):
            return str(job.id)
    if job.kind == "index-root" and _task_json(job.state_json).get("workflow_index_preparation") is True:
        return str(job.id)
    return job.id


def _recycle_decision_pending(job: WorkJob) -> bool:
    """Fence generic task controls while a recycle decision or outcome is pending."""
    if job.kind != "batch-plan-execute":
        return False
    recycle = _task_json(job.checkpoint_json).get("recycle")
    return isinstance(recycle, dict) and (
        recycle.get("status") in ("awaiting", "uncertain") or isinstance(recycle.get("intent"), dict)
    )


def pending_recycle_intent_filter():
    """Hold a batch task with durable intent independently of its job status."""
    checkpoint = case((func.json_valid(WorkJob.checkpoint_json), WorkJob.checkpoint_json), else_="{}")
    return (WorkJob.kind == "batch-plan-execute") & (
        func.coalesce(func.json_type(checkpoint, "$.recycle.intent"), "") == "object"
    )


def _require_generic_task_control(job: WorkJob) -> None:
    if _recycle_decision_pending(job):
        raise StateConflictError("此任务正在等待确认回收去向或回收结果")


def _public_checkpoint(job: WorkJob) -> dict:
    """Expose recycle status without leaking the internal dispatch witness."""
    checkpoint = _organizer_context(job, _task_json(job.checkpoint_json))
    if job.kind == MEDIA_EXECUTE:
        checkpoint.pop("intent", None)
    recycle = checkpoint.get("recycle")
    if job.kind == "batch-plan-execute" and isinstance(recycle, dict):
        public_recycle = {key: value for key, value in recycle.items() if key not in {"intent", "binding"}}
        intent = recycle.get("intent")
        staging = isinstance(intent, dict) and intent.get("phase") == "staging"
        if staging and recycle.get("status") == "uncertain":
            public_recycle["staging_pending"] = True
        if job.status == JobState.PAUSED.value:
            phase = "staging" if staging else "dispatched"
            if evidence := reviewable_recycle_intent(recycle, phase=phase):
                public_recycle["staging_recovery_available" if staging else "review_available"] = True
                public_recycle.update(review_remote_path=evidence["remote_path"], review_token=evidence["review_token"])
        checkpoint["recycle"] = public_recycle
    return checkpoint


def _organizer_context(job: WorkJob, data: dict) -> dict:
    """Keep confirmations private and preserve exact IDs for current organizer jobs."""
    if job.kind == MEDIA_EXECUTE:
        return {key: value for key, value in data.items() if key not in {"digest", "media_plan_id", "requested_by_user_id"}}
    if job.kind not in _ORGANIZER_TASKS:
        return data
    return {
        key: str(value) if (job.kind in _NEW_ORGANIZER_TASKS
                            and key.endswith("_job_id") and type(value) is int) else value
        for key, value in data.items()
        if key not in ("confirmation", "recovery_confirmation", "confirmation_tokens", "plan_checksum")
    }


def _organizer_page_results(session: Session, jobs: list[WorkJob]) -> dict[int, dict]:
    """Collect result counts for this page without opening individual report files."""
    outcomes = ("success", "conflict", "skipped", "failed")
    batches = {job.id: job for job in jobs if job.kind == _ORGANIZER_BATCH
               and job.status == JobState.COMPLETED.value and is_report_task(job)}
    results = {}
    for job_id, job in batches.items():
        summary = archived_result(job)
        if isinstance(summary, dict) and all(type(summary.get(f"{key}_count")) is int for key in outcomes):
            results[job_id] = {f"{key}_count": summary[f"{key}_count"] for key in outcomes}
            results[job_id]["conflicts_available"] = False

    live_ids = batches.keys() - results.keys()
    if live_ids:
        contexts = case((func.json_valid(TaskEvent.context_json), TaskEvent.context_json), else_="{}")
        outcome = func.json_extract(contexts, "$.status")
        for job_id, state, count in session.execute(
            select(TaskEvent.job_id, outcome, func.count()).where(
                TaskEvent.job_id.in_(live_ids), TaskEvent.event_type == ORGANIZER_RESULT_EVENT, outcome.in_(outcomes),
            ).group_by(TaskEvent.job_id, outcome)
        ):
            summary = results.setdefault(job_id, dict.fromkeys((f"{key}_count" for key in outcomes), 0))
            summary[f"{state}_count"] = count
        for job_id in live_ids & results.keys():
            results[job_id]["conflicts_available"] = bool(results[job_id]["conflict_count"]) and not report_reclaimed(batches[job_id])
    return results


def _preserved_organizer_history():
    """Retain historical approvals and preview evidence used by a saved batch report."""
    batch = aliased(WorkJob)
    referenced_preview = select(batch.id).where(
        batch.kind == _ORGANIZER_BATCH,
        func.json_extract(batch.state_json, "$.preview_job_id") == WorkJob.id,
    ).exists()
    album_preview = select(batch.id).where(
        batch.kind == ALBUM_BATCH_KIND,
        func.json_extract(batch.state_json, "$.preview_job_id") == cast(WorkJob.id, String),
    ).exists()
    return or_(
        WorkJob.kind.in_(MEDIA_TASKS),
        WorkJob.kind.in_((*_LEGACY_ORGANIZER_HISTORY, _ORGANIZER_BATCH, ALBUM_BATCH_KIND)),
        (WorkJob.kind == _ORGANIZER_PREVIEW) & referenced_preview,
        (WorkJob.kind == ALBUM_PREVIEW_KIND) & album_preview,
    )


def _dismiss_task(job: WorkJob) -> bool:
    checkpoint = _task_json(job.checkpoint_json)
    if checkpoint.get("_task_queue_dismissed") == 1:
        return False
    checkpoint["_task_queue_dismissed"] = True
    job.checkpoint_json = json.dumps(checkpoint, ensure_ascii=False)
    return True


def filter_retry_payload(kind: str, state_json: str | None) -> str:
    if not state_json:
        return "{}"
    try:
        data = json.loads(state_json)
        if not isinstance(data, dict):
            return "{}"
    except Exception:
        return "{}"

    allowed = RETRY_WHITELISTS.get(kind)
    if allowed is not None:
        filtered = {k: v for k, v in data.items() if k in allowed}
    else:
        denied = {
            "allow_mutation",
            "allow_delete",
            "authorization",
            "auth",
            "token",
            "password",
            "secret",
            "unexpected",
        }
        filtered = {k: v for k, v in data.items() if k.lower() not in denied}
    return json.dumps(filtered, ensure_ascii=False)


def format_task(job: WorkJob) -> dict:
    caps = _task_capabilities(job.kind)
    if (
        job.kind in _CANCEL_WHILE_WAITING_KINDS
        and job.status in (JobState.QUEUED.value, JobState.PAUSED.value)
    ):
        caps = {**caps, "supports_cancel": True}
    if _recycle_decision_pending(job):
        caps = dict.fromkeys(caps, False)
    curr = job.progress_current or 0
    tot = job.progress_total or 0
    percent = round((curr / tot) * 100, 1) if tot > 0 else None
    if percent is not None:
        percent = min(100.0, max(0.0, percent))

    return {
        "id": public_task_id(job),
        "job_type": job.kind,
        "status": job.status,
        "pause_requested": job.status == JobState.RUNNING.value and job.pause_requested_at is not None,
        "capabilities": caps,
        "progress": {
            "current": curr,
            "total": tot,
            "message": job.progress_message,
            "percent": percent,
        },
        "created_at": job.created_at.isoformat() if job.created_at else None,
        "started_at": job.started_at.isoformat() if job.started_at else None,
        "finished_at": job.finished_at.isoformat() if job.finished_at else None,
        "heartbeat_at": job.heartbeat_at.isoformat() if job.heartbeat_at else None,
        "error": job.error_text,
        "error_code": job.error_code,
        "retry_of": str(job.retry_of) if job.kind in _NEW_ORGANIZER_TASKS and job.retry_of is not None else job.retry_of,
    }


def _visible_queue_task():
    """Keep tasks retained only for recovery out of operator-facing lists."""
    checkpoint = case((func.json_valid(WorkJob.checkpoint_json), WorkJob.checkpoint_json), else_="{}")
    return func.coalesce(func.json_extract(checkpoint, "$._task_queue_dismissed"), 0) != 1


def atomic_task_transition(
    session_factory: sessionmaker,
    task_id: int,
    transition_fn: Any,
) -> Any:
    """
    Execute a Task state transition under an atomic BEGIN IMMEDIATE write transaction.
    Ensures:
    1. The SQLite writer lock is obtained BEFORE reading the WorkJob state.
    2. transaction_now = utcnow() is sampled immediately AFTER acquiring the writer lock.
    3. The WorkJob is reloaded from fresh database state.
    4. Any validation occurs against current database truth, preventing stale in-memory
       ORM states or concurrent worker completions from being overwritten.
    """
    with session_factory() as session:
        session.execute(text("BEGIN IMMEDIATE"))
        transaction_now = utcnow()
        job = session.get(WorkJob, task_id)
        if job is None:
            raise KeyError(task_id)
        sig = inspect.signature(transition_fn)
        if len(sig.parameters) >= 3 or any(p.kind == inspect.Parameter.VAR_POSITIONAL for p in sig.parameters.values()):
            result = transition_fn(session, job, transaction_now)
        else:
            result = transition_fn(session, job)
        session.commit()
        return result


class TaskService:
    def __init__(self, session_factory: sessionmaker, *, report_settings: Settings | None = None):
        self.SessionLocal = session_factory
        self.report_settings = report_settings

    def list_tasks(
        self,
        *,
        page: int = 1,
        page_size: int = 50,
        status: str | None = None,
        job_type: str | None = None,
        keyword: str | None = None,
        include_organizer_results: bool = False,
    ) -> dict:
        page = max(1, int(page))
        page_size = min(500, max(1, int(page_size)))
        offset = (page - 1) * page_size
        history = keyword is not None
        description = history_description() if history else None
        scopes = history_scopes(self.report_settings) if history and include_organizer_results and self.report_settings else None

        with self.SessionLocal() as session:
            if include_organizer_results or history:
                session.execute(text("BEGIN"))

            # A dismissed failed media-package execution remains durable for recovery,
            # but is no longer part of the user-facing task queue.
            filters = [_visible_queue_task()]
            if not include_organizer_results:
                filters.append(WorkJob.kind.not_in(MEDIA_TASKS))
            if status:
                filters.append(WorkJob.status == status)
            if job_type:
                filters.append(WorkJob.kind == job_type)
            if keyword and keyword.strip():
                filters.append(history_match(keyword.strip(), description, scopes))

            stmt = select(WorkJob).where(*filters)
            if history:
                updated = func.coalesce(WorkJob.finished_at, WorkJob.heartbeat_at, WorkJob.started_at, WorkJob.created_at)
                stmt = stmt.order_by(updated.desc()).add_columns(description)
            if scopes is not None:
                paths_json = scopes.with_only_columns(func.json_group_array(scopes.selected_columns[0])).scalar_subquery()
                stmt = stmt.add_columns(paths_json)

            total = session.scalar(select(func.count(WorkJob.id)).where(*filters)) or 0
            rows = session.execute(stmt.order_by(WorkJob.id.desc()).limit(page_size).offset(offset)).all()
            organizer_results = _organizer_page_results(session, [row[0] for row in rows]) if include_organizer_results else {}
            items = []
            for job, *history_fields in rows:
                item = format_task(job)
                if job.id in organizer_results:
                    item["organizer_result"] = organizer_results[job.id]
                if history:
                    item["id"] = str(job.id)
                    item["retry_of"] = str(job.retry_of) if job.retry_of is not None else None
                    if history_fields[0]:
                        item["history_description"] = history_fields[0]
                    if scopes is not None and (paths := json.loads(history_fields[1] or "[]")):
                        item["history_scopes"] = paths
                items.append(item)

            return {
                "items": items,
                "page": page,
                "page_size": page_size,
                "total": total,
            }

    def list_active_queue(self, *, include_scopes: bool) -> dict:
        """Read a bounded, consistent queue snapshot without exposing task payloads."""
        from app.batch.media_organizer_jobs import PREVIEW_PHASE_LABELS, PREVIEW_PROGRESS_KEY

        filters = (WorkJob.status.in_(("queued", "running", "cancel_requested")), _visible_queue_task())
        if not include_scopes:
            filters += (WorkJob.kind.not_in(MEDIA_TASKS),)
        stmt = select(WorkJob).where(*filters).order_by(WorkJob.status == "queued", WorkJob.id).limit(20)
        if include_scopes and self.report_settings:
            stmt = stmt.add_columns(history_scopes(self.report_settings).limit(1).scalar_subquery())

        with self.SessionLocal() as session:
            session.execute(text("BEGIN"))
            total = session.scalar(select(func.count(WorkJob.id)).where(*filters)) or 0
            items = []
            for job, *scopes in session.execute(stmt):
                formatted = format_task(job)
                task = {
                    "id": str(job.id), "job_type": job.kind, "status": job.status,
                    "progress": {key: formatted["progress"][key] for key in ("current", "total", "percent")},
                }
                if scopes and scopes[0]:
                    task["directory"] = scopes[0]
                if job.kind == _ORGANIZER_PREVIEW and job.status == "running":
                    scan = _task_json(job.checkpoint_json).get(PREVIEW_PROGRESS_KEY)
                    phase = scan.get("phase") if isinstance(scan, dict) else None
                    if isinstance(phase, str) and phase in PREVIEW_PHASE_LABELS:
                        task["scan_phase"] = phase
                items.append(task)
        return {"items": items, "total": total}

    def get_task_detail(self, task_id: int) -> dict:
        with self.SessionLocal() as session:
            job = session.get(WorkJob, task_id)
            if job is None or preview_unavailable(job):
                raise KeyError(task_id)

            data = format_task(job)
            data["checkpoint"] = _public_checkpoint(job)
            data["payload"] = _organizer_context(job, _task_json(job.state_json))
            if job.kind == "archive-recovery":
                # A one-time tmpfs reference is a secret capability, not task UI data.
                data["payload"].pop("secret_token", None)
            return data

    def latest_workflow_run(self, workflow_id: int) -> dict | None:
        """Read the latest workflow task or its execution child without exposing inputs."""
        with self.SessionLocal() as session:
            state = case((func.json_valid(WorkJob.state_json) == 1, WorkJob.state_json), else_="{}")
            job = session.scalar(select(WorkJob).where(
                WorkJob.kind.in_(("workflow-scheduled", QUICK_RUN_KIND)),
                func.json_extract(state, "$.workflow_id").in_((workflow_id, str(workflow_id))),
            ).order_by(WorkJob.id.desc()).limit(1))
            if job is not None and job.kind == QUICK_RUN_KIND:
                child_id = _task_json(job.checkpoint_json).get("execution_job_id")
                if isinstance(child_id, str) and child_id.isdecimal():
                    child = session.get(WorkJob, int(child_id))
                    if (child is not None and child.kind == "batch-plan-execute" and
                            _task_json(child.state_json).get("workflow_quick_run_job_id") == str(job.id)):
                        job = child
            return {**format_task(job), "id": str(job.id)} if job else None

    def pause_task(self, task_id: int) -> dict:
        def _transition(session: Session, job: WorkJob, now: datetime):
            _require_generic_task_control(job)
            caps = _task_capabilities(job.kind)
            if not caps.get("supports_pause", False):
                raise ValueError("Job type does not support pause")

            if job.status == JobState.PAUSED.value:
                return format_task(job)

            if job.status in TERMINAL_STATES or job.status == JobState.CANCEL_REQUESTED.value:
                raise ValueError(f"Cannot pause job in status '{job.status}'")

            if job.status == JobState.QUEUED.value:
                validate_transition(job.status, JobState.PAUSED.value)
                job.status = JobState.PAUSED.value
                log_task_event(
                    session,
                    job_id=task_id,
                    event_type="paused",
                    message="Job paused while queued",
                    level="info",
                    timestamp=now,
                )
                return format_task(job)

            if job.status == JobState.RUNNING.value:
                if job.pause_requested_at is not None:
                    return format_task(job)
                job.pause_requested_at = now
                log_task_event(
                    session,
                    job_id=task_id,
                    event_type="pause_requested",
                    message="Pause requested by user",
                    level="info",
                    timestamp=now,
                )
                return format_task(job)

            raise ValueError(f"Cannot pause job in status '{job.status}'")

        return atomic_task_transition(self.SessionLocal, task_id, _transition)

    def resume_task(self, task_id: int) -> dict:
        def _transition(session: Session, job: WorkJob, now: datetime):
            _require_generic_task_control(job)
            caps = _task_capabilities(job.kind)
            if not caps.get("supports_resume", False):
                raise ValueError("Job type does not support resume")

            if job.status != JobState.PAUSED.value:
                raise ValueError(f"Only paused jobs can be resumed (current status is '{job.status}')")

            validate_transition(job.status, JobState.QUEUED.value)
            job.status = JobState.QUEUED.value
            job.pause_requested_at = None
            log_task_event(
                session,
                job_id=task_id,
                event_type="resumed",
                message="Job resumed by user, placed back in queue",
                level="info",
                timestamp=now,
            )
            return format_task(job)

        return atomic_task_transition(self.SessionLocal, task_id, _transition)

    def decide_recycle_destination(
        self,
        task_id: int,
        decision: Literal["stop", "quarantine", "review_recycled", "recover_staging"],
        *,
        actor_id: int,
        is_admin: bool,
        review_token: str | None = None,
    ) -> dict:
        """Apply a one-time disposition choice to this paused task."""
        if decision not in ("stop", "quarantine", "review_recycled", "recover_staging"):
            raise ValueError("无效的回收去向选择")

        def _transition(session: Session, job: WorkJob, now: datetime) -> dict:
            if job.kind != "batch-plan-execute":
                raise StateConflictError("此任务不需要选择回收去向")
            state = _task_json(job.state_json)
            owner_id = state.get("requested_by_user_id")
            if not is_admin and (
                type(owner_id) not in (int, str) or str(actor_id) != str(owner_id)
            ):
                raise PermissionError("只有任务发起人或管理员可以确认本次回收去向")

            checkpoint = _task_json(job.checkpoint_json)
            recycle = checkpoint.get("recycle")
            if job.status != JobState.PAUSED.value or not isinstance(recycle, dict):
                raise StateConflictError("此任务当前无法选择回收去向")

            if decision in ("review_recycled", "recover_staging"):
                if self.report_settings is None:
                    raise StateConflictError("无法检查极空间回收配置")
                if decision == "review_recycled":
                    record_reviewed_recycle(session, job, recycle, self.report_settings, review_token=review_token)
                    recycle.pop("intent", None)
                else:
                    authorize_staging_recovery(
                        session, job, recycle, self.report_settings, review_token=review_token,
                    )
            elif recycle.get("status") != "awaiting" or isinstance(recycle.get("intent"), dict):
                raise StateConflictError("此任务当前无法选择回收去向")

            if decision == "quarantine" and self.report_settings is not None and not self.report_settings.allow_mutation:
                raise StateConflictError("文件变更已禁用")

            if decision != "stop":
                validate_transition(job.status, JobState.QUEUED.value)
                job.status = JobState.QUEUED.value
                destination = "quarantine" if decision == "quarantine" else "native"
                job.progress_message = {
                    "quarantine": "本次改用隔离区",
                    "review_recycled": "已确认回收结果，等待继续执行",
                    "recover_staging": "已排队恢复暂存项目",
                }[decision]
                state["recycle_destination"] = destination
                job.state_json = json.dumps(state, ensure_ascii=False)
                if decision != "recover_staging":
                    recycle["status"] = destination
            else:
                validate_transition(job.status, JobState.CANCELLED.value)
                job.status = JobState.CANCELLED.value
                job.finished_at = now
                job.progress_message = "本次任务已终止"
                recycle["status"] = "stopped"
                plan = sync_batch_plan_status(session, job, JobState.CANCELLED.value, finished_at=now)
                if plan is not None and plan.status == "failed":
                    states = set(session.scalars(select(BatchPlanItem.state).where(BatchPlanItem.plan_id == plan.id)))
                    if states <= {"pending", "planned", "validated", "skipped"}:
                        plan.status = "partial" if "skipped" in states else "ready"
            job.pause_requested_at = None
            if decision != "recover_staging":
                recycle.pop("reason", None)
                recycle.pop("pending_file", None)
            job.checkpoint_json = json.dumps(checkpoint, ensure_ascii=False)
            log_task_event(
                session, job_id=job.id, event_type="recycle_decision", message=job.progress_message,
                timestamp=now, context={"decision": decision, "user_id": str(actor_id)},
            )
            return {**format_task(job), "checkpoint": _public_checkpoint(job)}

        return atomic_task_transition(self.SessionLocal, task_id, _transition)

    def cancel_task(self, task_id: int) -> dict:
        def _transition(session: Session, job: WorkJob, now: datetime):
            _require_generic_task_control(job)
            caps = _task_capabilities(job.kind)
            waiting = job.status in (JobState.QUEUED.value, JobState.PAUSED.value)
            # Some handlers cannot stop mid-run, but a job that has not
            # started yet can always be dropped when it owns no other state.
            if not caps.get("supports_cancel", False) and not (
                waiting and job.kind in _CANCEL_WHILE_WAITING_KINDS
            ):
                raise ValueError("Job type does not support cancel")

            if job.status in TERMINAL_STATES:
                raise ValueError(f"Terminal job in state '{job.status}' cannot be cancelled")

            if job.status == JobState.CANCEL_REQUESTED.value:
                return format_task(job)

            if job.status in (JobState.QUEUED.value, JobState.PAUSED.value):
                validate_transition(job.status, JobState.CANCELLED.value)
                job.status = JobState.CANCELLED.value
                job.finished_at = now
                sync_scan_job_status(
                    session,
                    job,
                    "cancelled",
                    finished_at=now,
                    error_text="Cancelled by user",
                    cleanup_partial_results=True,
                )
                sync_batch_plan_status(
                    session,
                    job,
                    "cancelled",
                    finished_at=now,
                    error_text="Cancelled by user",
                )
                log_task_event(
                    session,
                    job_id=task_id,
                    event_type="cancelled",
                    message=f"Job cancelled directly from state '{job.status}'",
                    level="warning",
                    timestamp=now,
                )
                return format_task(job)

            if job.status == JobState.RUNNING.value:
                validate_transition(job.status, JobState.CANCEL_REQUESTED.value)
                job.status = JobState.CANCEL_REQUESTED.value
                job.cancel_requested_at = now
                log_task_event(
                    session,
                    job_id=task_id,
                    event_type="cancel_requested",
                    message="Cancel requested by user",
                    level="warning",
                    timestamp=now,
                )
                return format_task(job)

            raise ValueError(f"Cannot cancel job in state '{job.status}'")

        response = atomic_task_transition(self.SessionLocal, task_id, _transition)
        if response["job_type"] == "archive-recovery" and response["status"] == "cancelled":
            with self.SessionLocal() as session:
                current = session.get(WorkJob, task_id)
                if current is not None:
                    from app.archive_recovery.integration import cleanup_cancelled_queued_recovery
                    cleanup_cancelled_queued_recovery(current.state_json)
        return response

    def retry_task(self, task_id: int, user_id: int | None = None) -> dict:
        def _transition(session: Session, job: WorkJob, now: datetime):
            _require_generic_task_control(job)
            caps = _task_capabilities(job.kind)
            if not caps.get("supports_retry", False):
                raise ValueError("Job type does not support retry")

            if job.status != JobState.FAILED.value:
                raise ValueError(f"Only failed jobs can be retried (current status is '{job.status}')")

            if job.kind == "batch-plan-execute":
                try:
                    payload_data = json.loads(job.state_json or "{}")
                    plan_id = payload_data.get("plan_id")
                except Exception:
                    plan_id = None
                if not plan_id:
                    raise ValueError("Invalid batch-plan-execute job: missing plan_id")

                plan = session.get(BatchPlan, int(plan_id))
                if plan is None:
                    raise ValueError(f"Cannot retry execution: plan #{plan_id} not found")
                if plan.status not in {"ready", "partial"}:
                    raise StateConflictError(
                        f"Cannot retry execution: plan #{plan_id} is in status '{plan.status}', expected 'ready' or 'partial'"
                    )

                active_job = session.scalars(
                    select(WorkJob)
                    .where(
                        WorkJob.kind == "batch-plan-execute",
                        or_(
                            WorkJob.status.in_(("queued", "running", "paused", "cancel_requested")),
                            pending_recycle_intent_filter(),
                        ),
                        func.cast(func.json_extract(WorkJob.state_json, "$.plan_id"), Integer) == int(plan_id),
                    )
                    .order_by(WorkJob.id.desc())
                ).first()
                if active_job is not None:
                    raise ValueError(
                        f"Cannot retry execution: plan #{plan_id} already has an active execution task #{active_job.id} (status: {active_job.status})"
                    )

            # Create new queued job with whitelisted payload, fresh progress/error
            cleaned_state_json = filter_retry_payload(job.kind, job.state_json)
            if user_id is not None:
                try:
                    payload_dict = json.loads(cleaned_state_json)
                    payload_dict["requested_by_user_id"] = user_id
                    cleaned_state_json = json.dumps(payload_dict, ensure_ascii=False)
                except Exception:
                    pass
            new_job = WorkJob(
                kind=job.kind,
                status=JobState.QUEUED.value,
                state_json=cleaned_state_json,
                progress_current=0,
                progress_total=0,
                retry_of=job.id,
                created_at=now,
            )
            session.add(new_job)
            session.flush()

            log_task_event(
                session,
                job_id=job.id,
                event_type="retry_created",
                message=f"Created retry Job #{new_job.id}",
                level="info",
                timestamp=now,
            )
            log_task_event(
                session,
                job_id=new_job.id,
                event_type="queued",
                message=f"Job created as retry of Job #{job.id}",
                level="info",
                timestamp=now,
            )
            return {"job": format_task(new_job), "retry_of": job.id}

        return atomic_task_transition(self.SessionLocal, task_id, _transition)

    def delete_task(self, task_id: int, *, reclaim_reports: bool = True,
                    clear_media_cache: bool = False, clear_media_ignores: bool = False) -> dict:
        def _transition(session: Session, job: WorkJob, *args: Any):
            _require_generic_task_control(job)
            if job.status not in TERMINAL_STATES:
                raise ValueError(f"Only terminal jobs can be deleted (current status is '{job.status}')")
            if job.kind in MEDIA_TASKS:
                if not reclaim_reports:
                    raise ValueError("只有管理员可以清理媒体去重任务")
                return {"deleted": True, "id": public_task_id(job), "media_cleanup": clear_media_tasks(
                    session, target=job, clear_media_cache=clear_media_cache, clear_media_ignores=clear_media_ignores,
                )}
            if self.report_settings is not None and is_report_task(job):
                disposition = (request_report_cleanup(session, job, self.report_settings)
                               if reclaim_reports else "retained_count")
                _dismiss_task(job)
                return {"deleted": True, "id": public_task_id(job), "report_cleanup": {
                    name: int(name == disposition) for name in ("queued_count", "retained_count")
                }}
            if ((job.kind == "media_package-package-execute" and job.status == "failed")
                    or (job.kind in _ORGANIZER_TASKS and session.scalar(select(WorkJob.id).where(
                        WorkJob.id == task_id, _preserved_organizer_history(),
                    )) is not None)):
                _dismiss_task(job)
                return {"deleted": True, "id": public_task_id(job)}

            remember_task_journals(session, [task_id])
            session.execute(delete(TaskEvent).where(TaskEvent.job_id == task_id))
            session.delete(job)
            session.flush()
            purge_released_task_journals(session)
            return {"deleted": True, "id": public_task_id(job)}

        result = atomic_task_transition(self.SessionLocal, task_id, _transition)
        if result.get("media_cleanup"):
            clear_preview_cache()
        return result

    def clear_task_history(self, statuses: list[str] | None = None, *, reclaim_reports: bool = True,
                           clear_media_cache: bool = False, clear_media_ignores: bool = False) -> dict:
        if statuses is None:
            target_statuses = set(TERMINAL_STATES)
        elif len(statuses) == 0:
            raise ValueError("At least one terminal status is required")
        else:
            target_statuses = set(statuses)

        for s in target_statuses:
            if s not in TERMINAL_STATES:
                raise ValueError(f"Cannot clear non-terminal status '{s}'")

        with self.SessionLocal() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            report_counts = {"queued_count": 0, "retained_count": 0}
            report_dismissed = 0
            if self.report_settings is not None:
                jobs = list(session.scalars(select(WorkJob).where(
                    WorkJob.status.in_(target_statuses), report_task_filter(),
                    func.coalesce(func.json_extract(WorkJob.checkpoint_json, "$._task_queue_dismissed"), 0) != 1,
                ).order_by((WorkJob.kind == _ORGANIZER_BATCH).desc())))
                report_dismissed = len(jobs)
                for job in jobs:
                    disposition = (request_report_cleanup(session, job, self.report_settings)
                                   if reclaim_reports else "retained_count")
                    if disposition:
                        report_counts[disposition] += 1
                    _dismiss_task(job)
            media = clear_media_tasks(
                session, statuses=target_statuses,
                clear_media_cache=clear_media_cache, clear_media_ignores=clear_media_ignores,
            ) if reclaim_reports else None
            retain_stmt = select(WorkJob).where(
                WorkJob.status.in_(target_statuses), _preserved_organizer_history(), WorkJob.kind.not_in(MEDIA_TASKS),
            )
            if self.report_settings is not None:
                retain_stmt = retain_stmt.where(~report_task_filter())
            retained = session.scalars(retain_stmt)
            dismissed = sum(_dismiss_task(job) for job in retained)
            deletable = select(WorkJob.id).where(
                WorkJob.status.in_(target_statuses),
                ~_preserved_organizer_history(),
                ~pending_recycle_intent_filter(),
                (WorkJob.kind != "media_package-package-execute") |
                (WorkJob.status != "failed"),
            )
            if self.report_settings is not None:
                deletable = deletable.where(~report_task_filter())
            # Failed media-package execution records retain the only durable
            # link between an interrupted stage and its frozen manifest.
            remember_task_journals(session, deletable)
            result = session.execute(delete(WorkJob).where(WorkJob.id.in_(deletable)))
            purge_released_task_journals(session)
            count = result.rowcount + dismissed + report_dismissed + (media["job_count"] if media else 0)
            session.commit()
        response = {"deleted_count": count, **({"report_cleanup": report_counts} if report_dismissed else {})}
        if media and any(media.values()):
            response["media_cleanup"] = media
            if media["job_count"] or media["fingerprint_count"]:
                clear_preview_cache()
        return response

    def get_task_logs(
        self,
        task_id: int,
        *,
        page: int = 1,
        page_size: int = 50,
        level: str | None = None,
    ) -> dict:
        page = max(1, int(page))
        page_size = min(500, max(1, int(page_size)))
        offset = (page - 1) * page_size

        with self.SessionLocal() as session:
            job = session.get(WorkJob, task_id)
            if job is None:
                raise KeyError(task_id)

            stmt = select(TaskEvent).where(TaskEvent.job_id == task_id)
            count_stmt = select(func.count(TaskEvent.id)).where(TaskEvent.job_id == task_id)

            if level:
                stmt = stmt.where(TaskEvent.level == level)
                count_stmt = count_stmt.where(TaskEvent.level == level)

            total = session.scalar(count_stmt) or 0
            rows = list(session.scalars(stmt.order_by(TaskEvent.id.asc()).limit(page_size).offset(offset)))

            items = []
            for r in rows:
                try:
                    ctx = json.loads(r.context_json or "{}")
                except Exception:
                    ctx = {}
                if job.kind in _ORGANIZER_TASKS:
                    ctx = _organizer_context(job, ctx if isinstance(ctx, dict) else {})
                items.append({
                    "id": r.id,
                    "timestamp": r.timestamp.isoformat() if r.timestamp else None,
                    "level": r.level,
                    "event_type": r.event_type,
                    "message": r.message,
                    "context": ctx,
                })

            return {
                "items": items,
                "page": page,
                "page_size": page_size,
                "total": total,
            }

    def get_worker_status(self) -> dict:
        with self.SessionLocal() as session:
            state = session.get(WorkerState, "default")
            if state is None:
                status, age = compute_worker_status(None)
                return {
                    "status": status,
                    "worker_id": None,
                    "started_at": None,
                    "heartbeat_at": None,
                    "heartbeat_age_seconds": None,
                }

            status, age = compute_worker_status(state.heartbeat_at)
            return {
                "status": status,
                "worker_id": state.worker_id,
                "started_at": state.started_at.isoformat() if state.started_at else None,
                "heartbeat_at": state.heartbeat_at.isoformat() if state.heartbeat_at else None,
                "heartbeat_age_seconds": age,
            }
