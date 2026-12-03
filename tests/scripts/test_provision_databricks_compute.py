"""Behavioural tests for scripts/csa-loom/provision-databricks-compute.sh (#5613).

The script is run for real under bash with fake `az` and `curl` on PATH that
log every call, so the assertions are on what the script actually SENT to
Databricks / the Console — not on its text.

What would break each test:
  * default_creates_only_small_tier: the bootstrap creating -m / -l by default
    (a second/third clusters/create body naming loom-cluster-m / -l).
  * large_tiers_opt_in: the env flag being ignored (still only -s created).
  * publishes_cluster_id: the id of loom-cluster-s not being pushed to the Console.
  * does_not_overwrite_operator_value: an existing LOOM_DATABRICKS_CLUSTER_ID
    being overwritten.
  * never_deletes_existing_ml_clusters: any clusters/delete / permanent-delete of
    a pre-existing loom-cluster-m (the only delete allowed is the script's own
    terminate-after-create of a cluster it just made).
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "csa-loom" / "provision-databricks-compute.sh"


def _find_bash() -> str | None:
    # On Windows a bare "bash" can resolve to the WSL launcher (no distro) —
    # prefer Git for Windows' bash when it exists.
    for cand in (r"C:\Program Files\Git\usr\bin\bash.exe", r"C:\Program Files\Git\bin\bash.exe"):
        if os.path.exists(cand):
            return cand
    return shutil.which("bash")


BASH = _find_bash()

pytestmark = pytest.mark.skipif(
    BASH is None or shutil.which("jq") is None,
    reason="needs bash + jq",
)

FAKE_CURL = r"""#!/usr/bin/env bash
method=GET; url=""; body=""
while [ $# -gt 0 ]; do
  case "$1" in
    -X) method="$2"; shift 2;;
    -d) body="$2"; shift 2;;
    -H) shift 2;;
    -sS) shift;;
    *) url="$1"; shift;;
  esac
done
path="${url#https://*/}"; path="/${path}"
body="$(printf '%s' "$body" | tr '\n\r' '  ')"
printf '%s\t%s\t%s\n' "$method" "$path" "$body" >> "$FAKE_LOG"
case "$path" in
  /api/2.0/clusters/spark-versions) echo '{"versions":[{"key":"15.4.x-scala2.12-lts"}]}';;
  /api/2.0/instance-pools/list)
    echo '{"instance_pools":[{"instance_pool_name":"loom-pool-s","instance_pool_id":"p-s"},{"instance_pool_name":"loom-pool-m","instance_pool_id":"p-m"},{"instance_pool_name":"loom-pool-l","instance_pool_id":"p-l"}]}';;
  /api/2.0/clusters/list) cat "$FAKE_CLUSTERS";;
  /api/2.0/clusters/create) echo "{\"cluster_id\":\"cid-$(wc -l < "$FAKE_LOG" | tr -d ' ')\"}";;
  /api/2.0/policies/clusters/list) echo '{"policies":[{"name":"Loom Standard","policy_id":"pol-1"}]}';;
  *) echo '{}';;
esac
"""

FAKE_AZ = r"""#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FAKE_AZ_LOG"
case "$1 $2" in
  "account get-access-token") echo tok;;
  "containerapp show") printf '%s' "${FAKE_EXISTING_ENV:-}";;
  *) :;;
