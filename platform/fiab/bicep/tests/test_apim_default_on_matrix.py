"""Per-boundary effective-value matrix for the APIM AI gateway default-ON (WB1, #4442).

Real compiler passes, no mocks, no Azure access:

1. Each ``params/<boundary>.bicepparam`` is compiled with ``bicep build-params`` (the
   resolved ``observabilityConfig`` is what carries ``backendOverrides``).
2. The EFFECTIVE ``loomBackends`` the admin plane receives is evaluated by LIFTING, at run
   time, (a) the root ``main.bicep`` ``loomBackends: union({...}, observabilityConfig.?backendOverrides ?? {})``
   expression and (b) the two admin-plane ``aoaiApimGatewayEnabled`` / ``aoaiViaApim`` vars,
   into a ``using none`` .bicepparam (never transcribed, per assertion-design.md).

Why the root bag and not the admin-plane ``param loomBackends`` default: the root passes its
OWN ``loomBackends`` object, which REPLACES the admin-plane default, so the admin-plane
default is inert for every boundary. Flipping it ON would change no boundary (and would read
as a default-ON claim that is not true). The per-boundary lever is
``observabilityConfig.backendOverrides`` in the param file. ``dlz-attach`` targets the
landing-zone template and has no loomBackends at all.

Mutation hooks (sandbox copies only, never edit the tracked tree):
``WB1_MAIN_BICEP`` points at a scratch copy of the ROOT main.bicep (text is lifted, not
compiled); ``WB1_BUILT_DIR`` points at a directory of pre-built ``<name>.json`` outputs
(e.g. the BEFORE-change build) instead of rebuilding.

Skipped (like test_apim_ai_gateway_pool.py) when no bicep CLI is available.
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
ROOT_MAIN = Path(os.environ.get("WB1_MAIN_BICEP", BICEP_ROOT / "main.bicep"))
ADMIN_MAIN = Path(os.environ.get("WB1_ADMIN_MAIN", BICEP_ROOT / "modules" / "admin-plane" / "main.bicep"))
RBAC_BICEP = Path(os.environ.get("WB1_RBAC_BICEP", BICEP_ROOT / "modules" / "admin-plane" / "aoai-apim-rbac.bicep"))
PARAMS = BICEP_ROOT / "params"
BUILT_DIR = os.environ.get("WB1_BUILT_DIR")

ON = ["commercial", "commercial-full", "gcc", "tenant-dmlz"]
UNCHANGED_OFF = ["gcc-high", "il5", "dod"]


def _find_bicep() -> str | None:
    found = shutil.which("bicep")
    if found:
        return found
    for name in ("bicep.exe", "bicep"):
        cand = Path.home() / ".azure" / "bin" / name
        if cand.exists():
            return str(cand)
    az = shutil.which("az")
    if az:
        subprocess.run([az, "bicep", "version"], capture_output=True, check=False)
        for name in ("bicep.exe", "bicep"):
            cand = Path.home() / ".azure" / "bin" / name
            if cand.exists():
                return str(cand)
    return None


BICEP = _find_bicep()
# Skip locally with a loud reason, but NEVER in CI: a silent skip there would report a green
# matrix that measured nothing (_run fails loudly when the CLI is missing under CI).
IN_CI = bool(os.environ.get("CI"))
needs_bicep = pytest.mark.skipif(
    BICEP is None and not IN_CI,
    reason="LOCAL SKIP: bicep CLI not found, the per-boundary matrix was NOT measured (this FAILS under CI)",
)

_BUILT: dict[str, dict] = {}


def _run(args: list[str]) -> subprocess.CompletedProcess[str]:
    assert BICEP is not None, "bicep CLI not available under CI: the matrix cannot be measured"
    env = {**os.environ, "PYTHONIOENCODING": "utf-8"}
    return subprocess.run([BICEP, *args], capture_output=True, text=True, encoding="utf-8", env=env, check=False)


def _scratch() -> Path:
    root = REPO_ROOT / "temp" / "wb1-matrix-tests"
    root.mkdir(parents=True, exist_ok=True)
    return root


def _built_params(name: str) -> dict:
    """Resolved parameters of params/<name>.bicepparam (cached; one slow compile each)."""
    if name not in _BUILT:
        if BUILT_DIR:
            text = (Path(BUILT_DIR) / f"{name}.json").read_text(encoding="utf-8")
        else:
            out = Path(tempfile.mkdtemp(dir=_scratch())) / f"{name}.json"
            proc = _run(["build-params", str(PARAMS / f"{name}.bicepparam"), "--outfile", str(out)])
            assert out.exists(), f"{name}.bicepparam did not compile: {proc.stdout}{proc.stderr}"
            text = out.read_text(encoding="utf-8")
        _BUILT[name] = json.loads(text)["parameters"]
    return _BUILT[name]


def _literal(value: object) -> str:
    """JSON -> Bicep literal."""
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


def _lift_root_union() -> str:
    text = ROOT_MAIN.read_text(encoding="utf-8").replace("\r\n", "\n")
    m = re.search(
        r"^\s*loomBackends: (union\(\{.*?\}, observabilityConfig\.\?backendOverrides \?\? \{\}\))", text, re.S | re.M
    )
    assert m, "root `loomBackends: union({...}, observabilityConfig.?backendOverrides ?? {})` not found in main.bicep"
    return m.group(1)


def _lift_admin_var(name: str) -> str:
    text = ADMIN_MAIN.read_text(encoding="utf-8").replace("\r\n", "\n")
    m = re.search(rf"^var {name} = [^\n]+$", text, re.M)
    assert m, f"var {name} not found in admin-plane/main.bicep"
    return m.group(0)


def _effective(obs_cfg: dict) -> dict:
    """What the admin plane resolves for the gateway switches, given a resolved
    observabilityConfig."""
    param = Path(tempfile.mkdtemp(dir=_scratch())) / "effective.bicepparam"
    param.write_text(
        "using none\n\n"
        "var loomOrgVisualsEnabled = true\n"
        "var weaveOntologyEnabled = true\n"
        f"var observabilityConfig = {_literal(obs_cfg)}\n"
        f"var loomBackends = any({_lift_root_union()})\n"
        f"{_lift_admin_var('aoaiApimGatewayEnabled')}\n"
        f"{_lift_admin_var('aoaiViaApim')}\n"
        "param gatewayRaw = loomBackends.?aoaiGateway ?? ''\n"
        "param viaRaw = loomBackends.?aoaiViaApim ?? ''\n"
        "param gatewayEnabled = aoaiApimGatewayEnabled\n"
        "param viaEnabled = aoaiViaApim\n",
        encoding="utf-8",
    )
    proc = _run(["build-params", str(param), "--stdout"])
    assert proc.returncode == 0, f"effective-value probe did not compile: {proc.stdout}{proc.stderr}"
    p = json.loads(json.loads(proc.stdout)["parametersJson"])["parameters"]
    return {k: v["value"] for k, v in p.items()}


def _obs_cfg(name: str) -> dict:
    # deep copy: callers mutate
    return json.loads(json.dumps(_built_params(name).get("observabilityConfig", {}).get("value", {})))


@needs_bicep
class TestMatrix:
    @pytest.mark.parametrize("name", ON)
    def test_boundary_is_on(self, name: str) -> None:
        # Breaks if the param file carries no aoaiGateway/aoaiViaApim override (both
        # resolve '' / False) or sets either to anything but 'apim' / 'true'.
        eff = _effective(_obs_cfg(name))
        assert eff["gatewayRaw"] == "apim", f"{name}: aoaiGateway resolved {eff['gatewayRaw']!r}, want 'apim'"
        assert eff["viaRaw"] == "true", f"{name}: aoaiViaApim resolved {eff['viaRaw']!r}, want 'true'"
        assert eff["gatewayEnabled"] is True, eff
        assert eff["viaEnabled"] is True, eff

    @pytest.mark.parametrize("name", UNCHANGED_OFF)
    def test_wb2_boundary_stays_off(self, name: str) -> None:
        # The B1/B2 split (REFERENCE C12). Breaks if the main.bicep base object (or this
        # param file) turns the gateway or routing ON for GCC-High / IL5 / DoD, which have
        # no spend control until WB2: "gcc-high resolves aoaiGateway='apim'" fails here.
        eff = _effective(_obs_cfg(name))
        assert eff["gatewayRaw"] == "", f"{name}: aoaiGateway resolved {eff['gatewayRaw']!r}, want '' (WB2 owns it)"
        assert eff["viaRaw"] == "", f"{name}: aoaiViaApim resolved {eff['viaRaw']!r}, want '' (WB2 owns it)"
        assert eff["gatewayEnabled"] is False, eff
        assert eff["viaEnabled"] is False, eff

    def test_probe_distinguishes_on_from_off(self) -> None:
        # Positive control for the instrument: with explicit overrides the probe CAN report
        # ON, so the OFF results above are measurements, not a blind probe.
        eff = _effective({"backendOverrides": {"aoaiGateway": "apim", "aoaiViaApim": "true"}})
        assert (eff["gatewayEnabled"], eff["viaEnabled"]) == (True, True)
        assert _effective({})["gatewayEnabled"] is False

    def test_dlz_attach_has_no_gateway_switches(self) -> None:
        # dlz-attach targets the landing-zone template: no observabilityConfig, so no
        # gateway switch can reach it. Breaks if the file ever gains one (WB1 must not).
        text = (PARAMS / "dlz-attach.bicepparam").read_text(encoding="utf-8")
        assert "using '../modules/landing-zone/main.bicep'" in text
        assert not re.search(r"aoaiGateway|aoaiViaApim|backendOverrides", text), (
            "dlz-attach must not carry gateway switches"
        )

    def test_admin_plane_default_is_inert_and_stays_off(self) -> None:
        # DOCUMENTATION GUARD, not behaviour coverage: the root replaces this default, so no
        # input here changes a boundary. It pins that the default was deliberately NOT
        # flipped, so a later flip cannot pass as "default-ON".
        text = ADMIN_MAIN.read_text(encoding="utf-8")
        assert re.search(r"^\s*aoaiGateway: ''$", text, re.M)
        assert re.search(r"^\s*aoaiViaApim: ''$", text, re.M)


@needs_bicep
class TestSeparability:
    def test_routing_off_gateway_on(self) -> None:
        # Fifth build: commercial's resolved bag with ONLY aoaiViaApim turned off. Breaks if
        # turning routing off also drops the gateway (gatewayEnabled False) or if the
        # routing flag stays true (viaEnabled True).
        cfg = _obs_cfg("commercial")
        cfg.setdefault("backendOverrides", {})["aoaiViaApim"] = ""
        eff = _effective(cfg)
        assert eff["gatewayEnabled"] is True, f"gateway dropped when routing turned off: {eff}"
        assert eff["gatewayRaw"] == "apim"
        assert eff["viaEnabled"] is False, f"routing still on: {eff}"
        assert eff["viaRaw"] == "", eff

    def test_gateway_off_does_not_force_routing_flag(self) -> None:
        # The reverse: the two switches are independent in both directions.
        cfg = _obs_cfg("commercial")
        cfg.setdefault("backendOverrides", {})["aoaiGateway"] = ""
        eff = _effective(cfg)
        assert eff["gatewayEnabled"] is False, eff
        assert eff["viaEnabled"] is True, eff
