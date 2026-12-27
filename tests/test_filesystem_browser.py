from __future__ import annotations

import json
import os
from datetime import datetime, timezone
from pathlib import Path
from fastapi.testclient import TestClient

from app.auth.password import hash_password
from app.config import Settings
from app.db import create_engine_and_session, init_db
from app.main import create_app
from app.models import BatchPlan, TaskEvent, User, Workflow, WorkJob


def _create_test_app(tmp_path: Path, allow_mutation: bool = True, allowed_roots_raw: str | None = None):
    config_dir = tmp_path / "config"
    config_dir.mkdir(parents=True, exist_ok=True)
    db_path = config_dir / "app.db"
    data_dir = tmp_path / "data"
    data_dir.mkdir(parents=True, exist_ok=True)

    if allowed_roots_raw is None:
        allowed_roots_raw = str(data_dir)

    settings = Settings(
        app_name="TestApp",
        secret_key="test-secret-key-at-least-32-bytes-long",
        database_path=db_path,
        config_dir=config_dir,
        reports_dir=config_dir / "reports",
        backups_dir=config_dir / "backups",
        logs_dir=config_dir / "logs",
        fclones_home=config_dir / "fclones",
        quarantine_root=data_dir / ".quarantine",
        allowed_roots_raw=allowed_roots_raw,
        allow_mutation=allow_mutation,
    )
    engine, SessionLocal = create_engine_and_session(db_path)
    init_db(engine, db_path=db_path)

    with SessionLocal() as session:
        user = User(
            username="admin",
            password_hash=hash_password("admin_password_123"),
            role="admin",
            is_active=True,
        )
        session.add(user)
        session.commit()

    app = create_app(settings)
    return app, data_dir, settings


def _get_auth_client(app: any) -> TestClient:
    client = TestClient(app)
    client.headers.update({"Origin": "http://testserver"})
    resp = client.post(
        "/api/auth/login",
        json={"username": "admin", "password": "admin_password_123"},
    )
    assert resp.status_code == 200
    return client


def test_pasted_directory_matches_only_existing_permitted_mounts(tmp_path):
    disk = tmp_path / "data"
    archive = tmp_path / "archive"
    app, _, settings = _create_test_app(tmp_path, allow_mutation=False,
                                        allowed_roots_raw=f"{disk},{archive}")
    directory = "Else/2611"
    for root in (disk, archive):
        (root / directory).mkdir(parents=True)
    settings.directory_mount_aliases = {"SATA": str(disk), "M.2": str(archive)}
    client = _get_auth_client(app)
    route = "/api/filesystem/resolve-directory"

    def lookup(path, **params):
        response = client.get(route, params={"path": path, **params})
        assert response.status_code == 200, response.text
        assert "no-store" in response.headers["cache-control"]
        return response.json()["matches"]

    sata = {"path": str(disk / directory), "root": str(disk), "alias": "SATA"}
    m2 = {"path": str(archive / directory), "root": str(archive), "alias": "M.2"}
    assert lookup("sata/Else/2611/") == [sata]
    assert lookup("M.2/Else/2611") == [m2]
    assert lookup(directory) == [sata, m2]
    assert lookup(str(disk / directory)) == [sata]
    assert lookup(directory, scope=str(archive)) == [m2]
    assert lookup("SATA/Else/2611", scope=str(archive)) == []
    assert lookup("2611", scope=str(disk / "Else"))[0]["path"] == str(disk / directory)
    settings.directory_mount_aliases["照片盘"] = str(disk)
    assert lookup(directory) == [sata, m2]
    assert lookup("照片盘/Else/2611") == [{**sata, "alias": "照片盘"}]
    outside = tmp_path / "outside"
    (outside / directory).mkdir(parents=True)
    settings.directory_mount_aliases["未授权磁盘"] = str(outside)
    assert lookup("未授权磁盘/Else/2611") == []
    assert lookup(directory, scope=str(outside)) == []
    assert TestClient(app).get(route, params={"path": "SATA"}).status_code == 401


def test_pasted_directory_preserves_names_and_rejects_non_directory_matches(tmp_path):
    app, disk, settings = _create_test_app(tmp_path)
    (disk / " 作品 #1 ").mkdir()
    (disk / "文档.txt").write_bytes(b"test")
    settings.quarantine_root.mkdir()
    (disk / "外部链接").symlink_to(tmp_path, target_is_directory=True)
    settings.directory_mount_aliases = {"磁盘": str(disk)}
    client = _get_auth_client(app)
    route = "/api/filesystem/resolve-directory"
    for invalid in ("磁盘/外部链接/config", "磁盘/文档.txt", "磁盘/.quarantine",
                    "磁盘/../config", "磁盘/./", "磁盘//", "磁盘/不存在", "//server/share",
                    str(settings.config_dir), "磁盘/换\n行"):
        response = client.get(route, params={"path": invalid})
        assert response.status_code == 200 and response.json() == {"matches": []}, invalid
    for path in ("磁盘/ 作品 #1 ", " 作品 #1 ", str(disk / " 作品 #1 ")):
        assert client.get(route, params={"path": path}).json()["matches"][0]["path"] == str(disk / " 作品 #1 ")
    settings.directory_mount_aliases = {}
    assert client.get(route, params={"path": str(disk)}).json() == {
        "matches": [{"path": str(disk), "root": str(disk), "alias": None}]}


