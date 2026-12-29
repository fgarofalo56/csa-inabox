import { detectLoomCloud } from '@/lib/azure/cloud-endpoints';

// The Synapse Studio dev-plane host is sovereign-cloud aware and AUTO-DERIVED
// from detectLoomCloud() — identical to synapse-artifacts-client.ts so the Livy
// Spark-batch submit path (Spark job definition Run) and the artifact CRUD path
// resolve to the SAME host in every boundary. Commercial / GCC run on
// `dev.azuresynapse.net`; GCC-High / IL5 / DoD run on the Azure Government host
// `dev.azuresynapse.usgovcloudapi.net`. Without this split a Gov deployment's
// Livy submit silently hits the Commercial host and 401s on the wrong token
// audience. An explicit env override (AZURE_SYNAPSE_DEV_HOST_SUFFIX) still wins
// for clouds we don't enumerate (e.g. China: `dev.azuresynapse.azure.cn`). Only
// the host (and so the token audience) changes across clouds.
export function synapseDevHostSuffix(): string {
  const override = process.env.AZURE_SYNAPSE_DEV_HOST_SUFFIX;
  if (override) return override.replace(/^\.+/, '').replace(/\/+$/, '');
  const cloud = detectLoomCloud();
  return cloud === 'GCC-High' || cloud === 'DoD'
    ? 'dev.azuresynapse.usgovcloudapi.net'
    : 'dev.azuresynapse.net';
}
