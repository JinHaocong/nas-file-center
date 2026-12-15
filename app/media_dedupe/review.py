"""Queries and review decisions; never accept file paths from a removal request."""
from __future__ import annotations

import json

from sqlalchemy import delete, func, select, text

from app.media_dedupe import SCAN_KIND
from app.media_dedupe.inventory import digest, scan_roots
from app.media_dedupe.models import (
    MediaDedupeFingerprint,
    MediaDedupeIgnore,
    MediaDedupeScan,
)
from app.media_dedupe.models import MediaDedupeGroup as Group
from app.media_dedupe.posters import scan_time
from app.media_dedupe.relations import validate_links
from app.models import WorkJob
from app.tasks.logging import log_task_event

_TABS = {"check": ("check",), "new": ("new",), "later": ("ignore",), "record": ("plan", "keep", "done")}


def _scan(job: WorkJob, report: MediaDedupeScan, settings) -> dict:
    options = json.loads(job.state_json)
    state = json.loads(job.checkpoint_json or "{}")
    return {
        **{key: options[key] for key in ("name", "mode", "kind", "incoming", "library")},
        "id": str(job.id), "status": job.status, "created_at": job.created_at.isoformat(),
        "error": job.error_text, "skipped": state.get("skipped", report.skipped),
        "execution_enabled": bool(settings.allow_mutation),
        "progress": {
            "current": job.progress_current, "total": job.progress_total, "message": job.progress_message or "",
            "phase": state.get("phase", job.status), "cached": state.get("cached", report.cached),
            **{key: state[key] for key in (
                "pair_current", "pair_total", "pair_cached", "unpaired", "unreadable", "shared_decodes",
            ) if key in state},
        },
    }


def enqueue(service, options: dict) -> dict:
    roots = scan_roots(options, service.settings)
    job = WorkJob(
        kind=SCAN_KIND, status="queued", progress_message="等待媒体扫描",
        state_json=json.dumps({**options, "roots": [str(path) for _, path in roots],
                               "fingerprint_links": True}, ensure_ascii=False),
    )
    with service.SessionLocal() as session:
        session.add(job)
        session.flush()
        report = MediaDedupeScan(job_id=job.id)
        session.add(report)
        log_task_event(session, job_id=job.id, event_type="queued", message="已创建智能媒体去重扫描")
        session.commit()
        return _scan(job, report, service.settings)


def _job(session, scan_id: int, *, completed=False):
    job = session.get(WorkJob, scan_id)
    report = session.get(MediaDedupeScan, scan_id)
    if not job or job.kind != SCAN_KIND or not report:
        raise KeyError(scan_id)
    if completed and job.status != "completed":
        raise ValueError("扫描完成后才能查看或复核结果")
    return job, report


def detail(service, scan_id: int) -> dict:
    with service.SessionLocal() as session:
        job, report = _job(session, scan_id)
        return _scan(job, report, service.settings)


def history(service) -> dict:
    with service.SessionLocal() as session:
        entries = session.execute(select(WorkJob, MediaDedupeScan).join(
            MediaDedupeScan, WorkJob.id == MediaDedupeScan.job_id,
        ).where(WorkJob.kind == SCAN_KIND).order_by(WorkJob.id.desc()))
        return {"items": [_scan(job, report, service.settings) for job, report in entries]}


def _public(row: Group) -> dict:
    data = json.loads(row.body_json)
    for version in data["versions"]:
        version.pop("_files", None)
        version.pop("_pixel_sha256", None)
    data["decision"] = json.loads(row.decision_json) if row.decision_json else None
    return data


def _selection_totals(session, scan_id: int) -> tuple[int, int]:
    count, size = session.execute(select(func.sum(Group.selected_count), func.sum(Group.selected_bytes)).where(
        Group.scan_id == scan_id, Group.review == "plan",
    )).one()
    return count or 0, size or 0