def test_copy_formats_follow_the_closest_configured_mount_and_roundtrip(tmp_path):
    app, disk, settings = _create_test_app(tmp_path, allow_mutation=False)
    album = disk / "Else" / "2611"
    album.mkdir(parents=True)
    picture = album / " 旅行 #1 & 2 .JPG "
    picture.write_bytes(b"sample")
    client = _get_auth_client(app)
    route = "/api/filesystem/path-formats"

    def formats(path):
        reply = client.get(route, params={"path": str(path)})
        assert reply.status_code == 200, reply.text
        assert "no-store" in reply.headers["cache-control"]
        return reply.json()

    assert formats(album) == {"container_path": str(album), "nas_path": None}
    settings.directory_mount_aliases = {"SATA": str(disk), "照片盘": str(disk), "当月": str(album)}
    assert formats(disk) == {"container_path": str(disk), "nas_path": "SATA"}
    assert formats(disk / "Else")["nas_path"] == "SATA/Else"
    assert formats(album)["nas_path"] == "当月"
    assert formats(picture) == {"container_path": str(picture), "nas_path": "当月/ 旅行 #1 & 2 .JPG "}
    # A stale mount that was replaced by a file cannot act as a directory alias.
    settings.directory_mount_aliases["旧挂载"] = str(picture)
    assert formats(picture)["nas_path"] == "当月/ 旅行 #1 & 2 .JPG "
    sibling = album.with_name("26110")
    sibling.mkdir()
    for directory in [disk, disk / "Else", album, sibling]:
        nas_path = formats(directory)["nas_path"]
        reply = client.get("/api/filesystem/resolve-directory", params={"path": nas_path})
        assert [row["path"] for row in reply.json()["matches"]] == [str(directory)]
    assert formats(sibling)["nas_path"] == "SATA/Else/26110"
    assert TestClient(app).get(route, params={"path": str(album)}).status_code == 401


def test_copy_formats_reject_unavailable_or_reserved_items(tmp_path):
    app, disk, settings = _create_test_app(tmp_path, allow_mutation=False)
    private = disk / "私有配置"
    private.mkdir()
    settings.config_dir = private
    settings.quarantine_root.mkdir()
    inside = disk / "作品"
    inside.mkdir()
    (disk / "跳转").symlink_to(inside, target_is_directory=True)
    (disk / "链接").symlink_to(inside / "原图.jpg")
    (inside / "原图.jpg").write_bytes(b"sample")
    special = disk / "pipe"
    os.mkfifo(special)
    staged = disk / ".nfc-native-recycle-private"
    staged.mkdir()
    (staged / "照片.jpg").touch()
    client = _get_auth_client(app)
    for path in [private, settings.quarantine_root, staged / "照片.jpg", tmp_path, disk / "跳转", disk / "跳转/原图.jpg",
                 disk / "链接", disk / "不存在", special, f"{disk}/../data", f"{disk}//作品", "SATA/Else/2611"]:
        response = client.get("/api/filesystem/path-formats", params={"path": str(path)})
        assert response.status_code == 404, (path, response.text)
        assert "nas_path" not in response.json()
        assert "no-store" in response.headers.get("cache-control", "")


def test_copy_formats_transient_storage_error_can_be_retried(tmp_path, monkeypatch):
    import errno
    from app import filesystem_location

    app, disk, _ = _create_test_app(tmp_path, allow_mutation=False)
    client = _get_auth_client(app)
    endpoint = "/api/filesystem/path-formats"
    params = {"path": str(disk)}

    def unavailable(_directory):
        raise OSError(errno.EIO, "temporary storage failure")

    with monkeypatch.context() as patch:
        patch.setattr(filesystem_location, "_open_directory_nofollow", unavailable)
        response = client.get(endpoint, params=params)
        assert response.status_code == 503 and "no-store" in response.headers.get("cache-control", "")
    assert client.get(endpoint, params=params).json() == {"container_path": str(disk), "nas_path": None}


