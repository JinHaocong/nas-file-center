"""Compare a completed organizing batch with a newer scan of its exact scope."""
from contextlib import closing
from datetime import timezone
import json
from pathlib import Path

from sqlalchemy import func, select, text

from app.batch import media_organizer_jobs as jobs
from app.batch.organizer_report_cleanup import report_reclaimed, report_state
from app.models import TaskEvent


def _conflict_change(unit, change, selection, record, paths):
    """Return verified in-scope paths and the observed conflict reason."""
    safe_paths = {key: path for key, path in paths.items() if Path(path).is_relative_to(selection)}
    return {"unit": unit, "change": change, "reason": record.get("reason"), **safe_paths}


def _scan_conflicts(settings, preview_id, previous):
    with closing(jobs._rows(jobs._report_dir(settings, preview_id) / "units.jsonl")) as units:
        return {unit["unit"]: unit for unit in units if unit["status"] == "blocked"
                or (unit["unit"] in previous and unit["status"] == "needs_assignment")}


def get_rescan(session_factory, settings, job_id, preview_job_id, *, page, page_size, change_filter,
               previous_preview_job_id=None):
    """Keep comparison independent of either report's UI pagination."""
    with session_factory() as session:
        session.execute(text("BEGIN"))
        batch, batch_state = jobs._job(session, jobs.BATCH_KIND, job_id)
        preview, preview_state = jobs._job(session, jobs.PREVIEW_KIND, preview_job_id)
        scope = batch_state["selection"]
        if (batch.status != "completed" or preview.status != "completed" or scope != preview_state["selection"]
                or batch.finished_at is None or preview.started_at is None or preview.finished_at is None
                or preview.started_at < batch.finished_at or report_reclaimed(batch)
                or report_state(batch).get("status") == "pending"):
            raise ValueError("需要同一目录下已结束的整理任务和之后完成的复扫")
        selection = jobs._selection(scope, settings)
        baseline = batch.finished_at
        if previous_preview_job_id is None:
            contexts = session.scalars(select(TaskEvent.context_json).where(
                TaskEvent.job_id == batch.id,
                TaskEvent.event_type == jobs.RESULT_EVENT,
                func.json_extract(TaskEvent.context_json, "$.status") == "conflict",
            ).execution_options(yield_per=128))
            old = {record["unit"]: record for record in map(json.loads, contexts)
                   if isinstance(record.get("unit"), str)}
        else:
            prior, prior_state = jobs._job(session, jobs.PREVIEW_KIND, previous_preview_job_id)
            if (prior.status != "completed" or prior_state["selection"] != scope
                    or prior.started_at is None or prior.finished_at is None
                    or prior.started_at < baseline or prior.finished_at > preview.started_at):
                raise ValueError("上一轮复扫和本轮复扫必须按顺序完成，且扫描同一目录")
            baseline = prior.finished_at
            old = _scan_conflicts(settings, prior.id, ())

        current = _scan_conflicts(settings, preview.id, old)

        # If a parent is unreadable or blocked, a missing descendant is not evidence of resolution.
        blocked = {Path(path) for path in current}
        changes = [
            _conflict_change(path, "kept" if path in old else "new", selection, record,
                             jobs._result_conflict_paths(record)) for path, record in current.items()
        ]
        for path, record in old.items():
            if path in current:
                continue
            unverified = not blocked.isdisjoint(Path(path).parents)
            changes.append(_conflict_change(
                path, "kept" if unverified else "resolved", selection,
                {"reason": "上级目录仍有冲突"} if unverified else record,
                jobs._result_conflict_paths(record) if previous_preview_job_id is not None
                else jobs._conflict_paths(target=record.get("target_path"), source=record.get("source_path")),
            ))
        order = {"new": 0, "kept": 1, "resolved": 2}
        changes.sort(key=lambda row: (order[row["change"]], row["unit"]))
        counts = dict.fromkeys(order, 0)
        matches = []
        offset = (page - 1) * page_size
        total = 0
        for row in changes:
            counts[row["change"]] += 1
            if change_filter == "all" or row["change"] == change_filter:
                if offset <= total < offset + page_size:
                    matches.append(row)
                total += 1
        return {
            "selection": scope, "previous_finished_at": baseline.replace(tzinfo=timezone.utc).isoformat(),
            "current_finished_at": preview.finished_at.replace(tzinfo=timezone.utc).isoformat(),
            "counts": counts, "items": matches, "filtered_total": total, "page": page, "page_size": page_size,
        }
