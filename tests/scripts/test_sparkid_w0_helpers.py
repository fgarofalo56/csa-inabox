"""spark-id W00 Gov probe helpers (scripts/measure/sparkid/w0_helpers.py).

Each assertion names the value that breaks it. Numbers marked COMMERCIAL are the lengths measured
on the Commercial run (docs/fiab/spikes/spark-identity-w0.md); the builder here is a re-implementation
of that shape, so the lengths are pinned within a tolerance, and the structural checks are exact.
"""

from __future__ import annotations

import base64
import importlib.util
import json
from pathlib import Path

import pytest

_PATH = Path(__file__).resolve().parents[2] / "scripts" / "measure" / "sparkid" / "w0_helpers.py"
_spec = importlib.util.spec_from_file_location("sparkid_w0_helpers", _PATH)
assert _spec is not None
assert _spec.loader is not None
h = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(h)


def _jwt(payload: dict[str, object]) -> str:
    b = base64.urlsafe_b64encode(json.dumps(payload).encode()).decode().rstrip("=")
    return f"e30.{b}.sig"


def test_claims_reads_oid_with_unpadded_payload() -> None:
    # Breaks if base64 padding is not restored: payload length 4n+1/2/3 raises binascii.Error.
    for extra in ("", "x", "xx", "xxx"):
        assert h.jwt_claims(_jwt({"oid": "abc" + extra}))["oid"] == "abc" + extra


def test_claims_rejects_non_jwt() -> None:
    # Breaks if a bare string is silently accepted and an empty oid is reported as a measurement.
    with pytest.raises(ValueError, match="not a JWT"):
        h.jwt_claims("not-a-token")


def test_rg_guard_accepts_only_the_literal_name() -> None:
    assert h.main(["rg-guard", h.SANDBOX_RG]) == 0
    # Each of these would delete a different group if the guard were a prefix/contains/case-fold check.
    for bad in (
        "rg-sparkid-w0-sandbox-cus",  # the Commercial sandbox name
        h.SANDBOX_RG + "-2",
        h.SANDBOX_RG.upper(),
        "rg-loom-prod",
        "",
        " " + h.SANDBOX_RG,
    ):
        assert h.main(["rg-guard", bad]) == 1, bad


def test_cost_guard_passes_pinned_shape_and_fails_a_bigger_one() -> None:
    pinned = h.cost_estimate(h.POOL_NODES, h.POOL_NODE_VCORES, h.JOB_HOURS)
    assert pinned == 8.2  # 3*4*2.0*0.30 + 1.0; breaks if a constant moves
    assert h.main(["cost", "--nodes", "3", "--vcores", "4", "--hours", "2.0"]) == 0
    # 30 Small nodes for the same window is 73.0 > 25: the guard must say no.
    assert h.main(["cost", "--nodes", "30", "--vcores", "4", "--hours", "2.0"]) == 1
    assert h.cost_estimate(30, 4, 2.0) > h.CAP_USD


def test_condition_final_shape_has_list_guard_and_move_clause() -> None:
    c = h.condition("lake", ["rootA"])
    move = "blobs/move/action'}"
    assert move in c
    # The List fix: read exclusion is conditional on NOT a list.
    assert (
        "!(ActionMatches{'Microsoft.Storage/storageAccounts/blobServices/containers/blobs/read'} AND !(SubOperationMatches{'Blob.List'}))"
        in c
    )
    assert c.count("SubOperationMatches{'Blob.List'}") == 2
    # runAsSuperUser cannot be written for Contributor (ARM refuses it).
    assert "runAsSuperUser" not in c
    assert c.count("(") == c.count(")")


def test_condition_no_move_removes_exactly_the_move_clause() -> None:
    full = h.condition("lake", ["rootA"])
    mut = h.condition("lake", ["rootA"], no_move=True)
    assert "move/action" in full
    assert "move/action" not in mut
    # Positive pair: the mutation still carries the other four exclusions.
    for a in ("/write'", "/add/action'", "/delete'", "/read'"):
        assert a in mut
    assert len(full) - len(mut) > 0


def test_condition_sizes_straddle_the_arm_limit() -> None:
    # Commercial: compact 23 roots fit (7,968 chars final shape), 24 do not (8,271); design at 50 is 25,766.
    r23 = h.make_roots(23)
    r24 = h.make_roots(24)
    assert all(len(r) == 22 for r in r23)
    l23 = len(h.condition("m4a", r23, "compact"))
    l24 = len(h.condition("m4b", r24, "compact"))
    assert l23 <= h.ARM_CONDITION_MAX < l24, (l23, l24)
    assert 7900 <= l23 <= 8050
    assert 8200 <= l24 <= 8350
    l50 = len(h.condition("lake", h.make_roots(50), "design"))
    assert 25000 <= l50 <= 26500, l50


def test_compact_uses_list_valued_exact_match() -> None:
    c = h.condition("lake", ["a", "b"], "compact")
    assert "ForAnyOfAnyValues:StringEquals {'a','b'}" in c
    assert "StringStartsWith 'a/'" in c
    assert "StringStartsWith 'b/'" in c


