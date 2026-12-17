"""Each Container App's ingress must match what its image actually listens on (#5764).

Measured on the Commercial estate (Log Analytics, 2026-12-06..15) before this
contract existed:

- loom-activator and loom-direct-lake-shim are .NET Worker hosts with no HTTP
  listener, but the template gave them ingress. ACA then probes the target
  port (a declared HTTP probe, or the TCP startup probe it injects when none is
  declared), the probe can never connect, and the replica is restarted forever.
- loom-mirroring is Kafka Connect with no broker (BOOTSTRAP_SERVERS is the
  image default localhost:9092), so it can never become ready either.
- loom-setup-orchestrator's uvicorn bound 8000 while ingress pointed at 8080.

The values are read from the COMPILED template that ships
(apps/fiab-console/deploy-templates/main.json, kept byte-identical to the bicep
by scripts/ci/check-deploy-template-sync.mjs), from the .csproj SDK and from the
Dockerfiles, so the probe cannot disagree with the source it guards.

What makes each test fail (assertion-design.md):
- test_worker_hosts_have_no_ingress: put `ingressPort: 8080` back on
  loom-activator or loom-direct-lake-shim, or drop `noProbes: true`, or drop
  `scaleRules: []` (the default HTTP rule needs ingress).
- test_mirroring_without_a_broker_is_dormant: restore its ingressPort, or give
  it minReplicas 1, while no BOOTSTRAP_SERVERS is wired in its env.
- test_setup_orchestrator_ingress_matches_the_port_uvicorn_binds: targetPort
  8080 in the module call (the measured defect), or an ENTRYPOINT that
  hard-codes `--port 8000` instead of reading PORT.
- test_mcp_server_listens_where_ingress_and_probes_point: see its docstring
  (no `server start --transport http`, port drift, /.well-known/health, no
  AzureAd env).
The positive arms (the worker SDK is detected, the apps are found in the
template, the orchestrator targetPort is read as an integer) keep the absence
checks from passing on an empty population.
"""

import json
import re
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
TEMPLATE = REPO_ROOT / "apps" / "fiab-console" / "deploy-templates" / "main.json"
ADMIN_PLANE = REPO_ROOT / "platform" / "fiab" / "bicep" / "modules" / "admin-plane" / "main.bicep"

# Container App name -> the .NET project that builds its image.
WORKER_PROJECTS = {
    "loom-activator": "apps/fiab-activator-engine/src/LoomActivator/LoomActivator.csproj",
    "loom-direct-lake-shim": "apps/fiab-direct-lake-shim/src/LoomDirectLakeShim/LoomDirectLakeShim.csproj",
}


def _app_entries() -> dict[str, dict[str, Any]]:
    """Every generic `apps[]` entry in the compiled template, keyed by name."""
    found: dict[str, dict[str, Any]] = {}

    def walk(node: Any) -> None:
        if isinstance(node, dict):
            if isinstance(node.get("name"), str) and "uamiId" in node and "image" in node:
                found.setdefault(node["name"], node)
            for value in node.values():
                walk(value)
        elif isinstance(node, list):
            for value in node:
                walk(value)

    walk(json.loads(TEMPLATE.read_text(encoding="utf-8")))
    return found


def _sdk(project: str) -> str:
    text = (REPO_ROOT / project).read_text(encoding="utf-8")
    match = re.search(r'<Project\s+Sdk="([^"]+)"', text)
    assert match, f"{project}: no <Project Sdk=...> attribute"
    return match.group(1)


def test_worker_hosts_have_no_ingress() -> None:
    apps = _app_entries()
    for name, project in WORKER_PROJECTS.items():
        # Positive arm: the premise. If a project becomes a web host this test
        # must be revisited rather than keep forbidding ingress.
        assert _sdk(project) == "Microsoft.NET.Sdk.Worker", f"{name}: {project} is no longer a Worker SDK project"
        assert name in apps, f"{name} not found in the compiled template; the walk found {sorted(apps)}"
        app = apps[name]
        assert "ingressPort" not in app, f"{name} opens no port but declares ingressPort={app.get('ingressPort')}"
        assert app.get("noProbes") is True, f"{name} would get HTTP probes on a port nothing listens on"
        assert app.get("scaleRules") == [], f"{name} would get the default HTTP scale rule, which needs ingress"


def test_mirroring_without_a_broker_is_dormant() -> None:
    app = _app_entries().get("loom-mirroring")
    assert app is not None, "loom-mirroring not found in the compiled template"
    env_names = {e.get("name") for e in app.get("env", [])}
    dockerfile = (REPO_ROOT / "apps" / "fiab-mirroring-engine" / "Dockerfile").read_text(encoding="utf-8")
    # Positive arm: the image default really is the in-container broker.
    assert "ENV BOOTSTRAP_SERVERS=localhost:9092" in dockerfile
    if "BOOTSTRAP_SERVERS" in env_names:
        return  # a broker is wired; the dormant shape is no longer required
    assert "ingressPort" not in app, "loom-mirroring has no broker but declares ingress (an injected probe kills it)"
    assert app.get("minReplicas") == 0, f"loom-mirroring has no broker but minReplicas={app.get('minReplicas')}"
    assert app.get("scaleRules") == [], "loom-mirroring has no broker but keeps an HTTP scale rule"


