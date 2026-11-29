"""Build-time fixtures for the APIM AI-gateway multi-endpoint backend pool (WA, #4442).

Two real compiler passes, no mocks, no Azure access:

1. DERIVATION - the pool-member derivation in ``admin-plane/main.bicep``
   (``aoaiApimLoomMembers`` .. ``aoaiApimPoolMembers``) is LIFTED out of the
   source text at run time (never transcribed, per assertion-design.md) into a
   ``using none`` .bicepparam and evaluated with ``bicep build-params``.
2. AUTHORING - the resulting members are fed to ``admin-plane/apim.bicep`` and
   expanded with ``bicep snapshot``, which evaluates the resource ``for`` loops
   and the ``aoaiGatewayActive`` guard and lists the resources that WOULD be
   authored.

Mutation hooks (used by the sandbox-copy mutation proof, never edit the tracked
tree): ``WA_MAIN_BICEP`` / ``WA_APIM_BICEP`` point the tests at a scratch copy.

Skipped (like test_bicep_modules.py) when no bicep CLI is available.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[4]
ADMIN_PLANE = REPO_ROOT / "platform" / "fiab" / "bicep" / "modules" / "admin-plane"
MAIN_BICEP = Path(os.environ.get("WA_MAIN_BICEP", ADMIN_PLANE / "main.bicep"))
APIM_BICEP = Path(os.environ.get("WA_APIM_BICEP", ADMIN_PLANE / "apim.bicep"))
SUB = "00000000-0000-0000-0000-000000000000"


def _find_bicep() -> str | None:
    found = shutil.which("bicep")
    if found:
        return found
    for name in ("bicep.exe", "bicep"):
        cand = Path.home() / ".azure" / "bin" / name
        if cand.exists():
            return str(cand)
    az = shutil.which("az")
    if az:  # `az bicep` lazily installs the CLI on first use
        subprocess.run([az, "bicep", "version"], capture_output=True, check=False)
        for name in ("bicep.exe", "bicep"):
            cand = Path.home() / ".azure" / "bin" / name
            if cand.exists():
                return str(cand)
    return None


BICEP = _find_bicep()
needs_bicep = pytest.mark.skipif(BICEP is None, reason="bicep CLI not available")


def _run(args: list[str]) -> subprocess.CompletedProcess[str]:
    env = {**os.environ, "PYTHONIOENCODING": "utf-8"}
    return subprocess.run([BICEP, *args], capture_output=True, text=True, encoding="utf-8", env=env, check=False)


def _bicep_literal(value: object) -> str:
    """JSON -> Bicep object/array literal (JSON is a valid Bicep expression
    subset once strings are single-quoted)."""
    if isinstance(value, str):
        return "'" + value.replace("\\", "\\\\").replace("'", "\\'") + "'"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int):
        return str(value)
    if isinstance(value, list):
        return "[\n" + "\n".join(_bicep_literal(v) for v in value) + "\n]"
    if isinstance(value, dict):
        return "{\n" + "\n".join(f"{k}: {_bicep_literal(v)}" for k, v in value.items()) + "\n}"
    raise TypeError(value)


def _lift_derivation() -> str:
    """The contiguous block in main.bicep from the Loom URL normalisation through the
    final guarded aoaiApimBackendEndpoints var."""
    text = MAIN_BICEP.read_text(encoding="utf-8").replace("\r\n", "\n")
    m = re.search(r"^var aoaiApimLoomUrl\b.*?^var aoaiApimBackendEndpoints\b[^\n]*\n", text, re.S | re.M)
    assert m, "derivation block aoaiApimLoomUrl..aoaiApimBackendEndpoints not found in main.bicep"
    return m.group(0)


def _derive(
    tmp_path: Path,
    loom_endpoint: str,
    extras: list[dict],
    *,
    apim_enabled: bool = True,
    existing_apim: str = "",
    gateway: bool = True,
) -> list[dict]:
    param = tmp_path / "derive.bicepparam"
    param.write_text(
        "using none\n\n"
        f"var loomAoaiEndpointValue = {_bicep_literal(loom_endpoint)}\n"
        f"var aoaiApimExtraEndpoints = {_bicep_literal(extras)}\n"
        f"var apimEnabled = {_bicep_literal(apim_enabled)}\n"
        f"var existingApimName = {_bicep_literal(existing_apim)}\n"
        f"var aoaiApimGatewayEnabled = {_bicep_literal(gateway)}\n"
        f"{_lift_derivation()}\n"
        "param members = aoaiApimBackendEndpoints\n",
        encoding="utf-8",
    )
    proc = _run(["build-params", str(param), "--stdout"])
    assert proc.returncode == 0, f"derivation did not compile: {proc.stdout}{proc.stderr}"
    # `bicep build-params --stdout` emits {"parametersJson": "<json>", ...}
    params = json.loads(json.loads(proc.stdout)["parametersJson"])
    return params["parameters"]["members"]["value"]


def _author(tmp_path: Path, members: list[dict], enabled: bool = True) -> list[dict]:
    """Resources apim.bicep WOULD author for these pool members."""
    param = tmp_path / "apim.bicepparam"
    rel = os.path.relpath(APIM_BICEP, tmp_path).replace("\\", "/")
    scope = "/subscriptions/" + SUB + "/resourceGroups/rg/providers"
    param.write_text(
        f"using '{rel}'\n\n"
        "param location = 'eastus2'\n"
        "param sku = 'PremiumV2'\n"
        "param publisherEmail = 'noreply@example.com'\n"
        f"param apimSubnetId = '{scope}/Microsoft.Network/virtualNetworks/v/subnets/s'\n"
        f"param appInsightsId = '{scope}/Microsoft.Insights/components/ai'\n"
        "param appInsightsInstrumentationKey = 'fixture'\n"
        f"param workspaceId = '{scope}/Microsoft.OperationalInsights/workspaces/law'\n"
        "param complianceTags = {}\n"
        f"param aoaiApimGatewayEnabled = {'true' if enabled else 'false'}\n"
        f"param aoaiBackendEndpoints = {_bicep_literal(members)}\n",
        encoding="utf-8",
    )
    proc = _run(
        [
            "snapshot",
            str(param),
            "--mode",
            "overwrite",
            "--subscription-id",
            SUB,
            "--location",
            "eastus2",
            "--resource-group",
            "rg",
        ]
    )
    snap = tmp_path / "apim.snapshot.json"
    assert snap.exists(), f"snapshot not produced: {proc.stdout}{proc.stderr}"
    return json.loads(snap.read_text(encoding="utf-8"))["predictedResources"]


def _backends(resources: list[dict]) -> dict[str, dict]:
    return {
        r["name"].split("/", 1)[1]: r["properties"]
        for r in resources
        if r["type"] == "Microsoft.ApiManagement/service/backends"
    }


@pytest.fixture
def tmp_path() -> Path:  # type: ignore[override]
    """Scratch dir under the repo's gitignored ./temp/ (same drive as the
    templates, so a relative `using` path exists on Windows); removed after."""
    root = REPO_ROOT / "temp" / "wa-pool-tests"
    root.mkdir(parents=True, exist_ok=True)
    import tempfile

    d = Path(tempfile.mkdtemp(dir=root))
    yield d  # type: ignore[misc]
    shutil.rmtree(d, ignore_errors=True)


LOOM = "https://aifndry-loom.openai.azure.com/"  # trailing slash, as byoFoundryEndpoint emits
PTU = {"endpoint": "https://aoai-ptu.openai.azure.com", "priority": 1}
SPILL = {"endpoint": "https://aoai-spill.openai.azure.com/", "weight": 3}


@needs_bicep
class TestDerivation:
    def test_three_endpoints_priorities_1_2_2(self, tmp_path: Path) -> None:
        # Loom endpoint + 2 BYO entries (one with no priority -> default 2).
        # Breaks if the BYO array is not concatenated (1 member, not 3) or if
        # priorities are all 1 / not [1,2,2].
        members = _derive(tmp_path, LOOM, [{"endpoint": "https://byo-a.openai.azure.com"}, SPILL])
        assert [m["endpoint"] for m in members] == [
            "https://aifndry-loom.openai.azure.com",
            "https://byo-a.openai.azure.com",
            "https://aoai-spill.openai.azure.com",
        ], f"expected Loom endpoint first then BYO in order, trailing slash stripped; got {members}"
        assert [m["priority"] for m in members] == [1, 2, 2]
        assert [m["weight"] for m in members] == [1, 1, 3], "BYO weight must survive; default weight is 1"

    def test_byo_ptu_entry_keeps_its_priority_1(self, tmp_path: Path) -> None:
        # Breaks if every BYO member is forced to priority 2 (PTU primary lost).
        members = _derive(tmp_path, LOOM, [PTU])
        assert [m["priority"] for m in members] == [1, 1]
        assert members[1]["endpoint"] == "https://aoai-ptu.openai.azure.com"

    def test_one_endpoint(self, tmp_path: Path) -> None:
        members = _derive(tmp_path, LOOM, [])
        assert members == [{"endpoint": "https://aifndry-loom.openai.azure.com", "priority": 1, "weight": 1}]

    def test_zero_endpoints_is_empty_not_a_placeholder(self, tmp_path: Path) -> None:
        # Breaks if an empty Loom endpoint leaks in as a member (e.g. endpoint '').
        assert _derive(tmp_path, "", []) == []

    def test_byo_only_when_no_loom_endpoint(self, tmp_path: Path) -> None:
        members = _derive(tmp_path, "", [PTU])
        assert [m["endpoint"] for m in members] == ["https://aoai-ptu.openai.azure.com"]

    def test_duplicate_hosts_deduped_first_wins(self, tmp_path: Path) -> None:
        # Same host as the Loom endpoint in different case / trailing slash, and
        # the same BYO host twice. Breaks if two members share a URL, or if the
        # duplicate (priority 2) beats the Loom primary (priority 1).
        extras = [
            {"endpoint": "HTTPS://AIFNDRY-LOOM.openai.azure.com"},
            {"endpoint": "https://dup.openai.azure.com/"},
            {"endpoint": "https://dup.openai.azure.com", "priority": 3},
        ]
        members = _derive(tmp_path, LOOM, extras)
        urls = [m["endpoint"] for m in members]
        assert len(urls) == len(set(urls)), f"duplicate URL in pool: {urls}"
        assert urls == ["https://aifndry-loom.openai.azure.com", "https://dup.openai.azure.com"]
        assert [m["priority"] for m in members] == [1, 2], "first occurrence must win"

    def test_byo_override_of_loom_endpoint_demotes_it(self, tmp_path: Path) -> None:
        # BYO PTU at priority 1 PLUS an entry equal to the Loom endpoint at
        # priority 2. Breaks if the Loom member stays hard-coded at priority 1
        # (two priority-1 members, [1,1]) or if the override entry is added as a
        # duplicate third member.
        extras = [PTU, {"endpoint": "HTTPS://aifndry-loom.openai.azure.com/", "priority": 2, "weight": 5}]
        members = _derive(tmp_path, LOOM, extras)
        by_url = {m["endpoint"]: m for m in members}
        assert len(members) == 2, f"override must not add a third member: {members}"
        assert by_url["https://aoai-ptu.openai.azure.com"]["priority"] == 1
        assert by_url["https://aifndry-loom.openai.azure.com"]["priority"] == 2, "Loom priority not overridden"
        assert by_url["https://aifndry-loom.openai.azure.com"]["weight"] == 5, "Loom weight not overridden"

    def test_guard_gateway_off_yields_no_members(self, tmp_path: Path) -> None:
        # Breaks if the aoaiApimGatewayEnabled conjunct is deleted (2 members would survive).
        assert _derive(tmp_path, LOOM, [PTU], gateway=False) == []

    def test_guard_existing_apim_yields_no_members(self, tmp_path: Path) -> None:
        # Breaks if the empty(existingApimName) conjunct is deleted: a BYO APIM
        # must never get a Loom-authored pool.
        assert _derive(tmp_path, LOOM, [PTU], existing_apim="customer-apim") == []

    def test_guard_apim_disabled_yields_no_members(self, tmp_path: Path) -> None:
        # Breaks if the apimEnabled conjunct is deleted.
        assert _derive(tmp_path, LOOM, [PTU], apim_enabled=False) == []

    def test_blank_entries_dropped(self, tmp_path: Path) -> None:
        # Breaks if a BYO entry with an empty endpoint becomes a backend with url '/openai'.
        members = _derive(tmp_path, LOOM, [{"endpoint": "", "priority": 1}])
        assert [m["endpoint"] for m in members] == ["https://aifndry-loom.openai.azure.com"]


@needs_bicep
class TestAuthoring:
    def test_three_members_author_three_backends_and_a_pool(self, tmp_path: Path) -> None:
        # End to end: derive from 3 endpoints, author, inspect. Breaks if the
        # derivation yields 1 member (then 1 backend) or the pool priorities
        # are not [1,2,2].
        members = _derive(tmp_path, LOOM, [{"endpoint": "https://byo-a.openai.azure.com"}, SPILL])
        res = _author(tmp_path, members)
        be = _backends(res)
        member_backends = {k: v for k, v in be.items() if k.startswith("aoai-backend-")}
        assert sorted(member_backends) == ["aoai-backend-0", "aoai-backend-1", "aoai-backend-2"]
        assert [member_backends[f"aoai-backend-{i}"]["url"] for i in range(3)] == [
            "https://aifndry-loom.openai.azure.com/openai",
            "https://byo-a.openai.azure.com/openai",
            "https://aoai-spill.openai.azure.com/openai",
        ]
        for name, props in member_backends.items():
            rules = props["circuitBreaker"]["rules"]
            assert len(rules) == 1, f"{name} must carry exactly one circuit-breaker rule"
            assert rules[0]["acceptRetryAfter"] is True, f"{name} lost Retry-After handling"
        pool = be["aoai-pool"]
        assert pool["type"] == "Pool"
        svc = pool["pool"]["services"]
        assert [s["priority"] for s in svc] == [1, 2, 2]
        assert [s["weight"] for s in svc] == [1, 1, 3]
        assert [s["id"].rsplit("/", 1)[1] for s in svc] == ["aoai-backend-0", "aoai-backend-1", "aoai-backend-2"]

    def test_no_two_backends_share_a_url_when_input_has_duplicates(self, tmp_path: Path) -> None:
        members = _derive(
            tmp_path,
            LOOM,
            [{"endpoint": "https://aifndry-loom.openai.azure.com"}, {"endpoint": "https://x.openai.azure.com"}],
        )
        urls = [v["url"] for k, v in _backends(_author(tmp_path, members)).items() if k.startswith("aoai-backend-")]
        assert len(urls) == 2, f"expected 2 backends after dedupe, got {urls}"
        assert len(set(urls)) == 2, f"two backends share a URL: {urls}"

    def test_one_member_authors_one_backend_and_pool(self, tmp_path: Path) -> None:
        be = _backends(_author(tmp_path, _derive(tmp_path, LOOM, [])))
        assert sorted(be) == ["aoai-backend-0", "aoai-pool"]
        assert [s["priority"] for s in be["aoai-pool"]["pool"]["services"]] == [1]

    def test_zero_members_authors_no_pool_and_no_gateway_policy(self, tmp_path: Path) -> None:
        # Gateway ENABLED but nothing to point at. Breaks if any aoai backend,
        # the pool, the loom-aoai API or its policy is authored.
        res = _author(tmp_path, _derive(tmp_path, "", []), enabled=True)
        offenders = [r["name"] for r in res if re.search(r"aoai", r["name"])]
        assert offenders == [], f"empty pool authored resources: {offenders}"
        # Positive control: the instrument can see resources at all (the APIM service is authored).
        assert any(r["type"] == "Microsoft.ApiManagement/service" for r in res)

    def test_gateway_disabled_authors_nothing_even_with_members(self, tmp_path: Path) -> None:
        # The opt-in switch still gates everything (aoaiGatewayActive).
        members = _derive(tmp_path, LOOM, [PTU])
        res = _author(tmp_path, members, enabled=False)
        assert [r["name"] for r in res if "aoai" in r["name"]] == []
        assert any(r["type"] == "Microsoft.ApiManagement/service" for r in res)
