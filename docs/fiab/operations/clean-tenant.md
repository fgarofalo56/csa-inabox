# Clean tenant — purge test / tutorial workspace debris

CSA Loom's UAT and tutorial-capture suites create one throwaway workspace per
app or item to keep runs isolated (names like `uat-app-supercharge-bronze-…`,
`tut-notebook-…`, `supercharge-…`). Two suites historically skipped teardown,
so hundreds of these accumulate and pollute the **Workspaces** page, the
`/browse` item counts, the app-install **workspace-picker**, and Copilot
answers. Before you show or hand off a tenant, purge them.

Two layers keep a tenant clean:

1. **Prevention** — the UAT suites now delete every workspace they mint at suite
   end (`test.afterAll` → `cleanupWorkspaces`, see `apps/fiab-console/e2e/_lib/uat.ts`).
   Fresh runs no longer leave debris. This section covers cleaning up what
   *already* accumulated, or debris created by an older harness.
2. **Purge** — `scripts/csa-loom/purge-test-workspaces.sh` sweeps the Cosmos
   `loom` database directly.

## Why a script (and not the in-app bulk-delete)

The in-app **Workspaces** bulk action starts from the workspaces the signed-in
user can see. The script reads the Cosmos `workspaces` container across every
partition, so it also finds the debris UAT created under its automation
identity. The delete itself still goes through the console API
(`POST /api/workspaces/bulk-delete` with `cascade: true`), so the route's access
checks apply: a workspace the automation identity does not own is refused
unless that identity holds the Admin role on it. The dry-run prints
`owned-by-purge-identity` for each workspace.

## What it deletes

Each selected workspace, its items, and the Azure backends the cascade tears
down from each item's provisioning receipt (see
`apps/fiab-console/lib/azure/resource-teardown.ts`). Logic apps have no teardown
client and are left in place.

## Prerequisites

- `az login` as a principal holding **Cosmos DB Built-in Data Reader** on the
  Cosmos account and **Reader** on the subscriptions that hold the backends.
- `az`, Node 20+, and any Python 3 (standard library only).
- For `--apply`: `LOOM_URL`, `SESSION_SECRET` and `LOOM_AUTOMATION_OID`.

## Dry-run (default)

Nothing is deleted without `--apply`:

```bash
./scripts/csa-loom/purge-test-workspaces.sh --account <cosmos-acct>
# or with an explicit endpoint:
LOOM_COSMOS_ENDPOINT=https://<acct>.documents.azure.com:443/ \
  ./scripts/csa-loom/purge-test-workspaces.sh
```

It prints the counts, then one line per selected workspace: name, id, age, the
event hubs and Stream Analytics jobs a cascade would remove, and the logic apps
that would be left behind. A kind that could not be listed shows `UNKNOWN` and
the run exits non-zero.

To list backends whose workspace or item no longer exists (report only, nothing
is deleted from it):

```bash
node scripts/csa-loom/purge-inventory.mjs orphans --account <cosmos-acct> --resource-group <rg>
```

The scheduled workflow `loom-uat-purge` runs both, dry-run only, on Commercial.
Government clouds are not covered by the workflow.

## Apply

```bash
./scripts/csa-loom/purge-test-workspaces.sh --account <cosmos-acct> --apply        # interactive confirm
./scripts/csa-loom/purge-test-workspaces.sh --account <cosmos-acct> --apply --yes  # CI
```

A non-zero exit means at least one workspace was not deleted; each is named with
the route's reason.

## The match pattern

The default is deliberately narrow and anchored at the start of the name:

```
^(uat-|tut-|supercharge-)
```

Override it with `--pattern` (or `PURGE_PATTERN`), for example
`--pattern '^uat-app-'`. Only workspaces at least `--min-age-hours` old
(default 6) are selected.

Keep the pattern anchored (`^`) so it never matches a real workspace whose name
merely *contains* one of these words.

## Verify

After `--apply`, confirm the tenant is clean:

1. **Console** — open **Workspaces** and `/browse`; the `uat-app-*` / `tut-*` /
   `supercharge-*` rows are gone and the counts drop to the real inventory.
2. **Re-run the script in dry-run** — it should report `Nothing to purge`.
3. **Install a fresh app** — the workspace-picker no longer lists throwaway
   workspaces.

## Note on workspace counts

The **Workspaces** page and `/browse` show an **owner-scoped** count (`/api/workspaces`,
your own partition), while **Admin → Workspaces** shows a **tenant-wide**
cross-partition count (`/api/admin/workspaces`). When workspaces exist under more
than one owner (exactly what UAT produces), these two numbers legitimately
differ. Purging the debris collapses both toward the real inventory. See the
rel-T09c PR for the full diagnosis.
