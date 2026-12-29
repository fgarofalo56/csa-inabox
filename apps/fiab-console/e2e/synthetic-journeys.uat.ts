/**
 * Synthetic user-journey monitoring slice (V1 — loom-next-level WS-V #1).
 *
 * Six REAL end-to-end journeys run against the LIVE deployment every 15 min by
 * the scheduled in-VNet `loom-synthetic-monitor` Container App Job
 * (e2e/run-synthetic.mjs → run-uat-unattended.mjs, UAT_PROJECT=journey,
 * UAT_GREP="synthetic"). Two auth paths so the monitor is NOT blind to broken
 * login the way minted-session-only monitoring was on 2026-07-19:
 *
 *   1. Minted-session path (mintSession()) — J2–J6 exercise the real BFF +
 *      Azure backends without MFA. Proves the APP works.
 *   2. TRUE MSAL login probe (J1, _lib/msal-login.ts) — drives /auth/sign-in →
 *      Entra authorize → /auth/callback with the SYNTHETIC_LOGIN_* automation
 *      credential and asserts the REAL callback minted a loom_session cookie.
 *      Proves SIGN-IN works (the AADSTS7000215 class). Credential absent →
 *      honest 'skip' verdict, never a fail.
 *
 * GATE SEMANTICS (identical to ten-journey.uat.ts / run-uat-unattended.mjs):
 * pass = expected 2xx + shape; gate = honest infra/authz gate (503/403/404/
 * 401/429 or a structured not-configured body) — never fails the run; fail =
 * real code bug only (records a CRASH=[journey] verdict → realFail → exit 1
 * → the workflow fires the shared action group + dedup issue).
 *
 * DISPOSABLE STATE: seeds ONE `synthetic-journey-*` workspace and removes it
 * in afterAll via cleanupWorkspaces(). Verdicts land in verdicts.ndjson
 * (recordVerdict) and are uploaded to Blob (LOOM_UAT_RESULTS_ACCOUNT/
 * CONTAINER) under uat-runs/synthetic/<runId>/ for the Health & Reliability
 * hub's Journeys tab (/api/admin/synthetic-runs).
 *
 * Run in-VNet:  node e2e/run-synthetic.mjs
 * Enumerate:    pnpm exec playwright test e2e/synthetic-journeys.uat.ts --list
 */
import {
  test,
  expect,
  request as playwrightRequest,
  type APIRequestContext,
  type APIResponse,
} from '@playwright/test';
import { BASE, mintSession, recordVerdict, cleanupWorkspaces, signIn, captureFailures, REAUTH_BEACONS, realConsoleErrors, reauthGatedErrors, isReauthGate } from './_lib/uat';
import { loginViaMsal } from './_lib/msal-login';
import { classifyWarehouseQuery, readPauseRecord, type EstatePauseReading } from '../lib/estate/estate-paused-recognition';
import { resolveMonitorTenantId } from './_lib/monitor-tenant';

// Serial — the journeys share one seeded workspace and ordered teardown.
test.describe.configure({ mode: 'serial' });

let api: APIRequestContext;
let workspaceId = '';
/** #5691: the console's estate pause record, read once at suite start. */
let estate: EstatePauseReading = { kind: 'unknown', note: 'estate pause state unknown (not read)' };
const createdWorkspaces: string[] = [];

// ── helpers (ten-journey semantics) ──────────────────────────────────────────

async function safeJson(res: APIResponse): Promise<any> {
  try { return await res.json(); } catch { return null; }
}

function trunc(v: unknown): string {
  return JSON.stringify(v ?? '').slice(0, 200);
}

/** Honest-gate classifier — the code ran and returned a structured, documented
 * "this environment isn't wired for X" answer; not a crash. */
