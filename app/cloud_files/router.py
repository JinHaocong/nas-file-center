from pathlib import PurePosixPath
import os
import stat
from typing import Annotated, Literal
from unicodedata import normalize

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from app.auth.dependencies import require_admin_user
from app.batch.directory_compare import _open_directory_relative
from app.cloud_copy.handler import CloudCopyError, _protected, _reserved_parts, open_destination_parent, require_new_folder
from app.cloud_copy.rclone import RcloneError
from app.download_verification.webdav import WebDAVError, relative_parts, segment

from .configuration import public_configuration, read_configuration
from .openlist import OpenListError, OpenListProvider
from .pikpak_auth import PikPakError
from .pikpak_routes import require_pikpak
from .rclone import RcloneProvider
from .transfers import parse_task_id, transfer_view


router = APIRouter(prefix="/api/cloud-files", tags=["cloud-files"], dependencies=[Depends(require_admin_user)])
Provider = Literal["openlist", "rclone", "pikpak"]
Remote = Annotated[str | None, Query(max_length=128)]
Relative = Annotated[str, Query(max_length=4096)]
_UPSTREAM_ERRORS = (RcloneError, OpenListError, WebDAVError, OSError)


class NewTransfer(BaseModel):
    model_config = ConfigDict(extra="forbid")
    provider: Provider
    connection_id: str | None = Field(default=None, max_length=64)
    remote: str | None = Field(default=None, max_length=128)
    path: str = Field(default="", max_length=4096)
    names: list[Annotated[str, Field(min_length=1, max_length=255)]] = Field(min_length=1, max_length=30)
    destination: str = Field(min_length=1, max_length=4096)


def _context(request):
    settings = request.app.state.settings
    with request.app.state.service.SessionLocal() as session:
        return settings, read_configuration(session, settings)


def _upstream():
    return HTTPException(502, "云端服务响应异常。请检查连接、账号权限或原生任务。")


def _adapter(provider, config, settings):
    if provider == "openlist" and config.openlist_source:
        return OpenListProvider(config.openlist_source, settings)
    if provider == "rclone" and config.rclone_enabled:
        return RcloneProvider(base_url=config.rclone_origin, username=settings.cloud_copy_rclone_username,
                              password_file=settings.cloud_copy_rclone_password_file)
    raise HTTPException(503, "此云端来源尚未配置。")


def _remotes(adapter, settings):
    allow = {name.strip() for name in settings.cloud_files_rclone_remotes.split(",") if name.strip()}
    return [name for name in adapter.remotes() if not allow or name in allow]


def _source_parts(provider, config, value):
    try:
        parts = relative_parts(value)
        if _reserved_parts(parts):
            raise ValueError
    except ValueError:
        raise HTTPException(422, "无效的云端目录。") from None
    if provider == "openlist" and config.openlist_root and (
        PurePosixPath("/", *parts).is_relative_to(config.openlist_root)
    ):
        raise HTTPException(422, "请从 OpenList 的云端存储选择文件。")
    return parts


def _entries(adapter, provider, parts, remote, config, settings):
    if provider == "rclone":
        if not remote or remote not in _remotes(adapter, settings):
            raise HTTPException(422, "请选择现有的 rclone 远程存储。")
        values = adapter.entries(remote, parts)
    elif provider == "pikpak":
        if remote is not None:
            raise HTTPException(422, "PikPak 不使用 rclone 远程存储。")
        values = adapter.entries(parts)
    else:
        if remote is not None:
            raise HTTPException(422, "OpenList 不使用 rclone 远程存储。")
        mount = config.openlist_root
        values = [item for item in adapter.entries(parts)
                  if not PurePosixPath("/", *parts, item["name"]).is_relative_to(mount)]
    return [entry for entry in values if not _reserved_parts((entry["name"],))]


def _case_key(name):
    return normalize("NFC", name).casefold()


def _selection(values):
    try:
        names = tuple(segment(name) for name in values)
        if (_reserved_parts(names) or any(len(os.fsencode(name)) > 255 for name in names)
                or len(set(map(_case_key, names))) != len(names)):
            raise ValueError
    except (ValueError, UnicodeError):
        raise HTTPException(422, "请选择名称有效且没有重名的文件。") from None
    return names


