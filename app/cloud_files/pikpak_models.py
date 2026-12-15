"""A CLI process has no history endpoint. Keep its receipt and frozen source IDs here."""

from __future__ import annotations

from sqlalchemy import JSON, ForeignKey, Index, String
from sqlalchemy.orm import Mapped, mapped_column

from app.models import Base


class PikPakTransfer(Base):
    __tablename__ = "pikpak_transfers"

    id: Mapped[str] = mapped_column(String(32), primary_key=True)
    connection_id: Mapped[str]
    created_at: Mapped[str]
    proxy: Mapped[str]
    path: Mapped[str]
    destination: Mapped[str]
    names: Mapped[list] = mapped_column(JSON)
    selected: Mapped[list] = mapped_column(JSON)
    # The ordered manifest is written once, before creating anything on the NAS.
    manifest: Mapped[dict | None] = mapped_column(JSON, deferred=True)
    status: Mapped[str] = mapped_column(index=True)
    claimed: Mapped[bool] = mapped_column(default=False)
    cursor: Mapped[int] = mapped_column(default=0)
    file_count: Mapped[int | None]
    preexisting: Mapped[list] = mapped_column(JSON, default=list)
    skipped: Mapped[list] = mapped_column(JSON, default=list)
    copied: Mapped[int] = mapped_column(default=0)
    current_bytes: Mapped[int] = mapped_column(default=0)
    total: Mapped[int | None]
    speed: Mapped[int | None]
    error: Mapped[str | None]
    retried_by: Mapped[str | None]


class PikPakPart(Base):
    """Track assigned files by manifest index. Completion order need not match submission order."""

    __tablename__ = "pikpak_parts"
    __table_args__ = (Index("ix_pikpak_parts_status", "status", "job_id"),)

    job_id: Mapped[str] = mapped_column(ForeignKey("pikpak_transfers.id", ondelete="CASCADE"), primary_key=True)
    position: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str]
    size: Mapped[int]
    status: Mapped[str]
    received: Mapped[int] = mapped_column(default=0)
    speed: Mapped[int | None]
    error: Mapped[str | None]
