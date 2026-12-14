from __future__ import annotations

import json
import stat
from functools import partial
from pathlib import Path
from typing import Any
from uuid import uuid4

from sqlalchemy import func, select, text

from app.config import Settings
from app.execution import native_recycle
from app.execution.executor import ItemResult
from app.execution.recycle_policy import (
    protected_recycle_source,
    uses_recycle_destination,
)
from app.media_dedupe import EXECUTE_KIND as MEDIA_EXECUTE
from app.models import BatchPlan, BatchPlanItem, OperationJournal, WorkJob, utcnow
from app.path_safety import is_path_allowed
from app.tasks.logging import log_task_event
from app.tasks.recovery import renew_and_assert_worker_lease
from app.tasks.state_machine import JobLeaseLost, JobPauseRequested, JobState

_TERMINAL_ITEMS = {"completed", "skipped", "failed"}


def pending_recycle_paths(session, *, exclude_job_id: int | None = None) -> set[Path]:
    """Keep pending local sources and legacy staging names protected across both queues."""
    statement = select(WorkJob.kind, WorkJob.checkpoint_json).where(
        WorkJob.kind.in_(("batch-plan-execute", MEDIA_EXECUTE)),
        WorkJob.checkpoint_json.like('%"intent"%'),
        func.json_valid(WorkJob.checkpoint_json) == 1,
    )
    if exclude_job_id is not None:
        statement = statement.where(WorkJob.id != exclude_job_id)
    paths: set[Path] = set()
    for kind, raw in session.execute(statement):
        checkpoint = json.loads(raw)
        if not isinstance(checkpoint, dict):
            continue
        recycle = checkpoint if kind == MEDIA_EXECUTE else checkpoint.get("recycle")
        intent = recycle.get("intent") if isinstance(recycle, dict) else None
        if not isinstance(intent, dict):
            continue
        names = [intent.get("original_path"), intent.get("path")]
        if kind == MEDIA_EXECUTE:
            # A Live Photo may have two pending files. Remote paths belong
            # to the NAS mapping and must not block unrelated local paths.
            if isinstance(intent.get("paths"), list):
                names.extend(intent["paths"])
            if isinstance(intent.get("files"), list):
                names.extend(file.get("path") for file in intent["files"] if isinstance(file, dict))
        paths.update(Path(name) for name in names if isinstance(name, str) and name.startswith("/"))
    return paths


def plan_item_overlaps_recycle(row: BatchPlanItem, pending_paths: set[Path]) -> bool:
    """Detect an independent mutation of a pending source, its ancestor or replacement."""
    if not pending_paths:
        return False
    candidates = (row.source_path, row.target_path) if row.operation != "mkdir_empty" else (row.target_path,)
    for candidate in filter(None, candidates):
        candidate_path = Path(candidate).resolve()
        if any(path.is_relative_to(candidate_path) or candidate_path.is_relative_to(path)
               for path in pending_paths):
            return True
    return False


def mark_interrupted_native_recycle(job: WorkJob) -> bool:
    """An unexpected failure cannot discard a durable in-flight request."""
    if job.kind != "batch-plan-execute":
        return False
    try:
        checkpoint = json.loads(job.checkpoint_json or "{}")
    except ValueError:
        return False
    recycle = checkpoint.get("recycle") if isinstance(checkpoint, dict) else None
    if not isinstance(recycle, dict) or not recycle.get("intent"):
        return False
    staging = recycle["intent"].get("phase") == "staging"
    recycle.update(status="uncertain", reason="暂存位置待核对" if staging else "极空间未返回可确认的结果")
    job.checkpoint_json = json.dumps(checkpoint, ensure_ascii=False)
    job.status = JobState.PAUSED.value
    job.progress_message = "暂存位置待核对" if staging else "回收结果待核对"
    job.finished_at = None
    job.pause_requested_at = None
    return True


def was_prepared_for_native_recycle(row: BatchPlanItem) -> bool:
    if row.operation not in {"quarantine", "rmdir_empty"}:
        return False
    try:
        metadata = json.loads(row.metadata_json or "{}")
    except ValueError:
        return False
    execution = metadata.get("execution") if isinstance(metadata, dict) else None
    return isinstance(execution, dict) and execution.get("recycle_route") == "native"


