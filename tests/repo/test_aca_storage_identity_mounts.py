"""ACA Azure Files mounts: identity in Commercial and GCC-High, key mounts elsewhere (#5764, #5792).

Measured on the Commercial estate before #5764: loom-mcp logged 77,389 and
loom-airflow 7,494 (per container) "mount error(13): Permission denied" in 90
days. The tenant's MCAPS policy StorageAccount_DisableLocalAuth_Modify forces
allowSharedKeyAccess=false on every storage account, so a
Microsoft.App/managedEnvironments/storages definition carrying an accountKey can
never mount there. The fix is a managed-identity SMB mount (Learn "Use storage
mounts in Azure Container Apps", ARM tab): SMB OAuth on the account, Storage
File Data SMB MI Admin for the environment identity, an identity on the
environment, and a storages definition on 2026-03-02-preview naming `identity`.

The bicep param acaStorageIdentityMounts gates it: true for AzureCloud by
default, set true in gcc-high (the API was measured in usgovvirginia on
2027-01-01, and the key mount failed there 764 times), pinned false in gcc /
il5 / dod, which nobody has measured (#5792). Where it is false every resource
keeps the key-mount shape and API version. In the tests below "Gov twin" means
that key-mount shape.

These tests read the COMPILED template (apps/fiab-console/deploy-templates/
main.json, kept equal to a fresh build by check-deploy-template-sync), resolve
the param per boundary from the param files, and check which resources the gate
admits in each boundary.

What makes each test fail (assertion-design.md):
- test_param_default_and_threading: a default other than
  equals(environment, 'AzureCloud'); a hop (main -> admin-plane ->
  container-platform / airflow) that stops passing the param, so the module
  falls back to its own `false` default and Commercial silently gets key
  mounts; or the console env LOOM_ACA_STORAGE_IDENTITY_MOUNTS no longer
  following the param.
- test_boundary_resolution: deleting the `= false` pin from gcc.bicepparam
  (GCC is AzureCloud, so the default would turn identity mounts on there); or
  pinning commercial true->false; or removing or flipping the gcc-high `true`
  (the AzureUSGovernment default is false, so its key mount would come back).
  The il5 / dod pins are also covered by the default; their removal is caught
  only by test_gov_param_files_pin_false.
- test_gov_param_files_pin_false: removing the explicit pin or its #5792
  reference from gcc, il5 or dod.
- test_each_boundary_deploys_one_mount_shape: in Commercial, a key-shaped
  storages resource admitted (accountKey present, API older than
  2026-03-02-preview, or no identity); in Gov, an identity-shaped one admitted,
  or a key twin whose API is not origin/main's 2024-03-01; a mount pair whose
  twins carry different names; fewer than 3 gated mounts (the population
  floor keeps the per-resource checks from passing on nothing).
- test_each_boundary_deploys_one_account_shape: the Commercial twin losing SMB
  OAuth or asking for shared keys; the Gov twin not being origin/main's
  2024-01-01, allowSharedKeyAccess true, no SMB OAuth.
- test_role_grant_and_environment_identity_are_commercial_only: an SMB MI
  Admin grant not gated on the param (it would try to grant a principal the Gov
  CAE does not have); the CAE identity expression changing from
  if(param, SystemAssigned, null).
- test_airflow_file_private_endpoint_is_boundary_neutral: dropping the airflow
  `file` endpoint, or moving it to a privateEndpoints API the Gov path does not
  already deploy (mcpStoragePe, admin-plane).
- test_exempt_key_mounts_stay_dormant: making the loom-unity Azure Files DB or
  the redis AOF key mount reachable.
"""

import json
import re
from collections.abc import Iterator
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
BICEP_ROOT = REPO_ROOT / "platform" / "fiab" / "bicep"
PARAMS = BICEP_ROOT / "params"
ADMIN_MAIN = BICEP_ROOT / "modules" / "admin-plane" / "main.bicep"
COMPILED = REPO_ROOT / "apps" / "fiab-console" / "deploy-templates" / "main.json"

