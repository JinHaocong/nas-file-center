from __future__ import annotations

from datetime import datetime, timezone

from sqlalchemy import BigInteger, Boolean, CheckConstraint, DateTime, Float, ForeignKey, Index, Integer, String, Text, UniqueConstraint
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, relationship

from app.dbtypes import FilesystemId


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


class Base(DeclarativeBase):
    pass


class ScanJob(Base):
    __tablename__ = "scan_jobs"

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(255))
    mode: Mapped[str] = mapped_column(String(32), default="normal")
    roots_json: Mapped[str] = mapped_column(Text)
    status: Mapped[str] = mapped_column(String(32), default="queued", index=True)
    fclones_args_json: Mapped[str] = mapped_column(Text, default="{}")
    started_at: Mapped[datetime | None]
    finished_at: Mapped[datetime | None]
    raw_report_path: Mapped[str | None] = mapped_column(Text)
    total_groups: Mapped[int] = mapped_column(Integer, default=0)
    total_files_in_groups: Mapped[int] = mapped_column(Integer, default=0)
    reclaimable_bytes: Mapped[int] = mapped_column(BigInteger, default=0)
    error_text: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(default=utcnow)

    groups: Mapped[list[DuplicateGroup]] = relationship(back_populates="scan_job", cascade="all, delete-orphan")
    plans: Mapped[list[Plan]] = relationship(back_populates="scan_job", cascade="all, delete-orphan")


class DuplicateGroup(Base):
    __tablename__ = "duplicate_groups"

    id: Mapped[int] = mapped_column(primary_key=True)
    scan_job_id: Mapped[int] = mapped_column(ForeignKey("scan_jobs.id", ondelete="CASCADE"), index=True)
    content_hash: Mapped[str] = mapped_column(String(256), index=True)
    file_size: Mapped[int] = mapped_column(BigInteger)
    member_count: Mapped[int] = mapped_column(Integer)

    scan_job: Mapped[ScanJob] = relationship(back_populates="groups")
    files: Mapped[list[DuplicateFile]] = relationship(back_populates="group", cascade="all, delete-orphan")


class DuplicateFile(Base):
    __tablename__ = "duplicate_files"
    __table_args__ = (Index("ix_duplicate_files_group_root", "group_id", "root_id"),)

    id: Mapped[int] = mapped_column(primary_key=True)
    group_id: Mapped[int] = mapped_column(ForeignKey("duplicate_groups.id", ondelete="CASCADE"), index=True)
    root_id: Mapped[int] = mapped_column(Integer)
    absolute_path: Mapped[str] = mapped_column(Text)
    relative_path: Mapped[str] = mapped_column(Text)
    top_level_dir: Mapped[str] = mapped_column(Text)
    size: Mapped[int] = mapped_column(BigInteger)
    mtime_ns: Mapped[int] = mapped_column(BigInteger, default=0)
    device: Mapped[int] = mapped_column(FilesystemId(), default=0)
    inode: Mapped[int] = mapped_column(FilesystemId(), default=0)

    group: Mapped[DuplicateGroup] = relationship(back_populates="files")


class Plan(Base):
    __tablename__ = "plans"

    id: Mapped[int] = mapped_column(primary_key=True)
    scan_job_id: Mapped[int] = mapped_column(ForeignKey("scan_jobs.id", ondelete="CASCADE"), index=True)
    policy: Mapped[str] = mapped_column(String(64))
    status: Mapped[str] = mapped_column(String(32), default="draft", index=True)
    created_at: Mapped[datetime] = mapped_column(default=utcnow)
    frozen_at: Mapped[datetime | None]
    expected_reclaim_bytes: Mapped[int] = mapped_column(BigInteger, default=0)

    scan_job: Mapped[ScanJob] = relationship(back_populates="plans")
    items: Mapped[list[PlanItem]] = relationship(back_populates="plan", cascade="all, delete-orphan")