def _guard_existing_tree(parent_fd: int, name: str, device: int) -> None:
    """rclone can traverse an existing directory link even with Links disabled."""
    pending = [(name,)]
    while pending:
        parts = pending.pop()
        directory_fd = _open_directory_relative(parent_fd, parts)
        try:
            with os.scandir(directory_fd) as entries:
                for entry in entries:
                    info = entry.stat(follow_symlinks=False)
                    if info.st_dev != device or not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode)):
                        raise HTTPException(409, "已有目录含有链接、特殊文件或其他挂载，无法合并复制。")
                    if stat.S_ISDIR(info.st_mode):
                        pending.append((*parts, entry.name))
        finally:
            os.close(directory_fd)


def _validate_destination(config, settings, destination, names, *, reuse=False, kinds=None, sizes=None):
    try:
        with open_destination_parent(config, settings, destination, names[0]) as (path, fd):
            requested = {_case_key(name): name for name in names}
            skipped = []
            device = os.fstat(fd).st_dev
            for name in names:
                if _protected(path / name, settings):
                    raise HTTPException(422, "目标文件位于系统保留目录。")
                if not reuse:
                    require_new_folder(fd, name)
            with os.scandir(fd) as existing:
                for item in existing:
                    expected = requested.get(_case_key(item.name))
                    if expected is None:
                        continue
                    if not reuse or expected != item.name:
                        raise HTTPException(409, "NAS 目标位置已有同名文件或目录。")
                    info = item.stat(follow_symlinks=False)
                    is_dir = stat.S_ISDIR(info.st_mode)
                    if info.st_dev != device or not (is_dir or stat.S_ISREG(info.st_mode)):
                        raise HTTPException(409, "同名目标是链接、特殊文件或其他挂载。")
                    if kinds is None:
                        continue
                    if is_dir != (kinds[expected] == "directory"):
                        raise HTTPException(409, "同名目标的文件和目录类型冲突。")
                    if is_dir:
                        _guard_existing_tree(fd, expected, info.st_dev)
                    elif sizes is not None and sizes.get(expected) != info.st_size:
                        # Same name, different size: a leftover or older
                        # version is not "already copied". Leave it pending so
                        # the transfer reports it as a conflict for the owner.
                        continue
                    else:
                        skipped.append(expected)
            skipped_set = set(skipped)
            return path, [name for name in names if name in skipped_set]
    except CloudCopyError as exc:
        raise HTTPException(409, str(exc)) from None
    except (OSError, RuntimeError, ValueError):
        raise HTTPException(422, "请选择存放根目录下的实际 NAS 目录。") from None


def _lookup(adapter, provider, native_id, instance):
    return adapter.get(native_id, instance) if provider == "rclone" else adapter.get(native_id)


def _task(task_id, config, settings):
    try:
        provider, native_id, instance = parse_task_id(task_id)
    except ValueError:
        raise HTTPException(404, "找不到这笔原生传输。") from None
    try:
        adapter = _adapter(provider, config, settings)
        record = _lookup(adapter, provider, native_id, instance)
        view = transfer_view(provider, record, config, settings, instance=instance) if record else None
    except _UPSTREAM_ERRORS:
        raise _upstream() from None
    if view is None:
        raise HTTPException(404, "这笔任务尚未在原服务的传输列表中出现，或已被清理。")
    return adapter, provider, native_id, instance, record, view


def _require_copy_target(adapter, provider, parts, names, target):
    """Complete read-only provider checks before starting any copy."""
    if provider == "openlist":
        if any(delimiter in str(value) for delimiter in ("](", ") to [")
               for value in (*parts, target, *names)):
            raise HTTPException(422, "这批名称包含 OpenList 任务路径的分隔符，无法准确追踪原生任务。")
        adapter.require_destination(target.parts[1:])
    else:
        adapter.require_destination(target)


def _submit(adapter, provider, remote, parts, items, target):
    if provider == "openlist":
        return adapter.start(parts, tuple(item["name"] for item in items), target.parts[1:]), None

    submitted = []
    for item in items:
        try:
            ref = adapter.start(remote, parts, item["name"], item["kind"] == "directory", target / item["name"])
        except _UPSTREAM_ERRORS:
            return submitted, "部分提交结果未确认，请查看 rclone 的传输列表后再重试。"
        submitted.append({**ref, "name": item["name"], "status": "queued", "files": [],
                          "source": "/".join(parts), "remote": remote})
    return submitted, None