PARAM = "acaStorageIdentityMounts"
REF = f"parameters('{PARAM}')"
NOT_REF = f"not({REF})"
IDENTITY_API = "2026-03-02-preview"
KEY_STORAGES_API = "2024-03-01"  # origin/main's storages API
KEY_ACCOUNT_API = "2024-01-01"  # origin/main's account API
IDENTITY_ACCOUNT_API = "2025-01-01"  # first API with smbOAuthSettings
SMB_MI_ADMIN_ROLE_ID = "a235d3ee-5935-4cfb-8cc5-a3303ad5995e"
STORAGES = "Microsoft.App/managedEnvironments/storages"
ACCOUNTS = "Microsoft.Storage/storageAccounts"

# Effective value per boundary param file. GCC is AzureCloud, so only its pin
# keeps it off. AzureUSGovernment defaults to off: gcc-high opts in, il5 and dod
# are pinned off.
EXPECTED = {
    "commercial.bicepparam": True,
    "commercial-full.bicepparam": True,
    "gcc.bicepparam": False,
    "gcc-high.bicepparam": True,
    "il5.bicepparam": False,
    "dod.bicepparam": False,
}
PINNED_OFF = ("gcc.bicepparam", "il5.bicepparam", "dod.bicepparam")


def _template() -> dict[str, Any]:
    tpl: dict[str, Any] = json.loads(COMPILED.read_text(encoding="utf-8"))
    return tpl


def _resources(tpl: dict[str, Any]) -> Iterator[tuple[str, dict[str, Any]]]:
    res = tpl.get("resources", [])
    items = res.items() if isinstance(res, dict) else enumerate(res)
    for key, r in items:
        yield str(key), r


def _deployment(tpl: dict[str, Any], symbol: str) -> dict[str, Any]:
    for key, r in _resources(tpl):
        if key == symbol and r.get("type") == "Microsoft.Resources/deployments":
            return r
    raise AssertionError(f"no nested deployment {symbol}")


def _nested(tpl: dict[str, Any], symbol: str) -> dict[str, Any]:
    nested: dict[str, Any] = _deployment(tpl, symbol)["properties"]["template"]
    return nested


def _gate(r: dict[str, Any]) -> bool | None:
    """True / False when the resource deploys only with the param on / off; None if ungated."""
    cond = r.get("condition", "")
    if NOT_REF in cond:
        return False
    if REF in cond:
        return True
    return None


def _admitted(tpl: dict[str, Any], typ: str, value: bool) -> list[tuple[str, dict[str, Any]]]:
    """Gated resources of `typ` that deploy when the param is `value`."""
    return [(k, r) for k, r in _resources(tpl) if r.get("type") == typ and _gate(r) is value]


def _boundary_value(param_file: str, default_expr: str) -> bool:
    text = (PARAMS / param_file).read_text(encoding="utf-8")
    pinned = re.search(rf"^param {PARAM}\s*=\s*(true|false)\s*$", text, re.MULTILINE)
    if pinned:
        return pinned.group(1) == "true"
    env = re.search(r"^param environment\s*=\s*'([^']+)'", text, re.MULTILINE)
    assert env, f"{param_file} sets no environment, so the default cannot be resolved"
    assert default_expr == "[equals(parameters('environment'), 'AzureCloud')]", default_expr
    return env.group(1) == "AzureCloud"


def _mount_shapes() -> list[tuple[str, dict[str, Any], dict[str, Any]]]:
    """(label, identity twin, key twin) for each gated mount, paired by name."""
    admin = _nested(_template(), "adminPlane")
    out = []
    for label, tpl in (("admin-plane", admin), ("airflow", _nested(admin, "airflow"))):
        on = {r["name"]: r for _k, r in _admitted(tpl, STORAGES, True)}
        off = {r["name"]: r for _k, r in _admitted(tpl, STORAGES, False)}
        assert set(on) == set(off), f"{label}: identity and key twins differ by name: {set(on) ^ set(off)}"
        out += [(f"{label}:{name}", on[name], off[name]) for name in sorted(on)]
    return out


