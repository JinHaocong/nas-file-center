from __future__ import annotations

import math
from typing import Annotated, Any, Literal, Union
from pydantic import AfterValidator, BaseModel, ConfigDict, Field, ValidationInfo, field_validator, model_validator

from app.filters.schema import FilterNode
from app.organizers.advanced_rules import OrganizerAdvancedRules, normalize_advanced_rules
from app.organizers.profile_validation import (
    DEFAULT_ORGANIZER_CLEANUP_PATTERNS,
    DEFAULT_ORGANIZER_IMAGE_EXTENSIONS,
    DEFAULT_ORGANIZER_MTIME_DELAY_SECONDS,
    DEFAULT_ORGANIZER_MTIME_MODE,
    DEFAULT_ORGANIZER_NUMBERING_MODE,
    DEFAULT_ORGANIZER_NUMBERING_PADDING,
    DEFAULT_ORGANIZER_NUMBERING_START,
    DEFAULT_ORGANIZER_PRESERVE_TAGS,
    DEFAULT_ORGANIZER_RECURSIVE,
    DEFAULT_ORGANIZER_RENAME_TEMPLATE,
    DEFAULT_ORGANIZER_STATISTICS_TEMPLATE,
    DEFAULT_ORGANIZER_VIDEO_EXTENSIONS,
    normalize_preserve_tags,
    validate_and_normalize_image_extensions,
    validate_and_normalize_video_extensions,
    validate_profile_cleanup_patterns,
    validate_profile_name,
    validate_rename_template,
    validate_statistics_template,
)


