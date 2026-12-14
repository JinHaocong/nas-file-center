"""Worker-only, reversible removal of a single reviewed media version."""
from __future__ import annotations

import json
import os
import stat
from contextlib import contextmanager
from datetime import timedelta
from pathlib import Path

from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError

from app.batch.plans import OperationItem
from app.execution import native_recycle
from app.execution.executor import execute_item
from app.execution.recycle_policy import protected_recycle_source
from app.media.integrity import verify_or_establish_integrity_baseline
from app.models import DataLifecyclePolicy, QuarantineEntry, WorkJob, utcnow
from app.path_safety import require_allowed_path
from app.quarantine.paths import build_quarantine_target_path
from app.tasks.state_machine import JobLeaseLost


def identity(file: dict) -> list[int]:
    return [file[key] for key in ("device", "inode", "size", "mtime_ns")]


def verify_file(file: dict, settings, *, checkpoint=None, staged: Path | None = None, verified=None) -> None:
    """Compare each file to its own scan hash, including non-identical variants."""
    path = staged or Path(file["path"])
    try:
        if path.resolve() != path or (staged is None and (
            require_allowed_path(path, settings.allowed_roots) != path or protected_recycle_source(path, settings)
        )):
            raise ValueError(f"媒体路径受保护或已变化，请重新扫描（{path.name}）")
        info = path.lstat()
    except (OSError, RuntimeError) as exc:
        raise ValueError(f"媒体已变化或无法读取，请重新扫描（{path.name}）") from exc
    if (not stat.S_ISREG(info.st_mode)
            or identity(file) != [info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns]):
        raise ValueError(f"媒体已变化或无法读取，请重新扫描（{path.name}）")
    # A keeper can protect many selected variants. Cache only a successful full
    # hash in this Worker run, invalidating even same-size, restored-mtime edits.
    revision = (*identity(file), file["sha256"], info.st_ctime_ns)
    if verified is not None and verified.get(path) == revision:
        return
    result = verify_or_establish_integrity_baseline(
        path, indexed_device=file["device"], indexed_inode=file["inode"],
        indexed_size=file["size"], indexed_mtime_ns=file["mtime_ns"],
        baseline_sha256=file["sha256"], baseline_device=file["device"], baseline_inode=file["inode"],
        baseline_size=file["size"], baseline_mtime_ns=file["mtime_ns"], checkpoint=checkpoint,
    )
    if result.status != "verified":
        raise ValueError(f"媒体已变化或无法读取，请重新扫描（{path.name}）")
    if verified is not None:
        verified[path] = revision


