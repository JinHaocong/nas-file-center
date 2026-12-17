"""Review #83: the inode-truncating permanent purge is gone for good.

Truncating an inode empties every hard link to the same file, so the code
must not exist, and a quarantine_purge item must fail closed without
touching the file.
"""
from __future__ import annotations

import ast
import os
from pathlib import Path

import pytest

import app.quarantine.purge as purge
from app.batch.plans import OperationItem
from app.execution.executor import execute_item


def _calls_ftruncate(path: Path) -> bool:
    tree = ast.parse(path.read_text(encoding="utf-8"))
    return any(
        isinstance(node, ast.Call)
        and isinstance(node.func, ast.Attribute)
        and node.func.attr == "ftruncate"
        for node in ast.walk(tree)
    )


def test_purge_module_has_no_destroy_or_truncate_path() -> None:
    assert not hasattr(purge, "destroy_transactional_purge_capture")
    assert not hasattr(purge, "_destroy_one_qualified_purge_slot")
    assert not _calls_ftruncate(Path(purge.__file__))


def test_quarantine_purge_item_fails_closed_and_keeps_hard_links(tmp_path: Path, monkeypatch) -> None:
    data = tmp_path / "data"
    data.mkdir()
    quarantine_root = data / ".nas-file-center-trash"
    quarantine_root.mkdir()
    source = quarantine_root / "entry.q-1.bin"
    source.write_bytes(b"keep me")
    twin = data / "twin.bin"
    os.link(source, twin)

    def forbidden(*args, **kwargs):
        pytest.fail("quarantine_purge must never truncate a file")

    monkeypatch.setattr(os, "ftruncate", forbidden)
    result = execute_item(
        OperationItem(sequence=1, operation="quarantine_purge", source=source),
        allowed_roots=[data],
        allow_mutation=True,
        allow_delete=True,
        quarantine_root=quarantine_root,
        plan_id="review-83",
    )
    assert result.state == "failed"
    assert "EOPNOTSUPP" in result.reason
    assert source.read_bytes() == b"keep me" and twin.read_bytes() == b"keep me"
