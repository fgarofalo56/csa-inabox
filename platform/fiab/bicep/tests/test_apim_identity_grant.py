"""The APIM gateway identity is auto-granted Cognitive Services OpenAI User (WB1, #4442).

The gateway policy calls AOAI as the APIM system-assigned identity; with no grant every
routed call is a 401/403 the console does not fall back from. Reuses the compile helpers
of test_apim_default_on_matrix.py (same dir, no package).

Mutation hooks (sandbox copies only): ``WB1_RBAC_BICEP`` -> scratch copy of
aoai-apim-rbac.bicep, ``WB1_ADMIN_MAIN`` -> scratch copy of admin-plane/main.bicep (text lifted).
"""

from __future__ import annotations

import json
import os
import re
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import test_apim_default_on_matrix as m
from test_apim_default_on_matrix import needs_bicep

OPENAI_USER = "5e0bd9bd-7b93-4f28-af87-19fc36ad61bd"
APIM_MI = "11111111-2222-3333-4444-555555555555"
SUB = "00000000-0000-0000-0000-000000000000"


def _snapshot_rbac(account: str, principal: str, skip: bool = False) -> list[dict]:
    """Resources aoai-apim-rbac.bicep WOULD author (bicep snapshot expands the `if`)."""
    d = Path(tempfile.mkdtemp(dir=m._scratch()))
    rel = os.path.relpath(m.RBAC_BICEP, d).replace("\\", "/")
    (d / "rbac.bicepparam").write_text(
        f"using '{rel}'\n\n"
        f"param aiServicesAccountName = {m._literal(account)}\n"
        f"param apimPrincipalId = {m._literal(principal)}\n"
        f"param skipRoleGrants = {m._literal(skip)}\n",
        encoding="utf-8",
    )
    m._run(
        [
            "snapshot",
            str(d / "rbac.bicepparam"),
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
    snap = d / "rbac.snapshot.json"
    assert snap.exists(), "rbac snapshot not produced"
    return json.loads(snap.read_text(encoding="utf-8"))["predictedResources"]


def _grants(res: list[dict]) -> list[dict]:
    return [r for r in res if r["type"] == "Microsoft.Authorization/roleAssignments"]


def _module_condition() -> str:
    text = m.ADMIN_MAIN.read_text(encoding="utf-8").replace("\r\n", "\n")
    hit = re.search(r"^module aoaiApimRbac 'aoai-apim-rbac\.bicep' = if \((.*)\) \{$", text, re.M)
    assert hit, "module aoaiApimRbac not found in admin-plane/main.bicep: the APIM identity is never granted"
    return hit.group(1)


def _grant_declared(gateway: bool, existing_apim: str) -> bool:
    d = Path(tempfile.mkdtemp(dir=m._scratch()))
    (d / "cond.bicepparam").write_text(
        "using none\n\n"
        f"var aoaiApimGatewayEnabled = {m._literal(gateway)}\n"
        "var apimEnabled = true\n"
        f"var existingApimName = {m._literal(existing_apim)}\n"
        f"param declared = {_module_condition()}\n",
        encoding="utf-8",
    )
    proc = m._run(["build-params", str(d / "cond.bicepparam"), "--stdout"])
    assert proc.returncode == 0, f"condition did not compile: {proc.stdout}{proc.stderr}"
    return json.loads(json.loads(proc.stdout)["parametersJson"])["parameters"]["declared"]["value"]


@needs_bicep
class TestApimIdentityGrant:
    def test_grant_authored_with_openai_user_on_the_account(self) -> None:
        # Breaks if the roleAssignment is deleted (no grants), uses another role id, a
        # different principal, or is not scoped to the AOAI account.
        grants = _grants(_snapshot_rbac("aoai-csa-loom-test", APIM_MI))
        assert len(grants) == 1, f"expected exactly one grant, got {[g['name'] for g in grants]}"
        props = grants[0]["properties"]
        assert props["principalId"] == APIM_MI
        assert props["roleDefinitionId"].endswith(OPENAI_USER), props["roleDefinitionId"]
        assert props["principalType"] == "ServicePrincipal"
        assert "/Microsoft.CognitiveServices/accounts/aoai-csa-loom-test" in grants[0]["id"], grants[0]["id"]

    def test_no_grant_without_account_or_principal_or_when_skipped(self) -> None:
        # The test above is the positive control: the probe sees grants. Each of these
        # must author none (empty account = BYO / cross-RG gate, #5536).
        assert _grants(_snapshot_rbac("", APIM_MI)) == [], "empty account must skip"
        assert _grants(_snapshot_rbac("aoai-x", "")) == [], "empty principal must skip"
        assert _grants(_snapshot_rbac("aoai-x", APIM_MI, skip=True)) == [], "skipRoleGrants must skip"

    def test_module_wired_to_the_apim_identity_output(self) -> None:
        # TEXT check of the wiring (the grant itself is measured above). Breaks if the call
        # is deleted or fed anything but the APIM identity output / the derived account.
        text = m.ADMIN_MAIN.read_text(encoding="utf-8")
        body = re.search(r"module aoaiApimRbac .*?\n\}\n", text, re.S)
        assert body, "module aoaiApimRbac missing"
        assert "apimPrincipalId: apim!.outputs.apimManagedIdentityPrincipalId" in body.group(0)
        assert "aiServicesAccountName: aoaiApimGrantAccountName" in body.group(0)
        apim = (m.ADMIN_MAIN.parent / "apim.bicep").read_text(encoding="utf-8")
        assert "output apimManagedIdentityPrincipalId string = apim.identity.principalId" in apim

    def test_declared_for_commercial_full_absent_for_gcc_high_and_adopted_apim(self) -> None:
        # Evaluates the LIFTED module condition with each boundary's effective gateway flag.
        # Breaks if gcc-high (gateway OFF) declares the grant, or an adopted APIM
        # (existingApimName set) does, or commercial-full does not.
        on = m._effective(m._obs_cfg("commercial-full"))["gatewayEnabled"]
        off = m._effective(m._obs_cfg("gcc-high"))["gatewayEnabled"]
        assert _grant_declared(on, "") is True, "commercial-full must declare the APIM grant"
        assert _grant_declared(off, "") is False, "gcc-high (gateway off) must not declare the grant"
        assert _grant_declared(on, "customer-apim") is False, "an adopted APIM must not be touched"
