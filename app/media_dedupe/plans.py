"""Review-bound plans. Only a confirmed frozen selection can enter the Worker."""
from __future__ import annotations

import json
import re
from hashlib import sha256
from pathlib import Path
from uuid import uuid4

from sqlalchemy import select, text

from app.execution import native_recycle
from app.media_dedupe import EXECUTE_KIND, SCAN_KIND
from app.media_dedupe.execution import MediaRecycle, identity, verify_file
from app.media_dedupe.inventory import digest
from app.media_dedupe.models import MediaDedupeGroup, MediaDedupeIgnore, MediaDedupeScan
from app.media_dedupe.relations import validate_links
from app.media_dedupe.report import remaining_reviews
from app.models import OperationJournal, WorkJob
from app.tasks.handlers_base import TaskHandler, register_handler
from app.tasks.logging import log_task_event
from app.tasks.state_machine import JobLeaseLost

_BUSY = {"queued", "running", "uncertain"}
_EMPTY = {"id": "", "status": "none", "count": 0, "bytes": 0,
          "job_id": None, "destination": None, "error": None}


class StaleMediaError(ValueError):
    """The file no longer satisfies the user's reviewed snapshot."""


def _dump(data) -> str:
    return json.dumps(data, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def _load(session, scan_id, *, required=None, plan_id=None):
    scan = session.get(MediaDedupeScan, scan_id)
    if scan is None:
        raise KeyError(scan_id)
    plan = {**_EMPTY, **json.loads(scan.plan_json or "{}")}
    if required and (plan["status"] != required or not plan_id or plan["id"] != plan_id):
        raise ValueError("计划已变化，请重新核对选择")
    return scan, plan


def _native_binding(settings, groups=(), *, probe=False):
    try:
        client = native_recycle.native_client(settings)
        for group in groups:
            for candidate in group["selected"]:
                for file in candidate["files"]:
                    client.remote_path(Path(file["path"]))
        if probe:
            native_recycle.probe_native(client)
        return client.binding_id()
    except (OSError, ValueError):
        return None


def _public(plan, settings):
    binding = _native_binding(settings)
    return {**{key: plan[key] for key in _EMPTY},
            "zspace_available": bool(binding and binding == plan.get("binding", binding))}


def _version_files(version, kind, selected, incoming, library):
    from app.media_dedupe.fingerprints import IMAGE_EXTENSIONS, VIDEO_EXTENSIONS
    from app.media_dedupe.inventory import _LIVE_IMAGES, _LIVE_MOVIES, _reserved

    files = version["_files"]
    if (kind not in {"image", "video", "live"} or len(files) != (2 if kind == "live" else 1)
            or files[0]["path"] != version["path"]):
        raise ValueError("媒体版本不完整，请重新扫描")
    first = Path(files[0]["path"])
    if kind == "live" and (first.suffix.lower() not in _LIVE_IMAGES
                           or Path(files[1]["path"]).suffix.lower() not in _LIVE_MOVIES):
        raise ValueError("实况照片配对信息已变化")
    for index, file in enumerate(files):
        path = Path(file["path"])
        video = kind == "video" or index == 1
        protected = library is not None and path.is_relative_to(library)
        if (not path.is_absolute() or ".." in path.parts or path.parent != first.parent
                or path.suffix.lower() not in (VIDEO_EXTENSIONS if video else IMAGE_EXTENSIONS)
                or any(_reserved(part) for part in path.parts)
                or not (path.is_relative_to(incoming) or protected)):
            raise ValueError("待处理媒体超出扫描范围或配对信息已变化")
        if selected and (protected or version["protected"] is not False):
            raise ValueError("已有媒体库受保护，不能加入回收计划")
        if (any(type(value) is not int for value in identity(file)) or file["size"] <= 0
                or file["inode"] <= 0 or not re.fullmatch("[a-f0-9]{64}", file["sha256"])):
            raise ValueError("文件快照不完整，请重新扫描")
    return files


def _group(row, incoming, library):
    body = json.loads(row.body_json)
    decision = json.loads(row.decision_json or "{}")
    versions = {item["id"]: item for item in body["versions"]}
    ids = decision["selected_ids"]
    chosen = set(ids)
    keeper = decision["keep_id"]
    if (row.level == "new" or decision.get("type") != "plan" or len(versions) != len(body["versions"])
            or not isinstance(ids, list) or not chosen or len(chosen) != len(ids)
            or keeper not in versions or keeper in chosen or not chosen <= versions.keys()):
        raise ValueError("每组至少保留一个有效版本，且不能同时选中它")
    validate_links(body, keeper, chosen)
    keep = []
    selected = []
    for key, version in versions.items():
        files = _version_files(version, row.kind, key in chosen, incoming, library)
        if key in chosen:
            selected.append({"id": key, "files": files})
        else:
            keep.extend(files)
    candidates = [file for item in selected for file in item["files"]]
    if (not keep or len(candidates) != row.selected_count
            or sum(file["size"] for file in candidates) != row.selected_bytes):
        raise ValueError("已选媒体数量或大小已变化，请重新核对选择")
    group = {"id": row.id, "kind": row.kind, "keep_id": keeper, "keep": keep, "selected": selected}
    if "pairs" in body:
        group["evidence_digest"] = digest([body["pairs"], [v.get("match_id") for v in versions.values()]])
    return group


def _manifest(session, scan_id, plan=None):
    """Hash the reviewed data, never accept file paths or scan identities from a request."""
    scan_job = session.get(WorkJob, scan_id)
    if scan_job is None or scan_job.kind != SCAN_KIND or scan_job.status != "completed":
        raise ValueError("扫描完成后才能生成回收计划")
    try:
        config = json.loads(scan_job.state_json)
        incoming = Path(config["incoming"])
        library = Path(config["library"]) if config["mode"] == "compare" else None
        if (config["mode"] not in {"within", "compare"} or not incoming.is_absolute()
                or library is not None and (not library.is_absolute() or incoming.is_relative_to(library)
                                            or library.is_relative_to(incoming))):
            raise ValueError("扫描目录无效或互相重叠")
        rows = session.scalars(select(MediaDedupeGroup).where(
            MediaDedupeGroup.scan_id == scan_id, MediaDedupeGroup.review == "plan",
        ).order_by(MediaDedupeGroup.id))
        groups = [_group(row, incoming, library) for row in rows]
    except (KeyError, TypeError, IndexError, json.JSONDecodeError) as exc:
        raise ValueError("扫描或选择记录不完整，请重新扫描") from exc
    if not groups:
        raise ValueError("请先选择待回收的媒体")
    kept = [f for group in groups for f in group["keep"]]
    candidates = [f for group in groups for item in group["selected"] for f in item["files"]]
    paths = {file["path"] for file in kept}
    inodes = {(file["device"], file["inode"]) for file in kept}
    for file in candidates:
        inode = file["device"], file["inode"]
        if file["path"] in paths or inode in inodes:
            raise ValueError("文件与保留版本或其他选中项重复，请重新核对选择")
        paths.add(file["path"])
        inodes.add(inode)
    digest = sha256(_dump([str(scan_id), config, groups]).encode()).hexdigest()
    summary = {"digest": digest, "count": len(candidates), "bytes": sum(f["size"] for f in candidates)}
    if plan and any(plan.get(key) != value for key, value in summary.items()):
        raise ValueError("扫描结果或选择已变化，请重新生成计划")
    return groups, summary


def _preflight(sessions, settings, groups, mover=None):
    from app.tasks.batch_recycle import pending_recycle_paths

    with sessions() as session:
        pending = pending_recycle_paths(session)
    checkpoint = mover.fence if mover else None
    verified = mover.verified if mover else None
    for group in groups:
        candidates = [f for item in group["selected"] for f in item["files"]]
        for file in group["keep"] + candidates:
            if any(Path(file["path"]).is_relative_to(path) for path in pending):
                raise ValueError("文件有待核对的回收任务，请先核对结果")
            if checkpoint:
                checkpoint()
            try:
                verify_file(file, settings, checkpoint=checkpoint, verified=verified)
            except (ValueError, OSError) as exc:
                role = "保留版本" if file in group["keep"] else "待回收文件"
                raise StaleMediaError(f"{role} {Path(file['path']).name} 已变化或无法读取，请重新扫描并核对。") from exc


def _failed(plan, job, reason):
    progress = json.loads(job.checkpoint_json or "{}") if job else {}
    pending = job is None or progress.get("intent")
    if pending:
        reason = "回收结果待核对，请检查任务记录和文件去向，勿重复执行"
    plan.update(status="uncertain" if pending else "failed", error=reason,
                count=progress.get("count", 0), bytes=progress.get("bytes", 0))


def _interrupted(session, plan) -> bool:
    if plan["status"] not in {"queued", "running"}:
        return False
    job = session.get(WorkJob, plan["job_id"])
    if job and job.status not in {"failed", "cancelled"}:
        return False
    # Restart recovery finalizes non-replayable WorkJobs. An outstanding intent
    # cannot be treated as unperformed simply because its Worker exited.
    _failed(plan, job, "执行中断，请重新核对文件和已完成记录")
    return True


def plan_status(sessions, settings, scan_id: int):
    with sessions() as session:
        _, plan = _load(session, scan_id)
        if _interrupted(session, plan):
            session.rollback()
            session.execute(text("BEGIN IMMEDIATE"))
            scan, plan = _load(session, scan_id)
            if _interrupted(session, plan):
                scan.plan_json = _dump(plan)
                session.commit()
        if plan["status"] == "uncertain":
            # Only administrators can see the affected paths, including legacy staged names.
            job = session.get(WorkJob, plan["job_id"])
            intent = (json.loads(job.checkpoint_json or "{}").get("intent") or {}) if job else {}
            if ids := intent.get("entry_ids"):
                plan["error"] += "。请核对隔离记录 " + "、".join(map(str, ids))
            elif locations := intent.get("remote_paths"):
                plan["error"] += "。请核对 " + "、".join(locations)
            elif location := intent.get("remote_path") or intent.get("original_path"):
                plan["error"] += f"。请核对 {location}"
        return _public(plan, settings)


def draft_plan(sessions, settings, scan_id: int):
    with sessions() as session:
        session.execute(text("BEGIN IMMEDIATE"))
        scan, previous = _load(session, scan_id)
        if _interrupted(session, previous) and previous["status"] == "uncertain":
            scan.plan_json = _dump(previous)
            session.commit()
        if previous["status"] in _BUSY:
            raise ValueError("已有任务正在执行或等待核对")
        groups, summary = _manifest(session, scan_id)
        plan = {**_EMPTY, **summary, "id": uuid4().hex, "status": "draft",
                "binding": _native_binding(settings, groups)}
        scan.plan_json = _dump(plan)
        session.commit()
    return _public(plan, settings)


def freeze_plan(sessions, settings, scan_id: int, plan_id: str, *, recheck: bool = False):
    """Refresh an unavailable destination only on an explicit request, never on GET."""
    required = "frozen" if recheck else "draft"
    with sessions() as session:
        _, plan = _load(session, scan_id, required=required, plan_id=plan_id)
        groups, _ = _manifest(session, scan_id, plan)
    _preflight(sessions, settings, groups)
    # Check the remote share outside SQLite's write transaction. An unavailable
    # destination must never silently change an operator's choice.
    binding = _native_binding(settings, groups, probe=True)
    with sessions() as session:
        session.execute(text("BEGIN IMMEDIATE"))
        scan, plan = _load(session, scan_id, required=required, plan_id=plan_id)
        _manifest(session, scan_id, plan)
        if recheck:
            # Invalidate outstanding confirmations in other tabs, even if the
            # reviewed items are identical and only the credential changed.
            plan["id"] = uuid4().hex
        plan.update(status="frozen", binding=binding,
                    quarantine_root=str(settings.quarantine_root))
        scan.plan_json = _dump(plan)
        session.commit()
    return _public(plan, settings)


def _check_destination(settings, plan, destination):
    if not settings.allow_mutation:
        raise PermissionError("当前未启用文件修改权限")
    if destination == "quarantine":
        if (plan["quarantine_root"] != str(settings.quarantine_root)
                or settings.quarantine_root != settings.quarantine_root.resolve()):
            raise ValueError("隔离区位置已变化，请重新生成计划")
        return None
    if destination != "zspace":
        raise ValueError("请确认本次回收去向")
    if not plan.get("binding"):
        raise ValueError("极空间授权不可用，请重新核对回收去向")
    try:
        client = native_recycle.native_client(settings)
    except native_recycle.RecycleUnavailable as exc:
        raise ValueError(str(exc)) from exc
    if client.binding_id() != plan.get("binding"):
        raise ValueError("极空间映射已变化，请重新生成计划")
    return client


def enqueue_plan(sessions, settings, scan_id: int, plan_id: str, destination: str, *, user_id=None):
    """The admin route requires explicit confirmation of this exact plan and destination."""
    with sessions() as session:
        session.execute(text("BEGIN IMMEDIATE"))
        scan, plan = _load(session, scan_id, required="frozen", plan_id=plan_id)
        _check_destination(settings, plan, destination)
        _manifest(session, scan_id, plan)
        state = {"scan_id": str(scan_id), "media_plan_id": plan_id, "destination": destination,
                 "digest": plan["digest"], "requested_by_user_id": str(user_id) if user_id is not None else None}
        job = WorkJob(kind=EXECUTE_KIND, status="queued", progress_total=plan["count"],
                      progress_message="等待核验媒体和保留版本", state_json=_dump(state))
        session.add(job)
        session.flush()
        plan.update(status="queued", destination=destination, job_id=str(job.id))
        scan.plan_json = _dump(plan)
        log_task_event(session, job_id=job.id, event_type="queued", message="已确认媒体去重计划",
                       context={"count": plan["count"], "destination": destination})
        session.commit()
    return _public(plan, settings)


def _record(mover, group, candidate, receipts, state):
    files = candidate["files"]
    with mover.writer() as (session, job):
        row = session.get(MediaDedupeGroup, {"scan_id": state["scan_id"], "id": group["id"]})
        decision = json.loads(row.decision_json)
        processed = decision["selected_ids"] if row.review == "done" else []
        processed.append(candidate["id"])
        remaining = [item["id"] for item in group["selected"] if item["id"] not in processed]
        receipt_data = {"type": "done", "keep_id": group["keep_id"], "selected_ids": processed,
                        "destination": state["destination"]}
        if remaining:
            receipt_data["unconfirmed_ids"] = remaining
        row.decision_json = _dump(receipt_data)
        row.review = "done"
        row.selected_count = row.selected_bytes = 0
        # Only a fully acknowledged group may return its surviving matches to
        # the review queue. Partial or uncertain moves stay on the receipt.
        if not remaining and row.entry_count - len(processed) > 1:
            scan_job = session.get(WorkJob, row.scan_id)
            config = json.loads(scan_job.state_json)
            scope = digest([config["mode"], config["incoming"], config["library"]])
            for pending in remaining_reviews(row.scan_id, scope, json.loads(row.body_json),
                                             set(processed), group["keep_id"]):
                ignored = session.get(MediaDedupeIgnore, pending["id"])
                if ignored:
                    pending.update(review="ignore", decision_json=ignored.decision_json)
                session.add(MediaDedupeGroup(position=row.position, **pending))
        for file, receipt in zip(files, receipts, strict=True):
            mover.activate(session, receipt)
            mover.progress["count"] += 1
            mover.progress["bytes"] += file["size"]
            session.add(OperationJournal(
                operation="quarantine", sequence=mover.progress["count"], task_id=job.id,
                user_id=state.get("requested_by_user_id"), before_json=_dump({"path": file["path"]}),
                after_json=_dump(receipt), metadata_before_json=_dump(file),
                metadata_after_json=_dump({"group_id": group["id"], "version_id": candidate["id"],
                                           "keep_id": group["keep_id"],
                                           "media_plan_id": state["media_plan_id"]}),
            ))
        job.progress_current = mover.progress["count"]
        job.progress_message = f"已回收 {job.progress_current} / {job.progress_total} 个文件"
        job.checkpoint_json = _dump(mover.progress)


@register_handler
class MediaDedupeExecuteHandler(TaskHandler):
    job_type = EXECUTE_KIND
    supports_pause = supports_cancel = supports_retry = supports_resume = False

    def run(self, job, context, settings):
        if not context.worker_id or str(context.job_id) != str(job.id) or job.kind != EXECUTE_KIND:
            raise JobLeaseLost("需要有效的媒体去重任务和 Worker 租约")
        state = json.loads(job.state_json)
        scan_id, plan_id = state["scan_id"], state["media_plan_id"]
        mover = MediaRecycle(job, context, settings)
        with mover.writer() as (session, current):
            scan, plan = _load(session, scan_id, required="queued", plan_id=plan_id)
            if (plan["job_id"] != str(current.id) or plan["digest"] != state["digest"]
                    or plan["destination"] != state["destination"] or json.loads(current.checkpoint_json)):
                raise ValueError("执行授权已变化或本次任务已经开始，不能重复执行")
            plan["status"] = "running"
            scan.plan_json = _dump(plan)
            current.checkpoint_json = _dump(mover.progress)
        try:
            with context.SessionLocal() as session:
                groups, _ = _manifest(session, scan_id, plan)
            mover.client = _check_destination(settings, plan, state["destination"])
            if mover.client:
                native_recycle.probe_native(mover.client)
            context.checkpoint(progress_message="正在核验媒体和保留版本")
            _preflight(context.SessionLocal, settings, groups, mover)
            for group in groups:
                for candidate in group["selected"]:
                    receipts = mover.move(candidate["files"], group["keep"])
                    _record(mover, group, candidate, receipts, state)
            with mover.writer() as (session, current):
                scan, plan = _load(session, scan_id, required="running", plan_id=plan_id)
                if any(mover.progress[key] != plan[key] for key in ("count", "bytes")):
                    raise ValueError("已完成记录与计划不一致，请核对任务记录")
                plan["status"] = "completed"
                scan.plan_json = _dump(plan)
        except JobLeaseLost:
            raise
        except Exception as exc:
            with mover.writer() as (session, current):
                scan, plan = _load(session, scan_id, required="running", plan_id=plan_id)
                reason = "回收未完成，请检查文件和目标目录"
                if not settings.allow_mutation:
                    reason = "当前未启用文件修改权限"
                elif isinstance(exc, (ValueError, native_recycle.RecycleUnavailable, native_recycle.RecycleSourceChanged)):
                    reason = str(exc)
                _failed(plan, current, reason)
                scan.plan_json = _dump(plan)
                current.progress_message = plan["error"]
            raise ValueError(plan["error"]) from exc