def test_directory_recent_task_matches_path_segments_and_returns_exact_batch_id(tmp_path: Path):
    app, data_dir, _ = _create_test_app(tmp_path, allow_mutation=False)
    directory = (data_dir / '相册 %_').resolve()
    child = directory / '当天'
    child.mkdir(parents=True)
    alias = data_dir / 'alias'
    alias.symlink_to(directory, target_is_directory=True)
    file = directory / '说明.txt'
    file.touch()
    base_id = 9_007_199_254_740_993

    with app.state.service.SessionLocal() as session:
        for offset, path in enumerate((child, f'{directory}备份', directory.parent)):
            session.add(WorkJob(
                id=base_id + offset, kind='media-organizer-batch', status='completed',
                state_json=json.dumps({'organizer_flow': 'recursive-batch-v1', 'selection': str(path), 'preview_job_id': '1'}),
                created_at=datetime(2026, 11, 24, 3, 42 + offset, tzinfo=timezone.utc),
                progress_current=2, progress_total=2,
            ))
        session.flush()
        for outcome in ('success', 'conflict'):
            session.add(TaskEvent(job_id=base_id, event_type='media_organizer_unit_result', message=outcome,
                                  context_json=json.dumps({'status': outcome})))
        session.commit()

    client = _get_auth_client(app)
    endpoint = '/api/filesystem/directory-recent-task'
    response = client.get(endpoint, params={'path': str(directory)})
    assert response.status_code == 200
    assert response.headers['Cache-Control'] == 'private, no-store'
    assert response.json()['task'] == {
        'job_id': str(base_id), 'kind': 'media-organizer-batch', 'name': '整理媒体', 'directory': str(child),
        'status': 'partial', 'pending_count': 1, 'created_at': '2026-11-24T03:42:00+00:00',
    }
    assert client.get(endpoint, params={'path': str(alias)}).status_code == 403
    assert client.get(endpoint, params={'path': str(file)}).status_code == 404
    assert client.get(endpoint, params={'path': str(data_dir / 'missing')}).status_code == 404


def test_directory_recent_task_only_exposes_owned_workflow_and_its_execution(tmp_path: Path):
    app, data_dir, _ = _create_test_app(tmp_path, allow_mutation=False)
    directory = (data_dir / '海岸线随拍').resolve()
    directory.mkdir()
    with app.state.service.SessionLocal() as session:
        member = User(username='member', password_hash=hash_password('member_password_123'), role='member')
        workflow = Workflow(name='媒体归档')
        session.add_all((member, workflow))
        session.flush()
        bound = {'job_id': '41', 'requested_by_user_id': str(member.id), 'request_id': 'member-request-01'}
        plan = BatchPlan(name='媒体归档', kind='workflow', status='failed',
                         metadata_json=json.dumps({'workflow_quick_run': bound}))
        session.add(plan)
        session.flush()
        session.add_all((
            WorkJob(id=41, kind='workflow-quick-run', status='completed', state_json=json.dumps({
                'directory': str(directory), 'workflow_id': str(workflow.id), 'revision': 2,
                **{key: bound[key] for key in ('requested_by_user_id', 'request_id')},
            }), checkpoint_json=json.dumps({'execution_job_id': '42', 'plan_id': str(plan.id)})),
            WorkJob(id=42, kind='batch-plan-execute', status='failed',
                    state_json=json.dumps({'plan_id': plan.id, 'workflow_quick_run_job_id': '41'}),
                    checkpoint_json=json.dumps({'workflow_quick_run_result': {
                        'moved_count': 2, 'renamed_count': 0, 'other_completed_count': 0,
                        'skipped_count': 0, 'failed_count': 1, 'unprocessed_count': 2,
                    }})),
            WorkJob(id=43, kind='workflow-quick-run', status='running', state_json=json.dumps({
                'directory': str(directory), 'workflow_id': str(workflow.id), 'revision': 2,
                'requested_by_user_id': '1',
            })),
            WorkJob(id=44, kind='media-organizer-batch', status='running', state_json=json.dumps({
                'organizer_flow': 'recursive-batch-v1', 'selection': str(directory), 'preview_job_id': 1,
            })),
            WorkJob(id=45, kind='workflow-quick-run', status='completed', state_json=json.dumps({
                'directory': str(directory), 'workflow_id': str(workflow.id), 'revision': 2,
                'requested_by_user_id': str(member.id),
            }), checkpoint_json=json.dumps({'execution_job_id': '46', 'plan_id': '8'})),
        ))
        session.commit()

    endpoint = '/api/filesystem/directory-recent-task'
    params = {'path': str(directory)}
    assert TestClient(app).get(endpoint, params=params).status_code == 401
    client = TestClient(app, headers={'Origin': 'http://testserver'})
    assert client.post('/api/auth/login', json={'username': 'member', 'password': 'member_password_123'}).status_code == 200
    task = client.get(endpoint, params=params).json()['task']
    assert (task['job_id'], task['name'], task['revision'], task['status'], task['pending_count']) == (
        '41', '媒体归档', 2, 'partial', 3,
    )
    assert _get_auth_client(app).get(endpoint, params=params).json()['task']['job_id'] == '44'


