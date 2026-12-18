from __future__ import annotations

from functools import lru_cache
import ipaddress
from pathlib import Path

from pydantic import Field, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=".env",
        extra="ignore",
        populate_by_name=True,
    )

    config_dir: Path = Field(default=Path("/config"), validation_alias="CONFIG_DIR")
    data_mount: Path = Field(default=Path("/data"), validation_alias="DATA_MOUNT")
    # Private scope injected by deployment. Never commit the actual root path.
    media_package_root: Path | None = Field(default=None, validation_alias="MEDIA_PACKAGE_ROOT")
    # Off until a disposable same-mount probe has passed on the actual NAS.
    media_package_fuse_compat_enabled: bool = Field(
        default=False, validation_alias="MEDIA_PACKAGE_FUSE_COMPAT_ENABLED",
    )
    # Optional official ZSpace client and its personal-space mapping.
    media_organizer_zspace_cli: Path | None = Field(
        default=None, validation_alias="MEDIA_ORGANIZER_ZSPACE_CLI",
    )
    media_organizer_zspace_remote_root: str | None = Field(
        default=None, validation_alias="MEDIA_ORGANIZER_ZSPACE_REMOTE_ROOT",
    )
    media_organizer_zspace_profile: str = Field(
        default="default", validation_alias="MEDIA_ORGANIZER_ZSPACE_PROFILE",
    )
    media_organizer_zspace_cli_home: Path | None = Field(
        default=None, validation_alias="MEDIA_ORGANIZER_ZSPACE_CLI_HOME",
    )
    allowed_roots_raw: str = Field(default="/data", validation_alias="ALLOWED_ROOTS")
    directory_mount_aliases: dict[str, str] = Field(default_factory=dict, validation_alias="DIRECTORY_MOUNT_ALIASES")
    allow_delete: bool = Field(default=False, validation_alias="ALLOW_DELETE")
    allow_mutation: bool = Field(default=False, validation_alias="ALLOW_MUTATION")
    quarantine_root: Path = Field(default=Path("/data/.nas-file-center-trash"), validation_alias="QUARANTINE_ROOT")
    protect_last_file: bool = Field(default=True, validation_alias="PROTECT_LAST_FILE")
    fclones_binary: str = Field(default="fclones", validation_alias="FCLONES_BINARY")
    download_verify_webdav_base_url: str = Field(default="", validation_alias="DOWNLOAD_VERIFY_WEBDAV_BASE_URL")
    download_verify_webdav_user: str = Field(default="", validation_alias="DOWNLOAD_VERIFY_WEBDAV_USER")
    download_verify_webdav_password_file: Path | None = Field(default=None, validation_alias="DOWNLOAD_VERIFY_WEBDAV_PASSWORD_FILE")
    download_verify_allow_http: bool = Field(default=False, validation_alias="DOWNLOAD_VERIFY_ALLOW_HTTP")
    cloud_copy_source_id: str = Field(default="", validation_alias="CLOUD_COPY_SOURCE_ID")
    cloud_copy_local_root: Path | None = Field(default=None, validation_alias="CLOUD_COPY_LOCAL_ROOT")
    cloud_copy_rclone_local_root: str = Field(default="/nfc-import", validation_alias="CLOUD_COPY_RCLONE_LOCAL_ROOT")
    cloud_copy_rclone_remote: str = Field(default="", validation_alias="CLOUD_COPY_RCLONE_REMOTE")
    cloud_copy_rclone_url: str = Field(default="", validation_alias="CLOUD_COPY_RCLONE_URL")
    cloud_copy_rclone_username: str = Field(default="", validation_alias="CLOUD_COPY_RCLONE_USERNAME")
    cloud_copy_rclone_password_file: Path | None = Field(default=None, validation_alias="CLOUD_COPY_RCLONE_PASSWORD_FILE")
    cloud_files_openlist_source_id: str = Field(default="", validation_alias="CLOUD_FILES_OPENLIST_SOURCE_ID")
    cloud_files_openlist_nas_path: str = Field(default="", validation_alias="CLOUD_FILES_OPENLIST_NAS_PATH")
    cloud_files_openlist_web_url: str = Field(default="", validation_alias="CLOUD_FILES_OPENLIST_WEB_URL")
    cloud_files_rclone_web_url: str = Field(default="", validation_alias="CLOUD_FILES_RCLONE_WEB_URL")
    cloud_files_rclone_remotes: str = Field(default="", validation_alias="CLOUD_FILES_RCLONE_REMOTES")
    pikpak_cli_binary: str = Field(default="", validation_alias="PIKPAK_CLI_BINARY")
    pikpak_proxy: str = Field(default="", validation_alias="PIKPAK_PROXY")
    pikpak_parallel: int = Field(default=2, ge=1, le=8, validation_alias="PIKPAK_PARALLEL")
    ffprobe_binary: str = Field(default="ffprobe", validation_alias="FFPROBE_BINARY")
    fclones_threads: str | None = Field(default=None, validation_alias="FCLONES_THREADS")
    verification_hash: str = Field(default="sha256", validation_alias="VERIFICATION_HASH")
    history_archive_auto_enabled: bool = Field(default=False, validation_alias="HISTORY_ARCHIVE_AUTO_ENABLED")
    task_event_retention_days: int = Field(default=30, ge=1, le=3650, validation_alias="TASK_EVENT_RETENTION_DAYS")
    operation_journal_retention_days: int = Field(default=90, ge=1, le=3650, validation_alias="OPERATION_JOURNAL_RETENTION_DAYS")
    mtime_refresh_delay_seconds: float = Field(default=2.0, validation_alias="MTIME_REFRESH_DELAY_SECONDS")
    initial_admin_username: str | None = Field(default=None, validation_alias="INITIAL_ADMIN_USERNAME")
    initial_admin_password: str | None = Field(default=None, validation_alias="INITIAL_ADMIN_PASSWORD")
    session_cookie_name: str = Field(default="nfc_session", validation_alias="SESSION_COOKIE_NAME")
    session_max_age_seconds: int = Field(default=86400 * 7, validation_alias="SESSION_MAX_AGE_SECONDS")
    session_cookie_secure: bool = Field(default=False, validation_alias="SESSION_COOKIE_SECURE")
    # How late (seconds) the most recent missed schedule slot may still be
    # dispatched, e.g. after the Worker was busy with a long scan. 0 disables.
    scheduler_missed_grace_seconds: int = Field(
        default=3600, ge=0, le=86400, validation_alias="SCHEDULER_MISSED_GRACE_SECONDS",
    )
    # Incident #357 one-off: DB-only retirement of quarantine rows #1106 and #884.
    # Off by default so other installations can never reach it.
    enable_incident_357_record_forget: bool = Field(
        default=False,
        validation_alias="ENABLE_INCIDENT_357_RECORD_FORGET",
    )
    trusted_proxies_raw: str = Field(
        default="127.0.0.1,::1,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16",
        validation_alias="TRUSTED_PROXIES",
    )

    @field_validator("directory_mount_aliases")
    @classmethod
    def validate_directory_mount_aliases(cls, mappings: dict[str, str]) -> dict[str, str]:
        """A mount alias is one unambiguous display name and a literal absolute container path."""
        names: set[str] = set()
        for name, root in mappings.items():
            if (not name.strip() or name != name.strip() or "/" in name or name in (".", "..")
                    or name.casefold() in names or any(ord(char) < 32 for char in name + root)
                    or not root.startswith("/") or "//" in root or any(part in (".", "..") for part in root.split("/"))):
                raise ValueError("DIRECTORY_MOUNT_ALIASES must map unique mount names to absolute container directories")
            names.add(name.casefold())
        return mappings

    @property
    def allowed_roots(self) -> list[Path]:
        roots = []
        for value in self.allowed_roots_raw.split(","):
            value = value.strip()
            if value:
                roots.append(Path(value).expanduser().resolve(strict=False))
        return roots

    @property
    def trusted_proxy_networks(self) -> list[ipaddress.IPv4Network | ipaddress.IPv6Network]:
        networks = []
        for raw in self.trusted_proxies_raw.split(","):
            raw = raw.strip()
            if not raw:
                continue
            try:
                if "/" in raw:
                    networks.append(ipaddress.ip_network(raw, strict=False))
                else:
                    ip = ipaddress.ip_address(raw)
                    networks.append(ipaddress.ip_network(f"{ip}/{32 if ip.version == 4 else 128}"))
            except ValueError:
                continue
        return networks

    def is_trusted_proxy(self, ip_str: str | None) -> bool:
        if not ip_str:
            return False
        try:
            ip = ipaddress.ip_address(ip_str.strip())
            return any(ip in net for net in self.trusted_proxy_networks)
        except ValueError:
            return False

    @property
    def database_path(self) -> Path:
        return self.config_dir / "app.db"

    @property
    def reports_dir(self) -> Path:
        return self.config_dir / "reports"

    @property
    def backups_dir(self) -> Path:
        return self.config_dir / "backups"

    @property
    def history_archives_dir(self) -> Path:
        return self.config_dir / "history-archives"

    @property
    def logs_dir(self) -> Path:
        return self.config_dir / "logs"

    @property
    def fclones_home(self) -> Path:
        return self.config_dir / "home"


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    return Settings()
