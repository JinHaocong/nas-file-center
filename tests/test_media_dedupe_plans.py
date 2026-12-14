import hashlib
import json
import os
from pathlib import Path
from types import SimpleNamespace

import pytest
from sqlalchemy import select

from app.batch.zspace_recycle import ZSpaceConnectionError, ZSpaceRecycleClient
from app.config import Settings
from app.db import create_engine_and_session
from app.execution.executor import ItemResult
from app.media_dedupe import EXECUTE_KIND, SCAN_KIND, execution
from app.media_dedupe.models import MediaDedupeGroup, MediaDedupeScan
from app.media_dedupe.plans import draft_plan, enqueue_plan, freeze_plan, plan_status
from app.models import (
    Base,
    OperationJournal,
    QuarantineEntry,
    TaskLock,
    WorkJob,
    utcnow,
)
from app.service import FileCenterService
from app.tasks.handlers import get_job_capabilities
from app.worker import process_work_job


def _file(path: Path):
    info = path.lstat()
    return {"path": str(path), "size": info.st_size, "device": info.st_dev,
            "inode": info.st_ino, "mtime_ns": info.st_mtime_ns,
            "sha256": hashlib.sha256(path.read_bytes()).hexdigest()}


def _review(tmp_path, *, live=False, extras=0):
    root = tmp_path.resolve()
    data = root / "data"
    incoming, library = data / "incoming", data / "library"
    incoming.mkdir(parents=True)
    library.mkdir()
    settings = Settings(config_dir=root / "config", data_mount=data, allowed_roots_raw=str(data),
                        allow_mutation=True, allow_delete=False, quarantine_root=data / ".trash",
                        media_organizer_zspace_cli=None, media_organizer_zspace_remote_root=None)
    engine, sessions = create_engine_and_session(settings.database_path)
    Base.metadata.create_all(engine)
    versions, paths = [], []
    for index in range(extras + 2):
        files = []
        for suffix in ([".jpg", ".mov"] if live else [".jpg"]):
            path = (library if index == 0 else incoming) / f"media-{index}{suffix}"
            path.write_bytes(f"version-{index}-{suffix}".encode())
            files.append(_file(path))
            paths.append(path)
        versions.append({"id": str(index), "path": files[0]["path"],
                         "protected": index == 0, "_files": files})
    with sessions() as session:
        scan = WorkJob(id=9007199254740993, kind=SCAN_KIND, status="completed", state_json=json.dumps({
            "mode": "compare", "incoming": str(incoming), "library": str(library),
        }))
        session.add(scan)
        session.flush()
        session.add(MediaDedupeScan(job_id=scan.id))
        session.flush()
        selected = [f for v in versions[1:] for f in v["_files"]]
        session.add(MediaDedupeGroup(
            id="group", scan_id=scan.id, kind="live" if live else "image", level="similar",
            body_json=json.dumps({"versions": versions}), review="plan",
            selected_count=len(selected), selected_bytes=sum(f["size"] for f in selected),
            decision_json=json.dumps({"type": "plan", "keep_id": "0",
                                      "selected_ids": [v["id"] for v in versions[1:]]}),
        ))
        session.add(TaskLock(id=1, locked=True, owner="worker", acquired_at=utcnow()))
        session.commit()
    return SimpleNamespace(args=(sessions, settings, scan.id), sessions=sessions, settings=settings,
                           engine=engine, paths=paths, key=(scan.id, "group"))


def _queue(review, destination="quarantine"):
    plan = draft_plan(*review.args)
    freeze_plan(*review.args, plan["id"])
    queued = enqueue_plan(*review.args, plan["id"], destination)
    assert queued["status"] == "queued"
    return queued["job_id"]


def _run(review, job_id):
    process_work_job(review.settings, job_id, session_factory=review.sessions,
                     engine=review.engine, worker_id="worker")
    return plan_status(*review.args)