class BaseStep(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str
    type: str


class ScanStep(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str
    type: Literal["scan"] = "scan"
    root_ids: list[int] = Field(default_factory=list)
    subpath: str = ""


class FilterStep(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str
    type: Literal["filter"] = "filter"
    filter: FilterNode


class RenameStep(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str
    type: Literal["rename"] = "rename"
    pattern: str
    replacement: str


class MoveStep(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str
    type: Literal["move"] = "move"
    destination_root_id: int
    destination_subpath: str = ""


class TouchStep(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str
    type: Literal["touch"] = "touch"
    mtime_ns: int | None = None
    touch_now: bool = True


class QuarantineStep(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str
    type: Literal["quarantine"] = "quarantine"
    reason: str = "quarantine by workflow"


class OrganizerProfileSnapshot(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str
    description: str | None = None
    root: str | None = None
    recursive: bool = DEFAULT_ORGANIZER_RECURSIVE
    image_extensions: list[str] = Field(default_factory=lambda: list(DEFAULT_ORGANIZER_IMAGE_EXTENSIONS))
    video_extensions: list[str] = Field(default_factory=lambda: list(DEFAULT_ORGANIZER_VIDEO_EXTENSIONS))
    rename_template: str = DEFAULT_ORGANIZER_RENAME_TEMPLATE
    statistics_template: str = DEFAULT_ORGANIZER_STATISTICS_TEMPLATE
    preserve_tags: list[str] = Field(default_factory=list)
    cleanup_patterns: list[str] = Field(default_factory=list)
    numbering_mode: Literal["none", "sequential"] = DEFAULT_ORGANIZER_NUMBERING_MODE
    numbering_start: int = DEFAULT_ORGANIZER_NUMBERING_START
    numbering_padding: int = DEFAULT_ORGANIZER_NUMBERING_PADDING
    mtime_mode: Literal["none", "ordered"] = DEFAULT_ORGANIZER_MTIME_MODE
    mtime_delay_seconds: float = DEFAULT_ORGANIZER_MTIME_DELAY_SECONDS
    advanced_rules: OrganizerAdvancedRules | None = None

    @field_validator("name", mode="before")
    @classmethod
    def validate_name(cls, v: Any) -> str:
        return validate_profile_name(v)

    @field_validator("recursive", mode="before")
    @classmethod
    def validate_recursive_bool(cls, v: Any) -> bool:
        if isinstance(v, bool):
            return v
        raise ValueError("recursive must be a boolean")

    @field_validator("numbering_start", mode="before")
    @classmethod
    def validate_numbering_start(cls, v: Any) -> int:
        if isinstance(v, bool) or not isinstance(v, int):
            raise ValueError("numbering_start must be an integer")
        if v < 0:
            raise ValueError("numbering_start must be >= 0")
        return v

    @field_validator("numbering_padding", mode="before")
    @classmethod
    def validate_numbering_padding(cls, v: Any) -> int:
        if isinstance(v, bool) or not isinstance(v, int):
            raise ValueError("numbering_padding must be an integer")
        if v < 1 or v > 10:
            raise ValueError("numbering_padding must be between 1 and 10")
        return v

    @field_validator("mtime_delay_seconds", mode="before")
    @classmethod
    def validate_mtime_delay(cls, v: Any) -> float:
        if isinstance(v, bool) or not isinstance(v, (int, float)):
            raise ValueError("mtime_delay_seconds must be a finite number")
        val = float(v)
        if not math.isfinite(val):
            raise ValueError("mtime_delay_seconds must be a finite number")
        if val < 0.0 or val > 60.0:
            raise ValueError("mtime_delay_seconds must be between 0.0 and 60.0")
        return val

    @field_validator("image_extensions", mode="before")
    @classmethod
    def validate_images(cls, v: Any) -> list[str]:
        return validate_and_normalize_image_extensions(v)

    @field_validator("video_extensions", mode="before")
    @classmethod
    def validate_videos(cls, v: Any) -> list[str]:
        return validate_and_normalize_video_extensions(v)

    @field_validator("preserve_tags", mode="before")
    @classmethod
    def validate_tags(cls, v: Any) -> list[str]:
        return normalize_preserve_tags(v)

    @field_validator("cleanup_patterns", mode="before")
    @classmethod
    def validate_cleanup(cls, v: Any) -> list[str]:
        return validate_profile_cleanup_patterns(v)

    @field_validator("rename_template", mode="before")
    @classmethod
    def validate_rename_tmpl(cls, v: Any) -> str:
        return validate_rename_template(v)

    @field_validator("statistics_template", mode="before")
    @classmethod
    def validate_stats_tmpl(cls, v: Any) -> str:
        return validate_statistics_template(v)

    @model_validator(mode="after")
    def validate_advanced_rules_compatibility(self):
        normalize_advanced_rules(
            self.advanced_rules,
            recursive=self.recursive,
            mtime_mode=self.mtime_mode,
        )
        return self


class OrganizeStep(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str
    type: Literal["organize"] = "organize"
    profile_snapshot: OrganizerProfileSnapshot


class DedupeStep(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str
    type: Literal["dedupe"] = "dedupe"
    scorer_config: dict[str, Any]

    @model_validator(mode="before")
    @classmethod
    def validate_explicit_scorer_config(cls, data: Any) -> Any:
        from app.workflows.errors import WorkflowValidationError

        if isinstance(data, dict):
            if data.get("type") is not None and data.get("type") != "dedupe":
                return data
            if "scorer_config" not in data:
                raise WorkflowValidationError(
                    "Dedupe step requires explicit scorer_config",
                    code="DEDUPE_INVALID_CONFIG",
                    status_code=422,
                )
            if not isinstance(data.get("scorer_config"), dict):
                raise WorkflowValidationError(
                    "scorer_config must be a dictionary",
                    code="DEDUPE_INVALID_CONFIG",
                    status_code=422,
                )
        elif hasattr(data, "scorer_config"):
            if getattr(data, "type", None) not in (None, "dedupe"):
                return data
            cfg = getattr(data, "scorer_config")
            if cfg is None or not isinstance(cfg, dict):
                raise WorkflowValidationError(
                    "scorer_config must be a dictionary",
                    code="DEDUPE_INVALID_CONFIG",
                    status_code=422,
                )
        return data


class SingleChildWrapperCollapseStep(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str
    type: Literal["single_child_wrapper_collapse"] = "single_child_wrapper_collapse"
    root_id: int = Field(gt=0, strict=True)
    subpath: str = ""


WorkflowStep = Union[
    ScanStep,
    FilterStep,
    RenameStep,
    MoveStep,
    TouchStep,
    QuarantineStep,
    OrganizeStep,
    DedupeStep,
    SingleChildWrapperCollapseStep,
]


class WorkflowDefinition(BaseModel):
    model_config = ConfigDict(extra="forbid")
    schema_version: int = 1
    mode: Literal["file", "organizer", "dedupe", "utility"]
    steps: list[WorkflowStep]

    @field_validator("steps", mode="before")
    @classmethod
    def pre_validate_raw_steps(cls, v: Any, info: ValidationInfo) -> Any:
        from app.workflows.validation import validate_raw_steps_types
        mode = info.data.get("mode") if info and hasattr(info, "data") else None
        if isinstance(v, list):
            validate_raw_steps_types(v, mode=mode)
        return v

    @field_validator("steps")
    @classmethod
    def validate_steps_not_empty(cls, v: list[WorkflowStep]) -> list[WorkflowStep]:
        from app.workflows.errors import WorkflowValidationError
        if not v:
            raise WorkflowValidationError("Workflow must contain at least one step", code="EMPTY_STEPS")
        return v


class RuntimeInputs(BaseModel):
    model_config = ConfigDict(extra="forbid")
    root_ids: list[int] | None = None
    scan_job_id: int | None = None

    @field_validator("scan_job_id", mode="before")
    @classmethod
    def validate_scan_job_id(cls, v: Any) -> int | None:
        if v is None:
            return None
        if isinstance(v, bool) or not isinstance(v, int):
            raise ValueError("scan_job_id cannot be boolean; strict positive integer required")
        if v <= 0:
            raise ValueError("scan_job_id must be a positive integer")
        return v

    @field_validator("root_ids", mode="before")
    @classmethod
    def validate_root_ids(cls, v: Any) -> list[int] | None:
        if v is None:
            return None
        if not isinstance(v, list):
            raise ValueError("root_ids must be a list")
        for item in v:
            if isinstance(item, bool) or not isinstance(item, int) or item <= 0:
                raise ValueError("root_ids must contain positive integers, no booleans")
        return v


class WorkflowRunInputs(RuntimeInputs):
    directory: str | None = Field(default=None, min_length=1, max_length=4096, strict=True)

    @model_validator(mode="before")
    @classmethod
    def accept_scheduled_inputs(cls, value: Any) -> Any:
        """Preserve existing scheduled workflow requests that use RuntimeInputs."""
        return value.model_dump() if isinstance(value, RuntimeInputs) and not isinstance(value, cls) else value

    @model_validator(mode="after")
    def validate_directory_contract(self) -> WorkflowRunInputs:
        from app.workflows.errors import WorkflowValidationError
        if self.directory is not None and (self.root_ids is not None or self.scan_job_id is not None):
            raise WorkflowValidationError(
                "本次执行目录不能和其他范围参数同时提交", code="AMBIGUOUS_RUNTIME_INPUTS",
            )
        return self


class WorkflowCreateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(min_length=1, max_length=128)
    description: str = Field(default="", max_length=1000)
    definition: WorkflowDefinition


class WorkflowUpdateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str | None = Field(default=None, min_length=1, max_length=128)
    description: str | None = Field(default=None, max_length=1000)
    expected_current_revision: int = Field(ge=1)
    definition: WorkflowDefinition | None = None


class WorkflowRollbackRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    target_revision: int = Field(ge=1)
    expected_current_revision: int = Field(ge=1)


class WorkflowListItem(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: int
    name: str
    description: str
    mode: Literal["file", "organizer", "dedupe", "utility"]
    current_revision: int
    is_builtin: bool
    archived_at: str | None = None
    created_at: str
    updated_at: str


class PlanRebuildPreviewRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    page: int = Field(default=1, ge=1)
    page_size: int = Field(default=50, ge=1, le=500)
    only_changed: bool = False


class PlanRebuildRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    expected_compile_digest: str = Field(min_length=64, max_length=64, pattern=r"^[0-9a-fA-F]{64}$")
    plan_name: str | None = None


class WorkflowResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: int
    name: str
    description: str
    current_revision: int
    is_builtin: bool
    created_by_user_id: int | None = None
    archived_at: str | None = None
    created_at: str
    updated_at: str
    definition: WorkflowDefinition
    definition_sha256: str


class WorkflowRevisionResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: int
    workflow_id: int
    revision: int
    definition: dict[str, Any]
    definition_sha256: str
    created_by_user_id: int | None = None
    created_at: str


WorkflowRevisionRetentionReason = Literal["current", "plan", "schedule", "run"]


class WorkflowRetainedRevision(BaseModel):
    revision: int
    reasons: list[WorkflowRevisionRetentionReason]


class WorkflowRevisionCleanupPreview(BaseModel):
    current_revision: int
    removable_revisions: list[int]
    retained: list[WorkflowRetainedRevision]


class WorkflowRevisionCleanupRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    expected_current_revision: int = Field(ge=1, strict=True)
    expected_revisions: list[Annotated[int, Field(ge=1, strict=True)]] = Field(min_length=1)


class WorkflowRevisionCleanupResult(BaseModel):
    deleted_revisions: list[int]


def _validate_workflow_index_job_id(value: str) -> str:
    """Keep the exact SQLite task identifier across the HTTP boundary."""
    if len(value) == 19 and value > "9223372036854775807":
        raise ValueError("无效的索引任务编号")
    return value


ExactWorkflowIndexJobId = Annotated[
    str, Field(strict=True, pattern=r"^[1-9][0-9]{0,18}$"), AfterValidator(_validate_workflow_index_job_id),
]


class WorkflowPreviewRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    revision: int | None = Field(default=None, ge=1)
    runtime_inputs: WorkflowRunInputs | None = None
    root_ids: list[int] | None = None
    utility_directory: str | None = Field(default=None, min_length=1, max_length=4096, strict=True)
    utility_index_job_id: ExactWorkflowIndexJobId | None = None
    page: int = Field(default=1, ge=1)
    page_size: int = Field(default=50, ge=1, le=500)
    only_changed: bool = False

    @model_validator(mode="after")
    def validate_root_contract(self) -> WorkflowPreviewRequest:
        from app.workflows.errors import WorkflowValidationError
        if self.root_ids is not None and self.runtime_inputs is not None:
            raise WorkflowValidationError(
                "Ambiguous root inputs: provide root_ids only within runtime_inputs",
                code="AMBIGUOUS_RUNTIME_INPUTS",
            )
        return self


class WorkflowPreviewItem(BaseModel):
    model_config = ConfigDict(extra="forbid")
    source_path: str
    target_path: str | None = None
    operation: str
    mtime_ns: int | None = None
    changed: bool = True
    metadata: dict[str, Any] = Field(default_factory=dict)


class WorkflowPreviewResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")
    workflow_id: int
    revision: int
    workflow_revision: int
    definition_sha256: str
    workflow_mode: Literal["file", "organizer", "dedupe", "utility"] = "file"
    preview_source: Literal[
        "index",
        "organizer-live-readonly",
        "completed-scan-readonly-safety",
        "utility-live-readonly",
    ] = "index"
    live_filesystem_verified: Literal[False] = False
    compile_digest: str
    matched_count: int
    matched_bytes: int
    planned_operations_count: int
    page: int
    page_size: int
    total_pages: int
    items: list[WorkflowPreviewItem]
    dedupe_summary: dict[str, Any] | None = None
    utility_summary: dict[str, Any] | None = None
    organizer_summary: dict[str, Any] | None = None
    file_summary: dict[str, Any] | None = None


class WorkflowGeneratePlanRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    expected_compile_digest: str = Field(min_length=64, max_length=64, pattern=r"^[0-9a-fA-F]{64}$")
    expected_preview_digest: str | None = Field(
        default=None,
        min_length=64,
        max_length=64,
        pattern=r"^[0-9a-fA-F]{64}$",
    )
    revision: int | None = Field(default=None, ge=1)
    runtime_inputs: WorkflowRunInputs | None = None
    root_ids: list[int] | None = None
    selected_candidate_ids: list[str] | None = None
    plan_name: str | None = None

    @field_validator("selected_candidate_ids", mode="before")
    @classmethod
    def validate_selected_candidate_ids(cls, v: Any) -> list[str] | None:
        if v is None:
            return None
        if not isinstance(v, list):
            raise ValueError("selected_candidate_ids must be a list")
        seen: set[str] = set()
        normalized: list[str] = []
        for item in v:
            if not isinstance(item, str) or len(item) != 64:
                raise ValueError("selected_candidate_ids must contain 64-character hexadecimal candidate IDs")
            try:
                int(item, 16)
            except ValueError as exc:
                raise ValueError("selected_candidate_ids must contain 64-character hexadecimal candidate IDs") from exc
            candidate_id = item.lower()
            if candidate_id in seen:
                raise ValueError("selected_candidate_ids must not contain duplicates")
            seen.add(candidate_id)
            normalized.append(candidate_id)
        return normalized

    @model_validator(mode="after")
    def validate_root_contract(self) -> WorkflowGeneratePlanRequest:
        from app.workflows.errors import WorkflowValidationError
        if self.root_ids is not None and self.runtime_inputs is not None:
            raise WorkflowValidationError(
                "Ambiguous root inputs: provide root_ids only within runtime_inputs",
                code="AMBIGUOUS_RUNTIME_INPUTS",
            )
        return self


class WorkflowGeneratePlanResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")
    plan_id: int
    plan_name: str
    status: str
    expected_changes: int
    compile_digest: str
