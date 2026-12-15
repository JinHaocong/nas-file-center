"""Authenticated media scan, comparison and reviewed execution endpoints."""
from __future__ import annotations

from contextlib import contextmanager
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Path, Query, Request
from fastapi.responses import JSONResponse
from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StrictBool,
    StringConstraints,
    model_validator,
)

from app.auth.dependencies import require_admin_user
from app.media_dedupe import plans, review
from app.media_dedupe.preview import media_response
from app.models import User

router = APIRouter(prefix="/api/media-dedupe/scans", tags=["media-dedupe"],
                   dependencies=[Depends(require_admin_user)])
ScanId = Annotated[int, Path(ge=1, le=2**63-1)]
Key = Annotated[str, Path(pattern=r"^[0-9a-f]{64}$")]
MemberId = Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]


class ScanInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=255)]
    mode: Literal["compare", "within"]
    kind: Literal["image", "video", "all"] = "all"
    incoming: str = Field(min_length=1, max_length=4096)
    library: str = Field(default="", max_length=4096)

    @model_validator(mode="after")
    def validate_scope(self):
        if (self.mode == "compare") != bool(self.library):
            raise ValueError("新旧资源对比需要两个目录，目录内查重只需一个目录")
        return self


class DecisionInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    type: Literal["plan", "keep", "ignore", "reset"]
    keep_id: str = Field(default="", max_length=64)
    selected_ids: list[MemberId] = Field(default_factory=list)


class FrozenPlan(BaseModel):
    model_config = ConfigDict(extra="forbid")
    plan_id: str = Field(min_length=1, max_length=64)


class ConfirmedPlan(FrozenPlan):
    destination: Literal["quarantine", "zspace"]
    confirm: StrictBool


@contextmanager
def _errors():
    try:
        yield
    except KeyError as exc:
        raise HTTPException(404, "找不到这次扫描、分组或媒体版本") from exc
    except PermissionError as exc:
        raise HTTPException(403, "无权访问此目录或执行该操作") from exc
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc
    except OSError as exc:
        raise HTTPException(409, "媒体目录或回收目标当前不可用，请检查文件及授权") from exc


@router.get("")
def list_scans(request: Request):
    return review.history(request.app.state.service)


@router.post("")
def create_scan(request: Request, payload: ScanInput):
    with _errors():
        return review.enqueue(request.app.state.service, payload.model_dump())


@router.get("/{scan_id}")
def scan_detail(request: Request, scan_id: ScanId):
    with _errors():
        return review.detail(request.app.state.service, scan_id)


@router.get("/{scan_id}/results")
def scan_results(
    request: Request, scan_id: ScanId, tab: Literal["check", "new", "later", "record"] = "check",
    kind: Literal["all", "image", "video", "live"] = "all",
    level: Literal["all", "exact", "high", "possible", "similar", "upgrade"] = "all",
    search: str = Query("", max_length=1024), page: int = Query(1, ge=1, le=2**31-1),
    page_size: int = Query(50, ge=1, le=100),
):
    with _errors():
        return review.results(request.app.state.service, scan_id, tab=tab, kind=kind, level=level,
                              search=search, page=page, page_size=page_size)


@router.get("/{scan_id}/groups/{group_id}/versions/{version_id}/{resource}")
@router.head("/{scan_id}/groups/{group_id}/versions/{version_id}/{resource}", include_in_schema=False)
def preview(request: Request, scan_id: ScanId, group_id: Key, version_id: Key,
            resource: Literal["thumbnail", "preview", "motion"]):
    service = request.app.state.service
    with _errors():
        thumbnail = resource == "thumbnail"
        file = review.preview_file(service, scan_id, group_id, version_id,
                                   motion=resource == "motion", thumbnail=thumbnail)
        return media_response(request, service.settings, file, thumbnail=thumbnail)


@router.put("/{scan_id}/groups/{group_id}/decision")
def set_decision(request: Request, scan_id: ScanId, group_id: Key, payload: DecisionInput):
    with _errors():
        return review.decide(request.app.state.service, scan_id, group_id, payload.model_dump())


@router.get("/{scan_id}/selection")
def selected_files(request: Request, scan_id: ScanId):
    with _errors():
        return review.selection(request.app.state.service, scan_id)


@router.get("/{scan_id}/plan")
def read_plan(request: Request, scan_id: ScanId):
    service = request.app.state.service
    with _errors():
        return plans.plan_status(service.SessionLocal, service.settings, scan_id)


@router.post("/{scan_id}/plan")
def create_draft(request: Request, scan_id: ScanId):
    service = request.app.state.service
    with _errors():
        return plans.draft_plan(service.SessionLocal, service.settings, scan_id)


def _freeze(request: Request, scan_id: ScanId, payload: FrozenPlan, *, recheck: bool):
    service = request.app.state.service
    with _errors():
        try:
            return plans.freeze_plan(service.SessionLocal, service.settings, scan_id, payload.plan_id, recheck=recheck)
        except plans.StaleMediaError as exc:
            return JSONResponse(status_code=409, content={"error": {"code": "MEDIA_DEDUPE_STALE", "message": str(exc)}})


@router.post("/{scan_id}/plan/freeze")
def freeze_draft(request: Request, scan_id: ScanId, payload: FrozenPlan):
    return _freeze(request, scan_id, payload, recheck=False)


@router.post("/{scan_id}/plan/recheck")
def recheck_frozen(request: Request, scan_id: ScanId, payload: FrozenPlan):
    return _freeze(request, scan_id, payload, recheck=True)


@router.post("/{scan_id}/plan/execute")
def execute(request: Request, scan_id: ScanId, payload: ConfirmedPlan, user: Annotated[User, Depends(require_admin_user)]):
    if not payload.confirm:
        raise HTTPException(422, "请先确认待处理版本和回收去向")
    service = request.app.state.service
    with _errors():
        return plans.enqueue_plan(service.SessionLocal, service.settings, scan_id, payload.plan_id,
                                  payload.destination, user_id=user.id)


@router.post("/{scan_id}/{action}")
def control(request: Request, scan_id: ScanId, action: Literal["pause", "resume", "cancel"]):
    service = request.app.state.service
    with _errors():
        review.detail(service, scan_id)
        operations = {"pause": service.pause_task, "resume": service.resume_task, "cancel": service.cancel_task}
        operations[action](scan_id)
        return review.detail(service, scan_id)
