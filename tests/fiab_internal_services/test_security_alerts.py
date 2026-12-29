"""The security alerts search for text and permissions that exist."""

from __future__ import annotations

import pathlib
import re

ROOT = pathlib.Path(__file__).resolve().parents[2]
ALERTS = (ROOT / "platform/fiab/bicep/modules/admin-plane/monitoring-security-alerts.bicep").read_text(encoding="utf-8")


def test_the_sign_in_alert_reads_the_line_the_console_writes() -> None:
    source = (ROOT / "apps/fiab-console/lib/auth/tenant-boundary.ts").read_text(encoding="utf-8")
    line = re.search(r"FOREIGN_TENANT_LOG = '([^']+)'", source)
    assert line
    # Breaks if either side is reworded alone: the alert would never fire.
    assert f'"{line.group(1)}"' in ALERTS


def test_the_key_listing_pattern() -> None:
    pattern = re.search(r'matches regex @"\(\?i\)([^"]+)"', ALERTS)
    assert pattern
    listing = re.compile(pattern.group(1), re.IGNORECASE)
    # Operations that hand out keys or run code, and the names services give the same thing.
    for name in (
        "MICROSOFT.STORAGE/STORAGEACCOUNTS/LISTKEYS/ACTION",
        "MICROSOFT.STORAGE/STORAGEACCOUNTS/LISTACCOUNTSAS/ACTION",
        "MICROSOFT.CONTAINERREGISTRY/REGISTRIES/LISTCREDENTIALS/ACTION",
        "MICROSOFT.SEARCH/SEARCHSERVICES/LISTADMINKEYS/ACTION",
        "MICROSOFT.APP/CONTAINERAPPS/LISTSECRETS/ACTION",
        "MICROSOFT.DOCUMENTDB/DATABASEACCOUNTS/LISTCONNECTIONSTRINGS/ACTION",
        "MICROSOFT.LOGIC/WORKFLOWS/TRIGGERS/LISTCALLBACKURL/ACTION",
    ):
        assert listing.search(name), name
    for name in (
        "MICROSOFT.STORAGE/STORAGEACCOUNTS/WRITE",
        "MICROSOFT.WEB/SITES/CONFIG/LIST/ACTION",
        "MICROSOFT.KEYVAULT/VAULTS/KEYS/READ",
    ):
        assert not listing.search(name), name


def test_the_alerts_and_their_log_are_deployed() -> None:
    admin = (ROOT / "platform/fiab/bicep/modules/admin-plane/main.bicep").read_text(encoding="utf-8")
    root = (ROOT / "platform/fiab/bicep/main.bicep").read_text(encoding="utf-8")
    assert "'monitoring-security-alerts.bicep' = {" in admin
    assert (
        "'modules/admin-plane/activity-log-export.bicep' = [for subId in union([ subscription().subscriptionId ], dlzSubscriptionIds)"
        in root
    )
    assert "param activityLogExportEnabled bool = true" in root


def test_every_alert_has_steps_to_follow() -> None:
    runbook = (ROOT / "docs/fiab/runbooks/security-alerts.md").read_text(encoding="utf-8")
    names = re.findall(r"name: '(loom-security-[a-z-]+)'", ALERTS)
    assert len(names) == 6
    for name in names:
        assert f"`{name}`" in runbook, name
