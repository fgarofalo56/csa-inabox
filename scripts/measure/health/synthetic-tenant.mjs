#!/usr/bin/env node
/**
 * synthetic-tenant.mjs -- the ONE definition of "a synthetic tenant id" for the LHDS
 * tooling (#5629). Five families mint tenant ids, each `<prefix><12 digits>`:
 *   g1-          the G1 gate tenants
 *   fc-a- fc-b-  the FHIR CRUD probe  (.github/workflows/lhds-fhir-crud-probe.yml)
 *   dc-a- dc-b-  the DICOM probe      (.github/workflows/lhds-dicom-probe.yml)
 *   ms-a- ms-b-  the LHDS measurement session (same workflow, mode=measure; writes scratch triggers and blob tiers, so only on these)
 *   ep-a- ep-b-  the edge probe       (.github/workflows/lhds-edge-probe.yml, #5691)
 * The prefix LIST lives in apps/loom-health-cp/src/jobs/synthetic-tenant-prefixes.json, shared
 * with the control plane, which gives these tenants the cheaper 2048-bit keys on Commercial
 * (#5691, src/jobs/tenant-key-size.ts). The destroy guard (scripts/csa-loom/health-tenant-destroy.mjs
 * and the destroy workflow's input step) imports this; do not transcribe the pattern anywhere else.
 * A test lifts the names the probe workflows mint and proves each matches.
 *
 * CLI: `node synthetic-tenant.mjs <id>` exits 0 when <id> is synthetic, 1 otherwise.
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// Read, not `import ... with { type: 'json' }`: the probe runners pin Node 20, where JSON modules print an
// ExperimentalWarning on stderr.
export const SYNTHETIC_PREFIXES = JSON.parse(
  readFileSync(new URL('../../../apps/loom-health-cp/src/jobs/synthetic-tenant-prefixes.json', import.meta.url), 'utf8'),
);
export const SYNTHETIC_TENANT_RE = new RegExp(`^(?:${SYNTHETIC_PREFIXES.join('|')})[0-9]{12}$`);
export const isSyntheticTenant = (id) => SYNTHETIC_TENANT_RE.test(String(id ?? ''));

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(isSyntheticTenant(process.argv[2]) ? 0 : 1);
}
