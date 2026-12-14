"""Full task cleanup must not turn into a file or quarantine purge."""
import json
from pathlib import Path

import pytest
from PIL import Image
from sqlalchemy import func, select

from app.media_dedupe import preview
from app.media_dedupe.models import (
    MediaDedupeFingerprint,
    MediaDedupeGroup,
    MediaDedupeIgnore,
    MediaDedupeScan,
)
from app.models import OperationJournal, QuarantineEntry, TaskEvent, User, WorkJob
from tests.test_media_dedupe_api import SCANS, _choose, _identical, _prepare, _run
from tests.test_media_organizer_batch import _run_next

TASKS = "/api/tasks"


def _plan(tmp_path):
    client, settings, incoming, library, config = _prepare(tmp_path)
    kept, duplicate = _identical(incoming, library)
    url = _run(client, settings, config)
    group, = client.get(url + "/results").json()["items"]
    endpoint, decision = _choose(url, group)
    assert client.put(endpoint, json=decision).is_success
    draft = client.post(url + "/plan", json={}).json()
    frozen = client.post(url + "/plan/freeze", json={"plan_id": draft["id"]}).json()
    return client, settings, url, frozen, kept, duplicate


def _enqueue(client, url, plan):
    result = client.post(url + "/plan/execute", json={
        "plan_id": plan["id"], "destination": "quarantine", "confirm": True,
    })
    assert result.is_success, result.text
    return result.json()["job_id"]


def _count(client, model):
    with client.app.state.service.SessionLocal() as session:
        return session.scalar(select(func.count()).select_from(model))


def _assert_empty(client):
    for model in (MediaDedupeScan, MediaDedupeGroup, MediaDedupeFingerprint, MediaDedupeIgnore, TaskEvent, WorkJob):
        assert _count(client, model) == 0, model
    assert client.get(SCANS).json()["items"] == []


@pytest.mark.parametrize("how", ["scan", "execution", "bulk"])
def test_clear_after_execution_erases_the_group_but_keeps_restore_usable(tmp_path, how):
    client, settings, url, frozen, original, duplicate = _plan(tmp_path)
    scan_id = url.split("/")[-1]
    payload = duplicate.read_bytes()
    job = _enqueue(client, url, frozen)
    assert _run_next(settings, job)
    assert not duplicate.exists()
    if how == "bulk":
        result = client.post(TASKS + "/clear-history", json={"statuses": ["completed"]})
        assert result.json()["deleted_count"] == 2
    else:
        result = client.delete(TASKS + "/" + (job if how == "execution" else scan_id))
    assert result.is_success, result.text
    assert result.json()["media_cleanup"] == {
        "scan_count": 1, "job_count": 2, "fingerprint_count": 2, "skipped_count": 0,
    }
    _assert_empty(client)
    assert client.get(url + "/results").status_code == 404
    for task_id in (scan_id, job):
        assert client.get(TASKS + "/" + task_id).status_code == 404
        assert client.get(TASKS + "/" + task_id + "/logs").status_code == 404
    service = client.app.state.service
    with service.SessionLocal() as session:
        entry = session.scalar(select(QuarantineEntry))
        assert entry.task_id is None and entry.state == "active"
        assert session.scalar(select(OperationJournal)).task_id is None
        assert Path(entry.quarantine_path).read_bytes() == payload
    service.restore_quarantine_entry(entry.id)
    assert original.read_bytes() == duplicate.read_bytes() == payload


def test_shared_inputs_ignore_records_and_changed_or_unique_files(tmp_path):
    client, settings, incoming, library, config = _prepare(tmp_path)
    original, duplicate = _identical(incoming, library)
    unique = incoming / "unique.png"
    Image.new("RGB", (22, 18), "white").save(unique)
    first = _run(client, settings, config)
    group, = client.get(first + "/results").json()["items"]
    url, decision = _choose(first, group, "ignore")
    assert client.put(url, json=decision).is_success
    assert client.get(group["versions"][0]["thumbnail_url"]).is_success
    unique.rename(incoming / "renamed.png")
    second = _run(client, settings, config)
    assert client.get(second).json()["progress"]["cached"] == 2
    assert _count(client, MediaDedupeFingerprint) == 4
    result = client.delete(TASKS + "/" + first.split("/")[-1]).json()
    assert result["media_cleanup"]["fingerprint_count"] == 1
    assert _count(client, MediaDedupeFingerprint) == 3
    assert _count(client, MediaDedupeIgnore) == 1
    assert client.get(group["versions"][0]["thumbnail_url"]).status_code == 404
    assert client.get(second + "/results?tab=later").json()["total"] == 1
    assert preview._verify_source.cache_info().currsize == 0
    result = client.post(TASKS + "/clear-history", json={}).json()
    assert result["media_cleanup"]["fingerprint_count"] == 3
    _assert_empty(client)
    assert original.exists() and duplicate.exists()
    third = _run(client, settings, config)
    assert client.get(third).json()["progress"]["cached"] == 0
    assert client.get(third + "/results").json()["counts"]["check"] == 1


