"""Only the Console, which holds the internal token, may start or read a deployment."""

from __future__ import annotations

from typing import Any

import pytest
from fastapi.testclient import TestClient
from loom_setup_orchestrator import main

TOKEN = "unit-test-token"
CALLS = [("POST", "/api/setup/deploy"), ("GET", "/api/setup/abc"), ("GET", "/api/setup/abc/sse")]


@pytest.fixture
def client(monkeypatch: pytest.MonkeyPatch) -> TestClient:
    monkeypatch.setenv("LOOM_INTERNAL_TOKEN", TOKEN)
    # Not entered as a context manager: startup would build the real orchestrator.
    return TestClient(main.app)


def _call(client: TestClient, method: str, path: str, headers: dict[str, str]) -> Any:
    return client.request(
        method, path, headers={"x-loom-caller-oid": "11111111-1111-1111-1111-111111111111", **headers}
    )


@pytest.mark.parametrize(("method", "path"), CALLS)
@pytest.mark.parametrize("auth", [None, "Bearer wrong", f"Basic {TOKEN}", "Bearer ", TOKEN])
def test_a_caller_without_the_token_is_refused(client: TestClient, method: str, path: str, auth: str | None) -> None:
    assert _call(client, method, path, {"authorization": auth} if auth else {}).status_code == 401


@pytest.mark.parametrize(("method", "path"), CALLS)
def test_nobody_is_served_when_no_token_is_configured(
    client: TestClient, monkeypatch: pytest.MonkeyPatch, method: str, path: str
) -> None:
    monkeypatch.delenv("LOOM_INTERNAL_TOKEN")
    response = _call(client, method, path, {"authorization": "Bearer "})
    assert response.status_code == 503
    assert "LOOM_INTERNAL_TOKEN" in response.text


def test_the_console_gets_past_the_check(client: TestClient) -> None:
    # 422: the empty body is judged, so the request reached the route.
    assert _call(client, "POST", "/api/setup/deploy", {"authorization": f"Bearer {TOKEN}"}).status_code == 422