def test_list_filesystem_success(tmp_path: Path):
    app, data_dir, _ = _create_test_app(tmp_path)
    # Create subdirectories and files
    (data_dir / "Download").mkdir()
    (data_dir / "Photos").mkdir()
    (data_dir / "相册归档").mkdir()
    (data_dir / "Special #1 [2026]").mkdir()
    (data_dir / "test.txt").write_text("hello")

    client = _get_auth_client(app)

    # 1. List /data directory (directories only by default)
    resp = client.get(f"/api/filesystem/list?path={data_dir}")
    assert resp.status_code == 200
    data = resp.json()
    assert data["path"] == str(data_dir.resolve())
    assert data["parent"] is None  # /data is root, parent is None

    names = [item["name"] for item in data["items"]]
    assert "Download" in names
    assert "Photos" in names
    assert "相册归档" in names
    assert "Special #1 [2026]" in names
    assert "test.txt" not in names  # directories_only=True by default

    # 2. List /data with directories_only=false
    resp_all = client.get(f"/api/filesystem/list?path={data_dir}&directories_only=false")
    assert resp_all.status_code == 200
    all_names = [item["name"] for item in resp_all.json()["items"]]
    assert "test.txt" in all_names

    # 3. List Chinese subdirectory
    resp_cn = client.get(f"/api/filesystem/list?path={data_dir / '相册归档'}")
    assert resp_cn.status_code == 200
    assert resp_cn.json()["path"] == str((data_dir / "相册归档").resolve())
    assert resp_cn.json()["parent"] == str(data_dir.resolve())


def test_directory_browser_and_recents_keep_distinct_trailing_space_names(tmp_path: Path):
    app, data_dir, _ = _create_test_app(tmp_path)
    client = _get_auth_client(app)
    plain, spaced = data_dir / "相册", data_dir / "相册 "
    plain.mkdir()
    spaced.mkdir()
    (spaced / "子目录").mkdir()

    listing = client.get("/api/filesystem/list", params={"path": str(spaced)})
    assert listing.status_code == 200
    assert listing.json()["path"] == str(spaced.resolve())
    assert [item["name"] for item in listing.json()["items"]] == ["子目录"]
    recent = client.post("/api/filesystem/recent", json={"paths": [str(plain), str(spaced)]})
    assert recent.status_code == 200
    assert {item["path"] for item in recent.json()["items"]} == {str(plain.resolve()), str(spaced.resolve())}


def test_directory_overview_counts_real_nested_media_and_excludes_unsafe_paths(tmp_path: Path, monkeypatch):
    app, data_dir, settings = _create_test_app(tmp_path, allow_mutation=False)
    directory = data_dir / "海岸公路 "
    nested = directory / "相机原图"
    nested.mkdir(parents=True)
    (nested / "DSC_0431.JPG").write_bytes(b"abc")
    (directory / ".mov").write_bytes(b"video")
    (directory / "说明.txt").write_bytes(b"note")
    (directory / "jpg").touch()
    excluded = directory / "@eaDir"
    excluded.mkdir()
    (excluded / "thumbnail.png").write_bytes(b"preview")
    (directory / "linked.jpg").symlink_to(nested / "DSC_0431.JPG")
    (directory / "linked child").symlink_to(nested, target_is_directory=True)
    (data_dir / "alias").symlink_to(directory, target_is_directory=True)
    os.mkfifo(directory / "pipe.mp4")
    settings.quarantine_root.mkdir(exist_ok=True)
    client = _get_auth_client(app)
    url = "/api/filesystem/directory-overview"

    response = client.get(url, params={"path": str(directory)})
    assert response.status_code == 200
    assert response.json() == {"overview": {"images": 1, "videos": 1, "files": 4, "total_bytes": 12}}
    assert response.headers["cache-control"] == "private, no-store"
    assert TestClient(app).get(url, params={"path": str(directory)}).status_code == 401
    for unsafe in [data_dir / "alias", settings.quarantine_root, tmp_path / "out", directory / ".."]:
        assert client.get(url, params={"path": str(unsafe)}).status_code == 403
    assert client.get(url, params={"path": str(data_dir)}).json() == {"overview": None}
    assert client.get(url, params={"path": str(data_dir / "missing")}).json() == {"overview": None}

    monkeypatch.setattr("app.filesystem_overview.MAX_ENTRIES", 1)
    assert client.get(url, params={"path": str(directory)}).json() == {"overview": None}


def test_list_filesystem_default_root_and_custom_subroot(tmp_path: Path):
    # 1. When path is omitted, backend defaults to allowed_roots[0]
    app1, data_dir, _ = _create_test_app(tmp_path)
    (data_dir / "FolderA").mkdir()
    client1 = _get_auth_client(app1)

    resp1 = client1.get("/api/filesystem/list")
    assert resp1.status_code == 200
    res1 = resp1.json()
    assert res1["path"] == str(data_dir.resolve())
    assert "FolderA" in [item["name"] for item in res1["items"]]

    # 2. When ALLOWED_ROOTS is a subroot /data/subroot, omitting path defaults to /data/subroot, NOT /data
    subroot = data_dir / "subroot"
    subroot.mkdir()
    (subroot / "NestedFolder").mkdir()
    app2, _, _ = _create_test_app(tmp_path / "subroot_test", allowed_roots_raw=str(subroot))
    client2 = _get_auth_client(app2)

    resp2 = client2.get("/api/filesystem/list")
    assert resp2.status_code == 200
    res2 = resp2.json()
    assert res2["path"] == str(subroot.resolve())
    assert "NestedFolder" in [item["name"] for item in res2["items"]]
    # Accessing outside /data is refused
    resp_outside = client2.get(f"/api/filesystem/list?path={data_dir}")
    assert resp_outside.status_code == 400
    assert resp_outside.json()['error']['code'] == 'DIRECTORY_OUT_OF_SCOPE'
    assert str(data_dir) not in resp_outside.text


