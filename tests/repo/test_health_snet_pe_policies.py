"""LHDS stamp private-endpoint subnet must disable PE network policies (#5898).

Azure Government rejected pe-kv and pe-acr in `snet-pe` with
PrivateEndpointCannotBeCreatedInSubnetThatHasNetworkPoliciesEnabled while the
subnet carried privateEndpointNetworkPolicies: 'Enabled' (deploy-health run
50852996195). Commercial tolerates 'Enabled', so only a Gov run shows it.

What makes each test fail (assertion-design.md):
- test_snet_pe_disables_pe_policies: the property set to 'Enabled' or
  'NetworkSecurityGroupEnabled', or deleted.
- test_block_extraction_is_not_blind: the extractor returning the wrong block
  (a renamed resource would otherwise make the first test fail on lookup, and
  a regex that grabbed another subnet would read that subnet's value).
"""

import re
from pathlib import Path

NETWORK = Path(__file__).resolve().parents[2] / "platform/fiab/bicep/modules/health/network.bicep"


def _snet_pe_block() -> str:
    text = NETWORK.read_text(encoding="utf-8")
    m = re.search(r"resource snetPe '[^']+' = \{(.*?)\n\}", text, re.S)
    assert m, "resource snetPe not found in health/network.bicep (renamed?)"
    return m.group(1)


def test_block_extraction_is_not_blind() -> None:
    block = _snet_pe_block()
    assert "name: 'snet-pe'" in block
    assert "addressPrefix: pePrefix" in block
    assert "snet-postgres" not in block


def test_snet_pe_disables_pe_policies() -> None:
    block = _snet_pe_block()
    m = re.search(r"privateEndpointNetworkPolicies:\s*'([^']*)'", block)
    assert m, "snet-pe must set privateEndpointNetworkPolicies explicitly"
    assert m.group(1) == "Disabled", f"snet-pe has {m.group(1)!r}; Gov rejects private endpoints unless Disabled"


def _zones_value(param_file: str) -> str | None:
    path = NETWORK.parents[2] / "health-params" / param_file
    m = re.search(r"^\s*useAvailabilityZones:\s*(\w+)", path.read_text(encoding="utf-8"), re.M)
    return m.group(1) if m else None


def test_usgovarizona_stamps_disable_availability_zones() -> None:
    # usgovarizona has no zones (AKS AvailabilityZoneNotSupported, run 50852996195).
    # Fails if any Gov param drops the line (value None) or sets it true.
    for f in ("gcc-high-health.bicepparam", "il5-health.bicepparam", "dod-health.bicepparam"):
        text = (NETWORK.parents[2] / "health-params" / f).read_text(encoding="utf-8")
        assert "location: 'usgovarizona'" in text, f"{f}: stamp region changed; re-derive the zones answer"
        assert _zones_value(f) == "false", (
            f"{f}: useAvailabilityZones={_zones_value(f)!r}, must be false in usgovarizona"
        )
