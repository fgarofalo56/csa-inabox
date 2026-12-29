/**
 * Honest config gate for the workspace-level Databricks routes. Returns the
 * exact missing env var so each BFF route can 503 with a precise MessageBar
 * (`code: 'not_configured'`) instead of a generic 500. Returns null when the
 * workspace hostname is set. Mirrors synapseConfigGate / the ADF factory gate.
 */
export function databricksConfigGate(): { missing: string } | null {
  if (!process.env.LOOM_DATABRICKS_HOSTNAME) return { missing: 'LOOM_DATABRICKS_HOSTNAME' };
  return null;
}
