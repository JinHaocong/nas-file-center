"""Album organizer contract through settings, the real Worker and the filesystem."""
from tests.test_media_organizer_batch import _run_next
from tests.test_media_package_execute_jobs import _fixture


ALBUMS = "/api/media-organizer/albums"


def _new_album(settings):
    root = settings.data_mount / "My Phone"
    inbox = root / "最近项目"
    for month in ("2025-06", "2025-07"):
        (inbox / month).mkdir(parents=True)
        (inbox / month / "说明.txt").write_text(month)
    (root / "保留.txt").write_text("outside the inbox")
    return root, inbox


def _scan(client, settings, root):
    queued = client.post(f"{ALBUMS}/previews", json={"root": str(root)})
    assert queued.status_code == 200, queued.text
    job = queued.json()["job_id"]
    assert isinstance(job, str)
    assert _run_next(settings, job)
    response = client.get(f"{ALBUMS}/previews/{job}")
    assert response.status_code == 200, response.text
    assert response.json()["status"] == "completed", response.json()
    return job, response.json()


def test_album_organizer_preview_and_selected_month_execution(tmp_path):
    client, settings, _ = _fixture(tmp_path)
    root, inbox = _new_album(settings)
    job, data = _scan(client, settings, root)
    assert data["summary"] == {"scanned_files": 2, "ready_files": 2, "live_pairs": 0, "review_files": 0}
    assert data["root"] == str(root) and data["inbox"] == str(inbox)
    assert "destination_directories" not in data["months"][0]
    assert (inbox / "2025-07/说明.txt").is_file()
    assert not (root / "2025-07").exists()
    assert [row["month"] for row in data["months"]] == ["2025-07", "2025-06"]
    mapping = client.get(f"{ALBUMS}/previews/{job}/mapping", params={"month": "2025-07"}).json()
    assert mapping["total"] == 1
    file = mapping["items"][0]
    assert file["source"] == str(inbox / "2025-07/说明.txt")
    assert file["target"] == str(root / "2025-07/Other [1 7B]/说明.txt")
    endpoint = f"{ALBUMS}/previews/{job}/execute"
    assert client.post(endpoint, json={"months": ["2025-08"]}).status_code == 409
    approved = client.post(endpoint, json={"months": ["2025-07"]})
    assert approved.status_code == 200, approved.text
    batch_id = approved.json()["job_id"]
    assert client.post(endpoint, json={"months": ["2025-07"]}).json()["job_id"] == batch_id
    assert client.post(endpoint, json={"months": ["2025-06"]}).status_code == 409
    assert _run_next(settings, batch_id)
    finished = client.get(f"{ALBUMS}/batches/{batch_id}").json()
    assert finished["status"] == "completed" and finished["months"] == ["2025-07"]
    assert not (inbox / "2025-07/说明.txt").exists()
    assert (inbox / "2025-06/说明.txt").is_file() and inbox.is_dir()
    assert (root / "保留.txt").read_text() == "outside the inbox"
    assert (root / "2025-07/Other [1 7B]/说明.txt").read_text() == "2025-07"
    assert client.get(f"/api/tasks/{batch_id}").json()["id"] == batch_id
    assert client.delete(f"/api/tasks/{job}").status_code == 200
    assert client.get(f"{ALBUMS}/previews/{job}").status_code == 200


def test_album_organizer_enforces_readonly_and_protects_its_registered_scope(tmp_path):
    client, settings, _ = _fixture(tmp_path, deletion=False)
    root, inbox = _new_album(settings)
    missing = settings.data_mount / "missing"
    assert client.post(f"{ALBUMS}/previews", json={"root": str(missing)}).status_code == 409
    alias = settings.data_mount / "alias"
    alias.symlink_to(root, target_is_directory=True)
    assert client.post(f"{ALBUMS}/previews", json={"root": str(alias)}).status_code == 409
    job, preview = _scan(client, settings, root)
    assert preview["execution_enabled"] is False
    assert client.post(f"{ALBUMS}/previews/{job}/execute", json={"months": ["2025-07"]}).status_code == 403
    for path in (root, inbox, settings.data_mount):
        ordinary = client.post("/api/media-organizer/previews", json={"selection": str(path)})
        assert ordinary.status_code == 409 and "相册整理" in ordinary.json()["detail"]
    assert client.get(f"{ALBUMS}/previews/{job}/mapping", params={"month": "../test"}).status_code == 422


def test_album_preview_rejects_a_changed_report_before_execution(tmp_path):
    client, settings, _ = _fixture(tmp_path)
    root, _ = _new_album(settings)
    job, _ = _scan(client, settings, root)
    evidence = settings.reports_dir / "album-organizer-previews" / job / "plan.json"
    evidence.write_text(evidence.read_text().replace("说明.txt", "修改.txt"))
    response = client.post(f"{ALBUMS}/previews/{job}/execute", json={"months": ["2025-07"]})
    assert response.status_code == 409


def test_album_preview_rejects_a_protected_destination_month(tmp_path):
    client, settings, _ = _fixture(tmp_path)
    root, _ = _new_album(settings)
    settings.quarantine_root = root / "2025-07/隔离区"
    result = client.post(f"{ALBUMS}/previews", json={"root": str(root)})
    assert result.status_code == 409
    assert "保留目录" in result.json()["detail"]


def test_album_worker_rechecks_source_after_confirmation(tmp_path):
    client, settings, _ = _fixture(tmp_path)
    root, inbox = _new_album(settings)
    job, _ = _scan(client, settings, root)
    approved = client.post(f"{ALBUMS}/previews/{job}/execute", json={"months": ["2025-07"]})
    assert approved.status_code == 200
    batch = approved.json()["job_id"]
    changed = inbox / "2025-07/说明.txt"
    changed.write_text("backup changed since preview")
    assert _run_next(settings, batch) is False
    receipt = client.get(f"{ALBUMS}/batches/{batch}").json()
    assert receipt["status"] == "failed"
    assert changed.read_text() == "backup changed since preview" and inbox.is_dir()
    assert not (root / "2025-07").exists()
