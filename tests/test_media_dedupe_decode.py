"""Regression coverage for content-bound video sampling and bounded scan work."""
from __future__ import annotations

from collections import Counter
from pathlib import Path
import shutil
import subprocess
from threading import Barrier, Event, current_thread
from time import sleep

import pytest

from app.media_dedupe import fingerprint_jobs, fingerprints
from app.media_dedupe.fingerprint_jobs import FingerprintJobs
from app.media_dedupe.inventory import Source
from app.tasks.state_machine import JobPauseRequested


@pytest.fixture(scope="module")
def clip(tmp_path_factory):
    if not shutil.which("ffmpeg") or not shutil.which("ffprobe"):
        pytest.skip("Video fixtures require FFmpeg")
    path = tmp_path_factory.mktemp("scan-clip") / "original.mp4"
    subprocess.run([
        "ffmpeg", "-v", "error", "-nostdin",
        "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=20:duration=15",
        "-f", "lavfi", "-i", "sine=frequency=440:duration=15",
        "-c:v", "mpeg4", "-threads", "1", "-c:a", "aac", str(path),
    ], check=True, timeout=20)
    return path


def _count_processes(monkeypatch):
    calls = Counter()
    start = subprocess.Popen

    def record(command, *args, **kwargs):
        calls[Path(command[0]).name] += 1
        return start(command, *args, **kwargs)

    monkeypatch.setattr(subprocess, "Popen", record)
    return calls


def test_audio_and_frames_use_one_child_per_window(clip, monkeypatch):
    calls = _count_processes(monkeypatch)
    result = fingerprints.fingerprint(clip, "video", checkpoint=lambda: None)
    times = [tick for start, count in fingerprints._windows(150) for tick in range(start, start + count)]
    assert result["times"] == result["audio_times"] == times
    assert result["sample_count"] == 120
    assert calls["ffmpeg"] == 5
    assert calls["ffprobe"] == 1


def test_joint_windows_preserve_every_sample_from_independent_commands(clip, monkeypatch):
    run = fingerprints._run_outputs
    checked = []

    def compare(command, fd, checkpoint, *, limit, timeout, audio=None, audio_limit=0):
        picture, sound = run(command, fd, checkpoint, limit=limit, timeout=timeout,
                             audio=audio, audio_limit=audio_limit)
        if audio:
            sound_command = [*command[:command.index("-map")], *audio, "pipe:1"]
            assert run(command, fd, checkpoint, limit=limit, timeout=timeout)[0] == picture
            assert run(sound_command, fd, checkpoint, limit=audio_limit, timeout=12)[0] == sound
            checked.append(command[command.index("-ss") + 1])
        return picture, sound

    monkeypatch.setattr(fingerprints, "_run_outputs", compare)
    fingerprints.fingerprint(clip, "video", checkpoint=lambda: None)
    assert len(checked) == 5


def test_duplicate_movies_share_decode_but_revalidate_each_path(tmp_path, clip, monkeypatch):
    from tests.test_media_dedupe_api import _prepare, _run

    client, settings, inbox, _, options = _prepare(tmp_path)
    for name in ("1.mov", "2.mp4", "3.mp4"):
        shutil.copyfile(clip, inbox / name)
    calls = _count_processes(monkeypatch)
    options.update(mode="within", library="", kind="video")
    url = _run(client, settings, options)
    assert client.get(url).json()["skipped"] == 0
    assert client.get(url).json()["progress"]["shared_decodes"] == 2
    group, = client.get(url + "/results").json()["items"]
    assert group["level"] == "exact"
    assert [item["name"] for item in group["versions"]] == ["1.mov", "2.mp4", "3.mp4"]
    assert [item["detail"].split(" · ")[0] for item in group["versions"]] == ["MPEG4"] * 3
    assert calls["ffmpeg"] == 5
    calls.clear()
    shutil.copyfile(clip, inbox / "4.mp4")
    url = _run(client, settings, options)
    assert client.get(url).json()["progress"]["cached"] == 3
    assert client.get(url).json()["progress"]["shared_decodes"] == 1
    assert calls["ffmpeg"] == 0
    assert len(client.get(url + "/results").json()["items"][0]["versions"]) == 4


def _asset(path: Path, content=b"sample"):
    path.write_bytes(content)
    return Source(path, "incoming", path.stat()),


