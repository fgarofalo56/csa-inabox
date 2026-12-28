#!/usr/bin/env node
// JSON handling for list-risingwave-objects.sh: read the live engine app, write
// the throwaway job spec, and turn its log lines into a report. No network, no `az`.
//
//   node risingwave-objects-job.mjs app  <app.json>        prints NAME=value lines
//   node risingwave-objects-job.mjs spec <out.json>        job spec from the environment
//   node risingwave-objects-job.mjs result <lines> <id>    report; 0 listed, 2 unknown, 3 incomplete log
//
// COUNTS ONLY in the report. Actions logs of this repository are public, and a name
// can tell who the data is about. The names stay in the Log Analytics workspace of
// the estate, in the lines that start with RWLIST and the run id. A definition can
// hold a credential, so no query here reads a definition column.

import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const SECRET_NAME = 'risingwave-root-password';
export const KINDS = Object.freeze({
  rw_materialized_views: 'materialized view',
  rw_sources: 'source',
  rw_sinks: 'sink',
  rw_tables: 'table',
  rw_views: 'view',
});

/**
 * Runs in the job under POSIX sh with the engine image's psql. Every line it
 * prints is numbered; a stage that fails prints UNKNOWN and stops. psql's own
 * error text is never printed.
 */
export const JOB_SCRIPT = [
  'seq=0',
  'say() { seq=$((seq+1)); printf "RWLIST|%s|%s|%s\\n" "$RUN" "$seq" "$1"; }',
  'stop() { say "UNKNOWN|$1"; say END; exit 0; }',
  'q() { PGDATABASE="$1" PGCONNECT_TIMEOUT=30 psql -h "$RW_HOST" -p "$RW_PORT" -U root -w -A -t -F "|" -v ON_ERROR_STOP=1 -c "$2" >"$3" 2>/dev/null; }',
  'SYS="\'rw_catalog\',\'pg_catalog\',\'information_schema\'"',
  'q dev "SELECT name FROM rw_catalog.rw_databases ORDER BY name" /tmp/dbs || stop "connect or list databases, psql exit $?"',
  'q dev "SELECT count(*) FROM rw_catalog.rw_databases" /tmp/n || stop "count databases, psql exit $?"',
  'say "DATABASES|$(cat /tmp/n)"',
  'while IFS= read -r db; do',
  '  say "DB|$db"',
  `  for rel in ${Object.keys(KINDS).join(' ')}; do`,
  '    FROM="FROM rw_catalog.$rel x LEFT JOIN rw_catalog.rw_schemas s ON s.id = x.schema_id WHERE COALESCE(s.name, \'\') NOT IN ($SYS)"',
  '    q "$db" "SELECT count(*) $FROM" /tmp/n </dev/null || stop "count $rel, psql exit $?"',
  '    q "$db" "SELECT COALESCE(s.name, \'\'), x.name $FROM ORDER BY 1, 2" /tmp/rows </dev/null || stop "list $rel, psql exit $?"',
  '    say "COUNT|$rel|$(cat /tmp/n)"',
  '    while IFS= read -r row; do say "NAME|$rel|$row"; done </tmp/rows',
  '  done',
  'done </tmp/dbs',
  'say END',
].join('\n');

const SAFE_VALUE = /^[A-Za-z0-9_.:/@-]*$/;

/** What the job needs, all taken from the live engine app. Throws on a gap. */
export function appSettings(app) {
  const p = app?.properties ?? {};
  const container = p.template?.containers?.[0] ?? {};
  const ingress = p.configuration?.ingress ?? {};
  const secret = (p.configuration?.secrets ?? []).find((s) => s.name === SECRET_NAME) ?? {};
  const registry = (p.configuration?.registries ?? [])[0] ?? {};
  const out = {
    IMAGE: container.image ?? '',
    ENVIRONMENT_ID: p.environmentId ?? p.managedEnvironmentId ?? '',
    REGISTRY_SERVER: registry.server ?? '',
    REGISTRY_IDENTITY: registry.identity ?? '',
    SECRET_URL: secret.keyVaultUrl ?? '',
    SECRET_IDENTITY: secret.identity ?? '',
    RW_HOST: ingress.fqdn ?? '',
    RW_PORT: String(ingress.exposedPort || ingress.targetPort || ''),
  };
  const missing = Object.keys(out).filter((k) => !out[k]);
  if (missing.length) throw new Error(`the engine app does not give: ${missing.join(', ')}`);
  for (const [k, v] of Object.entries(out)) {
    if (!SAFE_VALUE.test(v)) throw new Error(`${k} holds an unexpected character`);
  }
  return out;
}

