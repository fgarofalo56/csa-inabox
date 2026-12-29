"""The AI routes spend model tokens and search indexed data, so each needs a signed-in user."""

from __future__ import annotations

from portal.shared.api.routers import ai
from portal.shared.api.services.auth import get_current_user


def test_every_ai_route_needs_a_signed_in_user() -> None:
    """Breaks if the router loses the dependency."""
    assert len(ai.router.routes) >= 4
    for route in ai.router.routes:
        assert get_current_user in [d.call for d in route.dependant.dependencies], route.path