def _native(monkeypatch, review, delete):
    review.settings.media_organizer_zspace_cli = Path("/unused/zspace")
    review.settings.media_organizer_zspace_remote_root = "/pool/user/data"

    def run(client, action, params, *, confirm=False):
        if action == "list":
            assert not confirm
            return {}
        assert action == "delete" and confirm
        delete([review.settings.data_mount / Path(remote).relative_to(client.remote_root)
                for remote in params["paths"]])
        return {}

    monkeypatch.setattr(ZSpaceRecycleClient, "_run", run)


def test_only_frozen_plan_and_explicit_destination_can_enqueue(tmp_path):
    review = _review(tmp_path)
    assert plan_status(*review.args)["status"] == "none"
    plan = draft_plan(*review.args)
    assert plan["status"] == "draft" and plan["count"] == 1
    assert not plan["zspace_available"]
    with pytest.raises(ValueError):
        enqueue_plan(*review.args, plan["id"], "quarantine")
    assert freeze_plan(*review.args, plan["id"])["status"] == "frozen"
    for invalid in ("", "delete", None):
        with pytest.raises(ValueError):
            enqueue_plan(*review.args, plan["id"], invalid)
    with pytest.raises(ValueError):
        enqueue_plan(*review.args, "other", "quarantine")
    review.settings.allow_mutation = False
    with pytest.raises(PermissionError):
        enqueue_plan(*review.args, plan["id"], "quarantine")
    assert all(p.is_file() for p in review.paths)
    with review.sessions() as session:
        assert not session.scalar(select(WorkJob).where(WorkJob.kind == EXECUTE_KIND))
    assert not any(get_job_capabilities(EXECUTE_KIND).values())


@pytest.mark.parametrize("live", [False, True])
def test_similar_different_hashes_move_to_restorable_quarantine(tmp_path, live):
    review = _review(tmp_path, live=live)
    size = 2 if live else 1
    kept, moved = review.paths[:size], review.paths[size:]
    expected = {str(path): path.read_bytes() for path in moved}
    job_id = _queue(review)
    with pytest.raises(ValueError):
        enqueue_plan(*review.args, plan_status(*review.args)["id"], "quarantine")
    result = _run(review, job_id)
    assert result["status"] == "completed", result
    assert result["count"] == size and result["bytes"] == sum(map(len, expected.values()))
    assert all(path.is_file() for path in kept)
    assert not any(path.exists() for path in moved)
    with review.sessions() as session:
        entries = list(session.scalars(select(QuarantineEntry)))
        assert len(entries) == size
        for entry in entries:
            assert entry.state == "active"
            assert Path(entry.quarantine_path).read_bytes() == expected[entry.original_path]
        group = session.get(MediaDedupeGroup, review.key)
        assert group.review == "done" and group.selected_count == group.selected_bytes == 0
        assert json.loads(group.decision_json) == {
            "type": "done", "keep_id": "0", "destination": "quarantine", "selected_ids": ["1"],
        }
        journals = list(session.scalars(select(OperationJournal)))
        assert len(journals) == size
        assert all(json.loads(j.after_json)["recycle_destination"] == "quarantine" for j in journals)
        job = session.get(WorkJob, job_id)
        assert job.status == "completed" and json.loads(job.state_json)["scan_id"] == "9007199254740993"
    service = FileCenterService(review.settings, worker_database=(review.engine, review.sessions))
    for entry in entries:
        assert service.restore_quarantine_entry(entry.id)["state"] == "restored"
    assert expected == {str(path): path.read_bytes() for path in moved}


@pytest.mark.parametrize("index", [0, 1, 2, 3])
def test_changed_photo_or_motion_with_same_size_and_mtime_blocks_whole_execution(tmp_path, index):
    review = _review(tmp_path, live=True)
    job_id = _queue(review)
    path = review.paths[index]
    old = path.stat()
    path.write_bytes(b"X" * old.st_size)
    os.utime(path, ns=(old.st_atime_ns, old.st_mtime_ns))
    result = _run(review, job_id)
    assert result["status"] == "failed" and result["count"] == result["bytes"] == 0
    assert "变化" in result["error"]
    assert all(p.is_file() for p in review.paths)