def write_native_receipt(session, job, row, intent: dict, *, reviewed: bool = False) -> None:
    """Audit the actual destination without creating an application restore entry."""
    metadata = json.loads(row.metadata_json or "{}")
    metadata.update(recycle_destination="native", recycle_task_id=str(job.id))
    metadata["native_recycle_staged"] = row.source_path != intent["path"]
    metadata["native_recycle_directory"] = intent.get("is_directory", row.operation == "rmdir_empty")
    row.metadata_json = json.dumps(metadata, ensure_ascii=False)
    state = json.loads(job.state_json or "{}")
    session.add(OperationJournal(
        operation=row.operation,
        sequence=row.sequence,
        plan_id=row.plan_id,
        plan_item_id=row.id,
        task_id=job.id,
        user_id=state.get("requested_by_user_id"),
        before_json=json.dumps({"path": row.source_path}, ensure_ascii=False),
        after_json=json.dumps({
            "recycle_destination": "native",
            "remote_path": intent["remote_path"],
            "dispatched_path": intent["path"],
            "reviewed": reviewed,
        }, ensure_ascii=False),
        metadata_before_json=json.dumps(metadata.get("execution", {}).get("source_stat", {})),
        metadata_after_json="{}",
        created_at=utcnow(),
    ))


class BatchRecycleRoute:
    """Bind the destination and the current native request to the leased batch task."""

    def __init__(self, job: WorkJob, context, settings: Settings, restart: dict):
        self.context = context
        self.settings = settings
        self.restart = restart
        self.job_id = job.id
        self.plan_id = restart["plan_id"]
        self.destination = json.loads(job.state_json or "{}").get("recycle_destination")
        saved = json.loads(job.checkpoint_json or "{}").get("recycle")
        self.receipt = saved if isinstance(saved, dict) else {}
        if self.receipt:
            self.restart["recycle"] = self.receipt
        self.client = None
        self.item_ids: set[int] = set()
        self.pending_paths: set[Path] = set()

    def fence(self) -> None:
        if not self.context.worker_id:
            raise JobLeaseLost("Native recycle requires an active Worker lease")
        renew_and_assert_worker_lease(self.context.SessionLocal, self.context.worker_id)

    def _save(self, job: WorkJob) -> None:
        self.restart["recycle"] = self.receipt
        job.checkpoint_json = json.dumps(self.restart, ensure_ascii=False)

    def _pause(self, status: str, reason: str, *, reset_item: BatchPlanItem | None = None) -> None:
        """Pause atomically with the outstanding item and any dispatch evidence."""
        if not self.receipt.get("intent") and reset_item is None:
            self.context.checkpoint()
        with self.context.SessionLocal() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            job = self._owned_job(session)
            if reset_item is not None:
                row = session.get(BatchPlanItem, reset_item.id)
                row.state = "validated"
                self.receipt.pop("intent", None)
                self.receipt.pop("pending_file", None)
            if status == "awaiting" and job.cancel_requested_at is not None:
                self._save(job)
                session.commit()
                self.context.checkpoint()
                raise JobLeaseLost("Batch recycle cancellation lost execution authority")
            self.receipt.update(status=status, reason=reason)
            job.status = JobState.PAUSED.value
            job.pause_requested_at = None
            job.finished_at = None
            if status == "uncertain" and self.receipt.get("intent", {}).get("phase") == "staging":
                job.progress_message = "暂存位置待核对"
            else:
                job.progress_message = "回收结果待核对" if status == "uncertain" else "等待确认文件去向"
            self._save(job)
            log_task_event(session, job_id=job.id, event_type="paused", message=job.progress_message,
                           context={"reason": reason, "recycled_count": self.receipt.get("recycled_count", 0)})
            session.commit()
        raise JobPauseRequested(reason)

    def _owned_job(self, session) -> WorkJob:
        if self.context.worker_id is not None:
            from app.tasks.recovery import assert_active_worker_lease

            assert_active_worker_lease(session, self.context.worker_id, now=utcnow())
        job = session.get(WorkJob, self.job_id)
        if job is None or job.status not in (JobState.RUNNING.value, JobState.CANCEL_REQUESTED.value):
            raise JobLeaseLost("Batch recycle task has lost execution authority")
        return job

    def recover_intent(self) -> None:
        """Only a legacy, undispatched staging move can be restored and resumed."""
        intent = self.receipt.get("intent")
        if not intent:
            return
        if intent.get("phase") != "staging":
            self._pause("uncertain", "极空间未返回可确认的结果")
        with self.context.SessionLocal() as session:
            row = session.get(BatchPlanItem, intent.get("item_id"))
            if (row is None or row.plan_id != self.plan_id or row.state != "executing"
                    or row.source_path != intent.get("original_path")):
                self._pause("uncertain", "暂存记录待核对")
            if (not self.settings.allow_mutation or protected_recycle_source(row.source_path, self.settings)
                    or not is_path_allowed(row.source_path, self.settings.allowed_roots)):
                self._pause("uncertain", "原位置当前不允许变更，暂存位置待核对")
        try:
            client = native_recycle.native_client(self.settings)
            if (self.receipt.get("binding") != client.binding_id()
                    or client.remote_path(Path(intent["path"])) != intent.get("remote_path")):
                self._pause("uncertain", "极空间回收映射已变化，暂存位置待核对")
            parent = Path(row.source_path).parent.stat(follow_symlinks=False)
            if not stat.S_ISDIR(parent.st_mode) or (parent.st_dev, parent.st_ino) != (
                intent["parent_device"], intent["parent_inode"]
            ):
                self._pause("uncertain", "原父目录已变化，暂存位置待核对")
            native_recycle.recover_staged_recycle(
                client, Path(row.source_path), Path(intent["path"]),
                expected_device=intent["source_device"], expected_inode=intent["source_inode"],
                directory=intent["is_directory"], fence=self.fence,
            )
        except (OSError, ValueError):
            self._pause("uncertain", "暂存位置待核对")

        with self.context.SessionLocal() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            job = self._owned_job(session)
            row = session.get(BatchPlanItem, row.id)
            row.state = "validated"
            self.receipt.pop("intent", None)
            self.receipt.pop("pending_file", None)
            self._save(job)
            session.commit()

    def overlaps_pending_recycle(self, row: BatchPlanItem) -> bool:
        return plan_item_overlaps_recycle(row, self.pending_paths)

    def start(self, session, plan: BatchPlan, rows: list[BatchPlanItem]) -> None:
        """Identify the durable candidate set before the first new filesystem mutation."""
        if self.settings.allow_mutation:
            self.pending_paths = pending_recycle_paths(session, exclude_job_id=self.job_id)
            self.item_ids = {
                row.id for row in rows
                if (row.operation != "rmdir_empty" or self.settings.allow_delete)
                and uses_recycle_destination(row, plan, session)
            }
        self._tally(rows)

    def preflight(self, rows: list[BatchPlanItem]) -> None:
        remaining = [row for row in rows if row.id in self.item_ids and row.state not in _TERMINAL_ITEMS]
        if not remaining:
            return
        if any(protected_recycle_source(row.source_path, self.settings) for row in remaining):
            raise ValueError("执行计划包含受保护的回收路径")
        if self.destination == "quarantine":
            self.receipt.update(status="quarantine")
            self.receipt.pop("reason", None)
            return

        try:
            client = native_recycle.native_client(self.settings)
            if self.receipt.get("binding") not in (None, client.binding_id()):
                raise native_recycle.RecycleUnavailable("极空间授权配置已变化")
            for row in remaining:
                client.remote_path(Path(row.source_path))
            native_recycle.probe_native(client)
        except (ValueError, native_recycle.RecycleUnavailable) as exc:
            self._pause("awaiting", str(exc))
        self.client = client
        self.receipt.update(status="native", binding=client.binding_id())
        self.receipt.pop("reason", None)

    def _tally(self, rows) -> None:
        if not self.item_ids:
            return
        recycled = quarantined = remaining = renamed_directories = staged_count = 0
        for row in rows:
            if row.id not in self.item_ids:
                continue
            if row.state not in _TERMINAL_ITEMS:
                remaining += 1
            elif row.state == "completed":
                metadata = json.loads(row.metadata_json or "{}")
                if metadata.get("recycle_task_id") == str(self.job_id):
                    recycled += metadata.get("recycle_destination") == "native"
                    quarantined += metadata.get("recycle_destination") == "quarantine"
                    staged = metadata.get("native_recycle_staged") is True
                    staged_count += staged
                    renamed_directories += staged and metadata.get("native_recycle_directory") is True
        self.receipt.update(
            recycled_count=recycled, quarantined_count=quarantined,
            remaining_count=remaining, renamed_directory_count=renamed_directories, staged_recycle_count=staged_count,
        )
        self.restart["recycle"] = self.receipt

    def _remember_dispatch(self, row: BatchPlanItem, before: dict, path: Path) -> None:
        """Commit the original path and its identity before the one remote call."""
        if self.receipt.get("intent"):
            raise native_recycle.RecycleUncertain(path, "上次极空间回收请求仍待核对")
        if str(path) != row.source_path:
            raise native_recycle.RecycleSourceChanged("回收请求与已核对的原路径不一致")
        remote_path = self.client.remote_path(path)
        self.context.checkpoint()
        try:
            parent = path.parent.stat(follow_symlinks=False)
            if not stat.S_ISDIR(parent.st_mode) or path.parent.resolve(strict=True) != path.parent:
                raise OSError("parent is not a stable directory")
        except OSError as exc:
            raise native_recycle.RecycleSourceChanged("回收路径的父目录已变化") from exc
        with self.context.SessionLocal() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            job = self._owned_job(session)
            live_row = session.get(BatchPlanItem, row.id)
            if (live_row is None or live_row.plan_id != self.plan_id or live_row.state != "executing"
                    or live_row.source_path != row.source_path or live_row.operation != row.operation):
                raise JobLeaseLost("Native recycle item no longer belongs to this execution")
            if job.cancel_requested_at is not None or job.pause_requested_at is not None:
                session.rollback()
                self.context.checkpoint()
                raise JobLeaseLost("Native recycle interrupted before dispatch")
            self.receipt["pending_file"] = Path(row.source_path).name
            self.receipt["intent"] = {
                "item_id": str(row.id),
                "phase": "dispatched",
                "path": str(path),
                "remote_path": remote_path,
                "original_path": row.source_path,
                "parent_device": parent.st_dev,
                "parent_inode": parent.st_ino,
                "source_device": before["device"],
                "source_inode": before["inode"],
                "is_directory": before.get("object_type") == "directory",
                "review_token": uuid4().hex,
            }
            self._save(job)
            session.commit()

    def execute(self, row: BatchPlanItem, before: dict[str, Any], source: Path) -> ItemResult:
        """Run native recycle after the executor's normal duplicate and last-copy checks."""
        if Path(row.source_path) != source or protected_recycle_source(source, self.settings):
            return ItemResult("skipped", "回收路径无法安全确认")
        if self.client is None:
            raise JobLeaseLost("Native recycle preflight did not establish a destination")
        try:
            before_dispatch = partial(self._remember_dispatch, row, before)
            if row.operation == "rmdir_empty":
                native_recycle.recycle_empty_directory(
                    self.client, source, expected_device=row.expected_device,
                    expected_inode=row.expected_inode, fence=self.fence,
                    before_dispatch=before_dispatch,
                )
            else:
                identity = tuple(before.get(key) for key in ("device", "inode", "size", "mtime_ns", "ctime_ns"))
                if any(value is None for value in identity):
                    return ItemResult("skipped", "回收文件身份无法确认")
                recycle = (native_recycle.recycle_directory if before.get("object_type") == "directory"
                           else native_recycle.recycle_file)
                recycle(self.client, source, identity=identity, fence=self.fence,
                        before_dispatch=before_dispatch)
        except native_recycle.RecycleUnavailable as exc:
            self._pause("awaiting", str(exc), reset_item=row)
        except native_recycle.RecycleSourceChanged as exc:
            self.receipt.pop("intent", None)
            return ItemResult("skipped", str(exc))
        except native_recycle.RecycleUncertain as exc:
            self._pause("uncertain", str(exc))
        return ItemResult("completed", "已移入极空间回收站")

    def check_outcome(self, result: ItemResult) -> None:
        """Protect against unexpected errors between durable intent and finalization."""
        intent = self.receipt.get("intent")
        if (intent and result.state != "completed") or (
            result.state == "completed" and (not intent or intent.get("phase") != "dispatched")
        ):
            self._pause("uncertain", "极空间未返回可确认的结果")

    def finish_item(self, session, row: BatchPlanItem, result: ItemResult) -> None:
        if row.id not in self.item_ids:
            return
        job = self._owned_job(session)
        intent = self.receipt.pop("intent", None)
        self.receipt.pop("pending_file", None)
        self.receipt["remaining_count"] = max(0, self.receipt["remaining_count"] - 1)
        if result.state == "completed":
            if self.client is not None:
                write_native_receipt(session, job, row, intent)
                self.receipt["recycled_count"] += 1
            elif self.destination == "quarantine":
                metadata = json.loads(row.metadata_json or "{}")
                metadata.update(recycle_destination="quarantine", recycle_task_id=str(self.job_id))
                row.metadata_json = json.dumps(metadata, ensure_ascii=False)
                self.receipt["quarantined_count"] += 1
        self._save(job)

    def refresh_counts(self, session, rows: list[BatchPlanItem]) -> None:
        if self.item_ids:
            self._tally(rows)
            self._save(self._owned_job(session))