function gateFor(status: number, body: any): string | null {
  const s = trunc(body).toLowerCase();
  if (status === 503 || status === 501) return `infra-gate ${status}: ${body?.code || body?.error || ''}`;
  if (status === 403) return `authz-gate ${status}: ${body?.code || body?.error || ''}`;
  if (status === 404) return `not-found ${status} (optional item/infra)`;
  if (status === 429) return `rate-limited ${status}`;
  if (status === 401) return `reauth-gate ${status} (minted session, no MSAL cache)`;
  if (/not configured|not provisioned|missing|no .*workspace|not available|no_aoai|reauth|disabled|gated/.test(s)) {
    return `honest gate: ${body?.error || body?.hint || body?.code || ''}`;
  }
  return null;
}

type Outcome = 'pass' | 'gate' | 'skip' | 'fail';
interface JourneyResult { outcome: Outcome; note: string }

/** Run one journey, record its gate-aware verdict; fail Playwright only on a
 * REAL code failure (CRASH=[…] → realFail in the unattended runner). */
async function journey(name: string, fn: () => Promise<JourneyResult>): Promise<void> {
  let outcome: Outcome;
  let note: string;
  const started = Date.now();
  try {
    const r = await fn();
    outcome = r.outcome;
    note = r.note;
  } catch (e: any) {
    outcome = 'fail';
    note = `CRASH: ${e?.message || e}`;
  }
  recordVerdict({
    surface: `synthetic:${name}`,
    feature: name,
    verdict: outcome === 'pass' ? 'A' : outcome === 'fail' ? 'F' : 'B',
    status: outcome === 'fail' ? 'fail' : outcome === 'skip' ? 'skip' : 'pass',
    notes: outcome === 'fail' ? `CRASH=[${name}] ${note}` : `${outcome.toUpperCase()}: ${note}`,
    durationMs: Date.now() - started,
  });
  expect(outcome, `${name} → ${note}`).not.toBe('fail');
}

async function createItem(itemType: string, displayName: string): Promise<string> {
  const res = await api.post(`/api/workspaces/${workspaceId}/items`, {
    data: { itemType, displayName },
  });
  const body = await safeJson(res);
  if (!res.ok() || !body?.id) {
    throw new Error(`create ${itemType} failed: ${res.status()} ${trunc(body)}`);
  }
  return body.id as string;
}

// ── suite setup / teardown ────────────────────────────────────────────────────

test.beforeAll(async () => {
  api = await playwrightRequest.newContext({
    baseURL: BASE,
    extraHTTPHeaders: { cookie: `loom_session=${mintSession()}` },
  });
  // Seed the ONE disposable workspace (synthetic-journey-* namespace; `default`
  // domain is the built-in fallback — t158 requires a domain binding).
  const res = await api.post('/api/workspaces', {
    data: { name: `synthetic-journey-${Date.now()}`, domain: 'default' },
  });
  const body = await safeJson(res);
  if (!res.ok() || !body?.id) {
    throw new Error(`seed workspace failed: ${res.status()} ${trunc(body)}`);
  }
  workspaceId = body.id;
  createdWorkspaces.push(workspaceId);
  // #5691: read the pause record ONCE. Anything short of an explicit answer stays `unknown`,
  // which excuses nothing. The session needs the tenant `tid`, or the console reads the wrong
  // partition and answers "not paused" (see e2e/_lib/monitor-tenant.ts).
  estate = await readEstatePause();
  // eslint-disable-next-line no-console
  console.log(`[synthetic] estate: ${estate.kind} (${estate.note})`);
});

async function readEstatePause(): Promise<EstatePauseReading> {
  const tenant = await resolveMonitorTenantId(process.env);
  if (!tenant.ok) return { kind: 'unknown', note: `estate pause state unknown (${tenant.reason})` };
  let ctx: APIRequestContext | undefined;
  try {
    ctx = await playwrightRequest.newContext({
      baseURL: BASE,
      extraHTTPHeaders: { cookie: `loom_session=${mintSession({ tid: tenant.tid })}` },
    });
    const res = await ctx.get('/api/estate/paused', { timeout: 10_000 });
    return readPauseRecord(res.status(), await safeJson(res));
  } catch (e: any) {
    return { kind: 'unknown', note: `estate pause state unknown (${String(e?.message || e).split('\n')[0]})` };
  } finally {
    await ctx?.dispose().catch(() => {});
  }
}