def test_freeze_rechecks_snapshot_and_library_protection(tmp_path):
    review = _review(tmp_path)
    draft = draft_plan(*review.args)
    review.paths[0].write_bytes(b"edited")
    with pytest.raises(ValueError, match="变化"):
        freeze_plan(*review.args, draft["id"])
    with review.sessions() as session:
        group = session.get(MediaDedupeGroup, review.key)
        group.decision_json = json.dumps({"type": "plan", "keep_id": "1", "selected_ids": ["0"]})
        body = json.loads(group.body_json)
        body["versions"][0]["protected"] = False
        group.body_json = json.dumps(body)
        session.commit()
    with pytest.raises(ValueError, match="已有媒体库"):
        draft_plan(*review.args)
    assert review.paths[0].read_bytes() == b"edited"


def test_quarantine_second_move_failure_restores_first_without_overwriting(tmp_path, monkeypatch):
    review = _review(tmp_path, live=True)
    original = {p: p.read_bytes() for p in review.paths}
    real = execution.execute_item

    def interrupt(item, **kwargs):
        if item.source == review.paths[-1]:
            return ItemResult("failed", "interrupted")
        return real(item, **kwargs)

    monkeypatch.setattr(execution, "execute_item", interrupt)
    result = _run(review, _queue(review))
    assert result["status"] == "failed" and result["count"] == 0, result
    assert original == {p: p.read_bytes() for p in review.paths}
    with review.sessions() as session:
        assert set(session.scalars(select(QuarantineEntry.state))) == {"restored", "abandoned"}
        assert not session.scalar(select(OperationJournal))


@pytest.mark.parametrize("live", [False, True])
def test_native_recycle_sends_one_request_and_separate_file_receipts(tmp_path, monkeypatch, live):
    review = _review(tmp_path, live=live)
    remote = tmp_path / "remote"
    remote.mkdir()
    selected = review.paths[2 if live else 1:]
    incoming = selected[0].parent
    unrelated = incoming / "another.mov"
    unrelated.write_bytes(b"unrelated")
    requests = []
    rename = os.rename

    def submit(paths):
        with review.sessions() as session:
            intent = json.loads(session.get(WorkJob, job_id).checkpoint_json)["intent"]
        assert intent["phase"] == "dispatched" and intent["paths"] == list(map(str, selected))
        assert intent["remote_paths"] == [f"/pool/user/data/incoming/{p.name}" for p in selected]
        assert set(incoming.iterdir()) == {*selected, unrelated}
        assert paths == selected
        requests.append(paths)
        for path in paths:
            rename(path, remote / path.name)

    _native(monkeypatch, review, submit)
    job_id = _queue(review, "zspace")
    with monkeypatch.context() as patch:
        for operation in ("rename", "link", "mkdir", "unlink", "rmdir"):
            patch.setattr(os, operation, lambda *_a, **_k: pytest.fail("unexpected local file mutation"))
        result = _run(review, job_id)
    assert result["status"] == "completed", result
    assert requests == [selected]
    assert [p.name for p in sorted(remote.iterdir())] == [p.name for p in selected]
    assert list(incoming.iterdir()) == [unrelated] and unrelated.read_bytes() == b"unrelated"
    with review.sessions() as session:
        assert session.scalar(select(QuarantineEntry)) is None
        journals = list(session.scalars(select(OperationJournal)))
        assert len(journals) == result["count"]
        for journal in journals:
            receipt = json.loads(journal.after_json)
            source = Path(json.loads(journal.before_json)["path"])
            assert receipt == {"recycle_destination": "native", "dispatched_path": str(source),
                               "remote_path": f"/pool/user/data/incoming/{source.name}", "live_photo": live}


