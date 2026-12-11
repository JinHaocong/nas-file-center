from pathlib import Path

import pytest


def test_settings_parse_allowed_roots_from_csv(monkeypatch, tmp_path):
    a = tmp_path / "a"
    b = tmp_path / "b"
    a.mkdir(); b.mkdir()
    monkeypatch.setenv("ALLOWED_ROOTS", f"{a},{b}")
    from app.config import Settings

    settings = Settings(_env_file=None)
    assert settings.allowed_roots == [a.resolve(), b.resolve()]


def test_mount_alias_environment_is_an_explicit_mapping(monkeypatch):
    from app.config import Settings

    monkeypatch.setenv("DIRECTORY_MOUNT_ALIASES", '{"SATA":"/data","M.2":"/archive"}')
    assert Settings(_env_file=None).directory_mount_aliases == {"SATA": "/data", "M.2": "/archive"}
    monkeypatch.setenv("DIRECTORY_MOUNT_ALIASES", '{"SATA":"/data","sata":"/other"}')
    with pytest.raises(ValueError, match="unique mount names"):
        Settings(_env_file=None)


def test_require_allowed_path_accepts_child(tmp_path):
    root = tmp_path / "data"
    child = root / "folder" / "file.txt"
    child.parent.mkdir(parents=True)
    child.write_text("x")
    from app.path_safety import require_allowed_path

    assert require_allowed_path(child, [root]) == child.resolve()


def test_require_allowed_path_rejects_escape(tmp_path):
    root = tmp_path / "data"
    outside = tmp_path / "outside.txt"
    root.mkdir(); outside.write_text("x")
    from app.path_safety import require_allowed_path, UnsafePathError

    with pytest.raises(UnsafePathError):
        require_allowed_path(outside, [root])


def test_require_allowed_path_rejects_symlink_escape(tmp_path):
    root = tmp_path / "data"
    root.mkdir()
    outside = tmp_path / "outside"
    outside.mkdir()
    link = root / "link"
    link.symlink_to(outside, target_is_directory=True)
    from app.path_safety import require_allowed_path, UnsafePathError

    with pytest.raises(UnsafePathError):
        require_allowed_path(link / "x.txt", [root])


def test_native_recycle_stage_blocks_direct_paths_and_both_directions_of_symlinks(tmp_path):
    from app.path_safety import (
        UnsafePathError,
        is_path_allowed,
        require_allowed_path,
        require_unreserved_path,
        validate_mutation_destination,
    )

    stage = tmp_path / ".nfc-native-recycle-0123456789abcdef0123456789abcdef-photo"
    stage.mkdir()
    alias = tmp_path / "alias"
    alias.symlink_to(stage, target_is_directory=True)
    reverse = tmp_path / ".NFC-NATIVE-RECYCLE-alias"
    reverse.symlink_to(tmp_path, target_is_directory=True)

    for path in (stage, stage / "child", alias / "child", reverse / "child"):
        assert not is_path_allowed(path, [tmp_path])
        with pytest.raises(UnsafePathError):
            require_allowed_path(path, [tmp_path])
        with pytest.raises(UnsafePathError):
            require_unreserved_path(path, None)
        with pytest.raises(UnsafePathError):
            validate_mutation_destination(path, [tmp_path])
    assert is_path_allowed(tmp_path / "unrelated", [tmp_path])
