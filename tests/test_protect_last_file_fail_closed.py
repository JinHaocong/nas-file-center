from __future__ import annotations

from collections import Counter
from types import SimpleNamespace

from app.planning.engine import _deletes_are_safe


def _delete(top):
    return SimpleNamespace(top_level_dir=top)


def test_missing_directory_count_blocks_the_delete():
    assert _deletes_are_safe(
        [_delete("/data/a")],
        directory_file_counts={"/data/b": 10},
        scheduled_directory_deletes=Counter(),
        protect_last_file=True,
    ) is False


def test_known_count_with_a_survivor_allows_the_delete():
    assert _deletes_are_safe(
        [_delete("/data/a")],
        directory_file_counts={"/data/a": 2},
        scheduled_directory_deletes=Counter(),
        protect_last_file=True,
    ) is True
