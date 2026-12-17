from __future__ import annotations

from collections import defaultdict
from datetime import datetime, timezone
import threading


class LoginRateLimiter:
    """In-memory login throttle.

    Failures are counted per (user, ip), per ip and per user. The per-user
    bucket uses a higher threshold so that a client who can vary its apparent
    IP address (for example by forging X-Forwarded-For through a trusted proxy
    range) still cannot guess one account's password without limit.
    """

    MAX_TRACKED_KEYS = 10_000

    def __init__(
        self,
        max_attempts: int = 5,
        lockout_seconds: int = 900,
        max_attempts_per_user: int | None = None,
    ):
        self.max_attempts = max_attempts
        self.lockout_seconds = lockout_seconds
        self.max_attempts_per_user = max_attempts_per_user or max(max_attempts * 4, 20)
        self._lock = threading.Lock()
        # key -> list of failure timestamps
        self._failures: dict[str, list[float]] = defaultdict(list)
        # key -> lockout until timestamp
        self._lockouts: dict[str, float] = {}

    def _get_keys(self, username: str | None, ip_address: str | None) -> list[tuple[str, int]]:
        keys: list[tuple[str, int]] = []
        clean_user = (username or "").strip().lower()
        clean_ip = (ip_address or "").strip()
        if clean_user and clean_ip:
            keys.append((f"user_ip:{clean_user}:{clean_ip}", self.max_attempts))
        if clean_ip:
            keys.append((f"ip:{clean_ip}", self.max_attempts))
        if clean_user:
            keys.append((f"user:{clean_user}", self.max_attempts_per_user))
        return keys

    def _prune_locked(self, now: float) -> None:
        cutoff = now - self.lockout_seconds
        for key in [k for k, until in self._lockouts.items() if until <= now]:
            self._lockouts.pop(key, None)
        for key in list(self._failures.keys()):
            kept = [t for t in self._failures[key] if t > cutoff]
            if kept:
                self._failures[key] = kept
            else:
                self._failures.pop(key, None)
        overflow = len(self._failures) - self.MAX_TRACKED_KEYS
        if overflow > 0:
            # Drop the keys whose newest failure is oldest. Active lockouts are
            # kept in _lockouts, so this never unlocks anyone early.
            oldest = sorted(self._failures.items(), key=lambda item: item[1][-1])[:overflow]
            for key, _ in oldest:
                self._failures.pop(key, None)

    def is_rate_limited(self, username: str | None, ip_address: str | None) -> bool:
        now = datetime.now(timezone.utc).timestamp()
        with self._lock:
            for key, limit in self._get_keys(username, ip_address):
                lockout_until = self._lockouts.get(key, 0)
                if now < lockout_until:
                    return True
                cutoff = now - self.lockout_seconds
                failures = [t for t in self._failures.get(key, ()) if t > cutoff]
                if failures:
                    self._failures[key] = failures
                else:
                    self._failures.pop(key, None)
                if len(failures) >= limit:
                    self._lockouts[key] = now + self.lockout_seconds
                    return True
            return False

    def record_failure(self, username: str | None, ip_address: str | None):
        now = datetime.now(timezone.utc).timestamp()
        with self._lock:
            for key, limit in self._get_keys(username, ip_address):
                cutoff = now - self.lockout_seconds
                failures = [t for t in self._failures.get(key, ()) if t > cutoff]
                failures.append(now)
                self._failures[key] = failures
                if len(failures) >= limit:
                    self._lockouts[key] = now + self.lockout_seconds
            if len(self._failures) > self.MAX_TRACKED_KEYS or len(self._lockouts) > self.MAX_TRACKED_KEYS:
                self._prune_locked(now)

    def record_success(self, username: str | None, ip_address: str | None):
        with self._lock:
            for key, _limit in self._get_keys(username, ip_address):
                if key.startswith("user:"):
                    # A correct password from one address must not reset the
                    # account-wide counter another address is building up.
                    continue
                self._failures.pop(key, None)
                self._lockouts.pop(key, None)