def test_ambiguous_native_result_keeps_both_files_and_blocks_replay(tmp_path, monkeypatch):
    review = _review(tmp_path, live=True)
    requests = []

    def timeout(paths):
        requests.append(paths)
        raise ZSpaceConnectionError("unreachable", "超时")

    _native(monkeypatch, review, timeout)
    job_id = _queue(review, "zspace")
    result = _run(review, job_id)
    assert result["status"] == "uncertain" and result["count"] == 0
    assert _run(review, job_id)["status"] == "uncertain"
    with pytest.raises(ValueError):
        draft_plan(*review.args)
    assert requests == [review.paths[2:]]
    assert all(path.name in result["error"] for path in review.paths[2:])
    assert set(review.paths[-1].parent.iterdir()) == set(review.paths[2:])
    with review.sessions() as session:
        intent = json.loads(session.get(WorkJob, job_id).checkpoint_json)["intent"]
        assert intent["phase"] == "dispatched" and intent["paths"] == list(map(str, review.paths[2:]))
        assert session.scalar(select(OperationJournal)) is None


@pytest.mark.parametrize("outcome", ["acknowledged", "authorization_failed", "unreachable"])
def test_partial_live_photo_result_preserves_both_paths_and_blocks_replay(tmp_path, monkeypatch, outcome):
    review = _review(tmp_path, live=True)
    photo, motion = review.paths[2:]
    requests = []

    def partial(paths):
        requests.append(paths)
        photo.rename(tmp_path / photo.name)
        if outcome != "acknowledged":
            raise ZSpaceConnectionError(outcome, "incomplete result")

    monkeypatch.setattr("app.batch.zspace_recycle._CONFIRM_TIMEOUT", 0)
    _native(monkeypatch, review, partial)
    job_id = _queue(review, "zspace")
    result = _run(review, job_id)
    assert result["status"] == "uncertain" and result["count"] == result["bytes"] == 0
    assert not photo.exists() and motion.is_file()
    assert _run(review, job_id)["status"] == "uncertain"
    assert requests == [[photo, motion]]
    assert all(path.name in result["error"] for path in (photo, motion))
    with review.sessions() as session:
        intent = json.loads(session.get(WorkJob, job_id).checkpoint_json)["intent"]
        assert intent["paths"] == [str(photo), str(motion)]
        assert session.scalar(select(OperationJournal)) is None
        assert session.scalar(select(QuarantineEntry)) is None
    with pytest.raises(ValueError, match="核对"):
        draft_plan(*review.args)


@pytest.mark.parametrize("index", [0, 1, 2, 3])
def test_native_live_photo_rechecks_both_candidates_and_keepers_after_intent(tmp_path, monkeypatch, index):
    review = _review(tmp_path, live=True)
    original = execution.MediaRecycle._remember
    changed = review.paths[index]

    def replace_after_intent(self, intent):
        original(self, intent)
        if intent and intent["phase"] == "dispatched":
            replacement = tmp_path / "replacement"
            replacement.write_bytes(b"X" * changed.stat().st_size)
            os.replace(replacement, changed)

    monkeypatch.setattr(execution.MediaRecycle, "_remember", replace_after_intent)
    _native(monkeypatch, review, lambda _: pytest.fail("recycle used an unverified binding"))
    job_id = _queue(review, "zspace")
    assert _run(review, job_id)["status"] == "failed"
    assert all(p.is_file() for p in review.paths)
    with review.sessions() as session:
        assert not json.loads(session.get(WorkJob, job_id).checkpoint_json).get("intent")
        assert session.scalar(select(OperationJournal)) is None


def test_native_authorization_rejection_preserves_pair_and_counts_prior_success(tmp_path, monkeypatch):
    review = _review(tmp_path, live=True, extras=1)
    count = 0

    def reject_second(paths):
        nonlocal count
        count += 1
        if count == 1:
            assert paths == review.paths[2:4]
            for path in paths:
                path.rename(tmp_path / path.name)
            return
        assert paths == review.paths[-2:]
        raise ZSpaceConnectionError("authorization_failed", "授权失效")

    _native(monkeypatch, review, reject_second)
    result = _run(review, _queue(review, "zspace"))
    assert result["status"] == "failed" and result["count"] == 2, result
    assert count == 2 and all(path.exists() for path in review.paths[-2:])
    with review.sessions() as session:
        group = session.get(MediaDedupeGroup, review.key)
        assert json.loads(group.decision_json)["selected_ids"] == ["1"]
        assert json.loads(group.decision_json)["unconfirmed_ids"] == ["2"]


