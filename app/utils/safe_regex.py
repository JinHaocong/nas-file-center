"""Compile and apply user-supplied regular expressions with limits.

Patterns typed into the UI (index matching, path matching, batch rename)
run on the request thread over thousands of names. Python's ``re`` has no
timeout, so a pattern with catastrophic backtracking could pin a worker
thread; an invalid pattern raised ``re.error``, which is not a ValueError
and surfaced as a 500. This module uses the ``regex`` package's per-call
timeout, the same protection ``organizers.templates`` already uses.
"""
from __future__ import annotations

import regex

MAX_PATTERN_LENGTH = 512
MATCH_TIMEOUT_SECONDS = 0.05


def compile_user_regex(pattern: str, *, flags: int = 0) -> "regex.Pattern[str]":
    if not isinstance(pattern, str):
        raise ValueError("正则表达式必须是字符串")
    if len(pattern) > MAX_PATTERN_LENGTH:
        raise ValueError(f"正则表达式过长（最多 {MAX_PATTERN_LENGTH} 个字符）")
    try:
        return regex.compile(pattern, flags | regex.VERSION0)
    except regex.error as exc:
        raise ValueError(f"正则表达式无效: {exc}") from exc


def safe_sub(compiled: "regex.Pattern[str]", replacement: str, text: str) -> str:
    try:
        return compiled.sub(replacement, text, timeout=MATCH_TIMEOUT_SECONDS)
    except TimeoutError as exc:
        raise ValueError(
            f"正则表达式执行超时，请简化表达式: {compiled.pattern}"
        ) from exc
    except (regex.error, IndexError) as exc:
        # An unknown group in the replacement (for example \\g<x>) raises
        # IndexError rather than regex.error.
        raise ValueError(f"正则替换无效: {exc}") from exc
