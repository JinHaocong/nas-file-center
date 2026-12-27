from __future__ import annotations

import json
import re
from typing import Any, Literal
from fastapi import APIRouter, Body, Depends, HTTPException, Query, Request
from fastapi.responses import JSONResponse, Response
from sqlalchemy import select
from pydantic import BaseModel, ConfigDict, Field, StrictBool, ValidationError, field_validator, model_validator

from app.auth.dependencies import get_current_user, require_admin_user
from app.batch.rename import RenameRule
from app.batch.directory_rename import preview_immediate_directory_renames
from app.batch.file_rename import preview_immediate_file_renames
from app.batch.filename_audit import audit_immediate_filenames
from app.batch.media_sort import preview_media_sort
from app.batch.directory_compare import compare_directories, verify_directory_pair
from app.cloud_copy.handler import published_destination
from app.exceptions import PlanStaleError, RestoreRequiresPlanError
from app.execution.luolcy_assignment import LUOLCY_ASSIGNMENT_KIND
from app.indexing.search import SearchFileType, search_index
from app.filesystem_overview import directory_overview
from app.filesystem_location import path_formats, resolve_directory
from app.filters.schema import FilterPreviewRequest, FilterPreviewResponse
from app.filters.validation import FilterValidationError
from app.resource_control import ResourcePolicyValidationError
from app.batch_utilities.schema import (
    BatchUtilityPreviewRequest,
    BatchUtilityGenerateRequest,
)
from app.batch_utilities.errors import (
    BatchUtilityError,
    BatchUtilityInvalidConfigError,
)
from app.models import BatchPlan, BatchPlanItem, User, WorkJob
from app.organizers.advanced_rules import OrganizerAdvancedRules
from app.media.catalog import (
    enqueue_media_analysis,
    enqueue_media_integrity_verification,
    list_media_assets,
    media_summary,
)
from app.media.thumbnails import ThumbnailBusy, ThumbnailUnavailable, load_thumbnail
from app.media.corrupt_delete import build_corrupt_delete_preview, create_corrupt_delete_plan
from app.media_dedupe import MEDIA_TASKS
from app.path_safety import UnsafePathError
from app.scanners.diagnostics import diagnose_duplicate_pair
from app.storage_optimization.capability import (
    probe_storage_optimization_between,
    probe_storage_optimization_capabilities,
)
from app.tasks.directory_recent import read_directory_recent_task
from app.service import StateConflictError
from app.planning.dedupe_preview import (
    DedupeEmptyPlanError,
    DedupeError,
    DedupeFactorUnavailableError,
    DedupeInvalidConfigError,
    DedupeLimitExceededError,
    DedupePreviewChangedError,
    DedupeScanNotCompletedError,
    DedupeScanNotFoundError,
)
from app.workflows.schema import (
    PlanRebuildPreviewRequest,
    PlanRebuildRequest,
    WorkflowCreateRequest,
    WorkflowGeneratePlanRequest,
    WorkflowGeneratePlanResponse,
    WorkflowListItem,
    WorkflowPreviewRequest,
    WorkflowPreviewResponse,
    WorkflowResponse,
    WorkflowRevisionCleanupPreview,
    WorkflowRevisionCleanupRequest,
    WorkflowRevisionCleanupResult,
    WorkflowRevisionResponse,
    WorkflowRollbackRequest,
    WorkflowUpdateRequest,
)
from app.workflows.quick_run import (
    QuickWorkflowIndexRequest, QuickWorkflowRunRequest, enqueue_workflow_index, enqueue_workflow_quick_run,
)


router = APIRouter(prefix="/api", tags=["file-center"], dependencies=[Depends(get_current_user)])


_PUBLIC_GENERIC_PLAN_OPERATIONS = frozenset({"quarantine", "touch", "move", "rename"})

_ADMIN_ONLY_PLAN_OPERATIONS = frozenset({
    "hardlink_optimize",
    "reflink_optimize",
    "media_corrupt_unlink_delete",
})


def _plan_requires_admin(plan: BatchPlan | None, session=None) -> bool:
    if plan is None:
        return False
    if plan.kind in {"media-corrupt-delete", LUOLCY_ASSIGNMENT_KIND}:
        return True
    try:
        metadata = json.loads(plan.metadata_json or "{}")
    except Exception:
        metadata = {}
    if (
        isinstance(metadata, dict)
        and metadata.get("source") == "dedupe"
        and metadata.get("storage_action") in {"hardlink", "reflink"}
    ):
        return True
    if session is not None and plan.id is not None:
        reserved_item = session.scalar(
            select(BatchPlanItem.id)
            .where(
                BatchPlanItem.plan_id == plan.id,
                BatchPlanItem.operation.in_(_ADMIN_ONLY_PLAN_OPERATIONS),
            )
            .limit(1)
        )
        if reserved_item is not None:
            return True
    return False


def _require_restricted_plan_admin(request: Request, plan_id: int, user: User) -> None:
    """Fence destructive or inode-changing plan management to administrators."""
    with request.app.state.service.SessionLocal() as session:
        plan = session.get(BatchPlan, plan_id)
        if _plan_requires_admin(plan, session) and user.role != "admin":
            raise HTTPException(403, "Only administrator can manage this plan")


def _require_restricted_task_admin(request: Request, task_id: int, user: User, *, read_only=False) -> None:
    """Protect media paths and restrict management of privileged execution tasks."""
    if user.role == "admin":
        return
    with request.app.state.service.SessionLocal() as session:
        task = session.get(WorkJob, task_id)
        if task and task.kind in MEDIA_TASKS:
            raise HTTPException(403, "只有管理员可以管理媒体去重任务")
        if read_only or task is None or task.kind != "batch-plan-execute":
            return
        try:
            payload = json.loads(task.state_json or "{}")
        except Exception:
            return
        raw_plan_id = payload.get("plan_id") if isinstance(payload, dict) else None
        if not isinstance(raw_plan_id, int) or isinstance(raw_plan_id, bool):
            return
        plan = session.get(BatchPlan, raw_plan_id)
        if _plan_requires_admin(plan, session) and user.role != "admin":
            raise HTTPException(403, "Only administrator can manage this task")


class QuarantineRestoreRequest(BaseModel):
    conflict_policy: str = "skip"
    custom_target: str | None = None


class QuarantinePurgeRequest(BaseModel):
    confirmation: str


class QuarantineRecordBulkDeleteRequest(BaseModel):
    entry_ids: list[int] = Field(min_length=1, max_length=5000)
    confirmation: str

    @field_validator("entry_ids")
    @classmethod
    def validate_entry_ids(cls, values: list[int]) -> list[int]:
        if any(isinstance(value, bool) or not isinstance(value, int) or value <= 0 for value in values):
            raise ValueError("entry_ids must contain positive integers")
        if len(set(values)) != len(values):
            raise ValueError("entry_ids must be unique")
        return values


class AuditClearRequest(BaseModel):
    confirmation: str


class QuarantineRetentionPolicyUpdateRequest(BaseModel):
    quarantine_retention_days: int

    @field_validator("quarantine_retention_days", mode="before")
    @classmethod
    def validate_strict_days(cls, v: Any) -> int:
        if isinstance(v, bool) or not isinstance(v, int):
            raise ValueError("quarantine_retention_days must be an integer")
        if v not in (0, 7, 30, 90):
            raise ValueError("quarantine_retention_days must be one of 0, 7, 30, 90")
        return v


class IndexCreateRequest(BaseModel):
    root: str


class IndexMatchRequest(BaseModel):
    root_keys: list[str] = Field(min_length=1)
    mode: str = "relative-path"
    normalize_pattern: str | None = Field(default=None, max_length=512)
    normalize_replacement: str = ""


class MediaAnalyzeRequest(BaseModel):
    root_keys: list[str] = Field(min_length=1, max_length=100)


class MediaIntegrityVerifyRequest(BaseModel):
    root_keys: list[str] = Field(min_length=1, max_length=100)


class MediaCorruptDeletePreviewRequest(BaseModel):
    media_asset_ids: list[int] = Field(min_length=1, max_length=5000)


class MediaCorruptDeletePlanRequest(BaseModel):
    media_asset_ids: list[int] = Field(min_length=1, max_length=5000)
    expected_preview_digest: str = Field(min_length=64, max_length=64)
    confirmation: str




class ScanCreateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=255)
    roots: list[str] = Field(min_length=1)
    isolate: bool = False
    min_size: str | None = None
    name_patterns: list[str] | None = None
    exclude_patterns: list[str] | None = None


class DedupeDiagnosticRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    path_a: str = Field(min_length=1, max_length=4096)
    path_b: str = Field(min_length=1, max_length=4096)
    scan_job_id: int | None = Field(default=None, ge=1)


class StorageOptimizationCapabilityRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    directory: str | None = Field(default=None, min_length=1, max_length=4096)
    source_directory: str | None = Field(default=None, min_length=1, max_length=4096)
    destination_directory: str | None = Field(default=None, min_length=1, max_length=4096)

    @model_validator(mode="before")
    @classmethod
    def validate_probe_shape(cls, raw: Any) -> Any:
        if not isinstance(raw, dict):
            return raw
        directory = raw.get("directory")
        source = raw.get("source_directory")
        destination = raw.get("destination_directory")
        if directory is not None:
            if source is not None or destination is not None:
                raise ValueError(
                    "directory cannot be mixed with source_directory/destination_directory"
                )
            return raw
        if source is None or destination is None:
            raise ValueError(
                "provide directory or both source_directory and destination_directory"
            )
        return raw


class DedupePreviewRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    scorer_config: dict[str, Any] | None = None
    storage_action: Literal["quarantine", "hardlink", "reflink"] = "quarantine"
    page: int = 1
    page_size: int = 50

    @field_validator("scorer_config", mode="before")
    @classmethod
    def validate_scorer_config(cls, v: Any) -> Any:
        if v is not None and not isinstance(v, dict):
            raise DedupeInvalidConfigError("scorer_config must be a dict or null", details={"field": "scorer_config"})
        return v

    @field_validator("page", mode="before")
    @classmethod
    def validate_page(cls, v: Any) -> int:
        if type(v) is not int or isinstance(v, bool):
            raise DedupeInvalidConfigError("page must be an integer", details={"field": "page"})
        if v < 1:
            raise DedupeInvalidConfigError("page must be >= 1", details={"field": "page"})
        return v

    @field_validator("page_size", mode="before")
    @classmethod
    def validate_page_size(cls, v: Any) -> int:
        if type(v) is not int or isinstance(v, bool):
            raise DedupeInvalidConfigError("page_size must be an integer", details={"field": "page_size"})
        if v < 1:
            raise DedupeInvalidConfigError("page_size must be >= 1", details={"field": "page_size"})
        if v > 500:
            raise DedupeInvalidConfigError("page_size cannot exceed 500", details={"field": "page_size"})
        return v