esac
exit 0
"""


def _run(
    tmp_path: Path,
    *,
    large: bool = False,
    existing_env: str = "",
    clusters: dict[str, list[dict[str, str]]] | None = None,
) -> tuple[subprocess.CompletedProcess[str], list[list[str]], list[str]]:
    bindir = tmp_path / "bin"
    bindir.mkdir()
    for name, body in (("curl", FAKE_CURL), ("az", FAKE_AZ)):
        p = bindir / name
        p.write_text(body, encoding="utf-8", newline="\n")
        p.chmod(0o755)
    log = tmp_path / "curl.log"
    azlog = tmp_path / "az.log"
    clist = tmp_path / "clusters.json"
    clist.write_text(json.dumps(clusters or {"clusters": []}), encoding="utf-8")
    log.write_text("", encoding="utf-8")
    azlog.write_text("", encoding="utf-8")
    env = {
        **os.environ,
        "PATH": f"{bindir}{os.pathsep}{os.environ['PATH']}",
        "FAKE_LOG": str(log),
        "FAKE_AZ_LOG": str(azlog),
        "FAKE_CLUSTERS": str(clist),
        "FAKE_EXISTING_ENV": existing_env,
        "DBX_HOST": "adb-test.azuredatabricks.net",
        "DLZ_SUB": "sub-dlz",
        "ADMIN_SUB": "sub-admin",
        "ADMIN_RG": "rg-admin",
        "DLZ_RG": "rg-dlz",
        "REGION": "centralus",
    }
    env.pop("LOOM_DATABRICKS_COMPUTE_LARGE_TIERS", None)
    if large:
        env["LOOM_DATABRICKS_COMPUTE_LARGE_TIERS"] = "true"
    assert BASH is not None
    r = subprocess.run([BASH, str(SCRIPT)], env=env, capture_output=True, text=True, timeout=120)
    calls = [ln.split("\t", 2) for ln in log.read_text(encoding="utf-8").splitlines() if ln]
    return r, calls, azlog.read_text(encoding="utf-8").splitlines()


def _created_names(calls: list[list[str]]) -> list[str]:
    return [json.loads(c[2])["cluster_name"] for c in calls if c[1] == "/api/2.0/clusters/create"]


def test_default_creates_only_small_tier(tmp_path: Path) -> None:
    r, calls, _ = _run(tmp_path)
    assert r.returncode == 0, r.stdout + r.stderr
    assert _created_names(calls) == ["loom-cluster-s"], r.stdout
    pool_creates = [c for c in calls if c[1] == "/api/2.0/instance-pools/create"]
    assert all("loom-pool-m" not in c[2] and "loom-pool-l" not in c[2] for c in pool_creates)


def test_large_tiers_opt_in(tmp_path: Path) -> None:
    r, calls, _ = _run(tmp_path, large=True)
    assert r.returncode == 0, r.stdout + r.stderr
    assert sorted(_created_names(calls)) == ["loom-cluster-l", "loom-cluster-m", "loom-cluster-s"]


def test_publishes_cluster_id_to_console(tmp_path: Path) -> None:
    r, calls, az = _run(tmp_path)
    created = [c for c in calls if c[1] == "/api/2.0/clusters/create"]
    assert len(created) == 1
    # fake curl returns cid-<log line count at create time>; read it back from the script output
    line = next(ln for ln in r.stdout.splitlines() if "cluster created: loom-cluster-s" in ln)
    cid = line.split("(")[-1].rstrip(")")
    assert cid.startswith("cid-")
    updates = [a for a in az if a.startswith("containerapp update")]
    assert len(updates) == 1, az
    assert f"LOOM_DATABRICKS_CLUSTER_ID={cid}" in updates[0]
    assert "-n loom-console" in updates[0]
    assert "--subscription sub-admin" in updates[0]


def test_does_not_overwrite_operator_value(tmp_path: Path) -> None:
    r, _, az = _run(tmp_path, existing_env="operator-chose-this")
    assert r.returncode == 0, r.stdout + r.stderr
    assert not [a for a in az if a.startswith("containerapp update")], az
    assert "operator-chose-this" in r.stdout


def test_never_deletes_existing_ml_clusters(tmp_path: Path) -> None:
    existing = {
        "clusters": [
            {"cluster_name": "loom-cluster-m", "cluster_id": "keep-m"},
            {"cluster_name": "loom-cluster-l", "cluster_id": "keep-l"},
            {"cluster_name": "loom-cluster-s", "cluster_id": "keep-s"},
        ]
    }
    r, calls, az = _run(tmp_path, clusters=existing)
    assert r.returncode == 0, r.stdout + r.stderr
    assert _created_names(calls) == []
    assert not [c for c in calls if "/clusters/delete" in c[1] or "permanent-delete" in c[1]]
    # positive pin: the existing small cluster's id is what gets published.
    updates = [a for a in az if a.startswith("containerapp update")]
    assert len(updates) == 1
    assert "LOOM_DATABRICKS_CLUSTER_ID=keep-s" in updates[0]