# ---- teardown guard in the shell driver, run against a fake `az` ----------------------------------

import os  # noqa: E402
import shutil  # noqa: E402
import stat  # noqa: E402
import subprocess  # noqa: E402

_SH = _PATH.with_name("w0-gov-probe.sh")


def _bash() -> str | None:
    # On a Windows workstation `bash` on PATH can be the WSL relay, which cannot run a repo path.
    for cand in (r"C:\Program Files\Git\bin\bash.exe", r"C:\Program Files\Git\usr\bin\bash.exe"):
        if os.path.exists(cand):
            return cand
    return shutil.which("bash")


def _fake_az(tmp_path: Path, exists: str, tag: str) -> Path:
    log = tmp_path / "az-calls.log"
    az = tmp_path / "bin" / "az"
    az.parent.mkdir()
    az.write_text(
        "#!/usr/bin/env bash\n"
        f'echo "$*" >> "{log.as_posix()}"\n'
        'case "$1 $2" in\n'
        f'  "group exists") echo {exists} ;;\n'
        f'  "group show") echo {tag} ;;\n'
        "esac\n"
        "exit 0\n",
        newline="\n",
    )
    az.chmod(az.stat().st_mode | stat.S_IEXEC)
    return log


def _run_teardown(tmp_path: Path, script: Path, exists: str, tag: str) -> tuple[int, str]:
    log = _fake_az(tmp_path, exists, tag)
    env = dict(os.environ, PATH=str(tmp_path / "bin") + os.pathsep + os.environ["PATH"], W0_OUT=str(tmp_path / "out"))
    p = subprocess.run(
        [str(_bash()), str(script), "teardown"], env=env, capture_output=True, text=True, timeout=60, check=False
    )
    return p.returncode, log.read_text() if log.exists() else ""


@pytest.mark.skipif(_bash() is None, reason="bash required")
def test_teardown_refuses_a_non_sandbox_rg_and_never_calls_az(tmp_path: Path) -> None:
    # Mutation: the RG constant is changed to a production-looking name. The guard must exit 1 BEFORE any az call.
    src = _SH.read_text(encoding="utf-8")
    needle = f'RG="{h.SANDBOX_RG}"'
    assert needle in src  # positive: the mutation below really changes something
    mutated = tmp_path / "mut.sh"
    mutated.write_text(src.replace(needle, 'RG="rg-loom-prod"'), newline="\n")
    mutated.with_name("w0_helpers.py").write_text(_PATH.read_text(encoding="utf-8"), newline="\n")
    rc, calls = _run_teardown(tmp_path, mutated, "true", h.SANDBOX_PURPOSE_TAG)
    assert rc == 1
    assert calls == ""


@pytest.mark.skipif(_bash() is None, reason="bash required")
def test_teardown_refuses_to_delete_a_group_without_the_purpose_tag(tmp_path: Path) -> None:
    rc, calls = _run_teardown(tmp_path, _SH, "true", "something-else")
    assert rc == 1
    assert "group delete" not in calls
    assert f"group show -n {h.SANDBOX_RG}" in calls  # positive: the guard actually looked at the tag


@pytest.mark.skipif(_bash() is None, reason="bash required")
def test_teardown_exists_false_is_a_clean_readback(tmp_path: Path) -> None:
    rc, calls = _run_teardown(tmp_path, _SH, "false", "x")
    assert rc == 0
    assert "group delete" not in calls
    assert f"group exists -n {h.SANDBOX_RG}" in calls


# ---- coupling: the cap check and the real pool/job cannot drift apart ------------------------------

import re  # noqa: E402

_YML = _PATH.parents[3] / ".github" / "workflows" / "spark-id-w00-gov-probe.yml"


def test_pool_create_takes_its_shape_from_the_helper_constants() -> None:
    # Breaks if someone writes a literal `--node-count 5` into the script: the cap check
    # (`cost --pinned`) would still price POOL_NODES and the real pool would be bigger.
    src = _SH.read_text(encoding="utf-8")
    line = next(ln for ln in src.splitlines() if "--node-count" in ln)
    assert '--node-count "$(pool_shape count)"' in line
    assert '--node-size "$(pool_shape size)"' in line
    assert not re.search(r"--node-count\s+\d", src)
    assert not re.search(r"--hours\s+[\d.]+", src)  # cap check must use --pinned, not a literal window
    assert h.main(["pool-shape", "count"]) == 0


def test_job_timeout_equals_the_hours_the_cost_model_prices() -> None:
    # Breaks if the workflow timeout is raised without JOB_HOURS (or the reverse): the estimate would price a different window.
    m = re.search(r"^\s+timeout-minutes:\s*(\d+)\s+#\s*w0_helpers", _YML.read_text(encoding="utf-8"), re.M)
    assert m is not None
    assert int(m.group(1)) == round(h.JOB_HOURS * 60)
    assert h.cost_estimate(h.POOL_NODES, h.POOL_NODE_VCORES, h.JOB_HOURS) <= h.CAP_USD