class DedupePlanRequest(BaseModel):
    policy: str = "balanced-roots"
    path_priority_patterns: list[str] | None = None
    relative_path_priority_patterns: list[str] | None = None
    scorer_config: dict[str, Any] | None = None
    expected_preview_digest: str | None = None
    storage_action: Literal["quarantine", "hardlink", "reflink"] = "quarantine"

    @model_validator(mode="before")
    @classmethod
    def validate_request_shape(cls, raw: Any) -> Any:
        if type(raw) is not dict:
            return raw

        has_scorer = "scorer_config" in raw
        has_expected = "expected_preview_digest" in raw

        if has_scorer:
            scorer = raw.get("scorer_config")
            if type(scorer) is not dict:
                raise DedupeInvalidConfigError(
                    "scorer_config must be an object for advanced Generate",
                    details={"field": "scorer_config"},
                )

            allowed_advanced_keys = {"scorer_config", "expected_preview_digest", "storage_action"}
            extra_or_mixed = [k for k in raw.keys() if k not in allowed_advanced_keys]
            if extra_or_mixed:
                legacy_fields = {
                    "policy",
                    "path_priority_patterns",
                    "relative_path_priority_patterns",
                }
                mixed = [k for k in extra_or_mixed if k in legacy_fields]
                if mixed:
                    raise DedupeInvalidConfigError(
                        "Advanced and legacy dedupe request fields cannot be mixed",
                        details={"mixed_fields": mixed},
                    )
                raise DedupeInvalidConfigError(
                    "Unexpected fields in advanced dedupe generate request",
                    details={"unexpected_fields": extra_or_mixed},
                )

            digest = raw.get("expected_preview_digest")
            if type(digest) is not str or re.fullmatch(r"[0-9a-fA-F]{64}", digest) is None:
                raise DedupeInvalidConfigError(
                    "expected_preview_digest must be exactly 64 hexadecimal characters",
                    details={"field": "expected_preview_digest"},
                )
            return raw

        if has_expected:
            raise DedupeInvalidConfigError(
                "expected_preview_digest requires scorer_config",
                details={"field": "expected_preview_digest"},
            )
        if raw.get("storage_action", "quarantine") != "quarantine":
            raise DedupeInvalidConfigError(
                "hardlink/reflink storage_action requires advanced scorer_config",
                details={"field": "storage_action"},
            )

        return raw

    @property
    def is_advanced(self) -> bool:
        return self.scorer_config is not None


class OrganizerProfileCreateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=255)
    description: str | None = None
    root: str | None = None
    recursive: bool = False
    image_extensions: list[str] | None = None
    video_extensions: list[str] | None = None
    rename_template: str = "{name}"
    statistics_template: str = "[{images}P {videos}V {size}]"
    preserve_tags: list[str] | None = None
    cleanup_patterns: list[str] | None = None
    numbering_mode: str = "none"
    numbering_start: int = 1
    numbering_padding: int = 3
    mtime_mode: str = "none"
    mtime_delay_seconds: float = Field(default=2.0, ge=0.0, le=60.0)
    advanced_rules: OrganizerAdvancedRules | None = None


class OrganizerProfileUpdateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=255)
    description: str | None = None
    root: str | None = None
    recursive: bool = False
    image_extensions: list[str] | None = None
    video_extensions: list[str] | None = None
    rename_template: str = "{name}"
    statistics_template: str = "[{images}P {videos}V {size}]"
    preserve_tags: list[str] | None = None
    cleanup_patterns: list[str] | None = None
    numbering_mode: str = "none"
    numbering_start: int = 1
    numbering_padding: int = 3
    mtime_mode: str = "none"
    mtime_delay_seconds: float = Field(default=2.0, ge=0.0, le=60.0)
    advanced_rules: OrganizerAdvancedRules | None = None


class OrganizerProfilePreviewRequest(BaseModel):
    root: str | None = None
    page: int = Field(default=1, ge=1)
    page_size: int = Field(default=100, ge=1, le=1000)
    only_changed: bool = False
    only_conflicts: bool = False
    snapshot_id: str | None = None


class OrganizerProfilePlanRequest(BaseModel):
    root: str | None = None
    include_touch: bool = True
    expected_preview_digest: str | None = Field(
        default=None,
        min_length=64,
        max_length=64,
        pattern=r"^[0-9a-fA-F]{64}$",
    )


class OrganizerProfileImportRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    schema_version: int = 1
    profile: dict[str, Any]


class PathMatchRequest(BaseModel):
    roots: list[str]
    mode: str = "relative-path"
    normalize_pattern: str | None = Field(default=None, max_length=512)
    normalize_replacement: str = ""


class RenamePreviewRequest(BaseModel):
    paths: list[str]
    selected_files_only: bool = False
    regex_pattern: str | None = Field(default=None, max_length=512)
    regex_replacement: str = Field(default="", max_length=255)
    prefix: str = Field(default="", max_length=255)
    suffix: str = Field(default="", max_length=255)
    number_start: int | None = Field(default=None, ge=0, le=10**9)
    number_width: int = Field(default=3, ge=0, le=12)
    include_parent: bool = False
    source_extension: str | None = None
    target_extension: str | None = None


class ImmediateDirectoryRenamePreviewRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    parent: str = Field(min_length=1, max_length=4096)
    mode: Literal["replace_name", "replace_suffix", "add_prefix", "add_suffix"]
    find: str = Field(default="", max_length=255)
    value: str = Field(default="", max_length=255)


class FilenameAuditPreviewRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    parent: str = Field(min_length=1, max_length=4096)


class MediaSortPreviewRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    parent: str = Field(min_length=1, max_length=4096)
    recursive: bool = Field(default=False, strict=True)
    smart_skip: bool = Field(default=True, strict=True)


class MediaPackagePreviewRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    selection: str = Field(min_length=1, max_length=4096)

class MediaPackageExecuteRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    confirmation: str = Field(min_length=1, max_length=100)



class MediaSortPlanRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    skip_conflicts: bool = Field(default=False, strict=True)


class ImmediateFileRenamePreviewRequest(ImmediateDirectoryRenamePreviewRequest):
    preserve_extension: bool = True


class DirectoryDiffRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    root_a: str = Field(min_length=1, max_length=4096)
    root_b: str = Field(min_length=1, max_length=4096)


class DirectoryDiffVerifyRequest(DirectoryDiffRequest):
    relative_path: str = Field(min_length=1, max_length=4096)


class PlanItemInput(BaseModel):
    operation: str
    source: str
    target: str | None = None
    keep: str | None = None
    expected_size: int = 0
    expected_hash: str | None = None
    selected_file_revision: str | None = Field(default=None, pattern=r"^[a-f0-9]{64}$")
    protected_dir: str | None = None


class PlanCreateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=255)
    kind: str = Field(min_length=1, max_length=64)
    items: list[PlanItemInput] = Field(min_length=1)


class FavoriteCreateRequest(BaseModel):
    path: str = Field(min_length=1)
    label: str | None = None


class RecentRecordRequest(BaseModel):
    paths: list[str] = Field(min_length=1)


class DataLifecyclePolicyUpdateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    audit_retention_days: int = Field(strict=True, ge=0, le=3650)

    @field_validator("audit_retention_days")
    @classmethod
    def validate_audit_retention_days(cls, v: Any) -> int:
        if isinstance(v, bool):
            raise ValueError("audit_retention_days cannot be a boolean")
        if not isinstance(v, int):
            raise ValueError("audit_retention_days must be an integer")
        if v < 0 or v > 3650:
            raise ValueError("audit_retention_days must be between 0 and 3650")
        return v


class FilterPolicyUpdateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    exclude_dir_names: list[str]


# Filesystem Browser & Path Management
@router.get("/filesystem/list")
def list_filesystem(
    request: Request,
    path: str | None = None,
    directories_only: bool = True,
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=100, ge=1, le=500),
    search: str | None = None,
):
    try:
        return request.app.state.service.list_directory(
            path=path,
            directories_only=directories_only,
            page=page,
            page_size=page_size,
            search=search,
        )
    except FileNotFoundError as exc:
        raise HTTPException(404, str(exc)) from exc
    except UnsafePathError:
        # Preserve the directory picker's 400 contract without echoing a resolved private path.
        message = "目录超出允许访问范围"
        return JSONResponse(status_code=400, content={
            "detail": message, "error": {"code": "DIRECTORY_OUT_OF_SCOPE", "message": message},
        }, headers={"Cache-Control": "private, no-store"})
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    except PermissionError as exc:
        raise HTTPException(403, str(exc)) from exc


@router.get("/filesystem/search")
def search_filesystem_index(request: Request, response: Response, q: str = Query(default="", max_length=180),
                            kind: Literal["all", "directory", "file"] = "all",
                            limit: int = Query(default=12, ge=1, le=24),
                            file_type: SearchFileType = "any"):
    response.headers["Cache-Control"] = "private, no-store"
    try:
        return search_index(request.app.state.service.SessionLocal, request.app.state.settings, q, kind, limit, file_type)
    except ValueError as exc:
        raise HTTPException(400, "请检查关键词，最多支持 12 个") from exc
    except OSError as exc:
        raise HTTPException(503, "暂时无法核对索引路径，请稍后重试") from exc


@router.get("/filesystem/resolve-directory")
def resolve_pasted_directory(request: Request, response: Response, path: str = Query(max_length=4096),
                             scope: str | None = Query(default=None, max_length=4096)):
    response.headers["Cache-Control"] = "private, no-store"
    try:
        return {"matches": resolve_directory(path, scope, request.app.state.settings)}
    except OSError as exc:
        raise HTTPException(503, "暂时无法核对挂载目录，请稍后重试") from exc


@router.get("/filesystem/path-formats")
def filesystem_path_formats(request: Request, response: Response, path: str = Query(min_length=1, max_length=4096)):
    headers = {"Cache-Control": "private, no-store"}
    response.headers.update(headers)
    try:
        result = path_formats(path, request.app.state.settings)
    except OSError as exc:
        raise HTTPException(503, "暂时无法读取路径格式，请稍后重试", headers=headers) from exc
    if result is None:
        raise HTTPException(404, "路径不可用", headers=headers)
    return result


