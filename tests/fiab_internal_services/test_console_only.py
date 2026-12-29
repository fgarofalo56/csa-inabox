"""Every internal Python service refuses a caller that is not the Console."""

from __future__ import annotations

import importlib.util
import pathlib
import re
import sys
from types import ModuleType

import pytest

APPS = pathlib.Path(__file__).resolve().parents[2] / "apps"
FASTAPI_APPS = ["fiab-dbt-runner", "loom-transform-runner", "fiab-wrangler-host", "loom-migrate"]
FILES = [APPS / a / "app" / "caller.py" for a in FASTAPI_APPS]


def load(path: pathlib.Path, name: str) -> ModuleType:
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec
    assert spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.mark.parametrize(
    "path", [*FILES, APPS / "fiab-prpt-renderer" / "caller.py"], ids=lambda p: str(p.relative_to(APPS))
)
def test_refusal(path: pathlib.Path) -> None:
    refusal = load(path, "caller_under_test").refusal
    assert refusal("/run", b"key", "key") is None
    # Each line breaks if an unset key means open, or if the comparison goes away.
    assert refusal("/run", b"other", "key")[0] == 401
    assert refusal("/run", b"", "key")[0] == 401
    assert refusal("/run", b"", "")[0] == 503
    assert refusal("/health", b"", "") is None


def test_the_copies_are_one_file() -> None:
    assert len({f.read_bytes().replace(b"\r\n", b"\n") for f in FILES}) == 1


@pytest.mark.parametrize("app", FASTAPI_APPS)
def test_the_service_uses_it(app: str) -> None:
    source = (APPS / app / "app" / "main.py").read_text(encoding="utf-8")
    # The line right after the app is made, so no route exists without it.
    assert re.search(r"^app = FastAPI\([^\n]*\)\napp\.add_middleware\(ConsoleOnly, key=take_key\(\)\)$", source, re.M)


def test_over_http() -> None:
    fastapi = pytest.importorskip("fastapi")
    testclient = pytest.importorskip("fastapi.testclient")
    caller = load(FILES[0], "caller_over_http")
    app = fastapi.FastAPI()
    app.add_middleware(caller.ConsoleOnly, key="key")
    app.get("/health")(lambda: {"ok": True})
    app.post("/run")(lambda: {"ran": True})
    client = testclient.TestClient(app)
    assert client.get("/health").json() == {"ok": True}
    assert client.post("/run", headers={"x-loom-caller": "key"}).json() == {"ran": True}
    refused = client.post("/run")
    assert (refused.status_code, refused.json()["code"]) == (401, "caller_not_verified")
    # The API description lists every route, so it is closed too.
    assert client.get("/openapi.json").status_code == 401


def test_the_renderer_over_http(monkeypatch: pytest.MonkeyPatch) -> None:
    pytest.importorskip("flask")
    folder = APPS / "fiab-prpt-renderer"
    core = ModuleType("renderer_core")
    core._MIME, core._RENDERERS = {}, {}  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "renderer_core", core)
    monkeypatch.setitem(sys.modules, "caller", load(folder / "caller.py", "caller"))
    monkeypatch.setenv("LOOM_CALLER_KEY", "key")
    client = load(folder / "app.py", "prpt_app").app.test_client()
    assert client.get("/api/health").status_code == 200
    assert client.post("/api/render", json={}).status_code == 401
    # 400 is the route's own answer: the request got through.
    assert client.post("/api/render", json={}, headers={"x-loom-caller": "key"}).status_code == 400