class PlanItem(Base):
    __tablename__ = "plan_items"

    id: Mapped[int] = mapped_column(primary_key=True)
    plan_id: Mapped[int] = mapped_column(ForeignKey("plans.id", ondelete="CASCADE"), index=True)
    group_id: Mapped[int] = mapped_column(ForeignKey("duplicate_groups.id", ondelete="CASCADE"), index=True)
    keep_path: Mapped[str] = mapped_column(Text)
    delete_path: Mapped[str] = mapped_column(Text)
    expected_size: Mapped[int] = mapped_column(BigInteger)
    discovery_hash: Mapped[str] = mapped_column(String(256))
    verification_hash: Mapped[str | None] = mapped_column(String(128))
    expected_keep_device: Mapped[int] = mapped_column(FilesystemId(), default=0)
    expected_keep_inode: Mapped[int] = mapped_column(FilesystemId(), default=0)
    expected_keep_mtime_ns: Mapped[int] = mapped_column(BigInteger, default=0)
    expected_delete_device: Mapped[int] = mapped_column(FilesystemId(), default=0)
    expected_delete_inode: Mapped[int] = mapped_column(FilesystemId(), default=0)
    expected_delete_mtime_ns: Mapped[int] = mapped_column(BigInteger, default=0)
    state: Mapped[str] = mapped_column(String(32), default="planned", index=True)
    reason: Mapped[str | None] = mapped_column(Text)

    plan: Mapped[Plan] = relationship(back_populates="items")


class AuditEvent(Base):
    __tablename__ = "audit_events"

    id: Mapped[int] = mapped_column(primary_key=True)
    timestamp: Mapped[datetime] = mapped_column(default=utcnow, index=True)
    operation: Mapped[str] = mapped_column(String(64), index=True)
    path: Mapped[str | None] = mapped_column(Text)
    result: Mapped[str] = mapped_column(String(32))
    details_json: Mapped[str] = mapped_column(Text, default="{}")


class DataLifecyclePolicy(Base):
    __tablename__ = "data_lifecycle_policy"

    id: Mapped[int] = mapped_column(primary_key=True, default=1)
    audit_retention_days: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    quarantine_retention_days: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(default=utcnow, onupdate=utcnow, nullable=False)


class FilterPolicy(Base):
    __tablename__ = "filter_policy"

    id: Mapped[int] = mapped_column(primary_key=True, default=1)
    exclude_dir_names_json: Mapped[str] = mapped_column(
        Text,
        default='[".git", ".recycle", "@eaDir", ".nas-file-center-trash"]',
        nullable=False,
    )
    updated_at: Mapped[datetime] = mapped_column(default=utcnow, onupdate=utcnow, nullable=False)