@router.get("/filesystem/directory-overview")
def get_directory_overview(request: Request, response: Response, path: str = Query(min_length=1, max_length=8192)):
    response.headers["Cache-Control"] = "private, no-store"
    try:
        return {"overview": directory_overview(path, request.app.state.settings)}
    except (ValueError, RuntimeError) as exc:
        raise HTTPException(403, "无权预览此目录") from exc


@router.get("/filesystem/directory-recent-task")
def get_directory_recent_task(
    request: Request, response: Response, path: str = Query(min_length=1, max_length=8192),
    current_user: User = Depends(get_current_user),
):
    response.headers["Cache-Control"] = "private, no-store"
    service = request.app.state.service
    try:
        return {"task": read_directory_recent_task(service.SessionLocal, service.settings, current_user, path)}
    except (ValueError, RuntimeError, PermissionError) as exc:
        raise HTTPException(403, "无权查看此目录的任务") from exc
    except OSError as exc:
        raise HTTPException(404, "目录不可用") from exc


@router.get("/filesystem/favorites")
def list_favorites(request: Request, current_user: User = Depends(get_current_user)):
    return {"items": request.app.state.service.list_favorites(current_user.id)}


@router.post("/filesystem/favorites")
def add_favorite(
    request: Request,
    payload: FavoriteCreateRequest,
    current_user: User = Depends(get_current_user),
):
    try:
        fav = request.app.state.service.add_favorite(
            current_user.id,
            path=payload.path,
            label=payload.label,
        )
        return fav
    except FileNotFoundError as exc:
        raise HTTPException(404, str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


@router.delete("/filesystem/favorites/{favorite_id}")
def delete_favorite(
    request: Request,
    favorite_id: int,
    current_user: User = Depends(get_current_user),
):
    try:
        request.app.state.service.delete_favorite(current_user.id, favorite_id)
        return {"status": "ok", "deleted_id": favorite_id}
    except KeyError as exc:
        raise HTTPException(404, "favorite not found") from exc


@router.get("/filesystem/recent")
def list_recent(
    request: Request,
    limit: int = Query(default=20, ge=1, le=50),
    current_user: User = Depends(get_current_user),
):
    return {"items": request.app.state.service.list_recent_paths(current_user.id, limit=limit)}


@router.post("/filesystem/recent")
def record_recent(
    request: Request,
    payload: RecentRecordRequest,
    current_user: User = Depends(get_current_user),
):
    return {"items": request.app.state.service.record_recent_paths(current_user.id, payload.paths)}


# Dashboard
@router.get("/dashboard/summary")
def get_dashboard_summary(request: Request):
    return request.app.state.service.dashboard_summary()


# Settings status
@router.get("/settings")
def get_system_settings(request: Request):
    s = request.app.state.settings
    return {
        "allow_mutation": s.allow_mutation,
        "allow_delete": s.allow_delete,
        "protect_last_file": s.protect_last_file,
        "allowed_roots": [str(p) for p in s.allowed_roots],
        "quarantine_root": str(s.quarantine_root),
        "fclones_binary": s.fclones_binary,
        "verification_hash": s.verification_hash,
    }


class ResourcePolicyUpdateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    scan_threads: int = Field(..., strict=True, ge=1, le=32)
    hash_threads: int = Field(..., strict=True, ge=1, le=32)
    io_limit: Literal["low", "normal", "unlimited"]
    job_priority: Literal["normal", "background"]
    active_window_enabled: bool = Field(..., strict=True)
    active_window_start: str | None = None
    active_window_end: str | None = None
    active_window_timezone: str | None = None
    outside_window_mode: Literal["limited", "pause"]


@router.get(
    "/settings/resource-policy",
    dependencies=[Depends(require_admin_user)],
)
def get_resource_policy_endpoint(request: Request):
    return request.app.state.service.get_resource_policy()


@router.put(
    "/settings/resource-policy",
    dependencies=[Depends(require_admin_user)],
)
def update_resource_policy_endpoint(
    request: Request,
    payload: ResourcePolicyUpdateRequest,
):
    try:
        return request.app.state.service.update_resource_policy(
            payload.model_dump()
        )
    except ResourcePolicyValidationError as exc:
        raise HTTPException(
            status_code=422,
            detail=str(exc),
        ) from exc


# Indexes
@router.get("/indexes")
def list_indexes(
    request: Request,
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=20, ge=1, le=500),
):
    return request.app.state.service.list_index_roots(page=page, page_size=page_size)


@router.post("/indexes")
def create_index(request: Request, payload: IndexCreateRequest):
    try:
        return request.app.state.service.enqueue_index(payload.root)
    except (ValueError, OSError) as exc:
        raise HTTPException(400, str(exc)) from exc


@router.delete("/indexes/{index_root_id}")
def delete_index(request: Request, index_root_id: int):
    try:
        return request.app.state.service.delete_index_root(index_root_id)
    except KeyError as exc:
        raise HTTPException(404, f"Index root #{index_root_id} not found") from exc
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc


@router.post("/index-match/preview")
def index_match(request: Request, payload: IndexMatchRequest):
    try:
        groups = request.app.state.service.index_match_preview(
            payload.root_keys,
            mode=payload.mode,
            normalize_pattern=payload.normalize_pattern,
            normalize_replacement=payload.normalize_replacement,
        )
        return {"groups": groups, "count": len(groups)}
    except (ValueError, OSError) as exc:
        raise HTTPException(400, str(exc)) from exc



# Media Metadata + Integrity
@router.get("/media")
def list_media(
    request: Request,
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=50, ge=1, le=500),
    root_key: str | None = Query(default=None),
    media_kind: str | None = Query(default=None),
    integrity_status: str | None = Query(default=None),
    verification_status: str | None = Query(default=None),
    search: str | None = Query(default=None),
):
    try:
        return list_media_assets(
            request.app.state.service.SessionLocal,
            page=page,
            page_size=page_size,
            root_key=root_key,
            media_kind=media_kind,
            integrity_status=integrity_status,
            verification_status=verification_status,
            search=search,
        )
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc


@router.get("/media/thumbnail", response_class=Response, responses={200: {"content": {"image/jpeg": {}}}})
def get_media_thumbnail(
    request: Request,
    path: str = Query(min_length=1, max_length=8192),
    kind: Literal["file", "directory"] = "file",
    size: Literal["thumbnail", "compare"] = "thumbnail",
):
    """Serve an authenticated JPEG or revalidate a private browser copy."""
    try:
        content, etag = load_thumbnail(path, kind == "directory", request.app.state.settings,
                                       comparison=size == "compare")
    except UnsafePathError as exc:
        raise HTTPException(403, "无权预览此路径") from exc
    except ThumbnailBusy as exc:
        raise HTTPException(503, "缩略图正在生成，请稍后重试", headers={"Retry-After": "1"}) from exc
    except (ThumbnailUnavailable, OSError, ValueError, RuntimeError) as exc:
        raise HTTPException(404, "没有可用的缩略图") from exc

    headers = {"Cache-Control": "private, no-store" if size == "compare" else "private, no-cache",
               "ETag": etag, "Vary": "Cookie",
               "Cross-Origin-Resource-Policy": "same-origin", "X-Content-Type-Options": "nosniff"}
    validators = [item.strip().removeprefix("W/") for item in request.headers.get("If-None-Match", "").split(",")]
    if etag in validators or "*" in validators:
        return Response(status_code=304, headers=headers)
    return Response(content=content, media_type="image/jpeg", headers=headers)


@router.get("/media/summary")
def get_media_summary(request: Request):
    return media_summary(request.app.state.service.SessionLocal)


@router.post("/media/analyze")
def analyze_media(request: Request, payload: MediaAnalyzeRequest):
    try:
        return enqueue_media_analysis(
            request.app.state.service.SessionLocal,
            request.app.state.settings,
            payload.root_keys,
        )
    except (ValueError, OSError) as exc:
        raise HTTPException(422, str(exc)) from exc


@router.post("/media/integrity/verify")
def verify_media_integrity(request: Request, payload: MediaIntegrityVerifyRequest):
    try:
        return enqueue_media_integrity_verification(
            request.app.state.service.SessionLocal,
            request.app.state.settings,
            payload.root_keys,
        )
    except (ValueError, OSError) as exc:
        raise HTTPException(422, str(exc)) from exc


@router.post("/media/corrupt-delete/preview")
def preview_corrupt_media_delete(
    request: Request,
    payload: MediaCorruptDeletePreviewRequest,
    _admin_user: User = Depends(require_admin_user),
):
    try:
        return build_corrupt_delete_preview(
            request.app.state.service.SessionLocal,
            request.app.state.settings,
            payload.media_asset_ids,
        )
    except (ValueError, OSError) as exc:
        raise HTTPException(422, str(exc)) from exc


@router.post("/media/corrupt-delete/plan")
def create_corrupt_media_delete_plan(
    request: Request,
    payload: MediaCorruptDeletePlanRequest,
    admin_user: User = Depends(require_admin_user),
):
    try:
        return create_corrupt_delete_plan(
            request.app.state.service.SessionLocal,
            request.app.state.settings,
            asset_ids=payload.media_asset_ids,
            expected_preview_digest=payload.expected_preview_digest,
            confirmation=payload.confirmation,
            requested_by_user_id=admin_user.id,
        )
    except StateConflictError as exc:
        raise HTTPException(409, str(exc)) from exc
    except (ValueError, OSError) as exc:
        raise HTTPException(422, str(exc)) from exc



# Scans
@router.get("/scans")
def list_scans(
    request: Request,
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=20, ge=1, le=500),
):
    return request.app.state.service.list_scans(page=page, page_size=page_size)


@router.post("/scans")
def create_scan(request: Request, payload: ScanCreateRequest):
    try:
        return request.app.state.service.enqueue_scan(
            name=payload.name,
            roots=payload.roots,
            isolate=payload.isolate,
            min_size=payload.min_size,
            name_patterns=payload.name_patterns,
            exclude_patterns=payload.exclude_patterns,
        )
    except (ValueError, OSError) as exc:
        raise HTTPException(400, str(exc)) from exc


