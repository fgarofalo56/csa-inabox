#!/usr/bin/env node
/**
 * synthetic-tenant.mjs -- the ONE definition of "a synthetic tenant id" for the LHDS
 * tooling (#5629). Three families mint tenant ids, each `<prefix><12 digits>`:
 *   g1-          the G1 gate tenants
 *   fc-a- fc-b-  the FHIR CRUD probe  (.github/workflows/lhds-fhir-crud-probe.yml)
 *   dc-a- dc-b-  the DICOM probe      (.github/workflows/lhds-dicom-probe.yml)
 * The destroy guard (scripts/csa-loom/health-tenant-destroy.mjs and the destroy workflow's
 * input step) imports this; do not transcribe the pattern anywhere else. A test lifts the
 * names the probe workflows mint and proves each matches.
 *
 * CLI: `node synthetic-tenant.mjs <id>` exits 0 when <id> is synthetic, 1 otherwise.
 */
import { pathToFileURL } from 'node:url';

export const SYNTHETIC_PREFIXES = ['g1-', 'fc-a-', 'fc-b-', 'dc-a-', 'dc-b-'];
export const SYNTHETIC_TENANT_RE = new RegExp(`^(?:${SYNTHETIC_PREFIXES.join('|')})[0-9]{12}$`);
export const isSyntheticTenant = (id) => SYNTHETIC_TENANT_RE.test(String(id ?? ''));

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(isSyntheticTenant(process.argv[2]) ? 0 : 1);
}