def test_setup_orchestrator_ingress_matches_the_port_uvicorn_binds() -> None:
    bicep = ADMIN_PLANE.read_text(encoding="utf-8")
    block = re.search(r"module setupOrchestrator 'setup-orchestrator\.bicep'.*?\n\}", bicep, re.S)
    assert block, "module setupOrchestrator not found in admin-plane/main.bicep"
    target = re.search(r"^\s*targetPort:\s*(\d+)\s*$", block.group(0), re.M)
    assert target, "the setupOrchestrator module call no longer passes a literal targetPort"
    target_port = int(target.group(1))

    dockerfile = (REPO_ROOT / "apps" / "fiab-setup-orchestrator" / "Dockerfile").read_text(encoding="utf-8")
    instructions = [line for line in dockerfile.splitlines() if not line.lstrip().startswith("#")]
    entrypoint = next(line for line in instructions if line.startswith("ENTRYPOINT"))
    env_line = next(line for line in instructions if line.startswith("ENV PORT="))
    env_port = re.search(r"PORT=(\d+)", env_line)
    assert env_port, f"no numeric default in {env_line!r}"
    default_port = int(env_port.group(1))

    # The module sets PORT=<targetPort> in the app env, so the entrypoint must
    # read PORT; a literal --port ignores it.
    assert "${PORT" in entrypoint, f"ENTRYPOINT ignores PORT: {entrypoint}"
    assert not re.search(r'"--port",\s*"\d+"', entrypoint), f"ENTRYPOINT hard-codes a port: {entrypoint}"
    fallback = re.search(r"\$\{PORT:-(\d+)\}", entrypoint)
    assert fallback, f"ENTRYPOINT has no ${{PORT:-<n>}} fallback: {entrypoint}"
    assert int(fallback.group(1)) == default_port, "ENTRYPOINT fallback differs from ENV PORT"
    # Not redundant with the PORT check: it pins the value the image binds when
    # nothing overrides it to the value ingress targets.
    assert target_port == default_port, f"ingress targets {target_port}; the image binds {default_port}"


# The one anonymous route the Azure MCP Server's authenticated HTTP host maps:
# microsoft/mcp @ the MS_MCP_REF the Dockerfile pins,
# core/Microsoft.Mcp.Core/src/Areas/Server/Commands/ServerStartCommand.cs,
# `app.MapHealthChecks("/health").AllowAnonymous()`. TRANSCRIBED, not lifted:
# upstream source is not in this repo. Re-check it when MS_MCP_REF moves.
AZURE_MCP_HEALTH_PATH = "/health"
AZURE_MCP_PINNED_REF = "e944bde4cfeed8dae8567b924c9fa3f9ee38f0e3"


def test_mcp_server_listens_where_ingress_and_probes_point() -> None:
    """loom-mcp: a long-running HTTP server, on the ingress port, probed where it answers.

    Breaks on: an ENTRYPOINT without `server start --transport http` (the
    measured defect: `dotnet azmcp.dll` alone prints help and exits);
    ASPNETCORE_URLS on a port other than ingressPort; healthPath back on
    /.well-known/health (the old value, which nothing serves); the AzureAd
    TenantId/ClientId env dropped (the authenticated host then has no audience);
    or MS_MCP_REF moved without re-checking the transcribed health path.
    """
    app = _app_entries().get("loom-mcp")
    assert app is not None, "loom-mcp not found in the compiled template"
    ingress_port = app.get("ingressPort")
    assert isinstance(ingress_port, int), f"loom-mcp ingressPort is not a literal int: {ingress_port!r}"

    dockerfile = (REPO_ROOT / "apps" / "fiab-mcp-config" / "Dockerfile").read_text(encoding="utf-8")
    instructions = [line for line in dockerfile.splitlines() if not line.lstrip().startswith("#")]
    entrypoint = next(line for line in instructions if line.startswith("ENTRYPOINT"))
    assert "server start" in entrypoint, f"ENTRYPOINT runs the CLI, not the server: {entrypoint}"
    assert "--transport http" in entrypoint, f"ENTRYPOINT does not select HTTP transport: {entrypoint}"

    urls = next((line for line in instructions if line.startswith("ENV ASPNETCORE_URLS=")), None)
    assert urls, "the image sets no ASPNETCORE_URLS, so the host binds its own default"
    bound = re.search(r":(\d+)\s*$", urls)
    assert bound, f"no port in {urls!r}"
    assert int(bound.group(1)) == ingress_port, f"image binds {bound.group(1)}; ingress targets {ingress_port}"

    ref = re.search(r"^ARG MS_MCP_REF=(\w+)", dockerfile, re.M)
    assert ref, "Dockerfile no longer pins MS_MCP_REF"
    assert ref.group(1) == AZURE_MCP_PINNED_REF, (
        f"MS_MCP_REF moved to {ref.group(1)}: re-check the upstream health route, then update AZURE_MCP_PINNED_REF"
    )
    assert app.get("healthPath") == AZURE_MCP_HEALTH_PATH, (
        f"loom-mcp probes {app.get('healthPath')!r}; the server only answers {AZURE_MCP_HEALTH_PATH}"
    )

    env = app.get("env")
    assert isinstance(env, str), "loom-mcp env is expected as a compiled expression"
    for name in ("AzureAd__TenantId", "AzureAd__ClientId", "AzureAd__Instance"):
        assert f"'{name}'" in env, f"loom-mcp env has no {name}; incoming Entra auth has no configuration"