def test_list_filesystem_server_side_pagination_and_over_1000_items(tmp_path: Path):
    app, data_dir, _ = _create_test_app(tmp_path)
    large_dir = data_dir / "LargeFolder"
    large_dir.mkdir()

    # Create 1050 subdirectories
    for i in range(1050):
        (large_dir / f"dir_{i:04d}").mkdir()

    client = _get_auth_client(app)

    # Page 1 (100 items)
    resp_p1 = client.get(f"/api/filesystem/list?path={large_dir}&page=1&page_size=100")
    assert resp_p1.status_code == 200
    data_p1 = resp_p1.json()
    assert data_p1["total"] == 1050
    assert data_p1["page"] == 1
    assert data_p1["page_size"] == 100
    assert data_p1["has_more"] is True
    assert len(data_p1["items"]) == 100
    assert data_p1["items"][0]["name"] == "dir_0000"
    assert data_p1["items"][99]["name"] == "dir_0099"

    # Middle Page 5 (100 items)
    resp_p5 = client.get(f"/api/filesystem/list?path={large_dir}&page=5&page_size=100")
    assert resp_p5.status_code == 200
    data_p5 = resp_p5.json()
    assert data_p5["total"] == 1050
    assert data_p5["page"] == 5
    assert data_p5["has_more"] is True
    assert len(data_p5["items"]) == 100
    assert data_p5["items"][0]["name"] == "dir_0400"

    # Last Page 11 (Remaining 50 items)
    resp_p11 = client.get(f"/api/filesystem/list?path={large_dir}&page=11&page_size=100")
    assert resp_p11.status_code == 200
    data_p11 = resp_p11.json()
    assert data_p11["total"] == 1050
    assert data_p11["page"] == 11
    assert data_p11["has_more"] is False
    assert len(data_p11["items"]) == 50
    assert data_p11["items"][-1]["name"] == "dir_1049"


def test_list_filesystem_search_filter(tmp_path: Path):
    app, data_dir, _ = _create_test_app(tmp_path)
    (data_dir / "Movie_2025").mkdir()
    (data_dir / "Movie_2026").mkdir()
    (data_dir / "Documentary").mkdir()

    client = _get_auth_client(app)
    resp = client.get(f"/api/filesystem/list?path={data_dir}&search=2026")
    assert resp.status_code == 200
    data = resp.json()
    assert data["total"] == 1
    assert len(data["items"]) == 1
    assert data["items"][0]["name"] == "Movie_2026"


def test_list_filesystem_security_traversal_and_escapes(tmp_path: Path):
    app, data_dir, _ = _create_test_app(tmp_path)
    client = _get_auth_client(app)

    # 1. Traversal outside ALLOWED_ROOTS
    resp = client.get(f"/api/filesystem/list?path={data_dir}/../..")
    assert resp.status_code in {400, 422}

    # 2. Explicit /etc or /root outside allowed roots
    resp_etc = client.get("/api/filesystem/list?path=/etc")
    assert resp_etc.status_code in {400, 422}

    # 3. Symlink escape test: Symlink inside /data pointing to /tmp (outside /data)
    outside_dir = tmp_path / "outside_secret"
    outside_dir.mkdir()
    escape_link = data_dir / "escape_link"
    try:
        escape_link.symlink_to(outside_dir)
    except OSError:
        pass

    if escape_link.is_symlink():
        resp = client.get(f"/api/filesystem/list?path={data_dir}")
        assert resp.status_code == 200
        # Symlink pointing outside allowed roots must NOT be listed or accessible
        names = [item["name"] for item in resp.json()["items"]]
        assert "escape_link" not in names


def test_list_filesystem_nonexistent_and_file_as_dir(tmp_path: Path):
    app, data_dir, _ = _create_test_app(tmp_path)
    client = _get_auth_client(app)

    # 1. Non-existent path inside allowed root -> 404
    resp_404 = client.get(f"/api/filesystem/list?path={data_dir / 'NonExistentDir'}")
    assert resp_404.status_code == 404

    # 2. File path requested as directory -> 400
    file_path = data_dir / "file.txt"
    file_path.write_text("content")
    resp_file = client.get(f"/api/filesystem/list?path={file_path}")
    assert resp_file.status_code == 400


def test_list_filesystem_unauthenticated_and_readonly_safe(tmp_path: Path):
    # 1. Unauthenticated request -> 401
    app, data_dir, _ = _create_test_app(tmp_path, allow_mutation=False)
    unauth_client = TestClient(app)
    resp_unauth = unauth_client.get(f"/api/filesystem/list?path={data_dir}")
    assert resp_unauth.status_code == 401

    # 2. Authenticated read-only mode (allow_mutation=false) allows browsing
    auth_client = _get_auth_client(app)
    resp_readonly = auth_client.get(f"/api/filesystem/list?path={data_dir}")
    assert resp_readonly.status_code == 200