class MediaRecycle:
    """Bind a durable intent to the leased Worker before touching either storage backend."""

    def __init__(self, job, context, settings):
        self.context = context
        self.settings = settings
        self.client = None
        self.verified = {}
        self.state_json = job.state_json
        self.progress = {"schema_version": 1, "count": 0, "bytes": 0}

    def fence(self):
        from app.tasks.recovery import renew_and_assert_worker_lease

        renew_and_assert_worker_lease(self.context.SessionLocal, self.context.worker_id)

    @contextmanager
    def writer(self):
        from app.tasks.recovery import assert_active_worker_lease

        with self.context.SessionLocal() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            assert_active_worker_lease(session, self.context.worker_id)
            job = session.get(WorkJob, self.context.job_id)
            if job is None or job.status != "running" or job.state_json != self.state_json:
                raise JobLeaseLost("媒体去重任务已失去执行权限")
            yield session, job
            job.heartbeat_at = utcnow()
            session.commit()

    def _remember(self, intent: dict | None):
        with self.writer() as (_, job):
            job.checkpoint_json = json.dumps({**self.progress, "intent": intent}, ensure_ascii=False)

    def _verify(self, file: dict):
        verify_file(file, self.settings, checkpoint=self.fence, verified=self.verified)

    def move(self, files: list[dict], keep: list[dict]) -> list[dict]:
        if not self.settings.allow_mutation:
            raise PermissionError("当前未启用文件修改权限")
        for file in keep + files:
            self._verify(file)
        if self.client is not None:
            return self._native(files, keep)
        return self._quarantine(files, keep)

    def _native(self, files: list[dict], keep: list[dict]) -> list[dict]:
        """Submit original paths once. A Live Photo uses one two-file request."""
        sources = [Path(file["path"]) for file in files]
        pair = len(files) == 2
        if (len(files) not in (1, 2) or len(set(sources)) != len(files)
                or (pair and sources[0].parent != sources[1].parent)):
            raise ValueError("媒体版本或实况照片配对信息无效")
        remote_paths = [self.client.remote_path(path) for path in sources]
        snapshots = []
        for file, source in zip(files, sources, strict=True):
            # A read can advance ctime on the NAS. Capture the five-field
            # dispatch identity after a fresh SHA-256 check of each member.
            verify_file(file, self.settings, checkpoint=self.fence)
            snapshots.append((*identity(file), source.lstat().st_ctime_ns))

        dispatched = False

        def authorize(path: Path | None = None) -> None:
            nonlocal dispatched
            if dispatched or path != (None if pair else sources[0]):
                raise native_recycle.RecycleUncertain(sources[0], "回收目标或请求状态已变化")
            self._remember({
                "phase": "dispatched", "files": files, "live_photo": pair,
                "original_path": str(sources[0]), "path": str(sources[0]), "remote_path": remote_paths[0],
                "paths": [str(source) for source in sources], "remote_paths": remote_paths, "identities": snapshots,
            })
            dispatched = True
            if not self.settings.allow_mutation:
                raise native_recycle.RecycleUnavailable("当前未启用文件修改权限")
            # Check the protected files after the database write. The client
            # independently verifies all submitted paths again after returning.
            try:
                for retained in keep:
                    self._verify(retained)
            except (OSError, ValueError) as exc:
                raise native_recycle.RecycleSourceChanged("保留版本已变化，需重新扫描") from exc

        try:
            if pair:
                self.client.recycle_files(sources, identities=snapshots, fence=self.fence, before_dispatch=authorize)
            else:
                native_recycle.recycle_file(self.client, sources[0], identity=snapshots[0],
                                            fence=self.fence, before_dispatch=authorize)
        except (native_recycle.RecycleSourceChanged, native_recycle.RecycleUnavailable):
            # Pre-dispatch failure or explicit refusal with every source still
            # intact. Timeouts and partial removals must keep the intent.
            if dispatched:
                self._remember(None)
            raise
        if not dispatched or any(os.path.lexists(path) for path in sources):
            raise native_recycle.RecycleUncertain(sources[0], "极空间回收结果待核对")
        return [
            {"recycle_destination": "native", "remote_path": remote, "dispatched_path": str(source),
             "live_photo": pair}
            for source, remote in zip(sources, remote_paths, strict=True)
        ]

    def _reserve_entries(self, files: list[dict]) -> list[QuarantineEntry]:
        entries = []
        with self.writer() as (session, job):
            for file in files:
                entry = QuarantineEntry(
                    task_id=job.id, original_path=file["path"], quarantine_path="", state="preparing",
                    device=file["device"], inode=file["inode"], mtime_ns=file["mtime_ns"],
                    size=file["size"], content_hash=file["sha256"],
                )
                session.add(entry)
                session.flush()
                target = build_quarantine_target_path(
                    source=file["path"], allowed_roots=self.settings.allowed_roots,
                    quarantine_root=self.settings.quarantine_root, task_id=job.id, plan_id=job.id,
                    entry_id=entry.id, check_symlink=True,
                )
                if os.path.lexists(target) or not target.is_relative_to(self.settings.quarantine_root):
                    raise ValueError("隔离区目标位置已变化")
                entry.quarantine_path = str(target)
                session.flush()
                entries.append(entry)
            intent = {"phase": "quarantine", "files": files, "entry_ids": [e.id for e in entries]}
            job.checkpoint_json = json.dumps({**self.progress, "intent": intent}, ensure_ascii=False)
        return entries

    def _relocate(self, entry: QuarantineEntry, *, restore=False):
        source = Path(entry.original_path)
        target = Path(entry.quarantine_path)
        item = OperationItem(
            sequence=self.progress["count"] + 1, operation="restore" if restore else "quarantine",
            source=target if restore else source, target=source if restore else target,
            expected_device=entry.device, expected_inode=entry.inode, expected_size=entry.size,
            expected_mtime_ns=entry.mtime_ns, expected_hash=entry.content_hash,
        )
        self.fence()
        result = execute_item(
            item, allowed_roots=self.settings.allowed_roots, allow_mutation=self.settings.allow_mutation,
            allow_delete=False, allow_app_quarantine=True, quarantine_root=self.settings.quarantine_root,
            plan_id=str(self.context.job_id), session_factory=self.context.SessionLocal,
            worker_id=self.context.worker_id, quarantine_entry_id=entry.id,
        )
        if result.state != "completed":
            raise ValueError("隔离区移动未完成，请核对原文件和隔离区")
        return result

    def _quarantine(self, files: list[dict], keep: list[dict]) -> list[dict]:
        entries = self._reserve_entries(files)
        try:
            for entry, file in zip(entries, files, strict=True):
                for ref in keep + [file]:
                    self._verify(ref)
                result = self._relocate(entry)
                if (os.path.lexists(entry.original_path) or result.result_path != Path(entry.quarantine_path)
                        or not os.path.lexists(entry.quarantine_path)):
                    raise ValueError("未能确认隔离结果")
                if not result.quarantine_identity_authoritative:
                    verify_file(file, self.settings, checkpoint=self.fence, staged=result.result_path)
        except JobLeaseLost:
            raise
        except Exception:
            self._rollback_quarantine(entries, files)
            self._remember(None)
            raise

        return [{"recycle_destination": "quarantine", "quarantine_path": entry.quarantine_path,
                 "quarantine_entry_id": entry.id} for entry in entries]

    def _rollback_quarantine(self, entries: list[QuarantineEntry], files: list[dict]):
        """Compensate already moved members. Leave ambiguous entries intact for review."""
        unresolved = False
        failure = None
        for entry, file in reversed(list(zip(entries, files, strict=True))):
            with self.context.SessionLocal() as session:
                row = session.get(QuarantineEntry, entry.id)
            source, target = Path(row.original_path), Path(row.quarantine_path)
            try:
                if row.tx_phase and row.state not in ("active", "restored"):
                    raise ValueError("隔离事务待核对")
                if os.path.lexists(target) and not os.path.lexists(source):
                    if not row.tx_phase:
                        verify_file(file, self.settings, checkpoint=self.fence, staged=target)
                    self._relocate(row, restore=True)
                    final_state = "restored"
                elif not os.path.lexists(target) and os.path.lexists(source):
                    final_state = "abandoned"
                elif os.path.lexists(target) and os.path.lexists(source) and not row.tx_phase:
                    # The user may have created a replacement at the original name.
                    # A verified payload remains recoverable via Restore As.
                    verify_file(file, self.settings, checkpoint=self.fence, staged=target)
                    with self.writer() as (session, _):
                        active = session.get(QuarantineEntry, row.id)
                        active.state = "active"
                        active.quarantined_at = utcnow()
                        active.last_error = "原路径已被占用，请核对并选择其他还原位置"
                    unresolved = True
                    continue
                else:
                    raise ValueError("隔离区和原路径状态不一致")
                if not row.transaction_mode:
                    verify_file(file, self.settings, checkpoint=self.fence)
            except JobLeaseLost:
                raise
            except (OSError, ValueError, RuntimeError, SQLAlchemyError) as exc:
                # Continue compensating the other member even if this one cannot
                # be restored. Preserve the cause without exposing it to the UI.
                failure = exc
                unresolved = True
                continue
            with self.writer() as (session, _):
                live = session.get(QuarantineEntry, entry.id)
                live.state = final_state
                if final_state == "restored":
                    live.restored_at = utcnow()
        if unresolved:
            raise ValueError("隔离事务待核对") from failure

    @staticmethod
    def activate(session, receipt: dict):
        if "quarantine_entry_id" in receipt:
            entry = session.get(QuarantineEntry, receipt["quarantine_entry_id"])
            policy = session.get(DataLifecyclePolicy, 1)
            entry.state = "active"
            entry.quarantined_at = utcnow()
            if policy and policy.quarantine_retention_days > 0:
                entry.expires_at = entry.quarantined_at + timedelta(days=policy.quarantine_retention_days)
