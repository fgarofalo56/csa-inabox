"""APIM capacity threading (Wave C, #4442).

``observabilityConfig.apimCapacity`` must reach ``module apim`` as ``capacity`` and default to
1 where no param file sets it. Real compiler passes, no mocks: the ``capacity:`` expression is
LIFTED from ``admin-plane/main.bicep`` at run time (never transcribed) and evaluated by
``bicep build-params`` against each boundary's resolved ``observabilityConfig``.

Values that break each test:
* a param file bag with ``apimCapacity: 2`` resolving to 1 (the module pinned at the default)
  fails ``test_bag_value_reaches_module``;
* a boundary file whose resolved capacity is not 1 fails ``test_every_boundary_resolves_to_one``
  (it pins the no-load-evidence default; change it deliberately, with the spend decision);
* the ``capacity:`` line moved out of ``module apim`` fails ``test_capacity_is_in_apim_module``.

Mutation hook (sandbox copies only): ``WC_ADMIN_MAIN`` points at a scratch copy of the
admin-plane main.bicep.

Skipped locally when no bicep CLI is available; FAILS under CI instead.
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

REPO_ROOT = Path(__file__).resolve().parents[4]
BICEP_ROOT = REPO_ROOT / "platform" / "fiab" / "bicep"
ADMIN_MAIN = Path(os.environ.get("WC_ADMIN_MAIN", BICEP_ROOT / "modules" / "admin-plane" / "main.bicep"))
PARAMS = BICEP_ROOT / "params"
BOUNDARIES = ["commercial", "commercial-full", "gcc", "gcc-high", "il5", "dod", "tenant-dmlz"]


def _find_bicep() -> str | None:
    found = shutil.which("bicep")
    if found:
        return found
    for name in ("bicep.exe", "bicep"):
        cand = Path.home() / ".azure" / "bin" / name
        if cand.exists():
            return str(cand)
    return None


BICEP = _find_bicep()
needs_bicep = pytest.mark.skipif(
    BICEP is None and not os.environ.get("CI"),
    reason="LOCAL SKIP: bicep CLI not found, APIM capacity was NOT measured (this FAILS under CI)",
)


def _run(args: list[str]) -> subprocess.CompletedProcess[str]:
    assert BICEP is not None, "bicep CLI not available under CI: capacity cannot be measured"
    env = {**os.environ, "PYTHONIOENCODING": "utf-8"}
    return subprocess.run([BICEP, *args], capture_output=True, text=True, encoding="utf-8", env=env, check=False)


def _scratch() -> Path:
    root = REPO_ROOT / "temp" / "wc-capacity-tests"
    root.mkdir(parents=True, exist_ok=True)
    return Path(tempfile.mkdtemp(dir=root))


def _apim_module_block() -> str:
    text = ADMIN_MAIN.read_text(encoding="utf-8").replace("\r\n", "\n")
    m = re.search(r"^module apim 'apim\.bicep' = .*?^}\n", text, re.S | re.M)
    assert m, "`module apim 'apim.bicep'` block not found in admin-plane/main.bicep"
    return m.group(0)


def _lift_capacity_expr() -> str:
    m = re.search(r"^\s*capacity: (.+)$", _apim_module_block(), re.M)
    assert m, "module apim passes no `capacity:` (capacity pinned at the apim.bicep default)"
    return m.group(1).strip()


def _literal(value: object) -> str:
    if isinstance(value, str):
        return "'" + value.replace("\\", "\\\\").replace("'", "\\'").replace("${", "\\${") + "'"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int):
        return str(value)
    if value is None:
        return "null"
    if isinstance(value, list):
        return "[\n" + "\n".join(_literal(v) for v in value) + "\n]"
    if isinstance(value, dict):
        return "{\n" + "\n".join(f"{_literal(k)}: {_literal(v)}" for k, v in value.items()) + "\n}"
    raise TypeError(value)


def _effective_capacity(obs_cfg: dict) -> int:
    param = _scratch() / "capacity.bicepparam"
    param.write_text(
        f"using none\n\nvar observabilityConfig = {_literal(obs_cfg)}\nparam capacity = {_lift_capacity_expr()}\n",
        encoding="utf-8",
    )
    proc = _run(["build-params", str(param), "--stdout"])
    assert proc.returncode == 0, f"capacity probe did not compile: {proc.stdout}{proc.stderr}"
    p = json.loads(json.loads(proc.stdout)["parametersJson"])["parameters"]
    return p["capacity"]["value"]


def _boundary_obs_cfg(name: str) -> dict:
    out = _scratch() / f"{name}.json"
    proc = _run(["build-params", str(PARAMS / f"{name}.bicepparam"), "--outfile", str(out)])
    assert out.exists(), f"{name}.bicepparam did not compile: {proc.stdout}{proc.stderr}"
    params = json.loads(out.read_text(encoding="utf-8"))["parameters"]
    return params.get("observabilityConfig", {}).get("value", {})


@needs_bicep
class TestApimCapacity:
    def test_capacity_is_in_apim_module(self) -> None:
        # Breaks if `capacity:` is removed from, or moved out of, `module apim`.
        assert re.search(r"^\s*capacity: ", _apim_module_block(), re.M)

    def test_bag_value_reaches_module(self) -> None:
        # Breaks if the module ignores the bag: apimCapacity 2 must resolve to 2, 5 to 5.
        assert _effective_capacity({"apimCapacity": 2}) == 2
        assert _effective_capacity({"apimCapacity": 5}) == 5

    def test_unset_defaults_to_one(self) -> None:
        # Breaks if the default drifts from the deployed single unit (a silent scale-out).
        assert _effective_capacity({}) == 1
        assert _effective_capacity({"apiplaneLlmLogs": True}) == 1

    @pytest.mark.parametrize("name", BOUNDARIES)
    def test_every_boundary_resolves_to_one(self, name: str) -> None:
        # Pins the recorded decision: no boundary has load evidence, so each stays at 1.
        # Breaks when a param file sets apimCapacity != 1 without updating this contract
        # and docs/fiab/apim-ai-gateway.md.
        assert _effective_capacity(_boundary_obs_cfg(name)) == 1, name