def test_frontend_directory_picker_source_contract_no_hardcoded_data():
    comp_dir = (
        Path(__file__).resolve().parent.parent
        / "frontend"
        / "src"
        / "components"
        / "DirectoryPicker"
    )
    picker_tsx = (comp_dir / "DirectoryPicker.tsx").read_text(encoding="utf-8")
    modal_tsx = (comp_dir / "DirectoryPickerModal.tsx").read_text(encoding="utf-8")
    breadcrumb_tsx = (comp_dir / "PathBreadcrumb.tsx").read_text(encoding="utf-8")

    assert "initialPath={singleValue || '/data'}" not in picker_tsx
    assert "useState<string>('/data')" not in modal_tsx
    assert "allowedRoots = ['/data']" not in breadcrumb_tsx


def test_scans_page_source_contract_no_default_data():
    scans_file = (
        Path(__file__).resolve().parent.parent
        / "frontend"
        / "src"
        / "pages"
        / "Scans"
        / "index.tsx"
    )
    content = scans_file.read_text(encoding="utf-8")
    assert "initialValue={['/data']}" not in content


def test_filesystem_list_source_no_iterdir():
    service_file = (
        Path(__file__).resolve().parent.parent
        / "app"
        / "service.py"
    )
    content = service_file.read_text(encoding="utf-8")
    assert "safe_path.iterdir()" not in content
    assert "os.scandir" in content


def test_path_breadcrumb_allowed_roots_relative_navigation_contract():
    breadcrumb_file = (
        Path(__file__).resolve().parent.parent
        / "frontend"
        / "src"
        / "components"
        / "DirectoryPicker"
        / "PathBreadcrumb.tsx"
    )
    content = breadcrumb_file.read_text(encoding="utf-8")
    # The React breadcrumb now delegates navigation derivation to a testable
    # pure module. Retain the boundary contract instead of its old variable names.
    model_file = breadcrumb_file.with_name("path_model.ts")
    model = model_file.read_text(encoding="utf-8")
    assert "buildDirectoryBreadcrumb(currentPath, allowedRoots)" in content
    assert "buildDirectoryBreadcrumb(" in model
    assert "matches = roots.filter" in model
    assert "current.startsWith(root + '/')" in model
    assert ".sort((a, b) => b.length - a.length)" in model
    assert "parts.some(part => part === '.' || part === '..')" in model


def test_filesystem_natural_sort_ordering(tmp_path: Path):
    app, data_dir, _ = _create_test_app(tmp_path)
    client = _get_auth_client(app)

    # Intentionally create in non-sorted order
    (data_dir / "folder10").mkdir()
    (data_dir / "folder2").mkdir()
    (data_dir / "folder1").mkdir()
    (data_dir / "folder11").mkdir()
    (data_dir / "folder3").mkdir()

    # Create files to test directory-first and file natural sorting
    (data_dir / "file10.txt").write_text("10")
    (data_dir / "file2.txt").write_text("2")
    (data_dir / "file1.txt").write_text("1")

    # 1. Directories only (default)
    resp = client.get(f"/api/filesystem/list?path={data_dir}")
    assert resp.status_code == 200
    dir_names = [item["name"] for item in resp.json()["items"]]
    assert dir_names == ["folder1", "folder2", "folder3", "folder10", "folder11"]

    # 2. All items: directories first, then files, both in natural sort order
    resp_all = client.get(f"/api/filesystem/list?path={data_dir}&directories_only=false")
    assert resp_all.status_code == 200
    all_names = [item["name"] for item in resp_all.json()["items"]]
    assert all_names == [
        "folder1",
        "folder2",
        "folder3",
        "folder10",
        "folder11",
        "file1.txt",
        "file2.txt",
        "file10.txt",
    ]


def test_filesystem_bounded_heap_and_no_full_list_in_source():
    service_file = (
        Path(__file__).resolve().parent.parent
        / "app"
        / "service.py"
    )
    content = service_file.read_text(encoding="utf-8")
    assert "safe_path.iterdir()" not in content
    assert "candidate_entries" not in content
    assert "heapq.heappush" in content
    assert "heapq.heapreplace" in content
    assert "natural_sort_key" in content


def test_directory_picker_row_actions_are_isolated_source_contract():
    modal_file = (
        Path(__file__).resolve().parent.parent
        / "frontend"
        / "src"
        / "components"
        / "DirectoryPicker"
        / "DirectoryPickerModal.tsx"
    )
    content = modal_file.read_text(encoding="utf-8")
    # Old Ant List.Item had click handlers on the entire row, so checkbox
    # and delete actions required stopPropagation. Native rows now navigate
    # only via an explicit button; selection controls are separate siblings.
    assert 'className="nfc-v2-directory-open"' in content
    assert "onClick={() => handleNavigate(item.path)}" in content
    assert "onChange={() => handleToggleSelect(item.path)}" in content
    assert "onClick={() => handleToggleSelect(item.path)}" in content
    assert '<li onClick=' not in content
    # Deleting a favorite requires a separate Radix confirmation and does
    # not navigate into or remove the directory from NAS storage.
    assert "setConfirmFavoriteId(fav.id)" in content
    assert "<ConsoleConfirmDialog" in content
    assert "delFavMutation.mutate(confirmFavoriteId)" in content
    assert "仅删除收藏记录，不会删除 NAS 上的目录或文件" in content


