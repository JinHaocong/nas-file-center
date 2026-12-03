"""Read-only album previews and resumable, month-scoped Worker executions."""
from __future__ import annotations

import json
import os
from pathlib import Path
import re
import stat
from time import monotonic

from sqlalchemy import func, select, text

from app.batch.album_organizer_scope import (
    ALBUM_BATCH_KIND, ALBUM_EXECUTION_REPORTS, ALBUM_INBOX, ALBUM_PREVIEW_KIND,
    ALBUM_PREVIEW_REPORTS, MONTH_PATTERN, album_scope, overlaps,
)
from app.batch.file_rename import _DIRECTORY_FLAGS, _open_directory_nofollow
from app.batch.media_package_execution import _manifest_checksum, save_frozen_manifest
from app.batch.media_package_report_lifecycle import next_media_package_job_id
from app.config import Settings
from app.models import AlbumOrganizerRoot, WorkJob
from app.tasks.context import JobContext
from app.tasks.handlers_base import TaskHandler, register_handler
from app.tasks.state_machine import TERMINAL_STATES

_MAX_REPORT_BYTES = 32 * 1024 * 1024
_FORMAT = "album-months-v1"
_MONTH_PUBLIC_FIELDS = ("month", "photos", "videos", "live_pairs", "other", "file_count", "review_count", "buckets")


def _report_path(settings: Settings, job_id: int) -> Path:
    return settings.reports_dir / ALBUM_PREVIEW_REPORTS / str(job_id) / "plan.json"


def _job_directory(settings: Settings, namespace: str, job_id: int) -> Path:
    """Create private report directories without traversing links."""
    fd = _open_directory_nofollow(settings.config_dir)
    try:
        for name in ("reports", namespace, str(job_id)):
            try:
                os.mkdir(name, 0o700, dir_fd=fd)
            except FileExistsError:
                pass
            child = os.open(name, _DIRECTORY_FLAGS, dir_fd=fd)
            os.close(fd)
            fd = child
    finally:
        os.close(fd)
    return settings.reports_dir / namespace / str(job_id)


def _read_plan(settings: Settings, job_id: int, root: str) -> tuple[dict, str]:
    path = _report_path(settings, job_id)
    directory = _open_directory_nofollow(path.parent)
    try:
        fd = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
        with os.fdopen(fd, "rb") as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_size > _MAX_REPORT_BYTES:
                raise ValueError("相册预览报告无效，请重新扫描")
            actual = stream.read(_MAX_REPORT_BYTES + 1)
            if len(actual) != info.st_size:
                raise ValueError("相册预览报告已变化，请重新扫描")
            body = json.loads(actual)
    finally:
        os.close(directory)
    if not isinstance(body, dict) or not isinstance(body.get("manifest"), dict):
        raise ValueError("相册预览报告无效，请重新扫描")
    plan = body["manifest"]
    digest = _manifest_checksum(plan)
    if (body.get("checksum") != digest or plan.get("organizer_mode") != _FORMAT
            or plan.get("preview_job_id") != str(job_id) or plan.get("root") != root):
        raise ValueError("相册预览报告已变化，请重新扫描")
    return plan, digest


def _create_job(session, settings, kind, payload, *, total=0):
    job = WorkJob(
        id=next_media_package_job_id(session, settings), kind=kind, status="queued",
        state_json=json.dumps(payload, ensure_ascii=False),
        progress_current=0, progress_total=total,
        progress_message="等待扫描相册" if kind == ALBUM_PREVIEW_KIND else "等待整理相册",
        checkpoint_json='{"schema_version":1}',
    )
    session.add(job)
    session.commit()
    return _receipt(job)


def _job(session, job_id, kind):
    job = session.get(WorkJob, job_id)
    if job is None or job.kind != kind:
        raise KeyError(job_id)
    return job, json.loads(job.state_json)


def _receipt(job):
    return {"job_id": str(job.id), "status": job.status}


def _details(job, state):
    return {
        **_receipt(job), "root": state["selection"], "inbox": str(Path(state["selection"]) / ALBUM_INBOX),
        "error": job.error_text, "progress": {
            "current": job.progress_current, "total": job.progress_total, "message": job.progress_message,
        },
    }


def _batch_for_preview(session, preview_id):
    return session.scalar(select(WorkJob).where(
        WorkJob.kind == ALBUM_BATCH_KIND,
        func.json_extract(WorkJob.state_json, "$.preview_job_id") == str(preview_id),
    ).order_by(WorkJob.id).limit(1))


