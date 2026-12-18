"""The manifest walk reads subdirectories ahead without changing its order."""

import threading
import time

import pytest

from app.cloud_files import pikpak_scheduler
from app.cloud_files.pikpak_cli import PikPakError
from app.cloud_files.pikpak_scheduler import _manifest


def folder(name, key):
    return {"name": name, "id": key, "kind": "directory", "size": None}


def file(name, key, size=1):
    return {"name": name, "id": key, "kind": "file", "size": size}


class FakeCLI:
    def __init__(self, tree, delay=0.02, fail=None, block=None):
        self.tree, self.delay, self.fail, self.block = tree, delay, fail, block
        self.lock = threading.Lock()
        self.active = self.peak = 0
        self.calls = []
        self.stopped = []

    def children(self, key, *, cancelled):
        with self.lock:
            self.active += 1
            self.peak = max(self.peak, self.active)
            self.calls.append(key)
        try:
            if key == self.fail:
                raise PikPakError("PIKPAK_TIMEOUT", "PikPak 响应超时，请检查网络连接后重试。")
            if key == self.block:
                deadline = time.monotonic() + 5
                while not cancelled():
                    assert time.monotonic() < deadline
                    time.sleep(0.01)
                self.stopped.append(key)
                raise PikPakError("PIKPAK_CANCELLED", "已取消复制。")
            time.sleep(self.delay)
            return self.tree[key]
        finally:
            with self.lock:
                self.active -= 1


def wide_tree(width=8, depth=2):
    tree = {}

    def build(key, level):
        rows = [file(f"{key}-{i}.jpg", f"{key}f{i}") for i in range(3)]
        if level < depth:
            for i in range(width):
                child = f"{key}d{i}"
                rows.append(folder(f"d{i}", child))
                build(child, level + 1)
        tree[key] = rows

    build("root", 0)
    return tree


def run(cli, rows, cancelled=lambda: False):
    return _manifest(cli, rows, lambda: None, cancelled)


def test_reading_ahead_keeps_the_same_manifest_and_is_bounded(monkeypatch):
    tree = wide_tree()
    selected = [folder("top", "root")]
    monkeypatch.setattr(pikpak_scheduler, "_LISTING_AHEAD", 1)
    serial = run(FakeCLI(tree, delay=0), selected)
    monkeypatch.setattr(pikpak_scheduler, "_LISTING_AHEAD", 3)
    cli = FakeCLI(tree)
    assert run(cli, selected) == serial
    assert len(serial["files"]) == 3 * (1 + 8 + 64)
    assert len(serial["dirs"]) == 1 + 8 + 64
    assert len(cli.calls) == len(set(cli.calls)) == 1 + 8 + 64
    assert 1 < cli.peak <= 3


def test_small_tree_order_matches_the_walk():
    tree = {
        "a": [file("x.jpg", "x"), folder("b", "b"), folder("c", "c")],
        "b": [file("y.jpg", "y")],
        "c": [],
    }
    result = run(FakeCLI(tree), [folder("top", "a")])
    assert result == {
        "dirs": ["top", "top/b", "top/c"],
        "files": [
            {"id": "x", "name": "top/x.jpg", "size": 1},
            {"id": "y", "name": "top/b/y.jpg", "size": 1},
        ],
    }


def test_a_failed_listing_stops_the_listings_in_flight():
    tree = {"a": [folder("slow", "slow"), folder("bad", "bad")], "slow": []}
    # The walk pops "bad" first while "slow" is still being read ahead.
    cli = FakeCLI(tree, fail="bad", block="slow")
    began = time.monotonic()
    with pytest.raises(PikPakError) as exc:
        run(cli, [folder("top", "a")])
    assert exc.value.code == "PIKPAK_TIMEOUT"
    assert cli.stopped == ["slow"]
    assert time.monotonic() - began < 3


def test_cancelling_the_task_stops_the_listings_in_flight():
    tree = {"a": [folder("slow", "slow")]}
    cli = FakeCLI(tree, block="slow")
    cancel = threading.Event()

    def check():
        if cancel.is_set():
            raise InterruptedError

    threading.Timer(0.2, cancel.set).start()
    with pytest.raises((InterruptedError, PikPakError)):
        _manifest(cli, [folder("top", "a")], check, cancel.is_set)
    assert cli.stopped == ["slow"]