def test_search_index_scopes_limits_and_live_mounts(tmp_path: Path):
    from app.models import IndexedPath, IndexRoot

    app, root, settings = _create_test_app(tmp_path, allow_mutation=False)
    album = root / '海岸'
    album.mkdir()
    private = root / 'private'
    private.mkdir()
    settings.config_dir = private
    settings.quarantine_root.mkdir()
    (album / '跳转').symlink_to(tmp_path, target_is_directory=True)
    visible = [album / 'a_%1.JPG', album / 'A_%2.jpg', album / 'aXx3.jpg']
    hidden = [private / '海岸.jpg', settings.quarantine_root / '海岸.jpg', tmp_path / '海岸.jpg',
              album / '.nfc-native-recycle-private.jpg']
    for path in [*visible, *hidden]:
        path.write_bytes(b'image')
    with app.state.service.SessionLocal() as session:
        session.add(IndexRoot(root=str(root)))
        for path in [album, *visible, *hidden, album / '消失.jpg', album / '跳转' / '海岸.jpg']:
            session.add(IndexedPath(root_key=str(root), absolute_path=str(path), relative_path=path.name,
                                    basename=path.name, stem=path.stem, size=5, is_dir=path == album,
                                    scan_generation='test'))
        session.commit()
    route = '/api/filesystem/search'
    assert TestClient(app).get(route).status_code == 401
    client = _get_auth_client(app)
    response = client.get(route, params={'q': '海岸'})
    assert response.headers['cache-control'] == 'private, no-store'
    assert {item['path'] for item in response.json()['items']} == {str(p) for p in [album, *visible]}
    result = client.get(route, params={'kind': 'file', 'q': '海岸 A_%', 'limit': 1}).json()
    assert result == {'items': [{'name': 'A_%2.jpg', 'path': str(visible[1]), 'type': 'file', 'size': 5}],
                      'truncated': True}
    assert len(client.get(route, params={'kind': 'directory'}).json()['items']) == 1
    assert client.get(route, params={'limit': 1000}).status_code == 422
    assert client.get(route, params={'q': ' '.join(map(str, range(13)))}).status_code == 400
    assert client.get(route, params={'q': '%3'}).json()['items'] == []


def test_search_index_refills_past_stale_rows_and_uses_live_metadata(tmp_path: Path):
    from app.models import IndexedPath, IndexRoot

    app, root, settings = _create_test_app(tmp_path, allow_mutation=False)
    directory = root / "资料"
    directory.mkdir()
    file = directory / "照片.jpg"
    file.write_bytes(b"new content")
    changed_to_dir = root / "旧文件"
    changed_to_dir.mkdir()
    changed_to_file = root / "旧目录"
    changed_to_file.touch()
    settings.quarantine_root.mkdir()
    hidden = settings.quarantine_root / "照片.jpg"
    hidden.touch()
    with app.state.service.SessionLocal() as session:
        session.add(IndexRoot(root=str(root)))
        # Newer dead rows fill the initial window, including a formerly valid path of each type.
        candidates = [(directory, True), (file, False), (changed_to_dir, False), (changed_to_file, True),
                      (hidden, False), *[(root / f"消失-{i}", False) for i in range(27)]]
        for path, indexed_dir in candidates:
            session.add(IndexedPath(root_key=str(root), absolute_path=str(path), relative_path=path.name,
                                    basename=path.name, stem=path.stem, size=1, is_dir=indexed_dir,
                                    scan_generation="previous"))
        session.commit()
    client = _get_auth_client(app)
    result = client.get("/api/filesystem/search", params={"limit": 1}).json()
    assert result == {
        "items": [
            {"path": str(directory), "name": directory.name, "type": "directory", "size": None},
            {"path": str(file), "name": file.name, "type": "file", "size": len(b"new content")},
        ],
        "truncated": False,
    }
    for kind in ("file", "directory"):
        assert client.get("/api/filesystem/search", params={"q": "旧", "kind": kind}).json()["items"] == []


def test_search_index_bounds_stale_candidate_checks_per_kind(tmp_path: Path, monkeypatch):
    from app.indexing import search
    from app.models import IndexedPath, IndexRoot

    app, root, _ = _create_test_app(tmp_path, allow_mutation=False)
    folder = root / "保留目录"
    folder.mkdir()
    with app.state.service.SessionLocal() as session:
        session.add(IndexRoot(root=str(root)))
        for i in range(130):
            path = root / f"消失-{i}" if i else folder
            session.add(IndexedPath(root_key=str(root), absolute_path=str(path), relative_path=path.name,
                                    basename=path.name, stem=path.stem, is_dir=path == folder,
                                    scan_generation="previous"))
        session.commit()
    checked = []
    real_stat = search.checked_entry_stat

    def record_stat(value, *args, **kwargs):
        checked.append(value)
        return real_stat(value, *args, **kwargs)

    monkeypatch.setattr(search, "checked_entry_stat", record_stat)
    client = _get_auth_client(app)
    for limit, budget in ((1, 32), (24, 96)):
        checked.clear()
        result = client.get("/api/filesystem/search", params={"limit": limit}).json()
        assert result["items"] == [{"path": str(folder), "name": folder.name, "type": "directory", "size": None}]
        assert result["incomplete"] is True
        assert result["truncated"] is True
        assert len(checked) == len(set(checked)) == budget + 1


