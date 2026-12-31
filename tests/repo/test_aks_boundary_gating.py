"""An AKS boundary has no Container Apps environment, so nothing may ask for one.

container-platform.bicep outputs caeId = '' when containerPlatform is 'aks'. A module
that receives that id without requiring containerApps deploys against an empty
environment id and fails the whole admin-plane deployment.

What makes these fail:
  - test_every_cae_consumer...: drop `containerPlatform == 'containerApps'` from the
    condition (or from a var it uses) of any module that is passed caeId/caeName.
    udfRuntime and dabRuntime were in that state until IL5 moved to AKS.
  - test_il5_runs_on_aks: set il5.bicepparam back to 'containerApps' (decision D5).
"""

import re
from pathlib import Path

BICEP = Path(__file__).resolve().parents[2] / "platform" / "fiab" / "bicep"
BLOCK = re.compile(r"^(?:module|resource) (\w+) '[^']+' = (if \(.*?\) )?[\[{](.*?)^[}\]]", re.M | re.S)


def _expand(expr: str, variables: dict[str, str], depth: int = 0) -> str:
    if depth > 6:
        return expr
    return re.sub(
        r"\b\w+\b",
        lambda m: f"({_expand(variables[m[0]], variables, depth + 1)})" if m[0] in variables else m[0],
        expr,
    )


def test_every_cae_consumer_requires_container_apps() -> None:
    src = (BICEP / "modules" / "admin-plane" / "main.bicep").read_text(encoding="utf-8").replace("\r\n", "\n")
    variables = dict(re.findall(r"^var (\w+) = (.+(?:\n  .+)*)", src, re.M))
    consumers = [
        (name, cond)
        for name, cond, body in BLOCK.findall(src)
        if re.search(r"containerPlatformModule\.outputs\.(caeId|caeName)", body)
    ]
    # Positive control: the parser still sees the population (35 on 2026-12-31).
    assert len(consumers) >= 30, f"only {len(consumers)} consumers found; the parser no longer matches main.bicep"
    ungated = [
        name for name, cond in consumers if "containerPlatform == 'containerApps'" not in _expand(cond, variables)
    ]
    assert ungated == []


def test_il5_runs_on_aks() -> None:
    src = (BICEP / "params" / "il5.bicepparam").read_text(encoding="utf-8")
    assert re.search(r"^param containerPlatform = 'aks'\s*$", src, re.M)