def test_scan_shares_only_compatible_verified_movies_across_batches(tmp_path, monkeypatch):
    first = _asset(tmp_path / "a.mp4")
    copy = _asset(tmp_path / "b.mov")
    other = _asset(tmp_path / "c.mkv")
    changed = _asset(tmp_path / "d.mp4", b"entirely different")
    calls = []
    stored = {}

    def decode(fd, suffix, checkpoint):
        calls.append(suffix)
        return {"format": suffix[1:].upper(), "sample_count": 2}

    monkeypatch.setattr(fingerprints, "_movie", decode)
    with FingerprintJobs(fingerprints.fingerprint, lambda *key: stored[key], lambda: None) as jobs:
        (_, [(fp, shared)]), = jobs.results([first], {})
        assert not shared
        stored[first[0].path_key, first[0].identity] = fp
        result = list(jobs.results([copy, other, changed], {}))
    assert [asset[0].path.name for asset, _ in result] == ["b.mov", "c.mkv", "d.mp4"]
    assert [entries[0][1] for _, entries in result] == [True, False, False]
    assert result[0][1][0][0]["format"] == "MOV"
    assert result[0][1][0][0]["sha256"] == fp["sha256"]
    assert sorted(calls) == [".mkv", ".mp4", ".mp4"]


def test_source_change_cannot_seed_a_shared_decode(tmp_path, monkeypatch):
    original = _asset(tmp_path / "a.mov")
    same = _asset(tmp_path / "b.mov")
    monkeypatch.setattr(fingerprint_jobs, "_parallel_allowed", lambda: False)
    calls = []

    def decode(fd, suffix, checkpoint):
        if not calls:
            original[0].path.write_bytes(b"changed source")
        calls.append(fd)
        return {"sample_count": len(calls)}

    monkeypatch.setattr(fingerprints, "_movie", decode)
    with FingerprintJobs(fingerprints.fingerprint, None, lambda: None) as jobs:
        (_, failed), (_, [(fp, shared)]) = list(jobs.results([original, same], {}))
    assert failed is None and not shared
    assert fp["sample_count"] == 2


def test_both_live_components_are_checked_after_slow_movie(tmp_path, monkeypatch):
    photo, = _asset(tmp_path / "a.jpg")
    video, = _asset(tmp_path / "a.mov")
    monkeypatch.setattr(fingerprint_jobs, "_parallel_allowed", lambda: False)

    def prepare(path, kind, **kwargs):
        if kind == "video":
            photo.path.write_bytes(b"changed while decoding its partner")
        return {"version": fingerprints.FINGERPRINT_VERSION, "sha256": "s" * 64}

    with FingerprintJobs(prepare, None, lambda: None) as jobs:
        (_, failed), = jobs.results([(photo, video)], {})
    assert failed is None


def test_low_cpu_budget_or_high_load_uses_single_decoder(monkeypatch):
    monkeypatch.setattr(fingerprint_jobs.os, "cpu_count", lambda: 4)
    monkeypatch.setattr(fingerprint_jobs.os, "sched_getaffinity", lambda pid: set(range(4)), raising=False)
    monkeypatch.setattr(fingerprint_jobs.os, "getloadavg", lambda: (0, 0, 0))
    monkeypatch.setattr(fingerprint_jobs.os, "sysconf", lambda key: 1024**3 if key == "SC_PHYS_PAGES" else 4096)
    limits = {"cpu.max": "100000 100000", "memory.max": "max"}
    monkeypatch.setattr(Path, "read_text", lambda path: limits[path.name])
    assert not fingerprint_jobs._parallel_allowed()
    limits["cpu.max"] = "200000 100000"
    assert fingerprint_jobs._parallel_allowed()
    limits.update({"memory.max": str(1024**3), "memory.current": str(128 * 1024**2)})
    assert not fingerprint_jobs._parallel_allowed()
    limits["memory.max"] = "max"
    monkeypatch.setattr(fingerprint_jobs.os, "getloadavg", lambda: (4, 3, 1))
    assert not fingerprint_jobs._parallel_allowed()


def test_pause_interrupts_bounded_work_without_background_context_writes(tmp_path, monkeypatch):
    assets = [_asset(tmp_path / f"{index}.png") for index in range(6)]
    owner = current_thread()
    workers = Barrier(2, timeout=3)
    active = Event()
    called = []
    monkeypatch.setattr(fingerprint_jobs, "_parallel_allowed", lambda: True)

    def prepare(path, kind, *, checkpoint):
        called.append(path)
        workers.wait()
        active.set()
        while True:
            checkpoint()
            sleep(0.005)

    def pause():
        assert current_thread() is owner
        if active.wait(timeout=2):
            raise JobPauseRequested
        pytest.fail("decoder work did not start")

    with pytest.raises(JobPauseRequested):
        with FingerprintJobs(prepare, None, pause) as jobs:
            list(jobs.results(assets, {}))
    assert len(called) == 2
