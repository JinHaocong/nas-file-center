from __future__ import annotations

from pathlib import Path

import pytest

from app.batch.rename import RenameRule, _new_name
from app.utils.safe_regex import compile_user_regex, safe_sub


def test_invalid_pattern_is_a_value_error():
    with pytest.raises(ValueError, match="无效"):
        compile_user_regex("(unclosed")


def test_overlong_pattern_is_rejected():
    with pytest.raises(ValueError, match="过长"):
        compile_user_regex("a" * 600)


def test_catastrophic_backtracking_times_out():
    compiled = compile_user_regex(r"(a|aa)+$")
    with pytest.raises(ValueError, match="超时"):
        safe_sub(compiled, "", "a" * 60 + "b")


def test_backreferences_still_work():
    assert safe_sub(compile_user_regex(r"(\d+)-(\w+)"), r"\2_\1", "12-ab") == "ab_12"


def test_rename_number_width_is_capped(tmp_path):
    source = tmp_path / "a.jpg"
    source.write_bytes(b"x")
    with pytest.raises(ValueError, match="编号位数"):
        _new_name(Path(source), RenameRule(number_start=1, number_width=10**6), 0)
    assert _new_name(Path(source), RenameRule(number_start=1, number_width=3), 0) == "001-a.jpg"


def test_unknown_group_in_replacement_is_a_clean_value_error():
    compiled = compile_user_regex(r"(a)")
    with pytest.raises(ValueError):
        safe_sub(compiled, r"\g<x>", "abc")
