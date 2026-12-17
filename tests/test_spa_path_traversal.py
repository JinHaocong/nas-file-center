from __future__ import annotations

import os
from pathlib import Path

from app.main import _resolve_dist_file


def _make_dist(tmp_path: Path) -> Path:
    dist = tmp_path / "frontend" / "dist"
    (dist / "assets").mkdir(parents=True)
    (dist / "index.html").write_text("<div id=\"root\"></div>")
    (dist / "assets" / "app.js").write_text("console.log(1)")
    (tmp_path / "config").mkdir()
    (tmp_path / "config" / "app.db").write_text("secret")
    return dist


def test_dist_file_inside_root_is_served(tmp_path: Path):
    dist = _make_dist(tmp_path)
    assert _resolve_dist_file(dist, "assets/app.js") == (dist / "assets" / "app.js").resolve()
    assert _resolve_dist_file(dist, "index.html") == (dist / "index.html").resolve()


def test_dotdot_segments_cannot_escape_dist(tmp_path: Path):
    dist = _make_dist(tmp_path)
    for attack in [
        "../../config/app.db",
        "assets/../../../config/app.db",
        "../dist/../../config/app.db",
        str(tmp_path / "config" / "app.db"),
        "/etc/passwd",
        "../../../../../../proc/self/environ",
    ]:
        assert _resolve_dist_file(dist, attack) is None, attack


def test_symlink_out_of_dist_is_rejected(tmp_path: Path):
    dist = _make_dist(tmp_path)
    os.symlink(tmp_path / "config" / "app.db", dist / "leak.db")
    assert _resolve_dist_file(dist, "leak.db") is None


def test_missing_directory_and_nul_are_rejected(tmp_path: Path):
    dist = _make_dist(tmp_path)
    assert _resolve_dist_file(dist, "") is None
    assert _resolve_dist_file(dist, "assets") is None
    assert _resolve_dist_file(dist, "nope.js") is None
    assert _resolve_dist_file(dist, "index.html\x00.js") is None
