from __future__ import annotations

import sys

from app.scanners.fclones import run_scan


def test_failed_scan_removes_partial_report(tmp_path):
    report = tmp_path / "out" / "report.json"
    command = [sys.executable, "-c", "import sys; print('x' * 1000); sys.exit(3)"]
    result = run_scan(command, report_path=report, home_dir=tmp_path / "home", poll_interval=0.01)
    assert result.returncode == 3
    assert not report.exists()
    assert list(report.parent.iterdir()) == []


def test_successful_scan_keeps_report(tmp_path):
    report = tmp_path / "out" / "report.json"
    command = [sys.executable, "-c", "print('{}')"]
    result = run_scan(command, report_path=report, home_dir=tmp_path / "home", poll_interval=0.01)
    assert result.returncode == 0
    assert report.read_text().strip() == "{}"