test.afterAll(async () => {
  await cleanupWorkspaces(createdWorkspaces);
  await api?.dispose().catch(() => {});
});

// ── the six journeys ──────────────────────────────────────────────────────────

test('synthetic J1 — login (TRUE MSAL authorize-code path)', async ({ browser }) => {
  await journey('login-msal', async () => {
    // FRESH context — zero pre-minted cookies, so any loom_session that appears
    // was minted by the REAL /auth/callback (not our test mint).
    const ctx = await browser.newContext();
    try {
      const r = await loginViaMsal(ctx);
      if (r.skipped) return { outcome: 'skip', note: r.reason || 'automation credential absent' };
      if (!r.cookieMinted) {
        // The 07-19 class: sign-in path broken while the app itself is healthy.
        return { outcome: 'fail', note: r.reason || `no callback-minted cookie (landed ${r.landedUrl})` };
      }
      // The callback-minted cookie must be a REAL session: /api/auth/me → 200 + claims.
      const cookies = await ctx.cookies(BASE);
      const loomCookie = cookies.find((c) => c.name === 'loom_session')!;
      const meCtx = await playwrightRequest.newContext({
        baseURL: BASE,
        extraHTTPHeaders: { cookie: `loom_session=${loomCookie.value}` },
      });
      try {
        const me = await meCtx.get('/api/auth/me');
        const meBody = await safeJson(me);
        if (me.ok() && (meBody?.claims || meBody?.user || meBody?.oid || meBody?.ok)) {
          return { outcome: 'pass', note: `real callback session verified — /api/auth/me ${me.status()}` };
        }
        return { outcome: 'fail', note: `callback cookie minted but /api/auth/me ${me.status()}: ${trunc(meBody)}` };
      } finally {
        await meCtx.dispose().catch(() => {});
      }
    } finally {
      await ctx.close().catch(() => {});
    }
  });
});

test('synthetic J2 — create item (workspace item CRUD → Cosmos)', async () => {
  await journey('create-item', async () => {
    const id = await createItem('lakehouse', `synthetic-lakehouse-${Date.now()}`);
    const get = await api.get(`/api/items/lakehouse/${id}?workspaceId=${workspaceId}`);
    const gb = await safeJson(get);
    if (get.ok()) return { outcome: 'pass', note: `created + read back id=${id}` };
    const g = gateFor(get.status(), gb);
    return g ? { outcome: 'gate', note: g } : { outcome: 'fail', note: `read-back ${get.status()}: ${trunc(gb)}` };
  });
});