export function jobSpec(env) {
  const need = (k) => {
    if (!env[k]) throw new Error(`${k} is not set`);
    return env[k];
  };
  const identities = { [need('REGISTRY_IDENTITY')]: {}, [need('SECRET_IDENTITY')]: {} };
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
        registries: [{ server: need('REGISTRY_SERVER'), identity: env.REGISTRY_IDENTITY }],
        secrets: [{ name: SECRET_NAME, keyVaultUrl: need('SECRET_URL'), identity: env.SECRET_IDENTITY }],
      },
      template: {
        containers: [{
          name: 'list',
          // The engine's own image, for psql. `command` replaces its entrypoint,
          // so no second engine is started.
          image: need('IMAGE'),
          command: ['/bin/sh', '-c', JOB_SCRIPT],
          resources: { cpu: 0.5, memory: '1.0Gi' },
          env: [
            { name: 'RUN', value: need('RUN_ID') },
            { name: 'RW_HOST', value: need('RW_HOST') },
            { name: 'RW_PORT', value: need('RW_PORT') },
            { name: 'PGPASSWORD', secretRef: SECRET_NAME },
          ],
        }],
      },
    },
  };
}

/** An object name is user text going into a public log that obeys workflow commands. */
export function safeName(s) {
  return String(s)
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '?')
    .replace(/:(?=:)/g, ': ')
    .replace(/#(?=#\[)/g, '# ');
}

/**
 * A log with a missing line is incomplete (3). A complete log is a listing only
 * when every database reported all five kinds and every count matches its names.
 * Anything else is UNKNOWN (2), never "no objects".
 */
export function readResult(text, runId) {
  const head = `RWLIST|${runId}|`;
  const bySeq = new Map();
  for (const raw of String(text).split(/\r?\n/)) {
    const m = raw.startsWith(head) ? /^(\d+)\|(.*)$/.exec(raw.slice(head.length)) : null;
    if (m) bySeq.set(Number(m[1]), m[2]);
  }
  const last = Math.max(0, ...bySeq.keys());
  if (bySeq.get(last) !== 'END' || bySeq.size !== last) return { exitCode: 3, lines: [] };

  const unknown = (why) => ({ exitCode: 2, lines: [`UNKNOWN: ${why}. This is NOT a statement that there are no saved objects.`] });
  let expected = null;
  const dbs = [];
  for (let i = 1; i < last; i++) {
    const [tag, ...rest] = bySeq.get(i).split('|');
    if (tag === 'UNKNOWN') return unknown(`the engine could not be read (${safeName(rest.join('|'))})`);
    if (tag === 'DATABASES') expected = Number(rest[0]);
    else if (tag === 'DB') dbs.push({ name: rest.join('|'), kinds: new Map() });
    else if (tag === 'COUNT' && dbs.length) dbs.at(-1).kinds.set(rest[0], { count: Number(rest[1]), names: [] });
    else if (tag === 'NAME' && dbs.length && dbs.at(-1).kinds.has(rest[0])) {
      const [kind, schema, ...name] = rest;
      dbs.at(-1).kinds.get(kind).names.push(`${schema}.${name.join('|')}`);
    } else return unknown('the job printed a line this reader does not understand');
  }
  if (!Number.isInteger(expected) || expected < 1 || dbs.length !== expected) {
    return unknown(`${dbs.length} database(s) were read and the engine reported ${expected ?? 'no number'}`);
  }

  const lines = [];
  let total = 0;
  for (const [i, db] of dbs.entries()) {
    lines.push(`database ${i + 1} of ${dbs.length}`);
    for (const [rel, label] of Object.entries(KINDS)) {
      const got = db.kinds.get(rel);
      if (!got) return unknown(`the ${label}s of one database were not read`);
      if (got.names.length !== got.count) {
        return unknown(`${got.names.length} ${label} name(s) were read and the engine reported ${got.count}`);
      }
      total += got.count;
      lines.push(`  ${label}s: ${got.count}`);
    }
  }
  lines.push(`LISTED: ${total} saved object(s) in ${dbs.length} database(s).`);
  if (total) lines.push(`Their names are not printed here. Read them in Log Analytics: lines that start with RWLIST|${runId}|`);
  return { exitCode: 0, lines };
}

function main([mode, file, runId]) {
  if (mode === 'app') {
    for (const [k, v] of Object.entries(appSettings(JSON.parse(readFileSync(file, 'utf8'))))) console.log(`${k}=${v}`);
    return 0;
  }
  if (mode === 'spec') {
    writeFileSync(file, JSON.stringify(jobSpec(process.env)));
    return 0;
  }
  if (mode === 'result') {
    const r = readResult(readFileSync(file, 'utf8'), runId);
    for (const line of r.lines) console.log(line);
    return r.exitCode;
  }
  console.error('usage: risingwave-objects-job.mjs app|spec|result <file> [run id]');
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