class QuarantineEntry(Base):
    __tablename__ = "quarantine_entries"
    __table_args__ = (
        Index("ix_quarantine_entries_state", "state"),
        Index("ix_quarantine_entries_expires_at", "expires_at"),
        Index("ix_quarantine_entries_quarantined_at", "quarantined_at"),
        Index("ix_quarantine_entries_tx_token", "tx_token"),
        Index("ix_quarantine_entries_tx_phase", "tx_phase"),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    original_path: Mapped[str] = mapped_column(Text, nullable=False)
    quarantine_path: Mapped[str] = mapped_column(Text, unique=True, nullable=False)

    task_id: Mapped[int | None] = mapped_column(ForeignKey("work_jobs.id", ondelete="SET NULL"), nullable=True, index=True)
    plan_item_id: Mapped[int | None] = mapped_column(ForeignKey("batch_plan_items.id", ondelete="SET NULL"), nullable=True, index=True)

    state: Mapped[str] = mapped_column(String(32), default="preparing", nullable=False)
    tx_token: Mapped[str | None] = mapped_column(String(64), nullable=True)
    tx_phase: Mapped[str | None] = mapped_column(String(32), nullable=True)
    authoritative_anchor_path: Mapped[str | None] = mapped_column(Text, nullable=True)
    active_attempt_generation: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    transaction_mode: Mapped[str | None] = mapped_column(String(32), nullable=True)

    # Original source identity remains in device/inode. Cross-storage transactions
    # persist the independently-created quarantine payload identity here.
    quarantine_device: Mapped[int | None] = mapped_column(FilesystemId(), nullable=True)
    quarantine_inode: Mapped[int | None] = mapped_column(FilesystemId(), nullable=True)
    quarantine_mtime_ns: Mapped[int | None] = mapped_column(BigInteger, nullable=True)

    # Cross-storage restore publishes a new inode on the destination filesystem.
    # Persist it before retiring the public quarantine copy so recovery can
    # distinguish our published file from a later pathname replacement.
    restore_target_path: Mapped[str | None] = mapped_column(Text, nullable=True)
    restore_device: Mapped[int | None] = mapped_column(FilesystemId(), nullable=True)
    restore_inode: Mapped[int | None] = mapped_column(FilesystemId(), nullable=True)
    restore_mtime_ns: Mapped[int | None] = mapped_column(BigInteger, nullable=True)

    size: Mapped[int] = mapped_column(BigInteger, default=0, nullable=False)
    content_hash: Mapped[str | None] = mapped_column(String(128), nullable=True)

    mtime_ns: Mapped[int] = mapped_column(BigInteger, default=0, nullable=False)
    device: Mapped[int] = mapped_column(FilesystemId(), default=0, nullable=False)
    inode: Mapped[int] = mapped_column(FilesystemId(), default=0, nullable=False)

    quarantined_at: Mapped[datetime | None] = mapped_column(nullable=True)
    expires_at: Mapped[datetime | None] = mapped_column(nullable=True)
    restored_at: Mapped[datetime | None] = mapped_column(nullable=True)
    purged_at: Mapped[datetime | None] = mapped_column(nullable=True)

    last_error: Mapped[str | None] = mapped_column(Text, nullable=True)

    created_at: Mapped[datetime] = mapped_column(default=utcnow, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(default=utcnow, onupdate=utcnow, nullable=False)


class TaskLock(Base):
    __tablename__ = "task_lock"

    id: Mapped[int] = mapped_column(primary_key=True, default=1)
    locked: Mapped[bool] = mapped_column(Boolean, default=False)
    owner: Mapped[str | None] = mapped_column(String(128))
    acquired_at: Mapped[datetime | None]


class IndexRoot(Base):
    __tablename__ = "index_roots"

    id: Mapped[int] = mapped_column(primary_key=True)
    root: Mapped[str] = mapped_column(Text, unique=True, nullable=False)
    created_at: Mapped[datetime] = mapped_column(default=utcnow)
    last_indexed_at: Mapped[datetime | None] = mapped_column(nullable=True)


class IndexedPath(Base):
    __tablename__ = "indexed_paths"
    __table_args__ = (
        Index("ix_indexed_paths_root_relative", "root_key", "relative_path"),
        Index("ix_indexed_paths_basename", "basename"),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    root_key: Mapped[str] = mapped_column(String(255), index=True)
    absolute_path: Mapped[str] = mapped_column(Text, unique=True)
    relative_path: Mapped[str] = mapped_column(Text)
    basename: Mapped[str] = mapped_column(Text)
    stem: Mapped[str] = mapped_column(Text)
    suffix: Mapped[str] = mapped_column(String(255), default="")
    size: Mapped[int] = mapped_column(BigInteger, default=0)
    mtime_ns: Mapped[int] = mapped_column(BigInteger, default=0)
    device: Mapped[int] = mapped_column(FilesystemId(), default=0)
    inode: Mapped[int] = mapped_column(FilesystemId(), default=0)
    is_dir: Mapped[bool] = mapped_column(Boolean, default=False)
    first_seen_at: Mapped[datetime] = mapped_column(default=utcnow)
    last_seen_at: Mapped[datetime] = mapped_column(default=utcnow)
    scan_generation: Mapped[str] = mapped_column(String(128), index=True)


class MediaAsset(Base):
    __tablename__ = "media_assets"
    __table_args__ = (
        Index("ix_media_assets_kind", "media_kind"),
        Index("ix_media_assets_integrity", "integrity_status"),
        Index("ix_media_assets_probed_at", "probed_at"),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    indexed_path_id: Mapped[int] = mapped_column(
        ForeignKey("indexed_paths.id", ondelete="CASCADE"),
        unique=True,
        nullable=False,
        index=True,
    )
    media_kind: Mapped[str] = mapped_column(String(16), nullable=False)

    width: Mapped[int | None] = mapped_column(Integer, nullable=True)
    height: Mapped[int | None] = mapped_column(Integer, nullable=True)
    format: Mapped[str | None] = mapped_column(String(64), nullable=True)
    date_taken: Mapped[str | None] = mapped_column(String(64), nullable=True)
    camera: Mapped[str | None] = mapped_column(String(255), nullable=True)
    orientation: Mapped[int | None] = mapped_column(Integer, nullable=True)

    duration_seconds: Mapped[float | None] = mapped_column(Float, nullable=True)
    codec: Mapped[str | None] = mapped_column(String(128), nullable=True)
    bitrate: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    fps: Mapped[float | None] = mapped_column(Float, nullable=True)
    audio_codec: Mapped[str | None] = mapped_column(String(128), nullable=True)

    integrity_status: Mapped[str] = mapped_column(String(16), default="unknown", nullable=False, index=True)
    integrity_reason_code: Mapped[str | None] = mapped_column(String(128), nullable=True)
    integrity_detail: Mapped[str | None] = mapped_column(Text, nullable=True)

    observed_device: Mapped[int] = mapped_column(FilesystemId(), default=0, nullable=False)
    observed_inode: Mapped[int] = mapped_column(FilesystemId(), default=0, nullable=False)
    observed_size: Mapped[int] = mapped_column(BigInteger, default=0, nullable=False)
    observed_mtime_ns: Mapped[int] = mapped_column(BigInteger, default=0, nullable=False)
    corrupt_sha256: Mapped[str | None] = mapped_column(String(64), nullable=True)

    # TASK-036-11 read-only integrity verification authority. The baseline hash
    # is immutable once established; later checks only update observed/result
    # fields so a mismatch cannot silently bless new content.
    verification_sha256: Mapped[str | None] = mapped_column(String(64), nullable=True)
    verification_device: Mapped[int | None] = mapped_column(FilesystemId(), nullable=True)
    verification_inode: Mapped[int | None] = mapped_column(FilesystemId(), nullable=True)
    verification_size: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    verification_mtime_ns: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    verification_status: Mapped[str] = mapped_column(String(16), default="unverified", nullable=False, index=True)
    verification_reason_code: Mapped[str | None] = mapped_column(String(128), nullable=True)
    verification_detail: Mapped[str | None] = mapped_column(Text, nullable=True)
    verification_observed_sha256: Mapped[str | None] = mapped_column(String(64), nullable=True)
    verification_checked_at: Mapped[datetime | None] = mapped_column(nullable=True)

    source_scan_generation: Mapped[str] = mapped_column(String(128), nullable=False)
    probe_generation: Mapped[str] = mapped_column(String(128), nullable=False, index=True)
    probed_at: Mapped[datetime] = mapped_column(default=utcnow, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(default=utcnow, onupdate=utcnow, nullable=False)


class BatchPlan(Base):
    __tablename__ = "batch_plans"

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(255))
    kind: Mapped[str] = mapped_column(String(64), index=True)
    status: Mapped[str] = mapped_column(String(32), default="draft", index=True)
    created_at: Mapped[datetime] = mapped_column(default=utcnow)
    frozen_at: Mapped[datetime | None]
    expected_changes: Mapped[int] = mapped_column(Integer, default=0)
    expected_reclaim_bytes: Mapped[int] = mapped_column(BigInteger, default=0)
    metadata_json: Mapped[str] = mapped_column(Text, default="{}")

    items: Mapped[list["BatchPlanItem"]] = relationship(back_populates="plan", cascade="all, delete-orphan")


class BatchPlanItem(Base):
    __tablename__ = "batch_plan_items"
    __table_args__ = (Index("ix_batch_plan_items_plan_state", "plan_id", "state"),)

    id: Mapped[int] = mapped_column(primary_key=True)
    plan_id: Mapped[int] = mapped_column(ForeignKey("batch_plans.id", ondelete="CASCADE"), index=True)
    sequence: Mapped[int] = mapped_column(Integer)
    operation: Mapped[str] = mapped_column(String(64), index=True)
    source_path: Mapped[str] = mapped_column(Text)
    target_path: Mapped[str | None] = mapped_column(Text)
    keep_path: Mapped[str | None] = mapped_column(Text)
    expected_size: Mapped[int] = mapped_column(BigInteger, default=0)
    expected_mtime_ns: Mapped[int] = mapped_column(BigInteger, default=0)
    expected_device: Mapped[int] = mapped_column(FilesystemId(), default=0)
    expected_inode: Mapped[int] = mapped_column(FilesystemId(), default=0)
    expected_hash: Mapped[str | None] = mapped_column(String(128))
    state: Mapped[str] = mapped_column(String(32), default="planned", index=True)
    reason: Mapped[str | None] = mapped_column(Text)
    metadata_json: Mapped[str] = mapped_column(Text, default="{}")

    plan: Mapped[BatchPlan] = relationship(back_populates="items")


class AlbumOrganizerRoot(Base):
    __tablename__ = "album_organizer_roots"

    path: Mapped[str] = mapped_column(Text, primary_key=True)


class WorkJob(Base):
    __tablename__ = "work_jobs"

    id: Mapped[int] = mapped_column(primary_key=True)
    kind: Mapped[str] = mapped_column(String(64), index=True)
    status: Mapped[str] = mapped_column(String(32), default="queued", index=True)
    progress_current: Mapped[int] = mapped_column(BigInteger, default=0)
    progress_total: Mapped[int] = mapped_column(BigInteger, default=0)
    progress_message: Mapped[str | None] = mapped_column(Text)
    state_json: Mapped[str] = mapped_column(Text, default="{}")
    checkpoint_json: Mapped[str | None] = mapped_column(Text, default="{}")
    error_text: Mapped[str | None] = mapped_column(Text)
    error_code: Mapped[str | None] = mapped_column(String(64))
    pause_requested_at: Mapped[datetime | None]
    cancel_requested_at: Mapped[datetime | None]
    heartbeat_at: Mapped[datetime | None]
    retry_of: Mapped[int | None] = mapped_column(ForeignKey("work_jobs.id", ondelete="SET NULL"), index=True)
    created_at: Mapped[datetime] = mapped_column(default=utcnow)
    started_at: Mapped[datetime | None]
    finished_at: Mapped[datetime | None]

    events: Mapped[list["TaskEvent"]] = relationship(back_populates="job", cascade="all, delete-orphan")

    @property
    def job_type(self) -> str:
        return self.kind

    @job_type.setter
    def job_type(self, val: str) -> None:
        self.kind = val


class WorkerState(Base):
    __tablename__ = "worker_state"

    worker_key: Mapped[str] = mapped_column(String(64), primary_key=True, default="default")
    worker_id: Mapped[str] = mapped_column(String(128))
    started_at: Mapped[datetime] = mapped_column(default=utcnow)
    heartbeat_at: Mapped[datetime] = mapped_column(default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(default=utcnow, onupdate=utcnow)


class WorkflowQuickRunFailedItem(Base):
    """Immutable failed-item details tied to one completed workflow execution."""

    __tablename__ = "workflow_quick_run_failed_items"
    __table_args__ = (Index("ix_workflow_quick_run_failure_page", "job_id", "sequence", "item_id"),)

    job_id: Mapped[int] = mapped_column(ForeignKey("work_jobs.id", ondelete="CASCADE"), primary_key=True)
    item_id: Mapped[int] = mapped_column(primary_key=True)
    sequence: Mapped[int] = mapped_column(Integer)
    operation: Mapped[str] = mapped_column(String(64))
    source_path: Mapped[str] = mapped_column(Text)
    target_path: Mapped[str | None] = mapped_column(Text)
    reason: Mapped[str | None] = mapped_column(Text)


class TaskEvent(Base):
    __tablename__ = "task_events"
    __table_args__ = (
        Index("ix_task_events_job_id_id", "job_id", "id"),
        Index("ix_task_events_timestamp", "timestamp"),
        Index("ix_task_events_level", "level"),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    job_id: Mapped[int] = mapped_column(ForeignKey("work_jobs.id", ondelete="CASCADE"), index=True)
    timestamp: Mapped[datetime] = mapped_column(default=utcnow)
    level: Mapped[str] = mapped_column(String(16), default="info")
    event_type: Mapped[str] = mapped_column(String(64), index=True)
    message: Mapped[str] = mapped_column(Text)
    context_json: Mapped[str] = mapped_column(Text, default="{}")

    job: Mapped[WorkJob] = relationship(back_populates="events")


class User(Base):
    __tablename__ = "users"

    id: Mapped[int] = mapped_column(primary_key=True)
    username: Mapped[str] = mapped_column(String(64), unique=True, index=True)
    password_hash: Mapped[str] = mapped_column(String(255))
    role: Mapped[str] = mapped_column(String(32), default="admin")
    is_active: Mapped[bool] = mapped_column(Boolean, default=True)
    created_at: Mapped[datetime] = mapped_column(default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(default=utcnow, onupdate=utcnow)
    last_login_at: Mapped[datetime | None]

    sessions: Mapped[list["Session"]] = relationship(back_populates="user", cascade="all, delete-orphan")
    favorite_paths: Mapped[list["FavoritePath"]] = relationship(back_populates="user", cascade="all, delete-orphan")
    recent_paths: Mapped[list["RecentPath"]] = relationship(back_populates="user", cascade="all, delete-orphan")
    organizer_profiles: Mapped[list["OrganizerProfile"]] = relationship(back_populates="user", cascade="all, delete-orphan")


class Session(Base):
    __tablename__ = "sessions"

    id: Mapped[int] = mapped_column(primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    token_hash: Mapped[str] = mapped_column(String(64), unique=True, index=True)
    created_at: Mapped[datetime] = mapped_column(default=utcnow)
    expires_at: Mapped[datetime] = mapped_column(index=True)
    last_seen_at: Mapped[datetime] = mapped_column(default=utcnow)
    ip_address: Mapped[str | None] = mapped_column(String(64))
    user_agent: Mapped[str | None] = mapped_column(Text)
    revoked_at: Mapped[datetime | None] = mapped_column(index=True)

    user: Mapped[User] = relationship(back_populates="sessions")


class FavoritePath(Base):
    __tablename__ = "favorite_paths"
    __table_args__ = (
        UniqueConstraint("user_id", "path", name="uq_user_favorite_path"),
        Index("ix_favorite_paths_user_pos", "user_id", "position"),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    path: Mapped[str] = mapped_column(Text)
    label: Mapped[str | None] = mapped_column(String(255))
    position: Mapped[int] = mapped_column(Integer, default=0)
    created_at: Mapped[datetime] = mapped_column(default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(default=utcnow, onupdate=utcnow)

    user: Mapped[User] = relationship(back_populates="favorite_paths")


class RecentPath(Base):
    __tablename__ = "recent_paths"
    __table_args__ = (
        UniqueConstraint("user_id", "path", name="uq_user_recent_path"),
        Index("ix_recent_paths_user_time", "user_id", "last_used_at"),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    path: Mapped[str] = mapped_column(Text)
    last_used_at: Mapped[datetime] = mapped_column(default=utcnow)

    user: Mapped[User] = relationship(back_populates="recent_paths")


class OrganizerProfile(Base):
    __tablename__ = "organizer_profiles"
    __table_args__ = (
        Index("ix_organizer_profiles_user", "user_id"),
        Index("ix_organizer_profiles_builtin", "is_builtin"),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    user_id: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), nullable=True, index=True)
    slug: Mapped[str | None] = mapped_column(String(64), unique=True, index=True, nullable=True)
    builtin_version: Mapped[int | None] = mapped_column(Integer, default=1, nullable=True)
    name: Mapped[str] = mapped_column(String(255), index=True)
    description: Mapped[str | None] = mapped_column(Text, nullable=True)
    root: Mapped[str | None] = mapped_column(Text, nullable=True)
    recursive: Mapped[bool] = mapped_column(Boolean, default=False)

    image_extensions: Mapped[str] = mapped_column(Text, default="[]")
    video_extensions: Mapped[str] = mapped_column(Text, default="[]")

    rename_template: Mapped[str] = mapped_column(String(500), default="{name} {statistics}")
    statistics_template: Mapped[str] = mapped_column(String(500), default="[{images}P{?videos: {videos}V} {size}]")

    preserve_tags: Mapped[str] = mapped_column(Text, default="[]")
    cleanup_patterns: Mapped[str] = mapped_column(Text, default="[]")

    numbering_mode: Mapped[str] = mapped_column(String(32), default="none")
    numbering_start: Mapped[int] = mapped_column(Integer, default=1)
    numbering_padding: Mapped[int] = mapped_column(Integer, default=3)

    mtime_mode: Mapped[str] = mapped_column(String(32), default="none")
    mtime_delay_seconds: Mapped[float] = mapped_column(Float, default=2.0)

    advanced_rules_json: Mapped[str] = mapped_column(Text, default="{}")

    is_builtin: Mapped[bool] = mapped_column(Boolean, default=False, index=True)
    created_at: Mapped[datetime] = mapped_column(default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(default=utcnow, onupdate=utcnow)

    user: Mapped[User | None] = relationship(back_populates="organizer_profiles")


class QuarantineUnlinkEvidence(Base):
    __tablename__ = "quarantine_unlink_evidence"
    __table_args__ = (Index("ix_quarantine_unlink_evidence_entry_id", "entry_id", "id"),)

    id: Mapped[int] = mapped_column(primary_key=True, autoincrement=False)
    entry_id: Mapped[int] = mapped_column(nullable=False)
    payload: Mapped[bytes] = mapped_column(nullable=False)


class OperationJournal(Base):
    __tablename__ = "operation_journal"
    __table_args__ = (
        Index("ix_operation_journal_plan_sequence", "plan_id", "sequence"),
        Index("ix_operation_journal_task_id", "task_id"),
        Index("ix_operation_journal_plan_item_id", "plan_item_id"),
        Index("ix_operation_journal_created_at", "created_at"),
        Index("ix_operation_journal_operation", "operation"),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    operation: Mapped[str] = mapped_column(String(64), nullable=False)
    sequence: Mapped[int] = mapped_column(Integer, default=0, nullable=False)

    plan_id: Mapped[int | None] = mapped_column(ForeignKey("batch_plans.id", ondelete="SET NULL"), nullable=True)
    plan_item_id: Mapped[int | None] = mapped_column(ForeignKey("batch_plan_items.id", ondelete="SET NULL"), nullable=True)
    task_id: Mapped[int | None] = mapped_column(ForeignKey("work_jobs.id", ondelete="SET NULL"), nullable=True)
    user_id: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"), nullable=True)

    before_json: Mapped[str] = mapped_column(Text, default="{}", nullable=False)
    after_json: Mapped[str] = mapped_column(Text, default="{}", nullable=False)

    metadata_before_json: Mapped[str] = mapped_column(Text, default="{}", nullable=False)
    metadata_after_json: Mapped[str] = mapped_column(Text, default="{}", nullable=False)

    created_at: Mapped[datetime] = mapped_column(default=utcnow, nullable=False)



class PendingTaskJournalDeletion(Base):
    """Records journal ownership across task deletion while a plan still needs it."""
    __tablename__ = "pending_task_journal_deletions"

    journal_id: Mapped[int] = mapped_column(
        ForeignKey("operation_journal.id", ondelete="CASCADE"), primary_key=True, autoincrement=False,
    )


class Workflow(Base):
    __tablename__ = "workflows"
    __table_args__ = (
        CheckConstraint("current_revision >= 1", name="ck_workflows_current_revision"),
        Index("ix_workflows_archived_at", "archived_at"),
        Index("ix_workflows_created_by_user_id", "created_by_user_id"),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(128), nullable=False)
    description: Mapped[str] = mapped_column(Text, default="", nullable=False)
    current_revision: Mapped[int] = mapped_column(Integer, default=1, nullable=False)
    is_builtin: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    created_by_user_id: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    archived_at: Mapped[datetime | None] = mapped_column(nullable=True)
    created_at: Mapped[datetime] = mapped_column(default=utcnow, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(default=utcnow, onupdate=utcnow, nullable=False)

    revisions: Mapped[list["WorkflowRevision"]] = relationship(
        back_populates="workflow",
        cascade="all, delete-orphan",
        order_by="WorkflowRevision.revision.asc()",
    )


class WorkflowRevision(Base):
    __tablename__ = "workflow_revisions"
    __table_args__ = (
        UniqueConstraint("workflow_id", "revision", name="uq_workflow_revisions_wf_rev"),
        CheckConstraint("revision >= 1", name="ck_workflow_revisions_revision"),
        Index("ix_workflow_revisions_wf_rev", "workflow_id", "revision"),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    workflow_id: Mapped[int] = mapped_column(ForeignKey("workflows.id", ondelete="RESTRICT"), nullable=False, index=True)
    revision: Mapped[int] = mapped_column(Integer, nullable=False)
    definition_json: Mapped[str] = mapped_column(Text, nullable=False)
    definition_sha256: Mapped[str] = mapped_column(String(64), nullable=False)
    created_by_user_id: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(default=utcnow, nullable=False)

    workflow: Mapped[Workflow] = relationship(back_populates="revisions")


class Schedule(Base):
    __tablename__ = "schedules"
    __table_args__ = (
        CheckConstraint(
            "target_type IN ('index_root', 'fclones_scan', 'media_analysis', 'media_integrity_verification', 'workflow')",
            name="ck_schedules_target_type",
        ),
        CheckConstraint("overlap_policy = 'skip_if_active'", name="ck_schedules_overlap_policy"),
        CheckConstraint("missed_run_policy = 'skip'", name="ck_schedules_missed_run_policy"),
        CheckConstraint("revision >= 1", name="ck_schedules_revision"),
        Index("ix_schedules_enabled_next", "enabled", "next_scheduled_for_utc"),
        Index("ix_schedules_created_by_user_id", "created_by_user_id"),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(128), nullable=False)
    description: Mapped[str] = mapped_column(Text, default="", nullable=False)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    target_type: Mapped[str] = mapped_column(String(64), nullable=False)
    target_json: Mapped[str] = mapped_column(Text, nullable=False)
    cron_expression: Mapped[str] = mapped_column(String(128), nullable=False)
    timezone: Mapped[str] = mapped_column(String(64), nullable=False)
    overlap_policy: Mapped[str] = mapped_column(String(32), default="skip_if_active", nullable=False)
    missed_run_policy: Mapped[str] = mapped_column(String(32), default="skip", nullable=False)
    created_by_user_id: Mapped[int | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL"),
        nullable=True,
    )
    revision: Mapped[int] = mapped_column(Integer, default=1, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        default=utcnow,
        onupdate=utcnow,
        nullable=False,
    )
    last_scheduled_for_utc: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    next_scheduled_for_utc: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)

    runs: Mapped[list["ScheduleRun"]] = relationship(
        back_populates="schedule",
        cascade="all, delete-orphan",
        order_by="ScheduleRun.scheduled_for_utc.desc()",
    )


class ScheduleRun(Base):
    __tablename__ = "schedule_runs"
    __table_args__ = (
        UniqueConstraint("schedule_id", "scheduled_for_utc", name="uq_schedule_runs_schedule_slot"),
        CheckConstraint(
            "status IN ('pending', 'dispatched', 'skipped_overlap', 'failed')",
            name="ck_schedule_runs_status",
        ),
        CheckConstraint("schedule_revision >= 1", name="ck_schedule_runs_revision"),
        Index("ix_schedule_runs_schedule_time", "schedule_id", "scheduled_for_utc"),
        Index("ix_schedule_runs_work_job_id", "work_job_id"),
        Index("ix_schedule_runs_status", "status"),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    schedule_id: Mapped[int] = mapped_column(
        ForeignKey("schedules.id", ondelete="CASCADE"),
        nullable=False,
    )
    schedule_revision: Mapped[int] = mapped_column(Integer, nullable=False)
    scheduled_for_utc: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    dispatched_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    status: Mapped[str] = mapped_column(String(32), default="pending", nullable=False)
    work_job_id: Mapped[int | None] = mapped_column(
        ForeignKey("work_jobs.id", ondelete="SET NULL"),
        nullable=True,
    )
    error_code: Mapped[str | None] = mapped_column(String(64), nullable=True)
    error_text: Mapped[str | None] = mapped_column(Text, nullable=True)
    target_snapshot_json: Mapped[str] = mapped_column(Text, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)

    schedule: Mapped[Schedule] = relationship(back_populates="runs")


class SchedulerState(Base):
    __tablename__ = "scheduler_state"
    __table_args__ = (
        CheckConstraint("id = 1", name="ck_scheduler_state_singleton_id"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, default=1)
    owner: Mapped[str | None] = mapped_column(String(128), nullable=True)
    lease_expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    heartbeat_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        default=utcnow,
        onupdate=utcnow,
        nullable=False,
    )


class ResourcePolicy(Base):
    __tablename__ = "resource_policy"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    scan_threads: Mapped[int] = mapped_column(Integer, nullable=False, default=2)
    hash_threads: Mapped[int] = mapped_column(Integer, nullable=False, default=2)
    io_limit: Mapped[str] = mapped_column(String(32), nullable=False, default="normal")
    job_priority: Mapped[str] = mapped_column(String(32), nullable=False, default="normal")
    active_window_enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    active_window_start: Mapped[str | None] = mapped_column(String(8), nullable=True)
    active_window_end: Mapped[str | None] = mapped_column(String(8), nullable=True)
    active_window_timezone: Mapped[str | None] = mapped_column(String(64), nullable=True)
    outside_window_mode: Mapped[str] = mapped_column(String(32), nullable=False, default="limited")
    revision: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    updated_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=utcnow)

    __table_args__ = (
        CheckConstraint("id = 1", name="ck_resource_policy_singleton_id"),
        CheckConstraint("scan_threads >= 1 AND scan_threads <= 32", name="ck_resource_policy_scan_threads"),
        CheckConstraint("hash_threads >= 1 AND hash_threads <= 32", name="ck_resource_policy_hash_threads"),
        CheckConstraint("io_limit IN ('low', 'normal', 'unlimited')", name="ck_resource_policy_io_limit"),
        CheckConstraint("job_priority IN ('normal', 'background')", name="ck_resource_policy_job_priority"),
        CheckConstraint("outside_window_mode IN ('limited', 'pause')", name="ck_resource_policy_outside_window_mode"),
        CheckConstraint("revision >= 1", name="ck_resource_policy_revision"),
    )