def test_search_hit_visible_among_similar_names(tmp_path: Path):
    app, root, _ = _create_test_app(tmp_path)
    for index in range(10):
        (root / f'{index} photo.jpg ').mkdir()
    target = root / ' photo.jpg '
    target.touch()
    result = _get_auth_client(app).get('/api/filesystem/list', params={
        'path': str(root), 'directories_only': False, 'search': target.name, 'page_size': 1,
    }).json()
    assert result['items'][0]['path'] == str(target)


def test_search_file_type_and_name_priority_precede_limit(tmp_path: Path):
    from app.models import IndexedPath, IndexRoot

    app, root, settings = _create_test_app(tmp_path, allow_mutation=False)
    gallery = root / '海岸'
    gallery.mkdir()
    exact = root / '海岸.JPG'
    named = root / '海岸随拍.JPG'
    video = gallery / '延时.MOV'
    report = gallery / '清单.PDF'
    archive = gallery / '备份.zip'
    private = root / 'private'
    private.mkdir()
    settings.config_dir = private
    settings.quarantine_root.mkdir()
    hidden = [private / '海岸.mov', settings.quarantine_root / '海岸.mov', tmp_path / '海岸.mov']
    # Newer path-only matches must not exhaust either the returned limit or the NAS stat budget.
    paths = [exact, root / '海岸.JPG 副本.jpeg', named, video, report, archive, *hidden,
             *(gallery / f'{i}.JPG' for i in range(124))]
    with app.state.service.SessionLocal() as session:
        session.add(IndexRoot(root=str(root)))
        for path in [gallery, *paths]:
            if path != gallery:
                path.write_bytes(b'data')
            session.add(IndexedPath(root_key=str(root), absolute_path=str(path), relative_path=path.name,
                                    basename=path.name, stem=path.stem, suffix='' if path == report else path.suffix,
                                    is_dir=path == gallery, scan_generation='test'))
        session.commit()
    client = _get_auth_client(app)
    route = '/api/filesystem/search'
    for file_type, target in [('document', report), ('other', archive), ('video', video)]:
        response = client.get(route, params={'q': '海岸', 'file_type': file_type, 'limit': 1})
        assert response.status_code == 200
        assert response.json() == {'items': [{'name': target.name, 'path': str(target), 'type': 'file', 'size': 4}],
                                   'truncated': False}
    result = client.get(route, params={'kind': 'file', 'file_type': 'image', 'q': '海岸', 'limit': 1}).json()
    assert result['items'][0]['name'] == exact.name
    assert result['truncated']
    prefix = client.get(route, params={'kind': 'file', 'q': '海岸随', 'limit': 1}).json()
    assert prefix['items'][0]['name'] == named.name
    exact_result = client.get(route, params={'kind': 'file', 'q': '海岸.jpg', 'limit': 1}).json()
    assert exact_result['items'][0]['name'] == exact.name
    assert client.get(route, params={'file_type': 'unknown'}).status_code == 422
    assert client.get(route, params={'limit': 25}).status_code == 422
    assert client.get(route, params={'limit': 24, 'kind': 'file', 'file_type': 'image'}).status_code == 200


def test_search_ranked_candidates_have_independent_live_check_budgets(tmp_path: Path, monkeypatch):
    import app.indexing.search as search
    from app.models import IndexedPath, IndexRoot

    app, root, _ = _create_test_app(tmp_path, allow_mutation=False)
    folder = root / '相册'
    folder.mkdir()
    with app.state.service.SessionLocal() as session:
        session.add(IndexRoot(root=str(root)))
        for i in range(240):
            path = root / f'相册{i}.jpg' if i else folder
            session.add(IndexedPath(root_key=str(root), absolute_path=str(path), relative_path=path.name,
                                    basename=path.name, stem=path.stem, suffix=path.suffix, is_dir=not i,
                                    scan_generation='test'))
        session.commit()
    checks = []
    original = search.checked_entry_stat

    def check(path, **kwargs):
        checks.append(path)
        return original(path, **kwargs)

    monkeypatch.setattr(search, 'checked_entry_stat', check)
    result = _get_auth_client(app).get('/api/filesystem/search', params={'q': '相', 'limit': 24}).json()
    assert [item['path'] for item in result['items']] == [str(folder)]
    assert result['incomplete'] and result['truncated']
    assert len(checks) == len(set(checks)) == 97