def test_param_default_and_threading() -> None:
    top = _template()
    assert top["parameters"][PARAM]["defaultValue"] == "[equals(parameters('environment'), 'AzureCloud')]"
    admin_call = _deployment(top, "adminPlane")
    assert admin_call["properties"]["parameters"][PARAM] == {"value": f"[{REF}]"}
    admin = admin_call["properties"]["template"]
    for symbol in ("containerPlatformModule", "airflow"):
        call = _deployment(admin, symbol)
        assert call["properties"]["parameters"].get(PARAM) == {"value": f"[{REF}]"}, (
            f"admin-plane does not pass {PARAM} to {symbol}; the module default (false) would apply everywhere"
        )
    raw = json.dumps(admin)
    # The console env list compiles into one createObject(...) expression.
    assert (f"createObject('name', 'LOOM_ACA_STORAGE_IDENTITY_MOUNTS', 'value', if({REF}, 'true', 'false'))") in raw, (
        "the console env no longer follows the param, so its re-PUT can send the wrong body"
    )


def test_boundary_resolution() -> None:
    default = _template()["parameters"][PARAM]["defaultValue"]
    got = {f: _boundary_value(f, default) for f in EXPECTED}
    assert got == EXPECTED


def test_gov_param_files_pin_false() -> None:
    for f in PINNED_OFF:
        text = (PARAMS / f).read_text(encoding="utf-8")
        assert re.search(rf"^param {PARAM} = false\s*$", text, re.MULTILINE), f"{f}: no explicit pin"
        assert "#5792" in text, f"{f}: the pin does not name its follow-up issue"


def test_each_boundary_deploys_one_mount_shape() -> None:
    shapes = _mount_shapes()
    # Population floor: mcp-data + airflow dags + airflow logs.
    assert len(shapes) >= 3, [s[0] for s in shapes]
    for label, ident, key in shapes:
        f_ident = ident["properties"]["azureFile"]
        assert ident["apiVersion"] >= IDENTITY_API, f"{label}: identity twin on {ident['apiVersion']}"
        assert "accountKey" not in f_ident, f"{label}: the Commercial mount still carries a key"
        assert f_ident.get("identity") == "system", f"{label}: identity twin names {f_ident.get('identity')}"
        f_key = key["properties"]["azureFile"]
        assert key["apiVersion"] == KEY_STORAGES_API, f"{label}: Gov twin moved to {key['apiVersion']}"
        assert "identity" not in f_key, f"{label}: the Gov mount names an identity"
        assert "listKeys(" in f_key.get("accountKey", ""), f"{label}: the Gov mount lost its listKeys key"


def test_each_boundary_deploys_one_account_shape() -> None:
    admin = _nested(_template(), "adminPlane")
    for label, tpl in (("admin-plane", admin), ("airflow", _nested(admin, "airflow"))):
        on = _admitted(tpl, ACCOUNTS, True)
        off = _admitted(tpl, ACCOUNTS, False)
        assert len(on) == 1, (label, [k for k, _ in on])
        assert len(off) == 1, (label, [k for k, _ in off])
        (_, ident), (_, key) = on[0], off[0]
        assert ident["name"] == key["name"], f"{label}: account twins carry different names"
        assert ident["apiVersion"] == IDENTITY_ACCOUNT_API
        p = ident["properties"]
        assert p["allowSharedKeyAccess"] is False
        auth = p["azureFilesIdentityBasedAuthentication"]
        assert auth == {"directoryServiceOptions": "None", "smbOAuthSettings": {"isSmbOAuthEnabled": True}}, auth
        assert key["apiVersion"] == KEY_ACCOUNT_API, f"{label}: Gov account moved to {key['apiVersion']}"
        assert key["properties"]["allowSharedKeyAccess"] is True, f"{label}: Gov account stopped allowing keys"
        assert "azureFilesIdentityBasedAuthentication" not in key["properties"]