def results(service, scan_id: int, *, tab: str, kind: str, level: str,
            search: str, page: int, page_size: int) -> dict:
    with service.SessionLocal() as session:
        session.execute(text("BEGIN"))
        _job(session, scan_id, completed=True)
        by_review = dict(session.execute(select(Group.review, func.count()).where(
            Group.scan_id == scan_id,
        ).group_by(Group.review)).all())
        counts = {key: sum(by_review.get(action, 0) for action in actions) for key, actions in _TABS.items()}
        query = select(Group).where(Group.scan_id == scan_id, Group.review.in_(_TABS[tab]))
        if kind != "all":
            query = query.where(Group.kind == kind)
        if level != "all":
            query = query.where(Group.level == level)
        if search.strip():
            query = query.where(func.instr(Group.search_text, search.strip().casefold()) > 0)
        total = session.scalar(select(func.count()).select_from(query.subquery()))
        items = session.scalars(query.order_by(Group.position, Group.id).offset((page-1)*page_size).limit(page_size))
        count, size = _selection_totals(session, scan_id)
        return {"items": [_public(row) for row in items], "total": total, "page": page, "page_size": page_size,
                "counts": counts, "plan_count": count, "plan_bytes": size}


def selection(service, scan_id: int) -> dict:
    with service.SessionLocal() as session:
        session.execute(text("BEGIN"))
        _job(session, scan_id, completed=True)
        rows = session.scalars(select(Group).where(Group.scan_id == scan_id, Group.review == "plan")
                               .order_by(Group.position))
        count, size = _selection_totals(session, scan_id)
        return {"items": [_public(row) for row in rows], "count": count, "bytes": size}


def _find_group(session, scan_id: int, group_id: str) -> Group:
    group = session.get(Group, (scan_id, group_id))
    if group is None:
        raise KeyError(group_id)
    return group


def preview_file(service, scan_id: int, group_id: str, version_id: str, *, motion: bool, thumbnail: bool = False) -> dict:
    with service.SessionLocal() as session:
        _job(session, scan_id, completed=True)
        row = _find_group(session, scan_id, group_id)
        for member in json.loads(row.body_json)["versions"]:
            if member["id"] == version_id and (not motion or row.kind == "live"):
                file = member["_files"][1 if motion else 0]
                if thumbnail and row.kind == "video":
                    record = session.get(MediaDedupeFingerprint, digest(file["path"]))
                    if record:
                        file["_poster_at"] = scan_time(record.body_json, file["sha256"])
                return file
    raise KeyError(version_id)


def _validate_decision(group: Group, payload: dict) -> list[dict]:
    if group.level == "new" or group.review == "done":
        raise ValueError("此组没有可操作的重复版本")
    body = json.loads(group.body_json)
    versions = {item["id"]: item for item in body["versions"]}
    if payload["type"] == "reset":
        return []
    selected = payload["selected_ids"]
    if payload["keep_id"] not in versions or len(selected) != len(set(selected)) or not set(selected) <= versions.keys():
        raise ValueError("请核对保留版本和选中的媒体")
    if payload["type"] != "plan":
        if selected:
            raise ValueError("保留或忽略分组时不能同时提交待回收文件")
        return []
    if not selected or payload["keep_id"] in selected:
        raise ValueError("请保留一个版本并单独选择待回收文件")
    if any(versions[key]["protected"] for key in selected):
        raise ValueError("已有库受保护，不能回收其中的媒体")
    validate_links(body, payload["keep_id"], set(selected))
    return [file for key in selected for file in versions[key]["_files"]]


def decide(service, scan_id: int, group_id: str, payload: dict) -> dict:
    with service.SessionLocal() as session:
        session.execute(text("BEGIN IMMEDIATE"))
        _, scan = _job(session, scan_id, completed=True)
        plan = json.loads(scan.plan_json or "{}")
        if plan.get("status") in {"queued", "running", "uncertain"}:
            raise ValueError("计划正在执行或等待核对，暂时不能更改选择")
        group = _find_group(session, scan_id, group_id)
        chosen = _validate_decision(group, payload)
        action = payload["type"]
        record = json.dumps(payload, ensure_ascii=False) if action != "reset" else None
        if group.review == "ignore" and action != "ignore":
            session.execute(delete(MediaDedupeIgnore).where(MediaDedupeIgnore.group_id == group.id))
        elif action == "ignore":
            session.merge(MediaDedupeIgnore(group_id=group.id, decision_json=record))
        if (group.review == "plan" or action == "plan") and plan.get("status") in {"draft", "frozen"}:
            scan.plan_json = "{}"
        group.review = action if action != "reset" else "check"
        group.decision_json = record
        group.selected_count = len(chosen)
        group.selected_bytes = sum(file["size"] for file in chosen)
        session.commit()
    return {"ok": True}