def _confirmed_copy_names(provider, parts, requested, target, records):
    """Count selected objects rather than recursive or unlinked provider tasks."""
    if provider == "rclone":
        return requested[:len(records)]
    confirmed_paths = {(record.get("source_path"), record.get("destination_path")) for record in records}
    return [name for name in requested
            if (str(PurePosixPath("/", *parts, name)), str(target / name)) in confirmed_paths]


@router.get("/configuration")
def configuration(request: Request):
    settings, config = _context(request)
    return public_configuration(config, settings)


@router.get("/rclone/remotes")
def rclone_remotes(request: Request):
    settings, config = _context(request)
    try:
        adapter = _adapter("rclone", config, settings)
        return {"items": [{"name": name} for name in _remotes(adapter, settings)]}
    except _UPSTREAM_ERRORS:
        raise _upstream() from None


@router.get("/entries")
def entries(request: Request, provider: Provider, remote: Remote = None, path: Relative = "",
            connection_id: Annotated[str | None, Query(max_length=64)] = None):
    settings, config = _context(request)
    parts = _source_parts(provider, config, path)
    try:
        adapter = (require_pikpak(request).bind(connection_id) if provider == "pikpak"
                   else _adapter(provider, config, settings))
        rows = _entries(adapter, provider, parts, remote, config, settings)
        return {"items": [{k: row[k] for k in ("name", "kind", "size")} for row in rows]}
    except _UPSTREAM_ERRORS:
        raise _upstream() from None


@router.post("/transfers", status_code=202)
def start_transfer(request: Request, payload: NewTransfer):
    settings, config = _context(request)
    if not settings.allow_mutation:
        raise HTTPException(403, "当前部署为只读模式，无法复制到 NAS。")
    if config.local_root is None:
        raise HTTPException(503, "请先配置 NAS 存放根目录。")
    parts = _source_parts(payload.provider, config, payload.path)
    names = _selection(payload.names)
    reuse = payload.provider in ("rclone", "pikpak")
    destination, _ = _validate_destination(config, settings, payload.destination, names, reuse=reuse)
    try:
        adapter = (require_pikpak(request).bind(payload.connection_id) if payload.provider == "pikpak"
                   else _adapter(payload.provider, config, settings))
        listed = {item["name"]: item for item in _entries(
            adapter, payload.provider, parts, payload.remote, config, settings,
        )}
        if any(name not in listed for name in names):
            raise HTTPException(409, "云端文件列表已变化，请刷新后重新选择。")
        _, skipped = _validate_destination(
            config, settings, payload.destination, names, reuse=reuse,
            kinds={name: listed[name]["kind"] for name in names},
            sizes=({name: listed[name].get("size") for name in names}
                   if payload.provider == "pikpak" else None),
        )
        pending = [name for name in names if name not in skipped]
        if not pending:
            return {"native_ids": [], "submitted_count": 0, "skipped_names": skipped}
        if payload.provider == "pikpak":
            result = request.app.state.pikpak_jobs.submit(
                config, path=payload.path, destination=str(destination), connection=payload.connection_id,
                selected=[listed[name] for name in pending], preexisting=skipped)
            return result
        provider_root = config.rclone_root if payload.provider == "rclone" else config.openlist_root
        target = provider_root / destination.relative_to(config.local_root)
        _require_copy_target(adapter, payload.provider, parts, pending, target)
    except _UPSTREAM_ERRORS:
        return JSONResponse(status_code=502, content={"error": {
            "code": "CLOUD_COPY_NOT_SUBMITTED", "message": "联系云端服务时预检失败，这批复制还未提交。",
        }})
    try:
        records, message = _submit(adapter, payload.provider, payload.remote, parts,
                                   [listed[name] for name in pending], target)
    except _UPSTREAM_ERRORS:
        raise HTTPException(502, "提交结果未确认，请查看原生传输列表。") from None
    if not records:
        raise HTTPException(502, message or "原生服务未返回任务编号，请查看对应服务的传输列表。")
    confirmed = _confirmed_copy_names(payload.provider, parts, pending, target, records)
    if not message and len(confirmed) < len(pending):
        message = "部分提交结果未确认，请查看对应服务的传输列表。"
    view = transfer_view(payload.provider, records[0], config, settings, destination=str(destination))
    view.update(native_ids=[record["id"] for record in records],
                names=confirmed or view["names"], error=message, submitted_count=len(confirmed), skipped_names=skipped)
    return view