def test_role_grant_and_environment_identity_are_commercial_only() -> None:
    admin = _nested(_template(), "adminPlane")
    grants = []
    for label, tpl in (("admin-plane", admin), ("airflow", _nested(admin, "airflow"))):
        assert tpl["variables"]["storageFileDataSmbMiAdminRoleId"] == SMB_MI_ADMIN_ROLE_ID
        for k, r in _resources(tpl):
            if r.get(
                "type"
            ) == "Microsoft.Authorization/roleAssignments" and "storageFileDataSmbMiAdminRoleId" in json.dumps(r):
                assert _gate(r) is True, f"{label}:{k} grants SMB MI Admin outside the Commercial gate"
                grants.append(f"{label}:{k}")
    assert len(grants) == 2, grants
    cp = _nested(admin, "containerPlatformModule")
    cae = [r for _k, r in _resources(cp) if r.get("type") == "Microsoft.App/managedEnvironments"]
    assert len(cae) == 1
    assert cae[0]["identity"] == f"[if({REF}, createObject('type', 'SystemAssigned'), null())]", cae[0].get("identity")
    assert REF in cp["outputs"]["caePrincipalId"]["value"], "caePrincipalId reads an identity the Gov CAE lacks"


def test_airflow_file_private_endpoint_is_boundary_neutral() -> None:
    admin = _nested(_template(), "adminPlane")
    airflow = _nested(admin, "airflow")
    pes = [r for _k, r in _resources(airflow) if r.get("type") == "Microsoft.Network/privateEndpoints"]
    file_pes = [r for r in pes if "'file'" in json.dumps(r) or '"file"' in json.dumps(r["properties"])]
    assert len(file_pes) == 1, "airflow.bicep has no `file` private endpoint"
    api = file_pes[0]["apiVersion"]
    gov_path_apis = {
        r["apiVersion"]
        for k, r in _resources(admin)
        if k == "mcpStoragePe" and r.get("type") == "Microsoft.Network/privateEndpoints"
    }
    assert api in gov_path_apis, f"airflow file PE on {api}, not an API the Gov path already deploys ({gov_path_apis})"
    assert _gate(file_pes[0]) is None, "the file PE is meant to be ungated by the mount mode"


def _block(text: str, start: int) -> str:
    i = text.index("{", start)
    depth = 0
    for j in range(i, len(text)):
        if text[j] == "{":
            depth += 1
        elif text[j] == "}":
            depth -= 1
            if depth == 0:
                return text[i : j + 1]
    raise AssertionError(f"unbalanced braces after offset {start}")


def test_exempt_key_mounts_stay_dormant() -> None:
    admin = _nested(_template(), "adminPlane")
    for symbol, cond in (("loomUnity", "[variables('useAzureFiles')]"), ("redisOss", "[variables('useAof')]")):
        mounts = [r for _k, r in _resources(_nested(admin, symbol)) if r.get("type") == STORAGES]
        assert len(mounts) == 1, symbol
        assert mounts[0]["condition"] == cond, f"{symbol}: key mount condition changed to {mounts[0].get('condition')}"
    main = ADMIN_MAIN.read_text(encoding="utf-8")
    unity = (BICEP_ROOT / "modules" / "compute" / "loom-unity-app.bicep").read_text(encoding="utf-8")
    # loom-unity mounts Azure Files only when neither ephemeral nor Postgres;
    # main.bicep sets dbEphemeral = !postgresActive, so one of them always holds.
    assert "var useAzureFiles = !dbEphemeral && !usePostgres" in unity
    assert "dbEphemeral: !loomUnityPostgresActive" in main
    assert "unityPostgresFqdn: loomUnityPostgresActive ? loomUnityPostgres!.outputs.fqdn : ''" in main
    assert "var usePostgres = !empty(effectiveDbUrl)" in unity
    # redis-oss mounts its AOF share only for persistence 'aof'.
    redis_call = _block(main, main.index("module redisOss '../shared/redis-oss-aca.bicep'"))
    assert re.search(r"^\s*persistence:\s*'none'", redis_call, re.MULTILINE), (
        "the redis AOF key mount became reachable: convert aofCaeStorage to an identity mount"
    )
