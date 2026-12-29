#!/usr/bin/env node
/**
 * Security guard: a scheduled job (platform/fiab/bicep/modules/security/security-guard-job.bicep)
 * that runs every five minutes. When one of Loom's own identities does what an intruder does,
 * it removes that identity's Azure roles and stops every Loom app.
 *
 * It has no inbound endpoint and runs under its own identity in its own resource group, which
 * the Console cannot change. What to do afterwards: docs/fiab/runbooks/security-alerts.md.
 *
 * The alerts read the "[guard]" lines, so keep their wording: monitoring-security-alerts.bicep.
 * A failed check exits 1 and never blocks.
 */
import { DefaultAzureCredential } from '@azure/identity';
import { buildRules, parseIdentities, parseMode, toFindings, DEFAULT_SECRET_LIMIT, type Finding } from './guard-core';
import { resolveSameOriginUrl } from './same-origin-url';

const cred = new DefaultAzureCredential();
const APPS_API = '2026-01-01';
const ROLES_API = '2022-04-01';

function env(name: string): string {
  const v = (process.env[name] || '').trim();
  if (!v) throw new Error(`${name} is not set`);
  return v;
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

async function call(method: string, url: string, resource: string, body?: unknown): Promise<any> {
  for (let attempt = 1; ; attempt++) {
    const token = await cred.getToken(`${resource}/.default`);
    const res = await fetch(url, {
      method,
      headers: { authorization: `Bearer ${token.token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    const text = await res.text();
    if (res.ok) return text ? JSON.parse(text) : {};
    if (attempt >= 4 || (res.status !== 429 && res.status < 500)) {
      throw new Error(`${method} ${new URL(url).pathname}: ${res.status} ${text.slice(0, 200)}`);
    }
    await new Promise((r) => setTimeout(r, attempt * 3000));
  }
}

async function listAll(url: string, arm: string): Promise<any[]> {
  const out: any[] = [];
  let next: string | undefined = url;
  while (next) {
    const page: any = await call('GET', next, arm);
    out.push(...(page.value || []));
    // The link comes from a response body; the token goes only to the same service.
    next = page.nextLink ? resolveSameOriginUrl(page.nextLink, arm, 'the ARM token') : undefined;
  }
  return out;
}

/** Runs every step even when one fails, and returns the failures. */
async function each<T>(items: T[], step: (item: T) => Promise<unknown>): Promise<string[]> {
  const done = await Promise.allSettled(items.map(step));
  return done.flatMap((r) => (r.status === 'rejected' ? [message(r.reason)] : []));
}

async function removeRoles(id: string, arm: string, sub: string): Promise<string[]> {
  const filter = encodeURIComponent(`principalId eq '${id}'`);
  const all = await listAll(
    `${arm}/subscriptions/${sub}/providers/Microsoft.Authorization/roleAssignments?api-version=${ROLES_API}&$filter=${filter}`,
    arm,
  );
  const own = all.filter((a) => String(a.properties?.principalId).toLowerCase() === id);
  // The record of what the identity could reach.
  for (const a of own) console.log(`[guard] removing role ${a.properties.roleDefinitionId} of ${id} on ${a.properties.scope}`);
  const bad = await each(own, (a) => call('DELETE', `${arm}${a.id}?api-version=${ROLES_API}`, arm));
  console.log(`[guard] removed ${own.length - bad.length} of ${own.length} roles of ${id}`);
  return bad;
}

async function stopApps(group: string, arm: string): Promise<string[]> {
  const apps = await listAll(`${arm}${group}/providers/Microsoft.App/containerApps?api-version=${APPS_API}`, arm);
  const bad = await each(apps, (a) => call('POST', `${arm}${a.id}/stop?api-version=${APPS_API}`, arm));
  console.log(`[guard] stopped ${apps.length - bad.length} of ${apps.length} apps in ${group.split('/').pop()}`);
  return bad;
}

async function main(): Promise<number> {
  const arm = env('LOOM_ARM_ENDPOINT').replace(/\/+$/, '');
  const logs = env('LOOM_LOG_ANALYTICS_ENDPOINT').replace(/\/+$/, '');
  const workspace = env('LOOM_LOG_ANALYTICS_WORKSPACE_ID');
  const sub = env('LOOM_SUBSCRIPTION_ID');
  const groups = env('LOOM_GUARD_APP_GROUPS').split(',').map((s) => s.trim()).filter(Boolean);
  const ids = parseIdentities(process.env.LOOM_GUARD_IDENTITIES);
  const mode = parseMode(process.env.LOOM_GUARD_MODE);
  const limit = Number(process.env.LOOM_GUARD_SECRET_LIMIT) || DEFAULT_SECRET_LIMIT;

  const findings: Finding[] = [];
  const errors = await each(buildRules(ids, limit), async (rule) => {
    const res = await call('POST', `${logs}/v1/workspaces/${workspace}/query`, logs, { query: rule.query });
    const t = res.tables?.[0];
    if (!t || res.error) throw new Error(`${rule.name}: incomplete answer`);
    findings.push(...toFindings(rule, t.columns.map((c: any) => c.name), t.rows, ids));
  });
  for (const e of errors) console.error(`[guard] CHECK FAILED ${e}`);
  for (const f of findings) {
    console.error(`[guard] ATTACK SIGN ${f.rule}: Loom identity ${f.principalId} ${f.what} (${f.detail})`);
  }

  if (findings.length && mode === 'block') {
    // Roles first: that also stops a stolen token, which works without the apps.
    const roleErrors = await each([...new Set(findings.map((f) => f.principalId))], async (id) => {
      const bad = await removeRoles(id, arm, sub);
      if (bad.length) throw new Error(bad.join('; '));
    });
    const appErrors = await each(groups, async (g) => {
      const bad = await stopApps(g, arm);
      if (bad.length) throw new Error(bad.join('; '));
    });
    const failures = [...roleErrors, ...appErrors];
    for (const e of failures) console.error(`[guard] BLOCK INCOMPLETE ${e}`);
    if (!failures.length) console.error('[guard] BLOCKED: Loom is stopped');
    return failures.length ? 1 : 0;
  }
  if (errors.length) return 1;
  // The silent-guard alert fires when this line stops coming.
  console.log(`[guard] pass complete: ${ids.length} identities, ${findings.length} signs, mode ${mode}`);
  return 0;
}

main().then(
  (code) => process.exit(code),
  (e: unknown) => {
    console.error(`[guard] CHECK FAILED ${message(e)}`);
    process.exit(1);
  },
);
