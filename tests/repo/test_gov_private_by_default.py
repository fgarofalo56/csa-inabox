"""A GCC-High deployment is private unless LOOM_PUBLIC_EDGE_ENABLED=true.

Reads the compiled parameters and the module conditions. It does not evaluate the template; the
deployed result is checked with an Azure what-if (docs/fiab/deployment/gcc-high.md).
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import tempfile
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
BICEP = ROOT / "platform" / "fiab" / "bicep"
AZ = shutil.which("az")

needs_az = pytest.mark.skipif(AZ is None, reason="the az CLI is not installed")


def _params(rel: str, **env: str) -> dict[str, object]:
    clean = {k: v for k, v in os.environ.items() if not k.startswith("LOOM_")}
    # A file, not --stdout: on Windows the az CLI cannot print the non-ASCII characters in the template.
    with tempfile.TemporaryDirectory() as tmp:
        out = Path(tmp) / "params.json"
        done = subprocess.run(
            [str(AZ), "bicep", "build-params", "--file", str(BICEP / rel), "--outfile", str(out)],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            env={**clean, **env},
            check=False,
        )
        assert done.returncode == 0, done.stderr[-2000:]
        parsed = json.loads(out.read_text(encoding="utf-8"))
    return {k: v.get("value") for k, v in parsed["parameters"].items()}


@needs_az
def test_gcc_high_is_private_by_default() -> None:
    # Breaks if any default goes back to true.
    p = _params("params/gcc-high.bicepparam")
    for name in ("frontDoorEnabled", "appGatewayEnabled", "managedGrafanaEnabled", "reportSubscriptionsEnabled"):
        assert p[name] is False, name
    assert p["vpnGatewayEnabled"] is True
    assert p["hubFirewallEnabled"] is True
    overrides = p["observabilityConfig"]["backendOverrides"]  # type: ignore[index]
    assert overrides["publicEndpoints"] == "disabled"
    # Its image is not in the Gov registry, so 'enabled' fails the deployment. The template must read the switch.
    assert overrides["s3Gateway"] == "disabled"
    assert "var s3GatewayEnabled = (loomBackends.?s3Gateway ?? 'enabled') != 'disabled'" in _src(
        "modules/admin-plane/main.bicep"
    )
    single_sub = _params("single-sub-params/gcc-high-single-sub.bicepparam")
    assert single_sub["privateEstate"] is True
    # Must follow gcc-high.bicepparam, or the data part asks for a PostgreSQL server Azure may refuse.
    assert single_sub["postgresQuotaAvailable"] is False
    assert p["postgresQuotaAvailable"] is False


@needs_az
def test_the_public_edge_is_an_explicit_choice() -> None:
    # Breaks if the switch stops being wired, which would make the test above pass for the wrong reason.
    p = _params("params/gcc-high.bicepparam", LOOM_PUBLIC_EDGE_ENABLED="true")
    assert p["frontDoorEnabled"] is True
    assert p["observabilityConfig"]["backendOverrides"]["publicEndpoints"] == "enabled"  # type: ignore[index]


def _src(rel: str) -> str:
    return (BICEP / rel).read_text(encoding="utf-8")


def test_public_only_parts_are_left_out_of_a_private_estate() -> None:
    # Each entry names a module that has a public address and no private endpoint. Removing
    # `!privateEstate` from its condition turns this red.
    dlz = _src("modules/landing-zone/main.bicep")
    for module in ("mirrorStaging", "approvalLogicApp", "aas"):
        found = re.search(rf"^module {module} '[^']+' = if \((.*)\) \{{$", dlz, re.M)
        assert found, module
        assert "!privateEstate" in found.group(1), module
    assert re.search(r"^var weavePgActive = .*&& !privateEstate\r?$", dlz, re.M)
    planner = _src("single-sub.bicep")
    for module in ("dpEventGrid", "dpBatch", "dpContentSafety"):
        found = re.search(rf"^module {module} '[^']+' = if \((.*)\) \{{$", planner, re.M)
        assert found, module
        assert "!privateEstate" in found.group(1), module
    assert "var provisionAml = mlWorkspaceEnabled && !privateEstate" in planner
    admin = _src("modules/admin-plane/main.bicep")
    assert "var loomBuiltinMcpEnabled = !privateEstate" in admin
    assert "var labelPropagationEnabled = !privateEstate &&" in admin
    assert "publicEdgeEnabled: !privateEstate" in admin


def test_internet_rules_exist_only_for_a_published_gateway() -> None:
    # Breaks if an Internet-sourced allow rule is added outside the gated list.
    network = _src("modules/admin-plane/network.bicep")
    gated = network[network.index("var appGatewayInternetRules = [") :]
    gated = gated[: gated.index("\n]\n")]
    inbound = [
        block
        for block in re.split(r"\n  \{\n", network.replace(gated, ""))
        if "direction: 'Inbound'" in block and "access: 'Allow'" in block and "sourceAddressPrefix: 'Internet'" in block
    ]
    assert gated.count("sourceAddressPrefix: 'Internet'") == 2
    assert [b.split("\n")[0] for b in inbound if "bastion" not in b.lower()] == []
    assert "publicEdgeEnabled ? appGatewayInternetRules : []" in network


def test_the_api_gateway_zone_follows_the_cloud() -> None:
    # Breaks if the zone name is fixed: with azure-api.net, a Government gateway name resolves to nothing.
    template = (ROOT / "apps/fiab-console/deploy-templates/main.json").read_text(encoding="utf-8")
    for text in (_src("modules/admin-plane/apim.bicep"), template):
        assert "environment().name" in text
        assert re.search(r"AzureUSGovernment'\)?\s*[?,]\s*'azure-api\.us'\s*[:,]\s*'azure-api\.net'", text)
    assert "name: apimGatewayZoneName" in _src("modules/admin-plane/apim.bicep")
    assert '"name": "[variables(\'apimGatewayZoneName\')]"' in template


def test_every_gov_app_identity_can_pull_before_its_app_starts() -> None:
    # Breaks if an app gets an identity nobody grants AcrPull, which fails a first Gov deploy.
    admin = _src("modules/admin-plane/main.bicep")
    start = admin.index("module appDeployments 'app-deployments.bicep'")
    apps = admin[start : admin.index("module copilotMaf ", start)]
    used = set(re.findall(r"^        uamiId: identity\.outputs\.uami(\w+)Id\r?$", apps, re.M))
    assert {"McpBridge", "Activator", "Mirroring", "DirectLake"} <= used
    grants = "".join(re.findall(r"^resource \w*AcrPull .*?^\}", admin, re.M | re.S))
    granted = set(re.findall(r"identity\.outputs\.uami(\w+)PrincipalId", grants))
    # The Console pulls through its operator role on the resource group.
    assert used - granted <= {"Console"}, used - granted
    for module in ("appDeployments", "copilotMaf"):
        body = admin[admin.index(f"module {module} ") :]
        assert "govAppAcrPull" in body[: body.index("  params: {")], module


def test_the_internal_app_domain_resolves_in_gov() -> None:
    # Breaks if the zone or its VNet link goes: no public name exists, so nothing could open the Console.
    dns = _src("modules/admin-plane/cae-dns-records.bicep")
    assert re.search(r"name: defaultDomain\r?$", dns, re.M)
    assert "virtualNetwork: { id: defaultDomainVnetId }" in dns
    assert "? network.outputs.hubVnetId : ''" in _src("modules/admin-plane/main.bicep")


def test_databricks_in_gov_asks_for_the_compliance_security_profile() -> None:
    # Azure Government refuses the workspace without all three. Dropping one turns this red.
    src = _src("modules/landing-zone/databricks.bicep")
    block = src[src.index("enhancedSecurityCompliance: isGov ? {") :]
    block = block[: block.index("} : null")]
    assert "complianceSecurityProfile: { value: 'Enabled'" in block
    assert "'NONE'" not in block
    assert "'FEDRAMP_HIGH'" in block
    assert "enhancedSecurityMonitoring: { value: 'Enabled' }" in block
    assert "automaticClusterUpdate: { value: 'Enabled' }" in block


def test_the_data_part_does_not_repeat_the_admin_role() -> None:
    # Scoping this back to the admin resource group turns it red, and fails the deploy with RoleAssignmentExists.
    src = _src("single-sub.bicep")
    calls = re.findall(r"^module \w+ 'modules/admin-plane/app-resources-rbac\.bicep' = \{(.*?)^\}", src, re.M | re.S)
    assert len(calls) == 1
    assert "adminPlaneRgName" not in calls[0]


def test_the_console_gets_one_admin_role_on_the_lake() -> None:
    # The same identity, role and scope twice fails with RoleAssignmentExists. A second copy turns this red.
    hits = [
        p.name
        for p in BICEP.rglob("*.bicep")
        if "resource consoleRbacAdmin 'Microsoft.Authorization/roleAssignments" in p.read_text(encoding="utf-8")
    ]
    assert hits == ["storage-rbac-admin.bicep"]


def test_the_data_network_is_peered_from_both_sides() -> None:
    # The data zone makes only its own half. Without this module the peering stays Initiated and nothing connects.
    src = _src("single-sub.bicep")
    block = src[src.index("module singleDlzHubPeering 'modules/landing-zone/hub-side-peering.bicep'") :]
    block = block[: block.index("\n}\n")]
    assert "scope: resourceGroup(adminPlaneRgName)" in block
    assert "hubPrivateDnsZoneIds.?databricksUsgov" in block


def test_gov_databricks_has_the_zone_its_name_points_to() -> None:
    # Moving an entry in the base list shifts the indexes, and the output below then names another zone.
    src = _src("modules/admin-plane/network.bicep")
    base = src[src.index("var baseDnsZones = [") :]
    base = base[: base.index("\n]\n")]
    zones = re.findall(r"^  '([^\n]+)'$", base, re.M)
    assert len(zones) == 27
    assert "[ 'privatelink.usgov.databricks.azure.us' ]" in src
    assert "databricksUsgov: isGovCloud ? privateDnsZones[27].id" in src
