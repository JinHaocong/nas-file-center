"""Durable scan reports, review decisions and reusable per-file fingerprints."""
from __future__ import annotations

from sqlalchemy import BigInteger, ForeignKey, Index, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from app.models import Base


class MediaDedupeScan(Base):
    __tablename__ = "media_dedupe_scans"

    job_id: Mapped[int] = mapped_column(ForeignKey("work_jobs.id", ondelete="CASCADE"), primary_key=True)
    plan_json: Mapped[str] = mapped_column(Text, default="{}")
    skipped: Mapped[int] = mapped_column(default=0)
    cached: Mapped[int] = mapped_column(default=0)


class MediaDedupeGroup(Base):
    __tablename__ = "media_dedupe_groups"
    __table_args__ = (
        Index("ix_media_dedupe_review", "scan_id", "review", "position"),
    )

    scan_id: Mapped[int] = mapped_column(ForeignKey("media_dedupe_scans.job_id", ondelete="CASCADE"), primary_key=True)
    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    kind: Mapped[str] = mapped_column(String(12))
    level: Mapped[str] = mapped_column(String(12))
    position: Mapped[int] = mapped_column(default=0)
    search_text: Mapped[str] = mapped_column(Text, default="")
    body_json: Mapped[str] = mapped_column(Text)
    decision_json: Mapped[str | None] = mapped_column(Text)
    review: Mapped[str] = mapped_column(String(12), default="check")
    entry_count: Mapped[int] = mapped_column(default=0)
    selected_count: Mapped[int] = mapped_column(default=0)
    selected_bytes: Mapped[int] = mapped_column(BigInteger, default=0)


class MediaDedupeFingerprint(Base):
    __tablename__ = "media_dedupe_fingerprints"

    # One row per path. A different file identity or algorithm invalidates the previous value.
    path_key: Mapped[str] = mapped_column(String(64), primary_key=True)
    identity: Mapped[str] = mapped_column(String(64))
    body_json: Mapped[str] = mapped_column(Text)


class MediaDedupeFingerprintUse(Base):
    """Include unmatched media and cache hits, which never appear in duplicate groups."""
    __tablename__ = "media_dedupe_fingerprint_uses"

    scan_id: Mapped[int] = mapped_column(ForeignKey("media_dedupe_scans.job_id", ondelete="CASCADE"), primary_key=True)
    path_key: Mapped[str] = mapped_column(
        ForeignKey("media_dedupe_fingerprints.path_key", ondelete="CASCADE"), primary_key=True, index=True,
    )


class MediaDedupePairCache(Base):
    """A direct verdict, including misses, bound to both full asset revisions and matching rules."""
    __tablename__ = "media_dedupe_pair_cache"

    key: Mapped[str] = mapped_column(String(64), primary_key=True)
    left_path_key: Mapped[str] = mapped_column(
        ForeignKey("media_dedupe_fingerprints.path_key", ondelete="CASCADE"), index=True,
    )
    right_path_key: Mapped[str] = mapped_column(
        ForeignKey("media_dedupe_fingerprints.path_key", ondelete="CASCADE"), index=True,
    )
    left_motion_key: Mapped[str | None] = mapped_column(
        ForeignKey("media_dedupe_fingerprints.path_key", ondelete="CASCADE"), index=True,
    )
    right_motion_key: Mapped[str | None] = mapped_column(
        ForeignKey("media_dedupe_fingerprints.path_key", ondelete="CASCADE"), index=True,
    )
    result_json: Mapped[str | None] = mapped_column(Text)


class MediaDedupeIgnore(Base):
    __tablename__ = "media_dedupe_ignored"

    # The group key includes the scan roots and every member's observed file identity.
    group_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    decision_json: Mapped[str] = mapped_column(Text)
