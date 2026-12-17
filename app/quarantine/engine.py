from __future__ import annotations

import os
from pathlib import Path
from typing import Sequence
import uuid
from sqlalchemy import text
from sqlalchemy.orm import sessionmaker

from app.models import QuarantineEntry, utcnow
from app.tasks.recovery import assert_active_worker_lease, renew_and_assert_worker_lease
from app.quarantine.candidate import qualify_candidate_anchor_fd
from app.quarantine.tx_allocator import allocate_next_generation


def execute_transactional_quarantine(
    session_factory: sessionmaker,
    entry_id: int,
    worker_id: str,
    allowed_roots: Sequence[Path | str] | None = None,
    quarantine_root: Path | str | None = None,
) -> None:
    """
    Executes transactional quarantine mutation for COMPAT_TRANSACTIONAL mode.

    Protocol (5-step fenced flow):
    1. Allocation: Monotonic attempt generation allocation committed in DB before mkdir.
       Pattern A fence before os.mkdir (mode 0700 exclusive).
    2. Candidate Anchor & Qualification:
       Safe parent dir_fd traversal: os.link(src_leaf, dst_leaf, src_dir_fd=..., dst_dir_fd=...).
       Open candidate descriptor, run qualify_candidate_anchor_fd against Gate3 baseline.
       If mismatch: transition to conflict (Pattern B), preserve candidate anchor in place (ZERO unlink), abort.
       If match: promote to authoritative anchor in DB (Pattern B).
    3. Public Publication:
       Safe parent dir_fd traversal: os.link(anchor_leaf, pub_leaf, src_dir_fd=..., dst_dir_fd=...).
       Advance to public_published in DB (Pattern B).
    4. Source Capture:
       Write-once capture slot: os.rename(src_leaf, dst_leaf, src_dir_fd=..., dst_dir_fd=...).
       Advance to source_captured in DB (Pattern B).
    5. Post-Capture Verification:
       Verify captured source matches expected dev and ino.
       If match: promote entry to state='active', tx_phase='active' (Pattern B).
       If foreign: transition entry to state='conflict', tx_phase='conflict' (Pattern B).
    """
    from app.batch_utilities.empty_dir_quarantine import safe_open_parent_fd

    if allowed_roots is None:
        from app.config import get_settings
        roots = list(get_settings().allowed_roots)
    else:
        roots = list(allowed_roots)

    q_root = Path(quarantine_root) if quarantine_root is not None else None
    if q_root is None:
        try:
            from app.config import get_settings
            cfg_qroot = Path(get_settings().quarantine_root)
            q_root = cfg_qroot
        except Exception:
            q_root = None

    valid_roots = list(roots)
    if q_root and q_root not in valid_roots:
        valid_roots.append(q_root)

    # Initialize / verify entry under Pattern B
    with session_factory() as session:
        session.execute(text("BEGIN IMMEDIATE"))
        assert_active_worker_lease(session, worker_id)
        entry = session.get(QuarantineEntry, entry_id)
        if not entry:
            raise ValueError(f"QuarantineEntry {entry_id} not found")
        source_path = Path(entry.original_path)
        quarantine_path = Path(entry.quarantine_path)
        if q_root is None or not quarantine_path.is_relative_to(q_root):
            q_root = quarantine_path.parent
        expected_dev = entry.device
        expected_ino = entry.inode
        expected_size = entry.size
        expected_hash = entry.content_hash
        expected_mtime_ns = entry.mtime_ns
        if not entry.tx_token:
            entry.tx_token = uuid.uuid4().hex
        entry.tx_phase = "preparing"
        session.commit()

    # Step 1: Allocate generation & attempt directory (exclusive 0700, no exist_ok)
    from app.quarantine.tx_allocator import allocate_and_create_attempt_dir
    gen, attempt_dir = allocate_and_create_attempt_dir(session_factory, entry_id, worker_id, quarantine_root=q_root)

    # Step 2: Candidate Anchor Creation & Qualification via descriptor-relative traversal
    candidate_anchor_path = attempt_dir / "anchor"
    with safe_open_parent_fd(source_path, valid_roots) as (src_dir_fd, src_leaf):
        with safe_open_parent_fd(candidate_anchor_path, valid_roots) as (dst_dir_fd, dst_leaf):
            renew_and_assert_worker_lease(session_factory, worker_id)
            os.link(src_leaf, dst_leaf, src_dir_fd=src_dir_fd, dst_dir_fd=dst_dir_fd)

    with session_factory() as session:
        session.execute(text("BEGIN IMMEDIATE"))
        assert_active_worker_lease(session, worker_id)
        entry = session.get(QuarantineEntry, entry_id)
        entry.tx_phase = "candidate_anchored"
        session.commit()

    with safe_open_parent_fd(candidate_anchor_path, valid_roots) as (cand_dir_fd, cand_leaf):
        fd = os.open(cand_leaf, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0), dir_fd=cand_dir_fd)
        try:
            qualified = qualify_candidate_anchor_fd(
                fd,
                expected_dev=expected_dev,
                expected_ino=expected_ino,
                expected_size=expected_size,
                expected_hash=expected_hash or "",
                expected_mtime_ns=expected_mtime_ns if (expected_mtime_ns and expected_mtime_ns > 0) else None,
            )
        finally:
            os.close(fd)

    if not qualified:
        with session_factory() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            assert_active_worker_lease(session, worker_id)
            entry = session.get(QuarantineEntry, entry_id)
            entry.tx_phase = "conflict"
            entry.state = "conflict"
            entry.last_error = "candidate_anchor_qualification_failed"
            session.commit()
        raise RuntimeError("Candidate anchor qualification failed against Gate3 baseline; entering conflict")

    # Qualification passed -> promote to authoritative anchor
    with session_factory() as session:
        session.execute(text("BEGIN IMMEDIATE"))
        assert_active_worker_lease(session, worker_id)
        entry = session.get(QuarantineEntry, entry_id)
        entry.tx_phase = "authoritative_anchored"
        entry.authoritative_anchor_path = str(candidate_anchor_path)
        session.commit()

    # Step 3: Public Quarantine Publication via descriptor-relative traversal
    if not quarantine_path.parent.exists():
        renew_and_assert_worker_lease(session_factory, worker_id)
        quarantine_path.parent.mkdir(parents=True, exist_ok=True)

    try:
        with safe_open_parent_fd(candidate_anchor_path, valid_roots) as (src_dir_fd, src_leaf):
            with safe_open_parent_fd(quarantine_path, valid_roots) as (dst_dir_fd, dst_leaf):
                renew_and_assert_worker_lease(session_factory, worker_id)
                os.link(src_leaf, dst_leaf, src_dir_fd=src_dir_fd, dst_dir_fd=dst_dir_fd)
    except Exception as exc:
        with session_factory() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            assert_active_worker_lease(session, worker_id)
            entry = session.get(QuarantineEntry, entry_id)
            entry.state = "conflict"
            entry.tx_phase = "conflict"
            entry.last_error = f"Failed to publish to public quarantine path: {exc}"
            entry.updated_at = utcnow()
            session.commit()
        raise

    with session_factory() as session:
        session.execute(text("BEGIN IMMEDIATE"))
        assert_active_worker_lease(session, worker_id)
        entry = session.get(QuarantineEntry, entry_id)
        entry.tx_phase = "public_published"
        session.commit()

    # Step 4: Source Capture via Write-Once Slot using descriptor-relative traversal
    captured_source_path = attempt_dir / "captured_source"
    if not captured_source_path.exists():
        replaced_reason: str | None = None
        with safe_open_parent_fd(source_path, valid_roots) as (src_dir_fd, src_leaf):
            with safe_open_parent_fd(captured_source_path, valid_roots) as (dst_dir_fd, dst_leaf):
                renew_and_assert_worker_lease(session_factory, worker_id)
                # Steps 1-3 hash the anchor and can take a long time. If the
                # user atomically saved a new version over the source in the
                # meantime, renaming it here would hide their newest file in
                # the private .tx slot. Only capture the exact anchored inode.
                try:
                    live = os.stat(src_leaf, dir_fd=src_dir_fd, follow_symlinks=False)
                except FileNotFoundError:
                    live = None
                if live is None:
                    replaced_reason = f"Source path missing before capture rename: {source_path}"
                elif (int(live.st_dev), int(live.st_ino)) != (int(expected_dev), int(expected_ino)):
                    replaced_reason = (
                        f"Source path occupied by a different file before capture: {source_path}"
                    )
                else:
                    os.rename(src_leaf, dst_leaf, src_dir_fd=src_dir_fd, dst_dir_fd=dst_dir_fd)
        if replaced_reason is not None:
            with session_factory() as session:
                session.execute(text("BEGIN IMMEDIATE"))
                assert_active_worker_lease(session, worker_id)
                entry = session.get(QuarantineEntry, entry_id)
                entry.state = "conflict"
                entry.tx_phase = "conflict"
                entry.last_error = replaced_reason
                entry.updated_at = utcnow()
                session.commit()
            raise RuntimeError(replaced_reason)

    with session_factory() as session:
        session.execute(text("BEGIN IMMEDIATE"))
        assert_active_worker_lease(session, worker_id)
        entry = session.get(QuarantineEntry, entry_id)
        entry.tx_phase = "source_captured"
        session.commit()

    # Step 5: Post-Capture Full Qualification & Promotion (Descriptor-relative)
    is_captured_valid = False
    try:
        with safe_open_parent_fd(captured_source_path, valid_roots) as (cs_dir_fd, cs_leaf):
            fd = os.open(cs_leaf, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0), dir_fd=cs_dir_fd)
            try:
                is_captured_valid = qualify_candidate_anchor_fd(
                    fd,
                    expected_device=expected_dev,
                    expected_inode=expected_ino,
                    expected_size=expected_size,
                    expected_hash=expected_hash,
                    expected_mtime_ns=expected_mtime_ns if (expected_mtime_ns and expected_mtime_ns > 0) else None,
                )
            finally:
                os.close(fd)
    except Exception:
        is_captured_valid = False

    with session_factory() as session:
        session.execute(text("BEGIN IMMEDIATE"))
        assert_active_worker_lease(session, worker_id)
        entry = session.get(QuarantineEntry, entry_id)
        now = utcnow()
        if is_captured_valid:
            entry.tx_phase = "active"
            entry.state = "active"
            entry.quarantined_at = now
            entry.updated_at = now
            session.commit()
        else:
            entry.tx_phase = "conflict"
            entry.state = "conflict"
            entry.last_error = f"Captured source qualification failed: {captured_source_path}"
            entry.updated_at = now
            session.commit()
            raise RuntimeError(f"Captured source qualification failed: {captured_source_path}")


