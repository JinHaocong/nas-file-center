"""Admin endpoints for monthly album previews and confirmed execution."""
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Path, Query, Request
from pydantic import BaseModel, ConfigDict, Field

from app.auth.dependencies import require_admin_user
from app.batch import album_organizer_jobs as jobs
from app.batch.album_organizer_scope import MONTH_PATTERN

router = APIRouter(prefix="/api/media-organizer/albums", tags=["media-organizer"],
                   dependencies=[Depends(require_admin_user)])
JobId = Annotated[int, Path(ge=1, le=2**63 - 1)]
Month = Annotated[str, Field(pattern=MONTH_PATTERN)]


class PreviewRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    root: str = Field(min_length=1, max_length=4096)


class ExecutionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    months: list[Month] = Field(min_length=1, max_length=1200)


@router.post("/previews")
def preview_album(request: Request, payload: PreviewRequest):
    service = request.app.state.service
    try:
        return jobs.enqueue_preview(service.SessionLocal, service.settings, payload.root)
    except (ValueError, OSError) as exc:
        raise HTTPException(409, str(exc)) from exc


@router.get("/previews/{job_id}")
def read_album_preview(request: Request, job_id: JobId):
    service = request.app.state.service
    try:
        return jobs.get_preview(service.SessionLocal, service.settings, job_id)
    except KeyError as exc:
        raise HTTPException(404, "找不到相册预览") from exc
    except (ValueError, OSError) as exc:
        raise HTTPException(409, str(exc)) from exc


@router.get("/previews/{job_id}/mapping")
def read_album_mapping(
    request: Request, job_id: JobId, month: Annotated[str, Query(pattern=MONTH_PATTERN)],
    page: int = Query(1, ge=1), page_size: int = Query(25, ge=1, le=100),
):
    service = request.app.state.service
    try:
        return jobs.get_mapping(service.SessionLocal, service.settings, job_id, month, page=page, page_size=page_size)
    except KeyError as exc:
        raise HTTPException(404, "找不到该月份的路径映射") from exc
    except (ValueError, OSError) as exc:
        raise HTTPException(409, str(exc)) from exc


@router.post("/previews/{job_id}/execute")
def start_album_execution(request: Request, job_id: JobId, payload: ExecutionRequest):
    service = request.app.state.service
    try:
        return jobs.enqueue_batch(service.SessionLocal, service.settings, job_id, payload.months)
    except PermissionError as exc:
        raise HTTPException(403, str(exc)) from exc
    except KeyError as exc:
        raise HTTPException(404, "找不到相册预览") from exc
    except (ValueError, OSError) as exc:
        raise HTTPException(409, str(exc)) from exc


@router.get("/batches/{job_id}")
def read_album_execution(request: Request, job_id: JobId):
    try:
        return jobs.get_batch(request.app.state.service.SessionLocal, job_id)
    except KeyError as exc:
        raise HTTPException(404, "找不到相册整理任务") from exc