@router.get("/transfers")
def list_transfers(request: Request):
    settings, config = _context(request)
    items, errors = [], {}
    extra = {}
    if settings.pikpak_cli_binary and config.local_root:
        try:
            items, extra["pikpak"] = request.app.state.pikpak_jobs.snapshot(config)
        except (OSError, PikPakError):
            errors["pikpak"] = "暂时无法读取 PikPak 传输任务。"
    for provider, enabled in (("openlist", config.openlist_source is not None), ("rclone", config.rclone_enabled)):
        if not enabled or not config.local_root:
            continue
        try:
            adapter = _adapter(provider, config, settings)
            records = adapter.list_tasks() if provider == "openlist" else adapter.list_transfers()
            items.extend(view for record in records if (view := transfer_view(provider, record, config, settings)) is not None)
        except _UPSTREAM_ERRORS:
            errors[provider] = "暂时无法读取原生任务列表。"
    items.sort(key=lambda item: (not item["can_delete"], item["created_at"]), reverse=True)
    return {"items": items, "errors": errors, **extra}


def _pikpak_id(request, transfer_id):
    if not transfer_id.startswith("pikpak."):
        return None
    require_pikpak(request)
    try:
        return parse_task_id(transfer_id)[1]
    except ValueError:
        raise HTTPException(404, "找不到这笔 PikPak 传输。") from None


@router.post("/transfers/{transfer_id}/retry", status_code=202)
def retry_transfer(request: Request, transfer_id: str):
    _, config = _context(request)
    if key := _pikpak_id(request, transfer_id):
        return request.app.state.pikpak_jobs.submit(config, retry=key)
    raise HTTPException(404, "此来源不支持重试。")


@router.get("/transfers/{transfer_id}")
def transfer_status(request: Request, transfer_id: str):
    settings, config = _context(request)
    if key := _pikpak_id(request, transfer_id):
        return request.app.state.pikpak_jobs.get(config, key)
    return _task(transfer_id, config, settings)[-1]


@router.post("/transfers/{transfer_id}/cancel")
def cancel_transfer(request: Request, transfer_id: str, waiting_only: bool = False):
    settings, config = _context(request)
    if key := _pikpak_id(request, transfer_id):
        return request.app.state.pikpak_jobs.change(config, key, waiting_only=waiting_only)
    if waiting_only:
        raise HTTPException(409, "此来源不支持移出排队任务。")
    adapter, provider, native_id, instance, _, view = _task(transfer_id, config, settings)
    if not view["can_cancel"]:
        raise HTTPException(409, "这笔原生任务已结束或正在取消。")
    try:
        if provider == "openlist":
            adapter.cancel(native_id)
        elif not adapter.cancel(native_id, instance):
            raise HTTPException(409, "rclone 任务已结束，请刷新。")
    except _UPSTREAM_ERRORS:
        raise _upstream() from None
    return {**view, "status": "cancel_requested", "speed": None, "can_cancel": False}


@router.delete("/transfers/{transfer_id}")
def delete_transfer(request: Request, transfer_id: str):
    settings, config = _context(request)
    if key := _pikpak_id(request, transfer_id):
        return request.app.state.pikpak_jobs.change(config, key, delete=True)
    adapter, provider, native_id, instance, _, view = _task(transfer_id, config, settings)
    if not view["can_delete"]:
        raise HTTPException(409, "请先等待原生传输结束。")
    try:
        if provider == "openlist":
            adapter.delete(native_id)
        elif not adapter.delete_history(native_id, instance):
            raise HTTPException(409, "rclone 的传输记录已变化，请刷新。")
    except _UPSTREAM_ERRORS:
        raise _upstream() from None
    return {"deleted": True}