test('synthetic J3 — open editor + primary action (lakehouse tables → ADLS)', async ({ browser }) => {
  // #4759 — sized above the sum of J3's own inner bounds, so each of them can
  // fire and report its own cause. Under Playwright's default 30 s test timeout
  // the 60 s paths wait below could never fire. Measured against a local stub:
  // J3 was ended at 30 s, and the only verdict written was the one its teardown
  // provoked, naming the teardown
  // ("Target page, context or browser has been closed", "Request context
  // disposed") instead of the call that hung.
  // Worst case: createItem ≤30 s (APIRequestContext default) + goto and the
  // paths wait, which run concurrently, ≤60 s + 4 s hydrate + ≤2 s capture
  // settle + tables GET ≤30 s = 126 s. 180 s leaves margin for context setup
  // and teardown, and is far inside the job's 1200 s replicaTimeout.
  test.setTimeout(180_000);
  await journey('editor-primary-action', async () => {
    const id = await createItem('lakehouse', `synthetic-lh-editor-${Date.now()}`);
    // (a) The editor chunk mounts cleanly in a real browser (no console throw,
    //     no 5xx during load) — the GuidedPickerRail-freeze class.
    const ctx = await browser.newContext();
    let mountNote = '';
    try {
      await signIn(ctx);
      const page = await ctx.newPage();
      // #4759 — WAIT FOR the editor's first storage listing and assert on it.
      // A freshly created lakehouse carries no provisioning receipt, so the
      // editor resolves its root through `/api/lakehouse/paths?lakehouseId=…`
      // (use-lakehouse-binding.ts). That call used to 404 on EVERY run (the
      // root was created in `landing`, the resolver listed `bronze`), but the
      // journey only waited a fixed 4 s after `domcontentloaded`: when the call
      // landed after the capture window closed, nothing saw the 404 and the
      // journey passed over the defect (~40% of runs). The listener is armed
      // BEFORE navigation so the response cannot be missed, and its status is
      // asserted directly rather than inferred from a console error.
      // `as`, not an annotation: assigned inside the callback, so an annotated
      // `= null` would be narrowed to `null` at the check below.
      let pathsStatus = null as number | null;
      let pathsNote = '';
      const { consoleErrors, networkErrors } = await captureFailures(page, async () => {
        const pathsResponse = page
          .waitForResponse((r) => {
            // The item-bound call specifically — a container-browse request to
            // the same route (no `lakehouseId`) must not satisfy this wait.
            const u = new URL(r.url());
            return u.pathname === '/api/lakehouse/paths' && u.searchParams.has('lakehouseId');
          }, { timeout: 60_000 })
          .catch((e: unknown) => e as Error);
        await page.goto(`${BASE}/items/lakehouse/${id}?workspaceId=${workspaceId}`, {
          waitUntil: 'domcontentloaded', timeout: 60_000,
        });
        const pr = await pathsResponse;
        if (pr instanceof Error) {
          pathsNote = `no /api/lakehouse/paths response observed within 60s (${pr.message.slice(0, 120)})`;
        } else {
          pathsStatus = pr.status();
          const pb = await pr.json().catch(() => null);
          pathsNote = `paths ${pathsStatus} ${pr.url().replace(/^https?:\/\/[^/]+/, '')}: ${trunc(pb)}`;
        }
        await page.waitForTimeout(4_000); // let the editor chunk hydrate
      });
      // Not routed through gateFor(): a 404 here is the lakehouse's OWN root
      // being absent where the resolver looked — a product defect (#4759), not
      // an optional-infra gate. An unconfigured estate answers 200 + `gate`.
      // A 403 fails here too, deliberately, although gateFor() would call it
      // an authz gate: the console-error check below already fails on a 403
      // it sees (a 403 resource error is not one of the reauth beacons
      // realConsoleErrors drops), so gating it here would loosen the journey.
      // Do not route it through gateFor().
      if (pathsStatus !== 200) {
        // eslint-disable-next-line no-console
        console.log(`[J3] lakehouse root listing did not return 200 — ${pathsNote}`);
        return { outcome: 'fail', note: `editor root listing — ${pathsNote}` };
      }
      const fiveHundreds = networkErrors.filter((n) => n.status >= 500);

      // A 401 on a BACKGROUND session-maintenance beacon is a reauth-GATE, not
      // an editor-mount failure — this file's own gateFor() already says so:
      //   401 -> `reauth-gate 401 (minted session, no MSAL cache)`
      // The suite drives the console with a MINTED session (signIn() writes the
      // cookie directly), which by construction has no MSAL refresh token and no
      // token cache. /api/auth/refresh therefore answers 401 every time, and the
      // BROWSER logs "Failed to load resource: …401" for it unconditionally —
      // no client code can suppress that, so it lands in consoleErrors and,
      // before this change, hard-failed the journey.
      //
      // Measured 2026-08-10 on the live estate after the Secure-cookie fix:
      //   consoleErrors(1): 401 @ http://loom-console/api/auth/refresh
      //   networkErrors(0), 5xx=[]
      // i.e. the editor mounted perfectly and the ONLY complaint was the gate
      // the suite already knows to expect. That is a false P1.
      //
      // DELIBERATELY NARROW. Only these two background beacons, only on 401,
      // and only when nothing else went wrong: any other console error, any
      // 5xx, or a 401 anywhere else still FAILS. A blanket "ignore 401s" would
      // hide exactly the sign-in outage J1 exists to catch (#2191, AADSTS7000215).
      //
      // #3528 — the predicate was a local const here, which is why the app-install
      // spec (which collects consoleErrors and asserted nothing about them) could
      // not reuse it. It now lives in e2e/_lib/console-error-filters.ts, is unit
      // tested, and is imported at the top of this file.
      const gatedErrors = reauthGatedErrors(consoleErrors);
      const realErrors = realConsoleErrors(consoleErrors);

      if (realErrors.length > 0 || fiveHundreds.length > 0) {
        // Print the FULL lists before truncating them into the verdict note.
        // The note is capped (it becomes a one-line UAT_FAIL record), and on
        // 2026-08-09 that cap was the whole problem: J3 had been red since
        // 08-07 and the only surviving evidence was
        // "console=[…401 @ /api/telemetry/rum | Failed to load" — cut off
        // mid-way through the SECOND error, so the actual cause could not be
        // read from the monitor's own output. Truncating evidence you have
        // already collected is a self-inflicted unknown.
        // eslint-disable-next-line no-console
        console.log(
          `[J3] editor mount failed. consoleErrors(${consoleErrors.length}, ${realErrors.length} real / ${gatedErrors.length} reauth-gated):\n` +
            consoleErrors.map((e, i) => `  [${i}]${isReauthGate(e) ? ' (gated)' : ''} ${e}`).join('\n') +
            `\n[J3] networkErrors(${networkErrors.length}):\n` +
            networkErrors.map((n, i) => `  [${i}] ${n.status} ${n.url}`).join('\n'),
        );
        return {
          outcome: 'fail',
          note: `editor mount errors — console=[${realErrors.slice(0, 2).join(' | ').slice(0, 150)}] 5xx=[${fiveHundreds.map((n) => `${n.status} ${n.url}`).slice(0, 2).join(' | ').slice(0, 150)}]`,
        };
      }
      // Mounted clean. Gated beacons are still REPORTED — suppressed from the
      // verdict is not the same as hidden, and a reauth-gate count that starts
      // climbing is a signal worth having in the record.
      mountNote = gatedErrors.length
        ? `editor mounted clean (${gatedErrors.length} reauth-gated beacon 401${gatedErrors.length > 1 ? 's' : ''}: ${gatedErrors.map((e) => REAUTH_BEACONS.find((p) => e.includes(p)) ?? '?').join(', ')})`
        : 'editor mounted clean';
    } finally {
      await ctx.close().catch(() => {});
    }
    // (b) The editor's primary data call hits the REAL backend: enumerate the
    //     lakehouse's Delta tables (ADLS Gen2) — 2xx receipt or honest gate.
    const res = await api.get(`/api/lakehouse/tables?lakehouseId=${id}&workspaceId=${workspaceId}`);
    const body = await safeJson(res);
    if (res.ok()) return { outcome: 'pass', note: `${mountNote}; tables 200: ${trunc(body)}` };
    const g = gateFor(res.status(), body);
    return g
      ? { outcome: 'gate', note: `${mountNote}; ${g}` }
      : { outcome: 'fail', note: `${mountNote}; tables ${res.status()}: ${trunc(body)}` };
  });
});

