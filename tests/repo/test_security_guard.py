"""The security guard can stop Loom, and nobody who controls Loom can stop the guard."""

from __future__ import annotations

import json
import pathlib
import re
from typing import Any

ROOT = pathlib.Path(__file__).resolve().parents[2]
BICEP = ROOT / "platform/fiab/bicep"
SECURITY = BICEP / "modules/security"
GUARD = (ROOT / "azure-functions/secret-expiry-monitor/src/guard-main.ts").read_text(encoding="utf-8")


def _nested(name: str) -> dict[str, Any]:
    """One nested deployment of the compiled root template."""
    template = json.loads((ROOT / "apps/fiab-console/deploy-templates/main.json").read_text(encoding="utf-8"))
    resources = template["resources"]
    found: list[dict[str, Any]] = [
        r
        for r in (resources.values() if isinstance(resources, dict) else resources)
        if r["type"] == "Microsoft.Resources/deployments" and r["name"] == name
    ]
    assert len(found) == 1, name
    return found[0]


def _inner(name: str, kind: str) -> list[dict[str, Any]]:
    resources = _nested(name)["properties"]["template"]["resources"]
    values = resources.values() if isinstance(resources, dict) else resources
    return [r for r in values if r["type"] == kind and not r.get("existing")]


def test_the_guard_lives_outside_the_group_the_console_controls() -> None:
    # Breaks if the job or its identity moves into the admin-plane group.
    for name in ("security-guard-job", "security-guard-identity"):
        assert "rg-csa-loom-guard-" in _nested(name)["resourceGroup"], name


def test_the_guard_can_only_remove_roles_of_loom_identities() -> None:
    (role,) = _inner("security-guard-role-rbac", "Microsoft.Authorization/roleDefinitions")
    assert sorted(role["properties"]["permissions"][0]["actions"]) == [
        "Microsoft.Authorization/roleAssignments/delete",
        "Microsoft.Authorization/roleAssignments/read",
    ]
    (grant,) = _inner("security-guard-role-rbac", "Microsoft.Authorization/roleAssignments")
    # Breaks without the condition: the guard could then lock out the owners.
    condition = grant["properties"]["condition"]
    assert "roleAssignments:PrincipalId] ForAnyOfAnyValues:GuidEquals" in condition
    assert grant["properties"]["conditionVersion"] == "2.0"


def test_the_guard_can_only_stop_apps() -> None:
    (role,) = _inner("security-guard-app-rbac", "Microsoft.Authorization/roleDefinitions")
    assert sorted(role["properties"]["permissions"][0]["actions"]) == [
        "Microsoft.App/containerApps/read",
        "Microsoft.App/containerApps/stop/action",
    ]


def test_the_guard_has_no_way_in_and_blocks_by_default() -> None:
    (job,) = _inner("security-guard-job", "Microsoft.App/jobs")
    assert job["properties"]["configuration"]["triggerType"] == "Schedule"
    assert "secrets" not in job["properties"]["configuration"]
    params = _nested("security-guard-job")["properties"]["template"]["parameters"]
    assert params["mode"]["defaultValue"] == "block"


def test_the_guard_watches_every_loom_identity() -> None:
    source = (BICEP / "modules/admin-plane/identity.bicep").read_text(encoding="utf-8")
    made = set(re.findall(r"^resource (uami\w+) ", source, re.MULTILINE))
    listed = re.search(r"output allPrincipalIds string = join\(\[(.*?)\]", source, re.DOTALL)
    assert listed
    # Breaks when someone adds an identity and forgets the list.
    assert made == set(re.findall(r"(uami\w+)\.properties\.principalId", listed.group(1)))
    assert len(made) >= 16

    # Apps with an identity of their own are declared in the admin plane itself.
    plane = (BICEP / "modules/admin-plane/main.bicep").read_text(encoding="utf-8")
    own = set(re.findall(r"^resource (\w+) 'Microsoft\.ManagedIdentity/userAssignedIdentities@", plane, re.MULTILINE))
    output = re.search(r"output loomPrincipalIds string = join\(filter\(\[(.*?)\], id", plane, re.DOTALL)
    assert output
    assert "identity.outputs.allPrincipalIds" in output.group(1)
    assert own == set(re.findall(r"(\w+)!\.properties\.principalId", output.group(1)))
    assert len(own) >= 8


def test_the_alerts_read_what_the_guard_writes() -> None:
    alerts = (BICEP / "modules/admin-plane/monitoring-security-alerts.bicep").read_text(encoding="utf-8")
    texts = set(re.findall(r'"(\[guard\] [^"]+)"', alerts))
    assert texts == {
        "[guard] ATTACK SIGN",
        "[guard] BLOCK INCOMPLETE",
        "[guard] pass complete",
        "[guard] BLOCKED",
    }
    for text in texts:
        assert text in GUARD, text


def test_the_vpn_is_not_open_to_the_whole_tenant_again() -> None:
    gateway = (BICEP / "modules/admin-plane/vpn-gateway.bicep").read_text(encoding="utf-8")
    assert "aadAudience: empty(aadAudience) ? azureVpnClientAppId : aadAudience" in gateway
    for name in ("commercial-full", "dod", "gcc-high", "il5", "tenant-dmlz"):
        params = (BICEP / f"params/{name}.bicepparam").read_text(encoding="utf-8")
        # Breaks if a boundary with a VPN loses the setting: the next deployment resets the group limit.
        assert "param vpnAadAudience = readEnvironmentVariable('LOOM_VPN_AAD_AUDIENCE', '')" in params, name
    script = (ROOT / "scripts/csa-loom/bootstrap-vpn-app-reg.sh").read_text(encoding="utf-8")
    assert '{"appRoleAssignmentRequired":true}' in script