@router.post("/scans/diagnose-pair")
def diagnose_scan_pair(request: Request, payload: DedupeDiagnosticRequest):
    try:
        return diagnose_duplicate_pair(
            request.app.state.service.SessionLocal,
            request.app.state.settings,
            path_a=payload.path_a,
            path_b=payload.path_b,
            scan_job_id=payload.scan_job_id,
        )
    except KeyError as exc:
        raise HTTPException(404, "scan not found") from exc
    except (ValueError, OSError) as exc:
        raise HTTPException(400, str(exc)) from exc


@router.post(
    "/storage-optimization/capabilities",
    dependencies=[Depends(require_admin_user)],
)
def storage_optimization_capabilities(
    request: Request,
    payload: StorageOptimizationCapabilityRequest,
):
    settings = request.app.state.settings
    if not settings.allow_mutation:
        raise HTTPException(
            status_code=409,
            detail="Storage capability probe requires ALLOW_MUTATION=true",
        )
    if payload.directory is not None:
        return probe_storage_optimization_capabilities(
            payload.directory,
            settings.allowed_roots,
        )
    assert payload.source_directory is not None
    assert payload.destination_directory is not None
    return probe_storage_optimization_between(
        payload.source_directory,
        payload.destination_directory,
        settings.allowed_roots,
    )


@router.get("/scans/{scan_job_id}")
def scan_detail(request: Request, scan_job_id: int):
    try:
        return request.app.state.service.scan_detail(scan_job_id)
    except KeyError as exc:
        raise HTTPException(404, "scan not found") from exc


@router.get("/scans/{scan_job_id}/groups")
def scan_groups(
    request: Request,
    scan_job_id: int,
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=20, ge=1, le=500),
):
    try:
        return request.app.state.service.scan_groups(scan_job_id, page=page, page_size=page_size)
    except KeyError as exc:
        raise HTTPException(404, "scan not found") from exc


@router.post("/scans/{scan_job_id}/dedupe-preview")
def dedupe_preview(
    request: Request,
    scan_job_id: int,
    payload: DedupePreviewRequest = Body(...),
):
    service = request.app.state.service
    try:
        return service.get_dedupe_preview(
            scan_job_id=scan_job_id,
            scorer_config=payload.scorer_config,
            storage_action=payload.storage_action,
            page=payload.page,
            page_size=payload.page_size,
        )
    except DedupeError as exc:
        return JSONResponse(status_code=exc.status_code, content=exc.to_dict())
    except ValueError as exc:
        msg = str(exc)
        if "DEDUPE_FACTOR_UNAVAILABLE" in msg:
            err = DedupeFactorUnavailableError(msg)
        elif "DEDUPE_LIMIT_EXCEEDED" in msg:
            err = DedupeLimitExceededError(msg)
        else:
            err = DedupeInvalidConfigError(msg)
        return JSONResponse(status_code=err.status_code, content=err.to_dict())


@router.post("/scans/{scan_job_id}/dedupe-plan")
def create_dedupe_plan(
    request: Request,
    scan_job_id: int,
    payload: DedupePlanRequest,
    current_user: User = Depends(get_current_user),
):
    service = request.app.state.service
    try:
        if payload.is_advanced:
            assert payload.scorer_config is not None
            assert payload.expected_preview_digest is not None
            if payload.storage_action in {"hardlink", "reflink"} and current_user.role != "admin":
                raise HTTPException(
                    403,
                    "Only administrator can generate Hardlink/Reflink optimization plans",
                )
            try:
                return service.create_advanced_dedupe_plan(
                    scan_job_id,
                    scorer_config=payload.scorer_config,
                    expected_preview_digest=payload.expected_preview_digest,
                    storage_action=payload.storage_action,
                )
            except ValueError as exc:
                msg = str(exc)
                if "DEDUPE_FACTOR_UNAVAILABLE" in msg:
                    err = DedupeFactorUnavailableError(msg)
                elif "DEDUPE_LIMIT_EXCEEDED" in msg:
                    err = DedupeLimitExceededError(msg)
                else:
                    err = DedupeInvalidConfigError(msg)
                return JSONResponse(status_code=err.status_code, content=err.to_dict())

        return service.create_dedupe_plan(
            scan_job_id,
            policy=payload.policy,
            path_priority_patterns=payload.path_priority_patterns,
            relative_path_priority_patterns=payload.relative_path_priority_patterns,
        )
    except DedupeError as exc:
        return JSONResponse(status_code=exc.status_code, content=exc.to_dict())
    except KeyError as exc:
        raise HTTPException(404, "scan not found") from exc
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc


@router.delete("/scans/{scan_job_id}")
def delete_scan(request: Request, scan_job_id: int):
    try:
        return request.app.state.service.delete_scan(scan_job_id)
    except KeyError as exc:
        raise HTTPException(404, "Scan not found") from exc
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc



# =========================================================================
# Task Engine Endpoints (TASK-033)
# =========================================================================

class ClearTaskHistoryRequest(BaseModel):
    statuses: list[str] | None = None
    clear_media_cache: StrictBool = False
    clear_media_ignores: StrictBool = False


class RecycleDecisionRequest(BaseModel):
    decision: Literal["stop", "quarantine", "review_recycled", "recover_staging"]
    review_token: str | None = Field(default=None, max_length=128)


@router.get("/tasks")
def list_tasks(
    request: Request,
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=50, ge=1, le=500),
    status: str | None = None,
    job_type: str | None = None,
    q: str | None = Query(default=None, max_length=200),
    current_user: User = Depends(get_current_user),
):
    return request.app.state.service.list_tasks(
        page=page, page_size=page_size, status=status, job_type=job_type, keyword=q,
        include_organizer_results=current_user.role == "admin",
    )


@router.get("/tasks/worker")
def get_worker_status(request: Request):
    return request.app.state.service.get_worker_status()


@router.get("/tasks/queue")
def read_task_queue(request: Request, current_user: User = Depends(get_current_user)):
    return request.app.state.service.task_service.list_active_queue(include_scopes=current_user.role == "admin")


@router.get("/tasks/organizer-reports", dependencies=[Depends(require_admin_user)])
def list_organizer_reports(request: Request, page: int = Query(1, ge=1),
                           page_size: int = Query(50, ge=1, le=100)):
    from app.batch.organizer_report_cleanup import inventory

    service = request.app.state.service
    try:
        return inventory(service.SessionLocal, service.settings, page=page, page_size=page_size)
    except (OSError, ValueError) as exc:
        raise HTTPException(409, "无法读取智能整理报告目录") from exc


@router.post("/tasks/clear-history")
def clear_task_history(request: Request, body: ClearTaskHistoryRequest | None = None,
                       current_user: User = Depends(get_current_user)):
    options = body or ClearTaskHistoryRequest()
    if (options.clear_media_cache or options.clear_media_ignores) and current_user.role != "admin":
        raise HTTPException(403, "只有管理员可以清理媒体缓存和忽略记录")
    try:
        return request.app.state.service.clear_task_history(
            statuses=options.statuses, reclaim_reports=current_user.role == "admin",
            clear_media_cache=options.clear_media_cache, clear_media_ignores=options.clear_media_ignores,
        )
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


@router.get("/tasks/{task_id}")
def get_task_detail(request: Request, task_id: int, current_user: User = Depends(get_current_user)):
    _require_restricted_task_admin(request, task_id, current_user, read_only=True)
    try:
        detail = request.app.state.service.get_task_detail(task_id)
    except KeyError as exc:
        raise HTTPException(404, "Task not found") from exc
    if detail.get("job_type") == "cloud-copy":
        if current_user.role == "admin":
            destination = published_destination(detail, request.app.state.settings)
            if destination is not None:
                detail["destination_directory"] = destination
        detail["checkpoint"].pop("published_identity", None)
    return detail


@router.post("/tasks/{task_id}/pause")
def pause_task(
    request: Request,
    task_id: int,
    current_user: User = Depends(get_current_user),
):
    _require_restricted_task_admin(request, task_id, current_user)
    try:
        return request.app.state.service.pause_task(task_id)
    except KeyError as exc:
        raise HTTPException(404, "Task not found") from exc
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc


@router.post("/tasks/{task_id}/resume")
def resume_task(
    request: Request,
    task_id: int,
    current_user: User = Depends(get_current_user),
):
    _require_restricted_task_admin(request, task_id, current_user)
    try:
        return request.app.state.service.resume_task(task_id)
    except KeyError as exc:
        raise HTTPException(404, "Task not found") from exc
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc


@router.post("/tasks/{task_id}/cancel")
def cancel_task(
    request: Request,
    task_id: int,
    current_user: User = Depends(get_current_user),
):
    _require_restricted_task_admin(request, task_id, current_user)
    try:
        return request.app.state.service.cancel_task(task_id)
    except KeyError as exc:
        raise HTTPException(404, "Task not found") from exc
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc


@router.post("/tasks/{task_id}/recycle-decision")
def decide_recycle_destination(
    request: Request,
    task_id: int,
    body: RecycleDecisionRequest,
    current_user: User = Depends(get_current_user),
):
    _require_restricted_task_admin(request, task_id, current_user)
    try:
        return request.app.state.service.task_service.decide_recycle_destination(
            task_id, body.decision, actor_id=current_user.id, is_admin=current_user.role == "admin",
            review_token=body.review_token,
        )
    except KeyError as exc:
        raise HTTPException(404, "Task not found") from exc
    except PermissionError as exc:
        raise HTTPException(403, str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc


@router.post("/tasks/{task_id}/retry")
def retry_task(
    request: Request,
    task_id: int,
    current_user: User = Depends(get_current_user),
):
    _require_restricted_task_admin(request, task_id, current_user)
    try:
        return request.app.state.service.retry_task(task_id, user_id=current_user.id)
    except KeyError as exc:
        raise HTTPException(404, "Task not found") from exc
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc


@router.delete("/tasks/{task_id}")
def delete_task(
    request: Request,
    task_id: int,
    current_user: User = Depends(get_current_user),
    clear_media_cache: bool = False,
    clear_media_ignores: bool = False,
):
    _require_restricted_task_admin(request, task_id, current_user)
    try:
        return request.app.state.service.delete_task(
            task_id, reclaim_reports=current_user.role == "admin",
            clear_media_cache=clear_media_cache, clear_media_ignores=clear_media_ignores,
        )
    except KeyError as exc:
        raise HTTPException(404, "Task not found") from exc
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc


@router.get("/tasks/{task_id}/logs")
def get_task_logs(
    request: Request,
    task_id: int,
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=50, ge=1, le=500),
    level: str | None = None,
    current_user: User = Depends(get_current_user),
):
    _require_restricted_task_admin(request, task_id, current_user, read_only=True)
    try:
        return request.app.state.service.get_task_logs(
            task_id, page=page, page_size=page_size, level=level
        )
    except KeyError as exc:
        raise HTTPException(404, "Task not found") from exc