test('synthetic J4 — query data (warehouse SELECT over Synapse TDS)', async () => {
  await journey('query-data', async () => {
    // The route refuses a paused pool with 409 before touching it, so this never wakes compute.
    const res = await api.post('/api/warehouse/query', {
      data: { sql: 'SELECT 1 AS one', workspaceId },
    });
    const body = await safeJson(res);
    const v = classifyWarehouseQuery(res.status(), body, estate, process.env.LOOM_SQL_POOL_PAUSES_WHEN_IDLE?.toLowerCase() === 'true');
    if (v.outcome !== 'other') return { outcome: v.outcome, note: v.note };
    const g = gateFor(res.status(), body);
    return g ? { outcome: 'gate', note: g } : { outcome: 'fail', note: `query ${res.status()}: ${trunc(body)}` };
  });
});

test('synthetic J5 — share / marketplace (subscribe → grant persisted)', async () => {
  await journey('marketplace-subscribe', async () => {
    const res = await api.post('/api/marketplace/subscriptions', {
      data: { allApis: true, displayName: `synthetic-sub-${Date.now()}` },
    });
    const body = await safeJson(res);
    if (!res.ok() || body?.ok === false) {
      const g = gateFor(res.status(), body);
      return g ? { outcome: 'gate', note: g } : { outcome: 'fail', note: `subscribe ${res.status()}: ${trunc(body)}` };
    }
    // Real persistence outcome: the subscription is listable after the POST.
    const list = await api.get('/api/marketplace/subscriptions');
    const lb = await safeJson(list);
    if (list.ok()) return { outcome: 'pass', note: `subscribed + listed: ${trunc(lb)}` };
    const g = gateFor(list.status(), lb);
    return g ? { outcome: 'gate', note: `subscribed; list ${g}` } : { outcome: 'fail', note: `list ${list.status()}: ${trunc(lb)}` };
  });
});

