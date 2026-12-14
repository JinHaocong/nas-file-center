from sqlalchemy import String, case, cast, func, literal, or_, select

from app.batch.album_organizer_scope import ALBUM_BATCH_KIND, ALBUM_PREVIEW_KIND
from app.config import Settings
from app.media_dedupe import EXECUTE_KIND as MEDIA_EXECUTE, SCAN_KIND as MEDIA_SCAN
from app.models import ScanJob, WorkJob

# Keep these public names aligned with frontend/src/utils/taskTypeLabel.ts.
_TASK_LABELS = {
    MEDIA_SCAN: "智能媒体去重扫描",
    MEDIA_EXECUTE: "执行媒体去重",
    "fclones-scan": "去重扫描",
    "index-root": "更新文件索引",
    "media-organizer-preview": "生成整理预览",
    "media-organizer-batch": "整理媒体",
    ALBUM_PREVIEW_KIND: "扫描相册",
    ALBUM_BATCH_KIND: "整理相册",
    "media-analysis": "分析媒体",
    "media-integrity-verify": "校验媒体完整性",
    "download-verify-webdav": "核对下载文件",
    "cloud-copy": "云端复制到 NAS",
    "workflow-scheduled": "定时工作流",
    "workflow-quick-run": "工作流快捷运行",
    "plan-execute": "执行计划",
}
_SCOPE_FIELDS = {
    MEDIA_SCAN: ("$.roots", "array"),
    "fclones-scan": ("$.roots", "array"),
    "index-root": ("$.root", "text"),
    "media-organizer-preview": ("$.selection", "text"),
    "media-organizer-batch": ("$.selection", "text"),
    ALBUM_PREVIEW_KIND: ("$.selection", "text"),
    ALBUM_BATCH_KIND: ("$.selection", "text"),
    "media-analysis": ("$.root_keys", "array"),
    "media-integrity-verify": ("$.root_keys", "array"),
    "cloud-copy": ("$.local_root", "text"),
}
_ASCII_LOWER = str.maketrans("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz")


def _state():
    return case((func.json_valid(WorkJob.state_json), WorkJob.state_json), else_="{}")


def history_description():
    """Use the name of the linked scan, which is visible in the scan ledger."""
    return select(ScanJob.name).where(
        WorkJob.kind == "fclones-scan",
        ScanJob.id == func.json_extract(_state(), "$.scan_job_id"),
    ).correlate(WorkJob).scalar_subquery()


def _within(path, root: str):
    return or_(path == root, func.instr(path, root.rstrip("/") + "/") == 1)


def history_scopes(settings: Settings):
    """Select known local directories from authorized task kinds and current roots."""
    state = _state()
    field = case({kind: shape[0] for kind, shape in _SCOPE_FIELDS.items()}, value=WorkJob.kind)
    shape = case({kind: shape[1] for kind, shape in _SCOPE_FIELDS.items()}, value=WorkJob.kind)
    # Verify the field's JSON shape so that an object or a nested array cannot
    # turn unrelated payload strings into searchable directory names.
    paths = func.json_each(state, field).table_valued("value", "type")
    path = paths.c.value
    parts = path.concat("/")
    return select(path).where(
        func.json_type(state, field) == shape,
        paths.c.type == "text",
        func.instr(path, "\x00") == 0,
        func.instr(parts, "/../") == 0,
        func.instr(parts, "/./") == 0,
        func.instr(func.lower(parts), "/.nfc-") == 0,
        or_(path == "/", func.instr(parts, "//") == 0),
        ~_within(path, str(settings.quarantine_root.resolve(strict=False))),
        or_(literal(False), *(_within(path, str(root)) for root in settings.allowed_roots)),
    ).correlate(WorkJob)


def history_match(keyword: str, description, scopes):
    """Use exact task numbers for #123 and literal substrings for other input."""
    task_id = cast(WorkJob.id, String)
    number = keyword[1:]
    if keyword.startswith("#") and number.isascii() and number.isdecimal():
        return task_id == number

    lowered = keyword.translate(_ASCII_LOWER)
    label_kinds = [kind for kind, label in _TASK_LABELS.items() if lowered in label.translate(_ASCII_LOWER)]
    conditions = [
        func.instr(literal("#").concat(task_id), lowered) > 0,
        func.instr(func.lower(WorkJob.kind), lowered) > 0,
        func.instr(func.lower(description), lowered) > 0,
        WorkJob.kind.in_(label_kinds),
    ]
    if scopes is not None:
        path = scopes.selected_columns[0]
        conditions.append(scopes.where(func.instr(func.lower(path), lowered) > 0).exists())
    return or_(*conditions)
