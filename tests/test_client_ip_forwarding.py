from __future__ import annotations

from types import SimpleNamespace

from app.auth.dependencies import get_client_ip
from app.config import Settings


def _request(tmp_path, direct_ip: str, headers: dict[str, str], trusted: str):
    data = tmp_path / "data"
    data.mkdir(exist_ok=True)
    config = tmp_path / "config"
    config.mkdir(exist_ok=True)
    settings = Settings(
        config_dir=config,
        data_mount=data,
        allowed_roots_raw=str(data),
        trusted_proxies_raw=trusted,
    )
    lowered = {k.lower(): v for k, v in headers.items()}
    return SimpleNamespace(
        client=SimpleNamespace(host=direct_ip),
        headers=lowered,
        app=SimpleNamespace(state=SimpleNamespace(settings=settings)),
    )


def test_untrusted_direct_client_ignores_forwarded_headers(tmp_path):
    req = _request(tmp_path, "203.0.113.9", {"X-Forwarded-For": "1.2.3.4"}, "127.0.0.1")
    assert get_client_ip(req) == "203.0.113.9"


def test_rightmost_untrusted_hop_is_used(tmp_path):
    # Client forged "1.2.3.4" in front; the real client was appended by the proxy.
    req = _request(
        tmp_path,
        "10.0.1.5",
        {"X-Forwarded-For": "1.2.3.4, 198.51.100.20, 10.0.1.4"},
        "10.0.0.0/8,127.0.0.1",
    )
    assert get_client_ip(req) == "198.51.100.20"


def test_single_forwarded_entry_still_works(tmp_path):
    req = _request(tmp_path, "10.0.1.5", {"X-Forwarded-For": "203.0.113.195"}, "10.0.0.0/8")
    assert get_client_ip(req) == "203.0.113.195"


def test_garbage_forwarded_values_are_ignored(tmp_path):
    req = _request(tmp_path, "10.0.1.5", {"X-Forwarded-For": "not-an-ip, <script>"}, "10.0.0.0/8")
    assert get_client_ip(req) == "10.0.1.5"


def test_forwarded_client_with_port_is_read(tmp_path):
    req = _request(tmp_path, "10.0.1.5", {"X-Forwarded-For": "1.2.3.4, 198.51.100.20:51234"}, "10.0.0.0/8")
    assert get_client_ip(req) == "198.51.100.20"
    req = _request(tmp_path, "10.0.1.5", {"X-Forwarded-For": "[2001:db8::7]:443"}, "10.0.0.0/8")
    assert get_client_ip(req) == "2001:db8::7"


def test_unreadable_hop_ends_the_walk_instead_of_trusting_what_is_left_of_it(tmp_path):
    req = _request(tmp_path, "10.0.1.5", {"X-Forwarded-For": "1.2.3.4, garbage"}, "10.0.0.0/8")
    assert get_client_ip(req) == "10.0.1.5"