# Legacy compatibility routes for v0.3.1 / v0.3.2 UI
@router.get("/work-jobs")
def list_work_jobs(
    request: Request,
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=20, ge=1, le=500),
):
    return request.app.state.service.list_work_jobs(page=page, page_size=page_size)


@router.get("/work-jobs/{work_job_id}")
def work_job_detail(request: Request, work_job_id: int):
    try:
        return request.app.state.service.work_job_detail(work_job_id)
    except KeyError as exc:
        raise HTTPException(404, "work job not found") from exc


# =========================================================================
# Organizer Profiles Endpoints
# =========================================================================

@router.get("/organizer-profiles")
def list_organizer_profiles(
    request: Request,
    page: int = Query(1, ge=1),
    page_size: int = Query(50, ge=1, le=200),
    search: str | None = None,
    current_user: User = Depends(get_current_user),
):
    items, total = request.app.state.service.list_organizer_profiles(
        user_id=current_user.id,
        page=page,
        page_size=page_size,
        search=search,
    )
    return {"items": items, "total": total, "page": page, "page_size": page_size}


@router.post("/organizer-profiles")
def create_organizer_profile(
    request: Request,
    payload: OrganizerProfileCreateRequest,
    current_user: User = Depends(get_current_user),
):
    try:
        profile = request.app.state.service.create_organizer_profile(
            user_id=current_user.id,
            payload=payload.model_dump(),
        )
        return profile
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


@router.get("/organizer-profiles/{profile_id}")
def get_organizer_profile(
    request: Request,
    profile_id: int,
    current_user: User = Depends(get_current_user),
):
    try:
        profile = request.app.state.service.get_organizer_profile(profile_id, current_user.id)
        if not profile:
            raise HTTPException(404, "方案不存在")
        return profile
    except PermissionError as exc:
        raise HTTPException(403, str(exc)) from exc