def enqueue_preview(sessions, settings: Settings, selection: str) -> dict:
    root, _ = album_scope(selection, settings)
    with sessions() as session:
        session.execute(text("BEGIN IMMEDIATE"))
        active = session.scalars(select(WorkJob).where(
            WorkJob.kind == ALBUM_PREVIEW_KIND, WorkJob.status.not_in(TERMINAL_STATES),
        )).all()
        for job in active:
            if json.loads(job.state_json)["selection"] == str(root):
                return _receipt(job)
        if len(active) >= 3:
            raise ValueError("当前相册扫描任务较多，请稍后重试")
        return _create_job(session, settings, ALBUM_PREVIEW_KIND, {"selection": str(root)})


def get_preview(sessions, settings: Settings, job_id: int) -> dict:
    with sessions() as session:
        job, state = _job(session, job_id, ALBUM_PREVIEW_KIND)
        batch = _batch_for_preview(session, job_id)
        data = {
            **_details(job, state), "summary": None, "months": [], "issues": [],
            "execution_enabled": settings.allow_mutation and settings.allow_delete,
            "batch_job_id": str(batch.id) if batch else None,
        }
    if data["status"] != "completed":
        return data
    root = Path(data["root"])
    plan, _ = _read_plan(settings, job_id, str(root))
    data["months"] = [{key: row[key] for key in _MONTH_PUBLIC_FIELDS}
                      for row in sorted(plan["months"], key=lambda row: row["month"], reverse=True)]
    data["issues"] = [{**row, "source": str(root / row["source"])} for row in plan["issues"]]
    data["summary"] = {
        "scanned_files": plan["scanned_files"], "review_files": len(plan["issues"]),
        "ready_files": sum(row["file_count"] for row in plan["months"]),
        "live_pairs": sum(row["live_pairs"] for row in plan["months"]),
    }
    return data


def get_mapping(sessions, settings: Settings, job_id: int, month: str, *, page: int, page_size: int) -> dict:
    with sessions() as session:
        job, state = _job(session, job_id, ALBUM_PREVIEW_KIND)
        if job.status != "completed":
            raise ValueError("请等待相册扫描完成")
    root = Path(state["selection"])
    plan, _ = _read_plan(settings, job_id, str(root))
    matches = next((row["moves"] for row in plan["months"] if row["month"] == month), None)
    if matches is None:
        raise KeyError(month)
    start = (page - 1) * page_size
    return {
        "total": len(matches), "page": page, "page_size": page_size,
        "items": [{
            "source": str(root / row["source"]), "target": str(root / row["target"]),
            "kind": row["kind"], "pair_id": row["pair_id"],
        } for row in matches[start:start+page_size]],
    }


def enqueue_batch(sessions, settings: Settings, preview_id: int, months: list[str]) -> dict:
    if not (settings.allow_mutation and settings.allow_delete):
        raise PermissionError("当前环境未开启相册整理权限")
    if len(months) != len(set(months)):
        raise ValueError("请选择不同的归档月份")
    chosen = sorted(months, reverse=True)
    with sessions() as session:
        session.execute(text("BEGIN IMMEDIATE"))
        preview, state = _job(session, preview_id, ALBUM_PREVIEW_KIND)
        existing = _batch_for_preview(session, preview_id)
        if existing is not None:
            if json.loads(existing.state_json)["months"] != chosen:
                raise ValueError("此预览已确认其他月份，请重新扫描")
            return _receipt(existing)
        if preview.status != "completed":
            raise ValueError("请等待相册扫描完成")
        root, scope = album_scope(state["selection"], settings)
        plan, digest = _read_plan(settings, preview_id, str(root))
        if plan["scope_identity"] != scope:
            raise ValueError("相册目录已变化，请重新扫描")
        ready = {row["month"] for row in plan["months"] if row["moves"]}
        if not chosen or not set(chosen) <= ready:
            raise ValueError("请选择预览中可归档的月份")
        active = session.scalars(select(WorkJob.state_json).where(
            WorkJob.kind.in_((ALBUM_BATCH_KIND, "media-organizer-batch")),
            WorkJob.status.not_in(TERMINAL_STATES),
        ))
        for current in active:
            selection = json.loads(current or "{}").get("selection")
            if selection and overlaps(root, Path(selection)):
                raise ValueError("此相册已有整理任务，请完成后重新扫描")
        return _create_job(session, settings, ALBUM_BATCH_KIND, {
            "selection": str(root), "preview_job_id": str(preview_id), "months": chosen,
            "plan_checksum": digest,
        }, total=len(chosen))


