"""Container Apps Azure Files mounts authenticate with the environment identity (#5764).

Measured on the Commercial estate before this contract: loom-mcp logged 77,389
and loom-airflow 7,494 (per container) "mount error(13): Permission denied" in
90 days. The tenant's MCAPS policy StorageAccount_DisableLocalAuth_Modify forces
allowSharedKeyAccess=false on every storage account, so a
Microsoft.App/managedEnvironments/storages definition that carries an
accountKey can never mount. The fix is a managed-identity SMB mount (Learn "Use
storage mounts in Azure Container Apps", ARM tab), which needs three pieces in
the module that owns the share: SMB OAuth on the account, Storage File Data SMB
MI Admin for the environment identity on the account, and a storages definition
on API 2026-03-02-preview naming `identity` with no accountKey.

This reads every .bicep under platform/fiab/bicep, so a new storages definition
is covered the day it is added.

What makes each test fail (assertion-design.md):
- test_every_live_storages_definition_is_an_identity_mount: an `accountKey:`
  line in any non-exempt storages block (origin/main before this change has
  three: mcpEnvStorage, dagsCaeStorage, logsCaeStorage), a block with no
  `identity:`, or a block on an API older than 2026-03-02-preview.
- test_identity_mount_modules_enable_smb_oauth_and_grant_the_role: drop
  `isSmbOAuthEnabled: true` or the a235d3ee-... role id from a module that
  declares an identity mount.
- test_the_environment_carries_the_identity_the_mounts_name: drop the
  `type: 'SystemAssigned'` identity from the CAE in container-platform.bicep.
- test_airflow_share_account_has_a_file_private_endpoint: drop the `file`
  private endpoint or its privatelink.file zone group from airflow.bicep, or
  stop passing the subnet / zone id from admin-plane/main.bicep.
- test_exempt_key_mounts_stay_dormant: make the loom-unity Azure Files DB path
  or the redis AOF path reachable from admin-plane/main.bicep while its storages
  block still carries an accountKey; or convert one and leave it in EXEMPT.
The block count in the first test (>= 3 identity mounts) keeps the absence
checks from passing on an empty population.
"""

import re
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
BICEP_ROOT = REPO_ROOT / "platform" / "fiab" / "bicep"
ADMIN_MAIN = BICEP_ROOT / "modules" / "admin-plane" / "main.bicep"
AIRFLOW = BICEP_ROOT / "modules" / "admin-plane" / "airflow.bicep"
CONTAINER_PLATFORM = BICEP_ROOT / "modules" / "admin-plane" / "container-platform.bicep"

MIN_API = "2026-03-02-preview"
SMB_MI_ADMIN_ROLE_ID = "a235d3ee-5935-4cfb-8cc5-a3303ad5995e"

# Storages blocks that still use a key, each because nothing in the shipped
# template can reach it today. test_exempt_key_mounts_stay_dormant pins that
# reason, so an exemption cannot outlive it.
EXEMPT = {
    ("compute/loom-unity-app.bicep", "dbCaeStorage"),
    ("shared/redis-oss-aca.bicep", "aofCaeStorage"),
}

STORAGES_RE = re.compile(
    r"^resource (\w+) 'Microsoft\.App/managedEnvironments/storages@([0-9a-z-]+)'",
    re.MULTILINE,
)


def _block(text: str, start: int) -> str:
    """The resource body from its first `{` to the matching `}`."""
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


def _storages_blocks() -> list[tuple[str, str, str, str]]:
    """(module path relative to modules/, symbol, api, body) for every storages resource."""
    found: list[tuple[str, str, str, str]] = []
    for path in sorted(BICEP_ROOT.rglob("*.bicep")):
        text = path.read_text(encoding="utf-8")
        for m in STORAGES_RE.finditer(text):
            rel = path.relative_to(BICEP_ROOT / "modules").as_posix()
            found.append((rel, m.group(1), m.group(2), _block(text, m.end())))
    return found


def _code_lines(body: str) -> list[str]:
    """Body lines with `//` comments stripped, so a comment naming accountKey is not a hit."""
    return [line.split("//", 1)[0] for line in body.splitlines()]


