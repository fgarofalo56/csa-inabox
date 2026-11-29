/**
 * whatif-partial-coverage.mjs - decide whether a FAILED `az deployment ... what-if`
 * failed ONLY because Microsoft.Kusto children of a cluster that is MEASURED
 * Stopped could not be read (#5529, extends class `paused-backing-resource`).
 *
 * WHY. loom-drift-check was red on every run since 2026-07-27: ARM what-if cannot
 * enumerate `Microsoft.Kusto/clusters/principalAssignments` while the cluster is
 * auto-stopped (`adx-cluster.bicep` `enableAutoStop: true`, deliberate, #4145),
 * and the whole comparison dies with it. Waking ADX costs money and defeats
 * autostop, so the lane instead reports PARTIAL coverage: the rest of the estate
 * is compared (the workflow re-runs the what-if with `adxEnabled=false`) and the
 * excluded Kusto resources are named loudly.
 *
 * FAIL CLOSED. Partial is granted only on POSITIVE evidence, all of:
 *   1. at least one leaf ARM error was mined (an unreadable failure is not partial);
 *   2. EVERY leaf error is about Microsoft.Kusto (any other failing resource, or
 *      any leaf we cannot attribute, makes the whole failure a FAIL);
 *   3. EVERY leaf names a cluster, and that cluster is in the measured
 *      `stoppedClusters` set (a cluster whose state was unreadable is not there).
 * Anything else returns { partial: false } with the reason.
 */

// The wrapper ARM puts around the real per-resource errors. It carries no
// resource of its own, so it is not a leaf.
const WRAPPER_CODES = new Set(['multipleerrorsoccurred']);

const KUSTO_SIGNAL = /Microsoft\.Kusto|ClusterNotValidForPrincipals|Cluster is in state '/i;
// `ClusterNotValidForPrincipals on 'adx-x/console-uami-alldatabasesadmin': ...`
const CLUSTER_IN_MESSAGE = /\bon '([^'/\s]+)\//i;
// `.../providers/Microsoft.Kusto/clusters/adx-x/principalAssignments/...`
const CLUSTER_IN_TARGET = /Microsoft\.Kusto\/clusters\/([^/\s'"]+)/i;

export function isLeaf(e) {
  if (WRAPPER_CODES.has(String(e?.code ?? '').toLowerCase())) return false;
  return Boolean(String(e?.message ?? '').trim() || String(e?.target ?? '').trim());
}

export function clusterOf(e) {
  const t = String(e?.target ?? '').match(CLUSTER_IN_TARGET);
  if (t) return t[1];
  const m = String(e?.message ?? '').match(CLUSTER_IN_MESSAGE);
  return m ? m[1] : null;
}

/**
 * @param {{code:string,message:string,target:string}[]} mined  ARM errors mined from the response
 * @param {{name:string,state:string|null}[]|null} clusters    measured cluster states (null = unmeasured)
 * @returns {{partial:boolean, reason:string, excluded:string[]}}
 */
export function assessPartialCoverage(mined, clusters) {
  if (!Array.isArray(clusters)) {
    return { partial: false, reason: 'cluster state was not measured', excluded: [] };
  }
  const stopped = new Set(
    clusters.filter((c) => c && /^(Stopped|Stopping)$/.test(String(c.state))).map((c) => String(c.name).toLowerCase()),
  );
  const leaves = (mined ?? []).filter(isLeaf);
  if (leaves.length === 0) {
    return { partial: false, reason: 'no per-resource ARM error was recoverable, so nothing proves the failure is Kusto-only', excluded: [] };
  }
  const excluded = [];
  for (const e of leaves) {
    const text = `${e.code} ${e.message} ${e.target}`;
    if (!KUSTO_SIGNAL.test(text)) {
      return { partial: false, reason: `a non-Kusto resource also failed (${String(e.code)})`, excluded: [] };
    }
    const cluster = clusterOf(e);
    if (!cluster) {
      return { partial: false, reason: 'a Kusto error could not be attributed to a cluster', excluded: [] };
    }
    if (!stopped.has(cluster.toLowerCase())) {
      return { partial: false, reason: `cluster ${cluster} is not measured Stopped`, excluded: [] };
    }
    excluded.push(`${cluster}${e.target ? ` (${e.target})` : ''}: ${e.code}`);
  }
  return { partial: true, reason: 'every failing resource is a Microsoft.Kusto child of a cluster measured Stopped', excluded: [...new Set(excluded)] };
}
