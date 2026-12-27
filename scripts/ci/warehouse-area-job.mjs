#!/usr/bin/env node
// JSON handling for run-warehouse-area-probe.sh: read the console app, write the
// job spec, and put the probe's log lines back together. No network, no `az`.
//
//   node warehouse-area-job.mjs console <app.json>       prints NAME=value lines
//   node warehouse-area-job.mjs spec <out.json>          job spec from the environment
//   node warehouse-area-job.mjs result <lines.txt> <id>  prints the report; exits with the probe's code

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

const PROBE = join(dirname(fileURLToPath(import.meta.url)), 'probe-warehouse-areas.mjs');

/** What the job needs, all taken from the running console app. Throws on a gap. */
export function consoleSettings(app) {
  const p = app?.properties ?? {};
  const container = p.template?.containers?.[0] ?? {};
  const env = Object.fromEntries((container.env ?? []).map((e) => [e.name, e.value ?? '']));
  const identities = Object.entries(app?.identity?.userAssignedIdentities ?? {});
  const clientId = env.AZURE_CLIENT_ID || env.LOOM_UAMI_CLIENT_ID || '';
  const identity = identities.find(([, v]) => String(v?.clientId).toLowerCase() === clientId.toLowerCase())?.[0];
  const registry = (p.configuration?.registries ?? [])[0] ?? {};
  const out = {
    IMAGE: container.image ?? '',
    ENVIRONMENT_ID: p.environmentId ?? p.managedEnvironmentId ?? '',
    CLIENT_ID: clientId,
    IDENTITY_ID: identity ?? '',
    REGISTRY_SERVER: registry.server ?? '',
    REGISTRY_IDENTITY: registry.identity ?? '',
    SYNAPSE_WORKSPACE: env.LOOM_SYNAPSE_WORKSPACE ?? '',
    SYNAPSE_POOL: env.LOOM_SYNAPSE_DEDICATED_POOL ?? '',
    HOST_SUFFIX: env.LOOM_SYNAPSE_HOST_SUFFIX ?? '',
  };
  const missing = Object.keys(out).filter((k) => k !== 'HOST_SUFFIX' && !out[k]);
  if (missing.length) throw new Error(`the console app does not give: ${missing.join(', ')}`);
  for (const [k, v] of Object.entries(out)) {
    if (!/^[A-Za-z0-9_.:/@-]*$/.test(v)) throw new Error(`${k} holds an unexpected character`);
  }
  return out;
}

export function jobSpec(env, probeSource) {
  const need = (k) => {
    if (!env[k]) throw new Error(`${k} is not set`);
    return env[k];
  };
  const second = env.SECOND_IDENTITY_ID && env.SECOND_CLIENT_ID;
  const gov = need('BOUNDARY') === 'GCC-High';
  const suffix = env.HOST_SUFFIX || (gov ? 'sql.azuresynapse.usgovcloudapi.net' : 'sql.azuresynapse.net');
  const vars = {
    PROBE_CODE: gzipSync(probeSource).toString('base64'),
    PROBE_RUN_ID: need('PROBE_RUN_ID'),
    PROBE_MODE: env.PROBE_MODE || 'probe',
    PROBE_SQL_SERVER: `${need('SYNAPSE_WORKSPACE')}.${suffix}`,
    PROBE_SQL_DATABASE: need('SYNAPSE_POOL'),
    PROBE_TOKEN_RESOURCE: gov ? 'https://database.usgovcloudapi.net/' : 'https://database.windows.net/',
    PROBE_CLIENT_ID: need('CLIENT_ID'),
    ...(second ? { PROBE_SECOND_CLIENT_ID: env.SECOND_CLIENT_ID } : {}),
  };
  const identities = { [need('IDENTITY_ID')]: {} };
  if (second) identities[env.SECOND_IDENTITY_ID] = {};
  return {
    location: need('LOCATION'),
    identity: { type: 'UserAssigned', userAssignedIdentities: identities },
    properties: {
      environmentId: need('ENVIRONMENT_ID'),
      configuration: {
        triggerType: 'Manual',
        replicaTimeout: 1800,
        replicaRetryLimit: 0,
        manualTriggerConfig: { parallelism: 1, replicaCompletionCount: 1 },
        registries: [{ server: need('REGISTRY_SERVER'), identity: need('REGISTRY_IDENTITY') }],
      },
      template: {
        containers: [{
          name: 'probe',
          // The console image already carries Node and the `mssql` driver.
          image: need('IMAGE'),
          command: ['/bin/sh', '-c', 'echo "$PROBE_CODE" | base64 -d | gunzip > /tmp/probe.mjs && node /tmp/probe.mjs'],
          resources: { cpu: 0.5, memory: '1.0Gi' },
          env: Object.entries(vars).map(([name, value]) => ({ name, value })),
        }],
      },
    },
  };
}

/**
 * The probe numbers its lines and ends with `END exit=N`. A log that is missing
 * the end line or any number is not a result.
 */
export function readResult(text, runId) {
  const head = `LOOMPROBE|${runId}|`;
  const bySeq = new Map();
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    const m = line.startsWith(head) ? /^(\d+)\|(.*)$/.exec(line.slice(head.length)) : null;
    if (m) bySeq.set(Number(m[1]), m[2]);
  }
  const lines = [...bySeq.keys()].sort((a, b) => a - b).map((k) => bySeq.get(k));
  const last = Math.max(0, ...bySeq.keys());
  const end = /^END exit=([012])$/.exec(bySeq.get(last) ?? '');
  const complete = Boolean(end) && bySeq.size === last && last > 1;
  return { complete, exitCode: complete ? Number(end[1]) : 2, lines };
}

function main([mode, file, runId]) {
  if (mode === 'console') {
    for (const [k, v] of Object.entries(consoleSettings(JSON.parse(readFileSync(file, 'utf8'))))) console.log(`${k}=${v}`);
    return 0;
  }
  if (mode === 'spec') {
    writeFileSync(file, JSON.stringify(jobSpec(process.env, readFileSync(PROBE))));
    return 0;
  }
  if (mode === 'result') {
    const r = readResult(readFileSync(file, 'utf8'), runId);
    if (!r.complete) return 3;
    for (const line of r.lines) console.log(line);
    return r.exitCode;
  }
  console.error('usage: warehouse-area-job.mjs console|spec|result <file> [run id]');
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    console.error(`::error::${e.message}`);
    process.exitCode = 2;
  }
}
