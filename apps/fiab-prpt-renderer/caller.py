"""Only the Loom Console may call this service.

Internal ingress still lets every workload in the Container Apps environment connect, and
some of those run code that users wrote. The deployment gives this service a key of its own
(LOOM_CALLER_KEY) and the Console works out the same value, so a call without it is refused.
Another service's key does not open this one. Without a key the service answers only its
health probes.
"""

from __future__ import annotations

import hmac
import os

HEADER = "x-loom-caller"
KEY_ENV = "LOOM_CALLER_KEY"
OPEN_PATHS = frozenset({"/health", "/healthz", "/api/health"})


def refusal(path: str, presented: bytes, key: str) -> tuple[int, str] | None:
    """The status and reason for refusing a request, or None."""
    if path in OPEN_PATHS:
        return None
    if not key:
        return 503, (
            f"This service has no {KEY_ENV}, so it cannot check its caller and does nothing. "
            "The deployment sets it: deploy admin-plane/main.bicep, or run scripts/csa-loom/ensure-caller-keys.mjs."
        )
    if not hmac.compare_digest(presented, key.encode()):
        return 401, "This service answers only the Loom Console."
    return None


def take_key() -> str:
    """The key, removed from the environment so that code this service runs does not inherit it."""
    return os.environ.pop(KEY_ENV, "")