@router.put("/organizer-profiles/{profile_id}")
def update_organizer_profile(
    request: Request,
    profile_id: int,
    payload: OrganizerProfileUpdateRequest,
    current_user: User = Depends(get_current_user),
):
    try:
        profile = request.app.state.service.update_organizer_profile(
            profile_id=profile_id,
            user_id=current_user.id,
            payload=payload.model_dump(),
        )
        return profile
    except PermissionError as exc:
        raise HTTPException(403, str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


@router.delete("/organizer-profiles/{profile_id}")
def delete_organizer_profile(
    request: Request,
    profile_id: int,
    current_user: User = Depends(get_current_user),
):
    try:
        request.app.state.service.delete_organizer_profile(profile_id, current_user.id)
        return {"success": True}
    except PermissionError as exc:
        raise HTTPException(403, str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


@router.post("/organizer-profiles/{profile_id}/clone")
def clone_organizer_profile(
    request: Request,
    profile_id: int,
    current_user: User = Depends(get_current_user),
):
    try:
        cloned = request.app.state.service.clone_organizer_profile(profile_id, current_user.id)
        return cloned
    except PermissionError as exc:
        raise HTTPException(403, str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


@router.get("/organizer-profiles/{profile_id}/export")
def export_organizer_profile(
    request: Request,
    profile_id: int,
    current_user: User = Depends(get_current_user),
):
    try:
        return request.app.state.service.export_organizer_profile(profile_id, current_user.id)
    except PermissionError as exc:
        raise HTTPException(403, str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


@router.post("/organizer-profiles/import")
def import_organizer_profile(
    request: Request,
    payload: OrganizerProfileImportRequest,
    current_user: User = Depends(get_current_user),
):
    try:
        imported = request.app.state.service.import_organizer_profile(
            user_id=current_user.id,
            payload=payload.model_dump(),
        )
        return imported
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


@router.post("/organizer-profiles/{profile_id}/preview")
def preview_organizer_profile(
    request: Request,
    profile_id: int,
    payload: OrganizerProfilePreviewRequest = Body(default_factory=OrganizerProfilePreviewRequest),
    current_user: User = Depends(get_current_user),
):
    try:
        return request.app.state.service.preview_organizer_profile(
            profile_id=profile_id,
            user_id=current_user.id,
            root_override=payload.root,
            page=payload.page,
            page_size=payload.page_size,
            only_changed=payload.only_changed,
            only_conflicts=payload.only_conflicts,
            snapshot_id=payload.snapshot_id,
        )
    except PermissionError as exc:
        raise HTTPException(403, str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


@router.post("/organizer-profiles/{profile_id}/plan")
def create_organizer_plan(
    request: Request,
    profile_id: int,
    payload: OrganizerProfilePlanRequest = Body(default_factory=OrganizerProfilePlanRequest),
    current_user: User = Depends(get_current_user),
):
    try:
        plan = request.app.state.service.create_organizer_plan(
            profile_id=profile_id,
            user_id=current_user.id,
            root_override=payload.root,
            include_touch=payload.include_touch,
            expected_preview_digest=payload.expected_preview_digest,
        )
        return {"id": plan.id, "name": plan.name, "kind": plan.kind, "status": plan.status}
    except PermissionError as exc:
        raise HTTPException(403, str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


@router.post("/path-match/preview")
def path_match(request: Request, payload: PathMatchRequest):
    try:
        groups = request.app.state.service.path_match_preview(
            payload.roots,
            mode=payload.mode,
            normalize_pattern=payload.normalize_pattern,
            normalize_replacement=payload.normalize_replacement,
        )
        return {"groups": groups, "count": len(groups)}
    except (ValueError, OSError) as exc:
        raise HTTPException(400, str(exc)) from exc


@router.post("/rename/preview")
def rename_preview(request: Request, payload: RenamePreviewRequest):
    try:
        rule = RenameRule(
            regex_pattern=payload.regex_pattern,
            regex_replacement=payload.regex_replacement,
            prefix=payload.prefix,
            suffix=payload.suffix,
            number_start=payload.number_start,
            number_width=payload.number_width,
            include_parent=payload.include_parent,
            source_extension=payload.source_extension,
            target_extension=payload.target_extension,
        )
        return {"items": request.app.state.service.rename_preview(
            payload.paths, rule, selected_files_only=payload.selected_files_only,
        )}
    except (ValueError, OSError) as exc:
        raise HTTPException(400, str(exc)) from exc


@router.post("/rename/directories/preview")
def immediate_directory_rename_preview(
    request: Request, payload: ImmediateDirectoryRenamePreviewRequest
):
    """Preview direct child *directories*, never recursive and never mutating."""
    try:
        items = preview_immediate_directory_renames(
            payload.parent,
            mode=payload.mode,
            find=payload.find,
            value=payload.value,
            allowed_roots=request.app.state.settings.allowed_roots,
            quarantine_root=request.app.state.settings.quarantine_root,
        )
        return {"items": items, "count": len(items)}
    except (ValueError, OSError) as exc:
        raise HTTPException(400, str(exc)) from exc


@router.post("/rename/files/preview")
def immediate_file_rename_preview(
    request: Request, payload: ImmediateFileRenamePreviewRequest
):
    """Preview regular files only; no recursion or filesystem mutations."""
    try:
        items = preview_immediate_file_renames(
            payload.parent, mode=payload.mode,
            find=payload.find, value=payload.value,
            preserve_extension=payload.preserve_extension,
            allowed_roots=request.app.state.settings.allowed_roots,
            quarantine_root=request.app.state.settings.quarantine_root,
        )
        return {"items": items, "count": len(items)}
    except (ValueError, OSError) as exc:
        raise HTTPException(400, str(exc)) from exc


@router.post("/filenames/audit/preview")
def filename_quality_audit_preview(request: Request, payload: FilenameAuditPreviewRequest):
    """Inspect only immediate regular file names. Never changes filesystem data."""
    try:
        return audit_immediate_filenames(
            payload.parent,
            allowed_roots=request.app.state.settings.allowed_roots,
            quarantine_root=request.app.state.settings.quarantine_root,
        )
    except (ValueError, OSError) as exc:
        raise HTTPException(400, str(exc)) from exc


@router.post("/media_package/previews")
def enqueue_media_package_preview_request(
    request: Request, payload: MediaPackagePreviewRequest,
    _user: User = Depends(require_admin_user),
):
    """Read-only MediaPackage package scan, scoped to configured DATA_MOUNT."""
    from app.batch.media_package_jobs import enqueue_media_package_preview
    try:
        return enqueue_media_package_preview(
            request.app.state.service.SessionLocal,
            request.app.state.settings, selection=payload.selection,
        )
    except (ValueError, OSError) as exc:
        raise HTTPException(409, str(exc)) from exc


@router.get("/media_package/previews/{job_id}")
def get_media_package_preview_request(
    request: Request, job_id: int,
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=25, ge=1, le=100),
    status_filter: str = Query(default="all"),
    _user: User = Depends(require_admin_user),
):
    """Paged, status-filtered read-only MediaPackage preview report."""
    from app.batch.media_package_jobs import get_media_package_preview
    try:
        return get_media_package_preview(
            request.app.state.service.SessionLocal,
            request.app.state.settings, job_id,
            page=page, page_size=page_size, status_filter=status_filter,
        )
    except KeyError as exc:
        raise HTTPException(404, "MediaPackage preview task not found") from exc
    except (ValueError, OSError) as exc:
        raise HTTPException(409, str(exc)) from exc


@router.post("/media_package/previews/{job_id}/execute")
def start_media_package_execution(
    request: Request, job_id: int, payload: MediaPackageExecuteRequest,
    _user: User = Depends(require_admin_user),
):
    """Explicit user-confirmed MediaPackage execution; no implicit file mutation."""
    from app.batch.media_package_execute_jobs import enqueue_media_package_execution
    try:
        return enqueue_media_package_execution(
            request.app.state.service.SessionLocal,
            request.app.state.settings,
            preview_job_id=job_id, confirmation=payload.confirmation,
        )
    except KeyError as exc:
        raise HTTPException(404, "MediaPackage preview task not found") from exc
    except (ValueError, PermissionError, OSError) as exc:
        raise HTTPException(409, str(exc)) from exc


@router.post("/media_package/executions/{job_id}/recover")
def recover_failed_media_package_execution(
    request: Request, job_id: int, payload: MediaPackageExecuteRequest,
    _user: User = Depends(require_admin_user),
):
    """One-shot, explicit reconciliation of a specific failed frozen execution."""
    from app.batch.media_package_execute_jobs import enqueue_media_package_recovery
    try:
        return enqueue_media_package_recovery(
            request.app.state.service.SessionLocal, request.app.state.settings,
            failed_job_id=job_id, confirmation=payload.confirmation,
        )
    except KeyError as exc:
        raise HTTPException(404, "Failed media package execution task not found") from exc
    except (ValueError, PermissionError, OSError) as exc:
        raise HTTPException(409, str(exc)) from exc


@router.get("/media_package/executions/{job_id}")
def get_media_package_execution_status(
    request: Request, job_id: int,
    _user: User = Depends(require_admin_user),
):
    from app.batch.media_package_execute_jobs import get_media_package_execution
    try:
        return get_media_package_execution(request.app.state.service.SessionLocal, job_id)
    except KeyError as exc:
        raise HTTPException(404, "MediaPackage execution task not found") from exc


@router.post("/media-sort/preview")
def media_sort_preview(request: Request, payload: MediaSortPreviewRequest):
    """Read-only preview; creates only generic Move Plan proposals."""
    try:
        return preview_media_sort(
            payload.parent,
            recursive=payload.recursive,
            smart_skip=payload.smart_skip,
            allowed_roots=request.app.state.settings.allowed_roots,
            quarantine_root=request.app.state.settings.quarantine_root,
        )
    except (ValueError, OSError) as exc:
        raise HTTPException(400, str(exc)) from exc


@router.post("/media-sort/previews")
def enqueue_media_sort_preview(request: Request, payload: MediaSortPreviewRequest):
    """Queue an incremental read-only scan; no 50k-entry HTTP request."""
    from app.batch.media_sort_jobs import enqueue_media_preview
    try:
        return enqueue_media_preview(
            request.app.state.service.SessionLocal, request.app.state.settings,
            parent=payload.parent, recursive=payload.recursive,
            smart_skip=payload.smart_skip,
        )
    except (ValueError, OSError) as exc:
        raise HTTPException(409, str(exc)) from exc


@router.get("/media-sort/previews/{job_id}")
def media_sort_preview_page(
    request: Request, job_id: int,
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=25, ge=1, le=100),
    skip_page: int = Query(default=1, ge=1),
    skip_page_size: int = Query(default=25, ge=1, le=100),
    item_filter: Literal["all", "ready", "conflict"] = "all",
):
    from app.batch.media_sort_jobs import get_media_preview
    try:
        return get_media_preview(
            request.app.state.service.SessionLocal, request.app.state.settings,
            job_id, page=page, page_size=page_size,
            skip_page=skip_page, skip_page_size=skip_page_size,
            item_filter=item_filter,
        )
    except KeyError as exc:
        raise HTTPException(404, "Preview task not found") from exc
    except (ValueError, OSError) as exc:
        raise HTTPException(409, str(exc)) from exc


@router.post("/media-sort/previews/{job_id}/plan")
def media_sort_generate_plan(
    request: Request, job_id: int,
    payload: MediaSortPlanRequest | None = None,
):
    from app.batch.media_sort_jobs import enqueue_media_plan
    try:
        return enqueue_media_plan(
            request.app.state.service.SessionLocal, request.app.state.settings, job_id,
            skip_conflicts=payload.skip_conflicts if payload is not None else False,
        )
    except KeyError as exc:
        raise HTTPException(404, "Preview task not found") from exc
    except (ValueError, OSError) as exc:
        raise HTTPException(409, str(exc)) from exc


@router.get("/media-sort/plan-jobs/{job_id}")
def media_sort_plan_job(request: Request, job_id: int):
    from app.batch.media_sort_jobs import get_media_plan_job
    try:
        return get_media_plan_job(request.app.state.service.SessionLocal, job_id)
    except KeyError as exc:
        raise HTTPException(404, "Plan generation task not found") from exc


@router.post("/directories/compare/preview")
def directory_diff_preview(request: Request, payload: DirectoryDiffRequest):
    """Read-only relative-path comparison; equal sizes are not proof of equal content."""
    try:
        return compare_directories(
            payload.root_a, payload.root_b,
            allowed_roots=request.app.state.settings.allowed_roots,
            quarantine_root=request.app.state.settings.quarantine_root,
        )
    except (ValueError, OSError) as exc:
        raise HTTPException(400, str(exc)) from exc


@router.post("/directories/compare/verify")
def directory_diff_verify(request: Request, payload: DirectoryDiffVerifyRequest):
    """Explicit bounded SHA256 verification for exactly one file pair."""
    try:
        return verify_directory_pair(
            payload.root_a, payload.root_b, payload.relative_path,
            allowed_roots=request.app.state.settings.allowed_roots,
            quarantine_root=request.app.state.settings.quarantine_root,
        )
    except (ValueError, OSError) as exc:
        raise HTTPException(400, str(exc)) from exc


# Plans
class PlanClearHistoryRequest(BaseModel):
    statuses: list[str] | None = None


@router.post("/plans/clear-history")
def clear_plan_history(request: Request, body: PlanClearHistoryRequest | None = None):
    try:
        statuses = body.statuses if body else None
        return request.app.state.service.clear_plan_history(statuses=statuses)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


@router.get("/plans/legacy/summary")
def legacy_plan_summary(request: Request):
    return request.app.state.service.legacy_plan_summary()


@router.post("/plans/legacy/clear")
def clear_legacy_plans(request: Request):
    return request.app.state.service.clear_legacy_plans()


@router.get("/plans")
def list_plans(
    request: Request,
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=20, ge=1, le=500),
):
    return request.app.state.service.list_plans(page=page, page_size=page_size)


@router.post("/plans")
def create_plan(request: Request, payload: PlanCreateRequest):
    unsupported_operations = sorted({
        item.operation
        for item in payload.items
        if item.operation not in _PUBLIC_GENERIC_PLAN_OPERATIONS
    })
    if unsupported_operations:
        raise HTTPException(
            400,
            "Unsupported generic plan operation(s): " + ", ".join(unsupported_operations),
        )
    try:
        plan = request.app.state.service.create_plan(
            name=payload.name,
            kind=payload.kind,
            items=[item.model_dump() for item in payload.items],
        )
        return {"id": plan.id, "status": plan.status, "expected_changes": plan.expected_changes}
    except (ValueError, OSError) as exc:
        raise HTTPException(400, str(exc)) from exc


@router.get("/plans/{plan_id}")
def plan_detail(
    request: Request,
    plan_id: int,
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=50, ge=1, le=500),
):
    try:
        return request.app.state.service.plan_detail(plan_id, page=page, page_size=page_size)
    except KeyError as exc:
        raise HTTPException(404, "plan not found") from exc


@router.get("/plans/{plan_id}/items")
def plan_items(
    request: Request,
    plan_id: int,
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=50, ge=1, le=500),
):
    try:
        return request.app.state.service.plan_items(plan_id, page=page, page_size=page_size)
    except KeyError as exc:
        raise HTTPException(404, "plan not found") from exc


@router.post("/plans/{plan_id}/stage-tasks/{stage}")
def enqueue_media_sort_plan_stage(
    request: Request, plan_id: int, stage: Literal["freeze", "validate"],
    current_user: User = Depends(get_current_user),
):
    _require_restricted_plan_admin(request, plan_id, current_user)
    from app.batch.media_sort_jobs import enqueue_plan_stage
    try:
        return enqueue_plan_stage(request.app.state.service.SessionLocal, plan_id, stage)
    except KeyError as exc:
        raise HTTPException(404, "Plan not found") from exc
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc


@router.get("/plans/{plan_id}/stage-task")
def media_sort_plan_stage_status(request: Request, plan_id: int):
    from app.batch.media_sort_jobs import get_plan_stage
    try:
        return {"job": get_plan_stage(request.app.state.service.SessionLocal, plan_id)}
    except KeyError as exc:
        raise HTTPException(404, "Plan not found") from exc


@router.post("/plans/{plan_id}/freeze")
def freeze(
    request: Request,
    plan_id: int,
    current_user: User = Depends(get_current_user),
):
    _require_restricted_plan_admin(request, plan_id, current_user)
    try:
        plan = request.app.state.service.freeze_plan(plan_id)
        return {"id": plan.id, "status": plan.status}
    except KeyError as exc:
        raise HTTPException(404, "plan not found") from exc
    except OSError as exc:
        # A draft Plan can become unfrozen-able when a source disappears,
        # permissions change, or the backing filesystem can no longer stat it.
        # This is a state conflict, not an internal server error.
        raise HTTPException(409, f"计划源文件状态已变化，无法冻结: {exc}") from exc
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc


@router.post("/plans/{plan_id}/validate")
def validate(
    request: Request,
    plan_id: int,
    current_user: User = Depends(get_current_user),
):
    _require_restricted_plan_admin(request, plan_id, current_user)
    try:
        return request.app.state.service.validate_plan(plan_id)
    except KeyError as exc:
        raise HTTPException(404, "plan not found") from exc
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc


class PlanExecuteRequest(BaseModel):
    recycle_destination: Literal["native", "quarantine"] | None = None


@router.get("/plans/{plan_id}/recycle-preflight")
def plan_recycle_preflight(
    request: Request,
    plan_id: int,
    current_user: User = Depends(get_current_user),
):
    _require_restricted_plan_admin(request, plan_id, current_user)
    try:
        return request.app.state.service.plan_recycle_preflight(plan_id)
    except KeyError as exc:
        raise HTTPException(404, "plan not found") from exc
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc


@router.post("/plans/{plan_id}/execute")
def execute(
    request: Request,
    plan_id: int,
    body: PlanExecuteRequest | None = None,
    current_user: User = Depends(get_current_user),
):
    _require_restricted_plan_admin(request, plan_id, current_user)
    try:
        return request.app.state.service.enqueue_plan_execution(
            plan_id, user_id=current_user.id, recycle_destination=body.recycle_destination if body else None,
        )
    except PlanStaleError as exc:
        return JSONResponse(
            status_code=409,
            content={
                "error": {
                    "code": "PLAN_STALE",
                    "message": exc.message,
                    "details": {
                        "plan_id": exc.plan_id,
                        "stale_count": len(exc.stale_items),
                        "stale_items": exc.stale_items,
                    },
                }
            },
        )
    except KeyError as exc:
        raise HTTPException(404, "plan not found") from exc
    except StateConflictError as exc:
        raise HTTPException(409, str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc



@router.delete("/plans/{plan_id}")
def delete_plan(request: Request, plan_id: int):
    try:
        return request.app.state.service.delete_plan(plan_id)
    except KeyError as exc:
        raise HTTPException(404, "Plan not found") from exc
    except StateConflictError as exc:
        raise HTTPException(409, str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc


@router.post("/plans/{plan_id}/undo-plan")
def undo_plan(
    request: Request,
    plan_id: int,
    current_user: User = Depends(get_current_user),
):
    try:
        return request.app.state.service.create_undo_plan(plan_id, user_id=current_user.id)
    except KeyError as exc:
        raise HTTPException(404, str(exc)) from exc
    except StateConflictError as exc:
        raise HTTPException(409, str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


@router.post("/plans/{plan_id}/rebuild-preview")
def rebuild_plan_preview(
    request: Request,
    plan_id: int,
    payload: PlanRebuildPreviewRequest | None = None,
    current_user: User = Depends(get_current_user),
):
    body = payload or PlanRebuildPreviewRequest()
    try:
        return request.app.state.service.rebuild_plan_preview(
            plan_id=plan_id,
            page=body.page,
            page_size=body.page_size,
            only_changed=body.only_changed,
            user_id=current_user.id,
        )
    except KeyError as exc:
        raise HTTPException(404, "Plan not found") from exc


@router.post("/plans/{plan_id}/rebuild", status_code=201)
def rebuild_plan(
    request: Request,
    plan_id: int,
    payload: PlanRebuildRequest,
    current_user: User = Depends(get_current_user),
):
    try:
        return request.app.state.service.rebuild_plan(
            plan_id=plan_id,
            expected_compile_digest=payload.expected_compile_digest,
            plan_name=payload.plan_name,
            user_id=current_user.id,
        )
    except KeyError as exc:
        raise HTTPException(404, "Plan not found") from exc


@router.get("/plans/{plan_id}/operation-journal")
def list_plan_operation_journal(
    request: Request,
    plan_id: int,
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=50, ge=1, le=500),
):
    return request.app.state.service.list_operation_journal(
        page=page,
        page_size=page_size,
        plan_id=plan_id,
    )


@router.get("/operation-journal")
def list_operation_journal(
    request: Request,
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=50, ge=1, le=500),
    operation: str | None = Query(default=None),
    plan_id: int | None = Query(default=None),
    task_id: int | None = Query(default=None),
):
    return request.app.state.service.list_operation_journal(
        page=page,
        page_size=page_size,
        operation=operation,
        plan_id=plan_id,
        task_id=task_id,
    )



# Audit
@router.get("/audit")
def list_audit_events(
    request: Request,
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=20, ge=1, le=500),
    query: str | None = Query(default=None),
    operation: str | None = Query(default=None),
):
    return request.app.state.service.list_audit_events(
        page=page,
        page_size=page_size,
        query=query,
        operation=operation,
    )


@router.get("/audit/retention-preview")
def preview_audit_retention(request: Request):
    return request.app.state.service.preview_audit_retention()


@router.post("/audit/clear")
def clear_audit_history(
    request: Request,
    payload: AuditClearRequest,
    admin_user: User = Depends(require_admin_user),
):
    try:
        return request.app.state.service.clear_audit_history(
            confirmation=payload.confirmation,
        )
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


@router.post("/audit/apply-retention")
def apply_audit_retention(
    request: Request,
    admin_user: User = Depends(require_admin_user),
):
    try:
        return request.app.state.service.apply_audit_retention()
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


# Data Lifecycle Policy
@router.get("/data-lifecycle")
def get_data_lifecycle_policy(request: Request):
    return request.app.state.service.get_data_lifecycle_policy()


@router.put("/data-lifecycle")
def update_data_lifecycle_policy(
    request: Request,
    body: DataLifecyclePolicyUpdateRequest,
    admin_user: User = Depends(require_admin_user),
):
    try:
        return request.app.state.service.update_data_lifecycle_policy(body.audit_retention_days)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


# Filter Policy
@router.get("/filter-policy")
def get_filter_policy(request: Request, current_user: User = Depends(get_current_user)):
    return request.app.state.service.get_filter_policy()


@router.put("/filter-policy")
def update_filter_policy(
    request: Request,
    body: FilterPolicyUpdateRequest,
    admin_user: User = Depends(require_admin_user),
):
    try:
        return request.app.state.service.update_filter_policy(body.exclude_dir_names)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc


@router.post("/filters/preview", response_model=FilterPreviewResponse)
def preview_filter(
    request: Request,
    payload: FilterPreviewRequest,
    current_user: User = Depends(get_current_user),
):
    try:
        return request.app.state.service.preview_filter(
            roots=payload.roots,
            filter_node=payload.filter,
            page=payload.page,
            page_size=payload.page_size,
            sort_by=payload.sort_by,
            sort_order=payload.sort_order,
        )
    except UnsafePathError as exc:
        raise HTTPException(400, str(exc)) from exc
    except KeyError as exc:
        raise HTTPException(422, str(exc)) from exc
    except (FilterValidationError, ValueError) as exc:
        raise HTTPException(422, str(exc)) from exc


# Quarantine Core
@router.get("/quarantine")
def list_quarantine(
    request: Request,
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=50, ge=1, le=500),
    state: str | None = Query(default=None),
    query: str | None = Query(default=None),
    search: str | None = Query(default=None),
):
    effective_query = query if query is not None else search
    return request.app.state.service.list_quarantine_entries(
        page=page,
        page_size=page_size,
        state=state,
        search=effective_query,
    )