def get_batch(sessions, job_id: int) -> dict:
    with sessions() as session:
        job, state = _job(session, job_id, ALBUM_BATCH_KIND)
        return {
            **_details(job, state), "preview_job_id": state["preview_job_id"], "months": state["months"],
        }


@register_handler
class AlbumOrganizerPreviewHandler(TaskHandler):
    job_type = ALBUM_PREVIEW_KIND
    supports_retry = False
    supports_resume = True

    def run(self, job: WorkJob, context: JobContext, settings: Settings) -> None:
        from app.batch.album_organizer_planner import build_album_plan

        root, scope = album_scope(json.loads(job.state_json)["selection"], settings)
        context.checkpoint(progress_message="正在检查最近项目")
        last_progress = monotonic()

        def checkpoint():
            nonlocal last_progress
            if monotonic() - last_progress >= 0.5:
                context.checkpoint()
                last_progress = monotonic()

        report = _report_path(settings, job.id)
        if not os.path.lexists(report):
            plan = build_album_plan(root, checkpoint=checkpoint)
            if album_scope(str(root), settings)[1] != scope:
                raise ValueError("相册目录已变化，请重新扫描")
            frozen = {
                **plan, "root": str(root), "scope_identity": scope, "organizer_mode": _FORMAT,
                "preview_job_id": str(job.id),
            }
            if len(json.dumps(frozen, ensure_ascii=False).encode("utf-8")) > _MAX_REPORT_BYTES - 4096:
                raise ValueError("相册预览报告超出容量，请分批备份后重试")
            context.checkpoint(progress_message="正在保存相册预览")
            _job_directory(settings, ALBUM_PREVIEW_REPORTS, job.id)
            save_frozen_manifest(report, frozen)
        else:
            frozen, _ = _read_plan(settings, job.id, str(root))
            if frozen["scope_identity"] != scope:
                raise ValueError("相册目录已变化，请重新扫描")
        with context.SessionLocal() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            if context.worker_id is not None:
                from app.tasks.recovery import assert_active_worker_lease

                assert_active_worker_lease(session, context.worker_id)
            if session.get(AlbumOrganizerRoot, str(root)) is None:
                session.add(AlbumOrganizerRoot(path=str(root)))
            session.commit()
        context.checkpoint(progress_current=frozen["scanned_files"], progress_total=frozen["scanned_files"],
                           progress_message="相册扫描完成")


@register_handler
class AlbumOrganizerBatchHandler(TaskHandler):
    job_type = ALBUM_BATCH_KIND
    supports_pause = False
    supports_cancel = False
    supports_retry = False
    supports_resume = True

    def run(self, job: WorkJob, context: JobContext, settings: Settings) -> None:
        from app.batch.album_organizer_execution import execute_album_month
        from app.tasks.recovery import renew_and_assert_worker_lease

        if not (context.worker_id and settings.allow_mutation and settings.allow_delete):
            raise PermissionError("相册整理需要已授权的 Worker")
        state = json.loads(job.state_json)
        root, scope = album_scope(state["selection"], settings)
        plan, digest = _read_plan(settings, int(state["preview_job_id"]), str(root))
        if digest != state["plan_checksum"] or scope != plan["scope_identity"]:
            raise ValueError("相册目录或预览已变化，请重新扫描")
        available = {row["month"]: row for row in plan["months"]}
        months = state["months"]
        if (len(set(months)) != len(months) or not 0 <= job.progress_current <= len(months)
                or any(not re.fullmatch(MONTH_PATTERN, month) or not available.get(month, {}).get("moves")
                       for month in months)):
            raise ValueError("相册整理月份无效，请重新扫描")
        def fence():
            renew_and_assert_worker_lease(context.SessionLocal, context.worker_id)

        fence()
        journal_root = _job_directory(settings, ALBUM_EXECUTION_REPORTS, job.id)
        for index in range(job.progress_current, len(months)):
            month = months[index]
            context.checkpoint(progress_current=index, progress_total=len(months),
                               progress_message=f"正在整理 {month}")
            execute_album_month(root, available[month], journal_root / month, checkpoint=fence,
                                allow_fuse_compat=settings.media_package_fuse_compat_enabled)
            context.checkpoint(progress_current=index + 1, progress_total=len(months),
                               progress_message=f"已整理 {index + 1}/{len(months)} 个月")