def test_every_live_storages_definition_is_an_identity_mount() -> None:
    blocks = _storages_blocks()
    live = [b for b in blocks if (b[0], b[1]) not in EXEMPT]
    # Population floor: mcp-data + airflow dags + airflow logs.
    assert len(live) >= 3, f"expected >= 3 identity-mount storages blocks, found {[(b[0], b[1]) for b in live]}"
    for rel, symbol, api, body in live:
        code = _code_lines(body)
        key_lines = [line.strip() for line in code if re.search(r"\baccountKey\s*:", line)]
        assert not key_lines, (
            f"{rel}:{symbol} carries an accountKey ({key_lines}); the tenant policy disables "
            "shared keys, so this mount fails with error(13)"
        )
        identity = [line.strip() for line in code if re.search(r"\bidentity\s*:", line)]
        assert identity, f"{rel}:{symbol} names no azureFile identity"
        assert api >= MIN_API, f"{rel}:{symbol} is on {api}; azureFile.identity needs {MIN_API} or later"


def test_identity_mount_modules_enable_smb_oauth_and_grant_the_role() -> None:
    modules = {rel for rel, symbol, _api, _body in _storages_blocks() if (rel, symbol) not in EXEMPT}
    assert {"admin-plane/main.bicep", "admin-plane/airflow.bicep"} <= modules
    for rel in modules:
        text = (BICEP_ROOT / "modules" / rel).read_text(encoding="utf-8")
        assert re.search(r"isSmbOAuthEnabled:\s*true", text), f"{rel}: the share account does not enable SMB OAuth"
        assert SMB_MI_ADMIN_ROLE_ID in text, f"{rel}: no Storage File Data SMB MI Admin grant"
        assert re.search(r"allowSharedKeyAccess:\s*true", text) is None, (
            f"{rel}: a share account still asks for shared keys, which the policy overrides"
        )


def test_the_environment_carries_the_identity_the_mounts_name() -> None:
    text = CONTAINER_PLATFORM.read_text(encoding="utf-8")
    m = re.search(r"^resource cae 'Microsoft\.App/managedEnvironments@[^']+'", text, re.MULTILINE)
    assert m, "container-platform.bicep no longer declares the CAE"
    body = _block(text, m.end())
    assert re.search(r"identity:\s*\{\s*type:\s*'SystemAssigned", body), (
        "the CAE has no system-assigned identity, so `identity: 'system'` mounts resolve to nothing"
    )
    assert "caePrincipalId" in text, "container-platform.bicep must output the principal the grants use"


def test_airflow_share_account_has_a_file_private_endpoint() -> None:
    text = AIRFLOW.read_text(encoding="utf-8")
    assert re.search(r"groupIds:\s*\['file'\]", text), "airflow.bicep has no `file` private endpoint"
    assert "privateDnsZoneGroups" in text, "the endpoint registers no DNS record"
    assert "privateDnsZoneId: fileDnsZoneId" in text, "the zone group does not use the privatelink.file zone"
    main = ADMIN_MAIN.read_text(encoding="utf-8")
    call = _block(main, main.index("module airflow 'airflow.bicep'"))
    assert "privateEndpointsSubnetId: network.outputs.privateEndpointsSubnetId" in call
    assert "fileDnsZoneId: network.outputs.privateDnsZoneIds.file" in call
    assert "caePrincipalId: containerPlatformModule.outputs.caePrincipalId" in call


def test_exempt_key_mounts_stay_dormant() -> None:
    blocks = {(rel, symbol): body for rel, symbol, _api, body in _storages_blocks()}
    for key in EXEMPT:
        assert key in blocks, f"{key} is exempt but no longer exists: remove it from EXEMPT"
        assert any(re.search(r"\baccountKey\s*:", line) for line in _code_lines(blocks[key])), (
            f"{key} no longer uses a key: remove it from EXEMPT so the live checks cover it"
        )
    main = ADMIN_MAIN.read_text(encoding="utf-8")
    unity = (BICEP_ROOT / "modules" / "compute" / "loom-unity-app.bicep").read_text(encoding="utf-8")
    # loom-unity mounts Azure Files only when neither ephemeral nor Postgres;
    # main.bicep sets dbEphemeral = !postgresActive, so one of them always holds.
    assert "var useAzureFiles = !dbEphemeral && !usePostgres" in unity
    assert "dbEphemeral: !loomUnityPostgresActive" in main
    # ...and when Postgres is active its FQDN is passed, which makes usePostgres true.
    assert "unityPostgresFqdn: loomUnityPostgresActive ? loomUnityPostgres!.outputs.fqdn : ''" in main
    assert "var usePostgres = !empty(effectiveDbUrl)" in unity
    # redis-oss mounts its AOF share only for persistence 'aof'.
    redis_call = _block(main, main.index("module redisOss '../shared/redis-oss-aca.bicep'"))
    assert re.search(r"^\s*persistence:\s*'none'", redis_call, re.MULTILINE), (
        "the redis AOF key mount became reachable: convert aofCaeStorage to an identity mount"
    )