def test_queued_and_uncertain_execution_protect_scan_and_cache(tmp_path):
    client, _, url, frozen, original, duplicate = _plan(tmp_path)
    job = _enqueue(client, url, frozen)
    scan_id = url.split("/")[-1]
    assert client.delete(TASKS + "/" + scan_id).status_code == 409
    assert client.post(TASKS + "/clear-history", json={}).json()["media_cleanup"]["skipped_count"] == 1
    with client.app.state.service.SessionLocal() as session:
        row = session.get(WorkJob, job)
        row.status = "failed"
        row.checkpoint_json = json.dumps({"intent": {"phase": "dispatched", "files": []}})
        session.commit()
    assert client.get(url + "/plan").json()["status"] == "uncertain"
    for task_id in (scan_id, job):
        assert client.delete(TASKS + "/" + task_id).status_code == 409
    assert client.post(TASKS + "/clear-history", json={}).json()["deleted_count"] == 0
    assert _count(client, WorkJob) == 2
    assert _count(client, MediaDedupeFingerprint) == 2
    assert original.exists() and duplicate.exists()


def test_bulk_status_filter_never_splits_execution_from_its_scan(tmp_path):
    client, settings, url, frozen, _, duplicate = _plan(tmp_path)
    job = _enqueue(client, url, frozen)
    duplicate.write_bytes(b"changed")
    assert not _run_next(settings, job)
    for status in ("failed", "completed"):
        result = client.post(TASKS + "/clear-history", json={"statuses": [status]}).json()
        assert result["deleted_count"] == 0 and result["media_cleanup"]["skipped_count"] == 1
    assert client.post(TASKS + "/clear-history", json={}).json()["deleted_count"] == 2
    _assert_empty(client)


def test_permission_and_legacy_hidden_tasks(tmp_path):
    client, _, url, _, kept, other = _plan(tmp_path)
    task = url.split("/")[-1]
    with client.app.state.service.SessionLocal() as session:
        admin = session.scalar(select(User))
        admin.role = "viewer"
        session.commit()
    assert client.delete(TASKS + "/" + task).status_code == 403
    assert client.post(TASKS + "/clear-history", json={}).json()["deleted_count"] == 0
    assert _count(client, MediaDedupeScan) == 1
    with client.app.state.service.SessionLocal() as session:
        session.scalar(select(User)).role = "admin"
        old = session.get(WorkJob, task)
        old.checkpoint_json = '{"_task_queue_dismissed":true}'
        session.add(MediaDedupeFingerprint(path_key="orphan", identity="old", body_json="{}"))
        session.commit()
    assert client.post(TASKS + "/clear-history", json={}).json()["deleted_count"] == 1
    _assert_empty(client)
    assert kept.exists() and other.exists()


def test_upgrade_keeps_old_review_until_removed_and_can_prune_new_unshared_keys(tmp_path):
    from app.db import init_db
    from app.media_dedupe.models import MediaDedupeFingerprintUse

    client, settings, incoming, library, options = _prepare(tmp_path)
    _identical(incoming, library)
    old_url = _run(client, settings, options)
    old_id = old_url.split("/")[-1]
    service = client.app.state.service
    with service.SessionLocal.begin() as session:
        old = session.get(WorkJob, old_id)
        state = json.loads(old.state_json)
        state.pop("fingerprint_links")
        old.state_json = json.dumps(state)
        for row in session.scalars(select(MediaDedupeFingerprint)):
            body = json.loads(row.body_json)
            body.pop("tracked")
            row.body_json = json.dumps(body)
    # Emulate the pre-upgrade schema in this test's isolated database.
    MediaDedupeFingerprintUse.__table__.drop(service.engine)
    init_db(service.engine)
    assert client.get(old_url + "/results").json()["total"] == 1
    Image.new("RGB", (42, 19), "red").save(incoming / "new.png")
    new_url = _run(client, settings, options)
    assert client.get(new_url).json()["progress"]["cached"] == 2
    outcome = client.delete(TASKS + "/" + new_url.split("/")[-1]).json()["media_cleanup"]
    assert outcome["fingerprint_count"] == 1
    assert _count(client, MediaDedupeFingerprint) == 2
    assert _count(client, MediaDedupeFingerprintUse) == 0
    assert client.delete(TASKS + "/" + old_id).json()["media_cleanup"]["fingerprint_count"] == 2
    _assert_empty(client)