def test_frozen_selection_cannot_be_changed_or_select_the_last_copy(tmp_path):
    review = _review(tmp_path, extras=1)
    plan = draft_plan(*review.args)
    freeze_plan(*review.args, plan["id"])
    with review.sessions() as session:
        group = session.get(MediaDedupeGroup, review.key)
        body = json.loads(group.body_json)
        group.selected_count = 1
        group.selected_bytes = body["versions"][1]["_files"][0]["size"]
        group.decision_json = json.dumps({"type": "plan", "keep_id": "0", "selected_ids": ["1"]})
        session.commit()
        with pytest.raises(ValueError, match="选择已变化"):
            enqueue_plan(*review.args, plan["id"], "quarantine")
        group.decision_json = json.dumps({"type": "plan", "keep_id": "1", "selected_ids": ["1"]})
        session.commit()
    with pytest.raises(ValueError, match="保留"):
        draft_plan(*review.args)
    assert all(path.is_file() for path in review.paths)


def test_symlink_replacement_to_same_inode_is_not_followed(tmp_path):
    review = _review(tmp_path)
    job_id = _queue(review)
    source = review.paths[-1]
    alias = source.with_name("external.jpg")
    source.rename(alias)
    source.symlink_to(alias)
    result = _run(review, job_id)
    assert result["status"] == "failed"
    assert source.is_symlink() and alias.is_file()


def test_native_mapping_change_blocks_dispatch(tmp_path, monkeypatch):
    review = _review(tmp_path, live=True)
    _native(monkeypatch, review, lambda _: pytest.fail("unexpected native request"))
    job_id = _queue(review, "zspace")
    review.settings.media_organizer_zspace_profile = "other-profile"
    result = _run(review, job_id)
    assert result["status"] == "failed" and not result["zspace_available"]
    assert all(path.is_file() for path in review.paths)


def test_restart_with_inflight_intent_blocks_retry_and_reports_only_confirmed_files(tmp_path):
    review = _review(tmp_path, extras=1)
    job_id = _queue(review)
    with review.sessions() as session:
        job = session.get(WorkJob, job_id)
        job.status = "failed"
        job.error_code = "WORKER_INTERRUPTED"
        job.checkpoint_json = json.dumps({
            "schema_version": 1, "count": 1, "bytes": 32,
            "intent": {"phase": "quarantine", "files": [_file(review.paths[-1])]},
        })
        session.commit()
    result = plan_status(*review.args)
    assert result["status"] == "uncertain" and result["error"]
    assert result["count"] == 1 and result["bytes"] == 32
    with pytest.raises(ValueError, match="核对"):
        draft_plan(*review.args)


def test_rollback_never_overwrites_a_new_file_at_original_path(tmp_path, monkeypatch):
    review = _review(tmp_path, live=True)
    photo = review.paths[-2]
    original = photo.read_bytes()
    real = execution.execute_item

    def interrupt(item, **kwargs):
        if item.source == review.paths[-1]:
            photo.write_bytes(b"new")
            return ItemResult("failed", "interrupted")
        return real(item, **kwargs)

    monkeypatch.setattr(execution, "execute_item", interrupt)
    result = _run(review, _queue(review))
    assert result["status"] == "uncertain" and result["count"] == 0
    assert photo.read_bytes() == b"new"
    with review.sessions() as session:
        record = session.scalar(select(QuarantineEntry).where(QuarantineEntry.original_path == str(photo)))
        assert Path(record.quarantine_path).read_bytes() == original
        assert record.state == "active" and str(record.id) in result["error"]
    service = FileCenterService(review.settings, worker_database=(review.engine, review.sessions))
    restored = service.restore_quarantine_entry(record.id, conflict_policy="rename")
    assert Path(restored["restored_to_path"]).read_bytes() == original
    assert photo.read_bytes() == b"new"