test('synthetic J6 — git sync / promotion (SCM binding + deployment pipelines)', async () => {
  await journey('git-promotion', async () => {
    // (a) The surviving git-integration route (R28): the workspace SCM binding
    //     read is a REAL Cosmos read ({ok:true, git:<doc|null>}). A fresh
    //     synthetic workspace has no binding — git:null is the correct outcome;
    //     a bound estate returns the full binding doc.
    const scm = await api.get(`/api/workspaces/${workspaceId}/scm`);
    const scmBody = await safeJson(scm);
    if (!scm.ok() || scmBody?.ok !== true) {
      const g = gateFor(scm.status(), scmBody);
      return g ? { outcome: 'gate', note: `scm ${g}` } : { outcome: 'fail', note: `scm ${scm.status()}: ${trunc(scmBody)}` };
    }
    // (b) Promotion path: list the Loom-native deployment pipelines (real Cosmos
    //     read). When one exists with ≥2 stages, read its detail — the compare→
    //     deploy surface the multi-user/promotion flow rides.
    const pipes = await api.get('/api/deployment-pipelines/loom');
    const pb = await safeJson(pipes);
    if (!pipes.ok()) {
      const g = gateFor(pipes.status(), pb);
      return g ? { outcome: 'gate', note: `scm ok; pipelines ${g}` } : { outcome: 'fail', note: `pipelines ${pipes.status()}: ${trunc(pb)}` };
    }
    const list: any[] = Array.isArray(pb?.pipelines) ? pb.pipelines : Array.isArray(pb?.data) ? pb.data : Array.isArray(pb) ? pb : [];
    if (list.length === 0) {
      return { outcome: 'pass', note: 'scm binding route ok (git:null on fresh ws); pipelines list ok (none seeded)' };
    }
    const pid = list[0].id || list[0].pipelineId;
    const detail = await api.get(`/api/deployment-pipelines/loom/${encodeURIComponent(pid)}`);
    const db = await safeJson(detail);
    if (detail.ok()) return { outcome: 'pass', note: `scm ok; pipeline ${pid} detail 200: ${trunc(db)}` };
    const g = gateFor(detail.status(), db);
    return g ? { outcome: 'gate', note: `scm ok; pipeline detail ${g}` } : { outcome: 'fail', note: `pipeline detail ${detail.status()}: ${trunc(db)}` };
  });
});
