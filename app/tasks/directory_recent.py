"""Read the latest accessible execution for a directory in File Workspace."""
from datetime import timezone
import os

from sqlalchemy import String, case, cast, func, or_, select, text
from sqlalchemy.orm import Session, aliased, sessionmaker

from app.batch.file_rename import _open_directory_nofollow
from app.batch.organizer_report_cleanup import BATCH, RESULT, archived_result, report_task_filter
from app.config import Settings
from app.filesystem_overview import inspection_directory
from app.filters.excludes import DEFAULT_EXCLUDE_DIR_NAMES
from app.models import TaskEvent, User, Workflow, WorkJob
from app.path_safety import UnsafePathError
from app.workflows.quick_run import QUICK_RUN_KIND
from app.workflows.quick_run_result import summarize_workflow_quick_run


def _json(column):
    return case((func.json_valid(column), column), else_="{}")


def _in_directory(path, directory: str):
    return or_(path == directory, func.instr(path, directory.rstrip("/") + "/") == 1)


def _organizer_summary(session: Session, job: WorkJob) -> tuple[str, int | None]:
    counts = archived_result(job)
    if not isinstance(counts, dict) or any(type(counts.get(f"{state}_count")) is not int
                                            for state in ("success", "conflict", "failed")):
        outcome = func.json_extract(_json(TaskEvent.context_json), "$.status")
        rows = session.execute(select(outcome, func.count()).where(
            TaskEvent.job_id == job.id, TaskEvent.event_type == RESULT,
            outcome.in_(("success", "conflict", "failed")),
        ).group_by(outcome))
        counts = {f"{state}_count": count for state, count in rows}
    pending = counts.get("conflict_count", 0) + counts.get("failed_count", 0)
    pending += max(job.progress_total - job.progress_current, 0)
    status = job.status
    if pending and (status == "completed" or (status == "failed" and counts.get("success_count"))):
        status = "partial"
    return status, pending if job.progress_total or counts else None


def read_directory_recent_task(
    sessions: sessionmaker, settings: Settings, user: User, requested: str,
) -> dict | None:
    """Select one in-scope task before loading its compact result counts."""
    directory = inspection_directory(requested, settings)
    if str(directory) != requested:
        raise UnsafePathError("Invalid directory inspection location")
    os.close(_open_directory_nofollow(directory))

    state = _json(WorkJob.state_json)
    check = _json(WorkJob.checkpoint_json)
    is_workflow = WorkJob.kind == QUICK_RUN_KIND
    field = case((is_workflow, "$.directory"), else_="$.selection")
    path = func.json_extract(state, field)
    revision_number = func.json_extract(state, "$.revision")
    paths = path.concat("/")
    folded_paths = func.lower(paths)
    child_id = func.json_extract(check, "$.execution_job_id")
    child = aliased(WorkJob)
    has_execution = select(child.id).where(child.id == child_id, child.kind == "batch-plan-execute").exists()
    access = [is_workflow & (func.json_extract(state, "$.requested_by_user_id") == str(user.id))
              & (func.json_type(state, "$.revision") == "integer") & (revision_number >= 1)
              & or_(child_id.is_(None), has_execution)]
    if user.role == "admin":
        preview_id = cast(func.json_extract(state, "$.preview_job_id"), String)
        access.append((WorkJob.kind == BATCH) & report_task_filter()
                      & func.substr(preview_id, 1, 1).between("1", "9") & ~preview_id.op("GLOB")("*[^0-9]*"))

    with sessions() as session:
        session.execute(text("BEGIN"))
        # Keep membership literal and case sensitive, including wildcard characters in filenames.
        row = session.execute(select(WorkJob, path, func.json_extract(state, "$.workflow_id"), revision_number).where(
            WorkJob.kind.in_((BATCH, QUICK_RUN_KIND)), or_(*access),
            func.coalesce(func.json_extract(check, "$._task_queue_dismissed"), 0) != 1,
            func.json_type(state, field) == "text", _in_directory(path, requested),
            func.instr(path, "\x00") == 0, func.instr(paths, "/../") == 0, func.instr(paths, "/./") == 0,
            or_(path == "/", func.instr(paths, "//") == 0), func.instr(folded_paths, "/.nfc-") == 0,
            *(func.instr(folded_paths, f"/{name.lower()}/") == 0 for name in DEFAULT_EXCLUDE_DIR_NAMES),
            ~_in_directory(path, str(settings.config_dir.resolve())),
            ~_in_directory(path, str(settings.quarantine_root.resolve())),
        ).order_by(WorkJob.created_at.desc(), WorkJob.id.desc()).limit(1)).first()
        if row is None:
            return None
        job, scope, workflow_id, revision = row
        task = {
            "job_id": str(job.id), "kind": job.kind, "directory": scope,
            "created_at": job.created_at.replace(tzinfo=timezone.utc).isoformat(),
        }
        if job.kind == BATCH:
            status, pending = _organizer_summary(session, job)
            return {**task, "name": "整理媒体", "status": status, "pending_count": pending}
        try:
            status, pending = summarize_workflow_quick_run(session, job, user.id)
        except KeyError:
            return None
        workflow = session.get(Workflow, workflow_id) if isinstance(workflow_id, str) else None
        return {**task, "name": workflow.name if workflow else "工作流快捷运行", "revision": revision,
                "status": status, "pending_count": pending}