@pytest.mark.parametrize("when", ["freeze", "execute"])
def test_native_unavailable_does_not_silently_fall_back(tmp_path, monkeypatch, when):
    review = _review(tmp_path, live=True)
    _native(monkeypatch, review, lambda _: pytest.fail("missing authorization"))

    def unavailable(client, action, params, *, confirm=False):
        assert action == "list" and not confirm
        raise ZSpaceConnectionError("authorization_failed", "授权失效")

    if when == "execute":
        job_id = _queue(review, "zspace")
        monkeypatch.setattr(ZSpaceRecycleClient, "_run", unavailable)
        result = _run(review, job_id)
        assert result["status"] == "failed" and "极空间" in result["error"]
    else:
        monkeypatch.setattr(ZSpaceRecycleClient, "_run", unavailable)
        plan = draft_plan(*review.args)
        frozen = freeze_plan(*review.args, plan["id"])
        assert frozen["status"] == "frozen" and not frozen["zspace_available"]
        with pytest.raises(ValueError, match="授权不可用"):
            enqueue_plan(*review.args, plan["id"], "zspace")
    assert all(path.is_file() for path in review.paths)
    with review.sessions() as session:
        assert session.scalar(select(QuarantineEntry)) is None


def test_permission_revoked_after_confirmation_blocks_worker(tmp_path):
    review = _review(tmp_path)
    job_id = _queue(review)
    review.settings.allow_mutation = False
    result = _run(review, job_id)
    assert result["status"] == "failed" and "权限" in result["error"]
    assert all(path.is_file() for path in review.paths)


def test_worker_rechecks_keeper_between_preflight_and_first_mutation(tmp_path, monkeypatch):
    review = _review(tmp_path)
    original = execution.MediaRecycle._reserve_entries

    def change_keeper(self, files):
        entries = original(self, files)
        path = review.paths[0]
        info = path.stat()
        path.write_bytes(b"X" * info.st_size)
        os.utime(path, ns=(info.st_atime_ns, info.st_mtime_ns))
        return entries

    monkeypatch.setattr(execution.MediaRecycle, "_reserve_entries", change_keeper)
    result = _run(review, _queue(review))
    assert result["status"] == "failed" and result["count"] == 0
    assert all(path.is_file() for path in review.paths)


def test_within_one_library_keeps_at_least_one_version(tmp_path):
    review = _review(tmp_path)
    with review.sessions() as session:
        scan = session.get(WorkJob, review.args[-1])
        scan.state_json = json.dumps({"mode": "within", "incoming": str(review.settings.data_mount)})
        group = session.get(MediaDedupeGroup, review.key)
        body = json.loads(group.body_json)
        body["versions"][0]["protected"] = False
        group.body_json = json.dumps(body)
        session.commit()
    result = _run(review, _queue(review))
    assert result["status"] == "completed" and result["count"] == 1
    assert review.paths[0].is_file() and not review.paths[-1].exists()


def test_native_rejection_with_a_replacement_is_ambiguous_and_does_not_overwrite(tmp_path, monkeypatch):
    review = _review(tmp_path, live=True)
    photo = review.paths[-2].read_bytes()

    def reject(_):
        review.paths[-1].write_bytes(b"replacement")
        raise ZSpaceConnectionError("authorization_failed", "授权失效")

    _native(monkeypatch, review, reject)
    result = _run(review, _queue(review, "zspace"))
    assert result["status"] == "uncertain"
    assert review.paths[-1].read_bytes() == b"replacement"
    assert review.paths[-2].read_bytes() == photo
    assert set(review.paths[-1].parent.iterdir()) == set(review.paths[2:])