@router.get("/quarantine/retention-policy")
def get_quarantine_retention_policy(request: Request):
    return request.app.state.service.get_quarantine_retention_policy()


@router.put("/quarantine/retention-policy")
def update_quarantine_retention_policy(
    request: Request,
    payload: QuarantineRetentionPolicyUpdateRequest,
    admin_user: User = Depends(require_admin_user),
):
    try:
        return request.app.state.service.update_quarantine_retention_policy(
            payload.quarantine_retention_days
        )
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


@router.post("/quarantine/records/bulk-delete")
def bulk_delete_quarantine_records(
    request: Request,
    payload: QuarantineRecordBulkDeleteRequest,
    admin_user: User = Depends(require_admin_user),
):
    try:
        return request.app.state.service.bulk_delete_quarantine_records(
            payload.entry_ids,
            confirmation=payload.confirmation,
            is_admin=True,
            user_id=admin_user.id,
        )
    except KeyError as exc:
        raise HTTPException(404, str(exc)) from exc
    except PermissionError as exc:
        raise HTTPException(403, str(exc)) from exc
    except StateConflictError as exc:
        raise HTTPException(409, str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


@router.get("/quarantine/{id}")
def get_quarantine_entry(request: Request, id: int):
    try:
        return request.app.state.service.get_quarantine_entry(id)
    except KeyError as exc:
        raise HTTPException(404, str(exc)) from exc


@router.get("/quarantine/{id}/recovery-diagnostic")
def quarantine_recovery_diagnostic(
    request: Request,
    id: int,
    admin_user: User = Depends(require_admin_user),
):
    """Admin-only metadata inspection; never triggers replay, purge or DB writes."""
    try:
        return request.app.state.service.get_quarantine_recovery_diagnostic(id)
    except KeyError as exc:
        raise HTTPException(404, str(exc)) from exc


@router.post("/quarantine/{id}/restore")
def restore_quarantine_entry(
    request: Request,
    id: int,
    payload: QuarantineRestoreRequest = QuarantineRestoreRequest(),
    current_user: User = Depends(get_current_user),
):
    try:
        return request.app.state.service.restore_quarantine_entry(
            id,
            conflict_policy=payload.conflict_policy,
            custom_target=payload.custom_target,
            user_id=current_user.id,
        )
    except KeyError as exc:
        raise HTTPException(404, str(exc)) from exc
    except StateConflictError as exc:
        raise HTTPException(409, str(exc)) from exc
    except RestoreRequiresPlanError as exc:
        # Transactional (.tx) entries can only be restored by the Worker
        # through the bulk restore plan; tell the client to take that path.
        # Other permission errors (for example EACCES on the disk) are not
        # this case and keep their usual handling.
        raise HTTPException(
            409,
            {"code": "RESTORE_REQUIRES_PLAN", "message": str(exc)},
        ) from exc
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(500, str(exc)) from exc


@router.delete("/quarantine/{id}/owner-deleted-record")
def forget_owner_deleted_quarantine_record(
    request: Request,
    id: int,
    confirmation: str = Query(...),
    admin_user: User = Depends(require_admin_user),
):
    """Incident #357: database-only, explicit administrator override."""
    try:
        return request.app.state.service.forget_owner_deleted_quarantine_record(
            id, confirmation=confirmation, is_admin=True, user_id=admin_user.id,
        )
    except KeyError as exc:
        raise HTTPException(404, str(exc)) from exc
    except PermissionError as exc:
        raise HTTPException(403, str(exc)) from exc
    except StateConflictError as exc:
        raise HTTPException(409, str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


@router.delete("/quarantine/{id}/orphan-transaction-record")
def retire_orphaned_quarantine_transaction_record(
    request: Request,
    id: int,
    confirmation: str = Query(...),
    admin_user: User = Depends(require_admin_user),
):
    """Explicit, audited admin-only retirement; never touches filesystem."""
    try:
        return request.app.state.service.retire_orphaned_quarantine_transaction_record(
            id,
            confirmation=confirmation,
            is_admin=True,
            user_id=admin_user.id,
        )
    except KeyError as exc:
        raise HTTPException(404, str(exc)) from exc
    except PermissionError as exc:
        raise HTTPException(403, str(exc)) from exc
    except StateConflictError as exc:
        raise HTTPException(409, str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


@router.delete("/quarantine/{id}/missing-record")
def cleanup_missing_quarantine_record(
    request: Request,
    id: int,
    confirmation: str = Query(...),
    admin_user: User = Depends(require_admin_user),
):
    """Explicit admin-only, metadata-only retirement; never purge filesystem."""
    try:
        return request.app.state.service.cleanup_missing_quarantine_record(
            id,
            confirmation=confirmation,
            is_admin=True,
            user_id=admin_user.id,
        )
    except KeyError as exc:
        raise HTTPException(404, str(exc)) from exc
    except PermissionError as exc:
        raise HTTPException(403, str(exc)) from exc
    except StateConflictError as exc:
        raise HTTPException(409, str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


@router.delete("/quarantine/{id}/record")
def delete_quarantine_record(
    request: Request,
    id: int,
    confirmation: str = Query(...),
    admin_user: User = Depends(require_admin_user),
):
    try:
        return request.app.state.service.delete_quarantine_record(
            id,
            confirmation=confirmation,
            is_admin=True,
            user_id=admin_user.id,
        )
    except KeyError as exc:
        raise HTTPException(404, str(exc)) from exc
    except PermissionError as exc:
        raise HTTPException(403, str(exc)) from exc
    except StateConflictError as exc:
        raise HTTPException(409, str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


@router.post("/quarantine/{id}/purge")
def purge_quarantine_entry(
    request: Request,
    id: int,
    payload: QuarantinePurgeRequest,
    admin_user: User = Depends(require_admin_user),
):
    try:
        return request.app.state.service.purge_quarantine_entry(
            id,
            confirmation=payload.confirmation,
            is_admin=True,
        )
    except KeyError as exc:
        raise HTTPException(404, str(exc)) from exc
    except PermissionError as exc:
        raise HTTPException(403, str(exc)) from exc
    except StateConflictError as exc:
        raise HTTPException(409, str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


# Workflow Routes
@router.get("/workflows", response_model=list[WorkflowListItem])
def list_workflows(
    request: Request,
    include_archived: bool = Query(default=False),
    current_user: User = Depends(get_current_user),
):
    return request.app.state.service.workflow_service.list_workflows(include_archived=include_archived)


@router.post("/workflows", response_model=WorkflowResponse, status_code=201)
def create_workflow(
    request: Request,
    payload: WorkflowCreateRequest,
    admin_user: User = Depends(require_admin_user),
):
    return request.app.state.service.workflow_service.create_workflow(admin_user.id, payload)


@router.get("/workflows/{workflow_id}", response_model=WorkflowResponse)
def get_workflow(
    request: Request,
    workflow_id: int,
    current_user: User = Depends(get_current_user),
):
    return request.app.state.service.workflow_service.get_workflow(workflow_id)


@router.get("/workflows/{workflow_id}/latest-run")
def latest_workflow_run(request: Request, workflow_id: int, current_user: User = Depends(get_current_user)):
    service = request.app.state.service
    return service.task_service.latest_workflow_run(workflow_id)


@router.put("/workflows/{workflow_id}", response_model=WorkflowResponse)
def update_workflow(
    request: Request,
    workflow_id: int,
    payload: WorkflowUpdateRequest,
    admin_user: User = Depends(require_admin_user),
):
    return request.app.state.service.workflow_service.update_workflow(admin_user.id, workflow_id, payload)


@router.delete("/workflows/{workflow_id}")
def archive_workflow(
    request: Request,
    workflow_id: int,
    expected_current_revision: int = Query(...),
    admin_user: User = Depends(require_admin_user),
):
    request.app.state.service.workflow_service.archive_workflow(
        admin_user.id,
        workflow_id,
        expected_current_revision=expected_current_revision,
    )
    return {"status": "ok", "archived": True}


@router.delete("/workflows/{workflow_id}/permanent")
def permanently_delete_workflow(
    request: Request,
    workflow_id: int,
    expected_current_revision: int = Query(...),
    confirmation: str = Query(...),
    admin_user: User = Depends(require_admin_user),
):
    return request.app.state.service.workflow_service.permanent_delete_workflow(
        admin_user.id,
        workflow_id,
        expected_current_revision=expected_current_revision,
        confirmation=confirmation,
    )


@router.post("/workflows/{workflow_id}/rollback", response_model=WorkflowResponse)
def rollback_workflow(
    request: Request,
    workflow_id: int,
    payload: WorkflowRollbackRequest,
    admin_user: User = Depends(require_admin_user),
):
    return request.app.state.service.workflow_service.rollback_workflow(admin_user.id, workflow_id, payload)


@router.get("/workflows/{workflow_id}/revisions", response_model=list[WorkflowRevisionResponse])
def list_workflow_revisions(
    request: Request,
    workflow_id: int,
    current_user: User = Depends(get_current_user),
):
    return request.app.state.service.workflow_service.list_workflow_revisions(workflow_id)


@router.get("/workflows/{workflow_id}/revision-cleanup", response_model=WorkflowRevisionCleanupPreview)
def preview_workflow_revision_cleanup(
    request: Request,
    workflow_id: int,
    admin_user: User = Depends(require_admin_user),
):
    return request.app.state.service.workflow_service.preview_workflow_revision_cleanup(workflow_id)


@router.post("/workflows/{workflow_id}/revision-cleanup", response_model=WorkflowRevisionCleanupResult)
def cleanup_workflow_revisions(
    request: Request,
    workflow_id: int,
    payload: WorkflowRevisionCleanupRequest,
    admin_user: User = Depends(require_admin_user),
):
    return request.app.state.service.workflow_service.cleanup_workflow_revisions(admin_user.id, workflow_id, payload)


@router.get("/workflows/{workflow_id}/revisions/{revision}", response_model=WorkflowRevisionResponse)
def get_workflow_revision(
    request: Request,
    workflow_id: int,
    revision: int,
    current_user: User = Depends(get_current_user),
):
    return request.app.state.service.workflow_service.get_workflow_revision(workflow_id, revision)


@router.post("/workflows/{workflow_id}/preview", response_model=WorkflowPreviewResponse)
def preview_workflow(
    request: Request,
    workflow_id: int,
    payload: WorkflowPreviewRequest = Body(default_factory=WorkflowPreviewRequest),
    current_user: User = Depends(get_current_user),
):
    return request.app.state.service.workflow_service.preview_workflow(
        workflow_id, payload, actor_id=current_user.id,
    )


@router.post("/workflows/{workflow_id}/generate-plan", response_model=WorkflowGeneratePlanResponse, status_code=201)
def generate_workflow_plan(
    request: Request,
    workflow_id: int,
    payload: WorkflowGeneratePlanRequest,
    current_user: User = Depends(get_current_user),
):
    return request.app.state.service.workflow_service.generate_plan(current_user.id, workflow_id, payload)


@router.post("/workflows/{workflow_id}/quick-run", status_code=202)
def confirm_workflow_quick_run(
    request: Request,
    workflow_id: int,
    payload: QuickWorkflowRunRequest,
    current_user: User = Depends(get_current_user),
):
    service = request.app.state.service
    return enqueue_workflow_quick_run(
        service.SessionLocal, service.settings, actor_id=current_user.id, workflow_id=workflow_id, payload=payload,
    )


@router.post("/workflows/{workflow_id}/quick-run/index", status_code=202)
def confirm_workflow_index(
    request: Request,
    workflow_id: int,
    payload: QuickWorkflowIndexRequest,
    current_user: User = Depends(get_current_user),
):
    service = request.app.state.service
    return enqueue_workflow_index(
        service.SessionLocal, service.settings, actor_id=current_user.id, workflow_id=workflow_id, payload=payload,
    )


@router.get("/workflows/quick-runs/{job_id}/result")
def workflow_quick_run_result(
    request: Request,
    job_id: int,
    response: Response,
    page: int = Query(default=1, ge=1),
    current_user: User = Depends(get_current_user),
):
    from app.workflows.quick_run_result import read_workflow_quick_run_result

    service = request.app.state.service
    response.headers["Cache-Control"] = "private, no-store"
    try:
        return read_workflow_quick_run_result(service.SessionLocal, service.settings, current_user.id, job_id, page)
    except (KeyError, OverflowError) as exc:
        raise HTTPException(404, "工作流执行回执不可用") from exc


@router.post("/batch-utilities/preview")
def preview_batch_utility(
    request: Request,
    payload: Any = Body(...),
    current_user: User = Depends(get_current_user),
):
    try:
        req = BatchUtilityPreviewRequest.model_validate(payload)
    except ValidationError as ve:
        safe_errors = [
            {"loc": [str(x) for x in e.get("loc", ())], "msg": str(e.get("msg")), "type": str(e.get("type"))}
            for e in ve.errors()
        ]
        err = BatchUtilityInvalidConfigError(f"Validation error: {ve}", details={"errors": safe_errors})
        return JSONResponse(status_code=err.status_code, content=err.to_dict())
    except Exception as e:
        err = BatchUtilityInvalidConfigError(f"Malformed request payload: {e}")
        return JSONResponse(status_code=err.status_code, content=err.to_dict())

    service = request.app.state.service
    try:
        preview_data = service.get_batch_utility_preview(
            action=req.action,
            page=req.page,
            page_size=req.page_size,
        )
        return preview_data
    except BatchUtilityError as bu_err:
        return JSONResponse(status_code=bu_err.status_code, content=bu_err.to_dict())
    except Exception as e:
        err = BatchUtilityInvalidConfigError(str(e))
        return JSONResponse(status_code=err.status_code, content=err.to_dict())


@router.post("/batch-utilities/generate-plan", status_code=201)
def generate_batch_utility_plan(
    request: Request,
    payload: Any = Body(...),
    current_user: User = Depends(get_current_user),
):
    try:
        req = BatchUtilityGenerateRequest.model_validate(payload)
    except ValidationError as ve:
        safe_errors = [
            {"loc": [str(x) for x in e.get("loc", ())], "msg": str(e.get("msg")), "type": str(e.get("type"))}
            for e in ve.errors()
        ]
        err = BatchUtilityInvalidConfigError(f"Validation error: {ve}", details={"errors": safe_errors})
        return JSONResponse(status_code=err.status_code, content=err.to_dict())
    except Exception as e:
        err = BatchUtilityInvalidConfigError(f"Malformed request payload: {e}")
        return JSONResponse(status_code=err.status_code, content=err.to_dict())

    service = request.app.state.service
    try:
        plan_data = service.create_batch_utility_plan(
            action=req.action,
            expected_preview_digest=req.expected_preview_digest,
        )
        return JSONResponse(status_code=201, content=plan_data)
    except BatchUtilityError as bu_err:
        return JSONResponse(status_code=bu_err.status_code, content=bu_err.to_dict())
    except Exception as e:
        err = BatchUtilityInvalidConfigError(str(e))
        return JSONResponse(status_code=err.status_code, content=err.to_dict())



