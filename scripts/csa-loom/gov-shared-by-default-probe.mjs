#!/usr/bin/env node
/**
 * gov-shared-by-default-probe.mjs - GCC-High receipt for the eventstream and
 * Spark halves of shared-by-default (PRP shared-by-default, #5614, AC11).
 *
 * KQL is deliberately NOT probed: ADX is not deployed in GCC-High.
 *
 *   node gov-shared-by-default-probe.mjs probe      create + assert (writes the state file as it goes)
 *   node gov-shared-by-default-probe.mjs teardown   delete everything the probe recorded
 *
 * Env: BASE (console URL), SS (session secret), AOID, AGRP, RUN_ID,
 *      SYN_WS / SYN_POOL (the console's own LOOM_SYNAPSE_WORKSPACE / LOOM_SYNAPSE_SPARK_POOL),
 *      STATE_FILE (default temp/sbd5614-state.json), GITHUB_STEP_SUMMARY.
 * The session is minted exactly as gov-exercise.yml / gov-gates.yml do (AES-256-GCM
 * `loom_session`, HKDF 'loom-session-v1'); the secret never leaves the environment.
 * Every failure names what it did establish and nothing more (deploy-integrity R7).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

// ---------------------------------------------------------------- pure logic

const VOLATILE_POOL_KEYS = ['lastSucceededTimestamp', 'provisioningState', 'creationDate'];

/** JSON with object keys sorted at every depth, so equal documents hash equal. */
export function stableStringify(v) {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
}

/** sha256 of a Spark pool ARM doc's properties minus the three volatile keys. */
export function poolHash(doc) {
  const props = { ...((doc && doc.properties) || {}) };
  for (const k of VOLATILE_POOL_KEYS) delete props[k];
  return crypto.createHash('sha256').update(stableStringify(props)).digest('hex');
}

/** Returns a list of problems; empty = every pool present before is present after with the same hash. */
export function assertPoolsUnchanged(before, after) {
  const problems = [];
  const b = before || {};
  const a = after || {};
  if (!Object.keys(b).length) problems.push('no Spark pool was snapshotted before the publish, so "unchanged" is not established');
  for (const n of [...new Set([...Object.keys(b), ...Object.keys(a)])].sort()) {
    if (!(n in b)) problems.push(`pool '${n}' appeared after the run`);
    else if (!(n in a)) problems.push(`pool '${n}' disappeared after the run`);
    else if (b[n] !== a[n]) problems.push(`pool '${n}' spec changed (sha256 ${b[n].slice(0, 12)} -> ${a[n].slice(0, 12)})`);
  }
  return problems;
}

/** Synapse workspace NAME from the console's LOOM_SYNAPSE_WORKSPACE (a bare name, or a dev-endpoint URL). */
export function workspaceNameOf(raw) {
  const s = String(raw || '').trim().replace(/^https?:\/\//i, '');
  return (s.split('/')[0].split('.')[0] || '').toLowerCase();
}

const POOL_ID_RE = /\/workspaces\/([^/]+)\/bigdatapools\/([^/]+)$/i;

/** Pool rows ({id, name}) that belong to the given Synapse workspace; everything else is dropped. */
export function poolsInWorkspace(rows, workspace) {
  const ws = workspaceNameOf(workspace);
  const out = [];
  for (const r of rows || []) {
    const m = POOL_ID_RE.exec(String(r?.id || ''));
    if (ws && m && m[1].toLowerCase() === ws) out.push({ id: r.id, name: r.name || m[2] });
  }
  return out;
}

/**
 * Pick the pools the probe may touch: ONLY those in the console's Synapse workspace.
 * rows = [{id, name}] from Resource Graph. Never falls back to a pool outside the workspace.
 * Run pool: the console's configured pool (exact, else the single pool whose name starts with it,
 * as the console's spark-pool-resolver does for loompool -> loompool2); with no configured pool,
 * the alphabetically-first pool in the workspace, named in `rule` so the receipt states it.
 * Returns {pools:[names], runPool, rule} or {problems:[...]}.
 */
export function selectProbePools(rows, workspace, poolHint) {
  const ws = workspaceNameOf(workspace);
  if (!ws) return { problems: ["the console env LOOM_SYNAPSE_WORKSPACE is empty, so the console's Synapse workspace is not established and no pool can be chosen (never falling back to a pool outside it)"] };
  const pools = [...new Set(poolsInWorkspace(rows, ws).map((r) => r.name))].sort();
  if (!pools.length) return { problems: [`no Spark pool was found in the console's Synapse workspace '${ws}' (Resource Graph showed ${(rows || []).length} pool(s) elsewhere, all ignored)`] };
  const hint = String(poolHint || '').trim().toLowerCase();
  if (!hint) return { pools, runPool: pools[0], rule: `no LOOM_SYNAPSE_SPARK_POOL on the console; alphabetically-first of ${pools.length} pool(s) in workspace '${ws}'` };
  const exact = pools.filter((n) => n.toLowerCase() === hint);
  if (exact.length === 1) return { pools, runPool: exact[0], rule: `console LOOM_SYNAPSE_SPARK_POOL='${exact[0]}' (exact) in workspace '${ws}'` };
  const pre = pools.filter((n) => n.toLowerCase().startsWith(hint));
  if (pre.length === 1) return { pools, runPool: pre[0], rule: `console LOOM_SYNAPSE_SPARK_POOL='${poolHint}' resolved by name prefix to '${pre[0]}' in workspace '${ws}'` };
  return { problems: [pre.length ? `console pool '${poolHint}' matches ${pre.length} pools in workspace '${ws}' (${pre.join(', ')}); refusing to guess` : `console pool '${poolHint}' is not among the pools of workspace '${ws}' (${pools.join(', ')})`] };
}

const decodeIdList = (raw) => {
  if (Array.isArray(raw)) return raw.map((x) => String(x).trim()).filter(Boolean);
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return [];
  if (s.startsWith('[')) {
    try {
      const p = JSON.parse(s);
      if (Array.isArray(p)) return p.map((x) => String(x).trim()).filter(Boolean);
    } catch { /* fall through to the comma form */ }
  }
  return s.split(',').map((x) => x.trim()).filter(Boolean);
};

/**
 * Placement receipts of the eventstream items of one workspace. Fails on: not shared,
 * a different hub or namespace between items, a missing consumer group, a consumer
 * group claimed by two items, or a hub that is not `loom-ws-<workspaceId>`.
 */
export function assertSharedPlacement(items, workspaceId) {
  const problems = [];
  const rows = items.map((it) => {
    const sec = it?.state?.provisioning?.secondaryIds || {};
    return { id: it.id, shared: sec.shared, hub: sec.eventHub, ns: sec.eventHubNamespace, cgs: decodeIdList(sec.consumerGroups) };
  });
  if (rows.length < 2) problems.push(`need at least 2 eventstream items, got ${rows.length}`);
  for (const r of rows) {
    if (r.shared !== 'true') problems.push(`item ${r.id}: secondaryIds.shared is '${r.shared}', expected 'true'`);
    if (!r.hub) problems.push(`item ${r.id}: no eventHub recorded`);
    if (!r.ns) problems.push(`item ${r.id}: no eventHubNamespace recorded`);
    if (!r.cgs.length) problems.push(`item ${r.id}: no consumer group recorded`);
  }
  const expectedHub = `loom-ws-${workspaceId}`;
  for (const r of rows) if (r.hub && r.hub !== expectedHub) problems.push(`item ${r.id}: eventHub '${r.hub}' is not '${expectedHub}'`);
  const hubs = [...new Set(rows.map((r) => r.hub))];
  const nss = [...new Set(rows.map((r) => r.ns))];
  if (hubs.length > 1) problems.push(`items are on different hubs: ${hubs.join(', ')}`);
  if (nss.length > 1) problems.push(`items are on different namespaces: ${nss.join(', ')}`);
  const owner = new Map();
  for (const r of rows) {
    for (const cg of r.cgs) {
      if (owner.has(cg) && owner.get(cg) !== r.id) problems.push(`consumer group '${cg}' is claimed by items ${owner.get(cg)} and ${r.id}; each item needs its own`);
      owner.set(cg, r.id);
    }
  }
  return { problems, rows };
}

/**
 * The two calls the eventstream canvas makes to give a stream a "send events to this stream"
 * source: PUT the topology (visual-designer addSource + Save -> route.ts PUT, sources[] and
 * source = sources[0]), then POST /source for that node (the "Provision endpoint" button), which
 * on a shared-placement item binds the workspace's shared hub + the item's consumer groups and
 * persists provisionedEndpoint onto state.sources[0]. A fresh item has NO source node, so
 * POST /events answers 404 source_not_found without these (run 49450076666).
 * consumerGroup is the item's own (first recorded) group, not the editor's '$Default' default.
 */
export function sourceSaveRequests(itemId, consumerGroup, name = 'probe-source') {
  const node = { kind: 'custom-app', name, consumerGroup };
  return [
    { method: 'PUT', path: `/api/items/eventstream/${itemId}`, body: { config: { sources: [node], source: node } } },
    { method: 'POST', path: `/api/items/eventstream/${itemId}/source`, body: { nodeIdx: 0, kind: 'custom-app', config: node } },
  ];
}

/**
 * Read-back of the saved item: its source node must exist, be the custom-app node, resolve to the
 * workspace's shared hub `loom-ws-<ws>` (provisionedEndpoint.entityPath, exactly what the events
 * route's resolveSource reads), carry the item's own consumer group, and stamp loomItemId.
 */
export function assertSourceNode(item, workspaceId, consumerGroup) {
  const problems = [];
  const node = Array.isArray(item?.state?.sources) ? item.state.sources[0] : undefined;
  if (!node) return { problems: [`item ${item?.id}: no source node saved on state.sources`], node: undefined };
  if (node.kind !== 'custom-app') problems.push(`item ${item.id}: source kind is '${node.kind}', expected 'custom-app'`);
  const hub = node.provisionedEndpoint?.entityPath;
  const expectedHub = `loom-ws-${workspaceId}`;
  if (hub !== expectedHub) problems.push(`item ${item.id}: source resolves to hub '${hub}', expected the shared '${expectedHub}'`);
  if (node.consumerGroup !== consumerGroup) problems.push(`item ${item.id}: source consumerGroup is '${node.consumerGroup}', expected the item's own '${consumerGroup}'`);
  const stamp = node.provisionedEndpoint?.userProperties?.loomItemId;
  if (stamp !== item.id) problems.push(`item ${item.id}: source endpoint loomItemId stamp is '${stamp}', expected the item's own id`);
  return { problems, node };
}

/** The tag of one peeked event (body is an object or a JSON string). */
export function eventTag(ev) {
  let b = ev?.body;
  if (typeof b === 'string') {
    try { b = JSON.parse(b); } catch { return undefined; }
  }
  return b && typeof b === 'object' ? b.tag : undefined;
}

/**
 * perItem: [{id, tag, expected, events}] - each item's own tag, how many events were sent to it,
 * and what its preview returned. Fails when an item sees a foreign tag (LEAK), the wrong own
 * count (loss or duplication), or an event stamped for another item.
 */
export function assertEventIsolation(perItem) {
  const problems = [];
  const counts = {};
  for (const it of perItem) {
    const evs = it.events || [];
    const own = evs.filter((e) => eventTag(e) === it.tag).length;
    counts[it.id] = own;
    const foreign = evs.filter((e) => eventTag(e) !== it.tag);
    if (own !== it.expected) problems.push(`item ${it.id}: sees ${own} of its own '${it.tag}' events, expected exactly ${it.expected}`);
    if (foreign.length) {
      problems.push(`item ${it.id}: LEAK - sees ${foreign.length} event(s) not tagged '${it.tag}' (tags: ${[...new Set(foreign.map((e) => String(eventTag(e))))].join(', ')})`);
    }
    const stamped = evs.filter((e) => e?.properties?.loomItemId && e.properties.loomItemId !== it.id);
    if (stamped.length) problems.push(`item ${it.id}: sees ${stamped.length} event(s) stamped for another item`);
  }
  return { problems, counts };
}

/** Classify a Spark run poll body. 'pass' only on ok output containing the exact marker line. */
export function classifyRunOutput(body, unique) {
  const out = body?.output;
  if (body && body.ok === false) return { verdict: 'fail', reason: `run poll returned ok:false: ${String(body.error || body.status || '').slice(0, 300)}` };
  if (!out) return { verdict: 'pending' };
  if (out.status === 'error') return { verdict: 'fail', reason: `statement errored: ${String(out.ename || '')}: ${String(out.evalue || '').slice(0, 300)}` };
  const text = String(out.textPlain || '');
  if (text.includes(`SBD5614=${unique}`)) return { verdict: 'pass', line: `SBD5614=${unique}` };
  if (text.includes('SBD5614=MISSING')) return { verdict: 'fail', reason: 'session-level Spark conf was NOT applied: the run printed SBD5614=MISSING' };
  return { verdict: 'fail', reason: `statement finished but output has no SBD5614 line (got: ${text.slice(0, 200)})` };
}

// ------------------------------------------------------------------- runtime

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const STATE_FILE = process.env.STATE_FILE || 'temp/sbd5614-state.json';
const SUMMARY = process.env.GITHUB_STEP_SUMMARY;
const summary = (lines) => { if (SUMMARY) fs.appendFileSync(SUMMARY, `${[].concat(lines).join('\n')}\n`); };
const fail = (msg) => { throw new Error(msg); };

function mintCookie() {
  const S = process.env.SS || '';
  const OID = String(process.env.AOID || '').replace(/\r/g, '').trim();
  const GRP = process.env.AGRP || '';
  if (!S) fail('SS (session secret) is not set; no session can be minted.');
  if (!OID || /^0{8}-0{4}-0{4}-0{4}-0{11}[0-9a-f]$/i.test(OID)) fail(`AOID is absent or a placeholder (${OID || '<empty>'}); refusing to mint.`);
  const K = Buffer.from(crypto.hkdfSync('sha256', Buffer.from(S, 'utf-8'), Buffer.alloc(32), Buffer.from('loom-session-v1'), 32));
  const claims = { oid: OID, name: 'gov-sbd-probe', email: 'sbd-probe@automation.inv', upn: 'gov-sbd-probe@automation' };
  if (GRP) claims.groups = GRP.split(',').map((s) => s.trim()).filter(Boolean);
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', K, iv);
  const enc = Buffer.concat([c.update(Buffer.from(JSON.stringify({ claims, exp: Math.floor(Date.now() / 1000) + 7200 }))), c.final()]);
  return `loom_session=${Buffer.concat([iv, c.getAuthTag(), enc]).toString('base64url')}`;
}

function client() {
  const BASE = (process.env.BASE || '').replace(/\/+$/, '');
  if (!/^https:\/\/[^/\s]+$/.test(BASE)) fail('BASE (CSA_LOOM_GCCH_CONSOLE_URL) is empty or not an https origin.');
  const cookie = mintCookie();
  async function call(method, p, body) {
    const r = await fetch(BASE + p, { method, headers: { cookie, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let json;
    try { json = JSON.parse(text); } catch { json = undefined; }
    return { status: r.status, json, text };
  }
  return { BASE, call };
}

function az(args) {
  const r = spawnSync('az', args, { encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024 });
  if (r.error) fail(`az ${args[0]} could not start: ${r.error.message}`);
  if (r.status !== 0) fail(`az ${args.slice(0, 2).join(' ')} exited ${r.status}: ${String(r.stderr).slice(0, 400)}`);
  return r.stdout;
}

function snapshotPools() {
  const q = "Resources | where type =~ 'microsoft.synapse/workspaces/bigdatapools' | project id, name";
  const rows = JSON.parse(az(['graph', 'query', '-q', q, '--first', '100', '-o', 'json'])).data || [];
  const sel = selectProbePools(rows, process.env.SYN_WS, process.env.SYN_POOL);
  if (sel.problems) fail(`Spark pool selection: ${sel.problems.join('; ')}`);
  const hashes = {};
  for (const r of poolsInWorkspace(rows, process.env.SYN_WS)) hashes[r.name] = poolHash(JSON.parse(az(['resource', 'show', '--ids', r.id, '--api-version', '2021-06-01', '-o', 'json'])));
  return { hashes, runPool: sel.runPool, rule: sel.rule };
}

const saveState = (st) => { fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true }); fs.writeFileSync(STATE_FILE, JSON.stringify(st, null, 2)); };
const loadState = () => (fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8')) : { items: [] });

async function probe() {
  const { BASE, call } = client();
  const runId = process.env.RUN_ID || String(Date.now());
  const st = { items: [], workspaceId: null };
  saveState(st);
  const rec = { marker: '', eventstream: {}, spark: {} };
  const receipt = () => summary(['### GCC-High shared-by-default probe', '', '```json', JSON.stringify(rec, null, 2), '```',
    '', 'KQL: not exercisable in GCC-High (ADX not deployed there); IL5/GCC: supported-in-code, never exercised.']);
  try {
    // 1. preflight
    const mr = await fetch(`${BASE}/build-marker.txt`).catch((e) => fail(`/build-marker.txt unreachable: ${e.message}`));
    if (!mr.ok) fail(`/build-marker.txt answered HTTP ${mr.status}; the console is not confirmed reachable.`);
    rec.marker = (await mr.text()).trim().slice(0, 80);
    console.log(`console build marker: ${rec.marker}`);
    const who = await call('GET', '/api/workspaces');
    if (who.status !== 200) fail(`minted session was not accepted: GET /api/workspaces -> HTTP ${who.status}. Session minting or the admin oid is wrong; nothing was probed.`);

    // 2. workspace
    const wsName = `sbd5614-gcch-${runId}`;
    const ws = await call('POST', '/api/workspaces', { name: wsName });
    if (ws.status !== 201 || !ws.json?.id) fail(`workspace create -> HTTP ${ws.status}: ${ws.text.slice(0, 300)}`);
    const W = ws.json.id;
    st.workspaceId = W;
    saveState(st);
    rec.workspace = wsName;
    const mk = async (itemType, displayName) => {
      const r = await call('POST', `/api/workspaces/${W}/items`, { itemType, displayName });
      if (r.status !== 201 || !r.json?.id) fail(`create ${itemType} '${displayName}' -> HTTP ${r.status}: ${r.text.slice(0, 300)}`);
      st.items.push({ type: itemType, id: r.json.id, workspaceId: W });
      saveState(st);
      return r.json.id;
    };
    const getItem = async (type, id) => {
      const r = await call('GET', `/api/cosmos-items/${type}/${id}`);
      if (r.status !== 200) fail(`GET ${type} ${id} -> HTTP ${r.status}`);
      return r.json;
    };

    // 3. eventstream
    const ids = [await mk('eventstream', `sbd-es-a-${runId}`), await mk('eventstream', `sbd-es-b-${runId}`)];
    let items = [];
    for (let i = 0; i < 60; i++) {
      items = await Promise.all(ids.map((id) => getItem('eventstream', id)));
      if (items.every((it) => it?.state?.provisioning?.secondaryIds?.shared !== undefined)) break;
      await sleep(5000);
    }
    const placement = assertSharedPlacement(items, W);
    rec.eventstream.hub = placement.rows[0]?.hub;
    rec.eventstream.namespace = placement.rows[0]?.ns;
    rec.eventstream.consumerGroups = Object.fromEntries(placement.rows.map((r) => [r.id, r.cgs]));
    if (placement.problems.length) fail(`eventstream placement: ${placement.problems.join('; ')}`);
    // The canvas's own save + provision for a source (see sourceSaveRequests), then read back what
    // POST /events will resolve - before any event is sent.
    rec.eventstream.source = {};
    for (let i = 0; i < ids.length; i++) {
      const cg = placement.rows[i].cgs[0];
      for (const rq of sourceSaveRequests(ids[i], cg)) {
        const r = await call(rq.method, rq.path, rq.body);
        if (r.status !== 200 || r.json?.ok !== true) fail(`save source ${rq.method} ${rq.path} -> HTTP ${r.status}: ${r.text.slice(0, 300)}`);
      }
      const back = await getItem('eventstream', ids[i]);
      const sn = assertSourceNode(back, W, cg);
      rec.eventstream.source[ids[i]] = { hub: sn.node?.provisionedEndpoint?.entityPath, consumerGroup: sn.node?.consumerGroup };
      if (sn.problems.length) fail(`eventstream source node: ${sn.problems.join('; ')}`);
    }
    const tags = ids.map((_, i) => `sbd5614-${runId}-${i}`);
    for (let i = 0; i < ids.length; i++) {
      const r = await call('POST', `/api/items/eventstream/${ids[i]}/events`, { events: [1, 2].map((n) => ({ body: { who: ids[i], tag: tags[i], n } })) });
      if (r.status !== 200 || r.json?.ok !== true || r.json?.sent !== 2) fail(`send events to ${ids[i]} -> HTTP ${r.status}: ${r.text.slice(0, 300)}`);
    }
    let iso = { problems: ['not read'], counts: {} };
    for (let i = 0; i < 24; i++) {
      await sleep(5000);
      const perItem = [];
      for (let k = 0; k < ids.length; k++) {
        const r = await call('GET', `/api/items/eventstream/${ids[k]}/events?maxEvents=100&sinceMs=600000`);
        if (r.status !== 200 || r.json?.ok !== true) fail(`read events of ${ids[k]} -> HTTP ${r.status}: ${r.text.slice(0, 300)}`);
        perItem.push({ id: ids[k], tag: tags[k], expected: 2, events: r.json.events || [] });
      }
      iso = assertEventIsolation(perItem);
      // keep waiting only while the problem can still be "own events not all arrived yet"
      if (!iso.problems.length || iso.problems.some((p) => /LEAK|stamped/.test(p))) break;
    }
    rec.eventstream.eventCounts = iso.counts;
    if (iso.problems.length) fail(`eventstream isolation: ${iso.problems.join('; ')}`);

    // 4. spark
    const unique = `u${runId}${crypto.randomBytes(3).toString('hex')}`;
    const envId = await mk('spark-environment', `sbd-env-${runId}`);
    const envItem = await getItem('spark-environment', envId);
    const pr = await call('PATCH', `/api/cosmos-items/spark-environment/${envId}`, { state: { ...(envItem.state || {}), sparkProperties: { 'spark.loom.smoke5614': unique } } });
    if (pr.status !== 200) fail(`PATCH spark-environment -> HTTP ${pr.status}: ${pr.text.slice(0, 300)}`);
    const snap = snapshotPools();
    const before = snap.hashes;
    const pub = await call('POST', `/api/spark-environment/${envId}/publish`, { target: 'session' });
    if (pub.status !== 200 || pub.json?.ok !== true || pub.json?.target !== 'session' || pub.json?.publishStatus !== 'succeeded') {
      fail(`publish(session) -> HTTP ${pub.status}, ok=${pub.json?.ok}, target=${pub.json?.target}, publishStatus=${pub.json?.publishStatus}: ${pub.text.slice(0, 300)}`);
    }
    const poolName = snap.runPool;
    const nbId = await mk('notebook', `sbd-nb-${runId}`);
    const nbItem = await getItem('notebook', nbId);
    const np = await call('PATCH', `/api/cosmos-items/notebook/${nbId}`, { state: { ...(nbItem.state || {}), environmentId: envId } });
    if (np.status !== 200) fail(`PATCH notebook -> HTTP ${np.status}: ${np.text.slice(0, 300)}`);
    const run = await call('POST', `/api/items/notebook/${nbId}/run?workspaceId=${W}`, {
      compute: `spark:${poolName}`, lang: 'python', cellId: 'c1',
      source: "print('SBD5614=' + spark.conf.get('spark.loom.smoke5614','MISSING'))",
    });
    if (run.status !== 200 || run.json?.ok === false || !run.json?.runId) fail(`notebook run submit -> HTTP ${run.status}: ${run.text.slice(0, 300)}`);
    let cur = run.json.runId;
    let verdict = { verdict: 'pending' };
    const deadline = Date.now() + 25 * 60 * 1000;
    while (Date.now() < deadline) {
      await sleep(15000);
      const p = await call('GET', `/api/items/notebook/${nbId}/runs/${encodeURIComponent(cur)}?workspaceId=${W}`);
      if (p.json?.runId && p.json.runId !== cur) cur = p.json.runId;
      if (p.status >= 400 && p.status !== 404) fail(`run poll -> HTTP ${p.status}: ${p.text.slice(0, 300)}`);
      verdict = classifyRunOutput(p.json, unique);
      if (verdict.verdict !== 'pending') break;
    }
    rec.spark = { poolRule: snap.rule, pool: poolName, runId: cur, verdict: verdict.verdict, line: verdict.line };
    if (verdict.verdict === 'pending') fail(`Spark run did not produce output within 25 min (last runId ${cur}); cold-start or session failure not established.`);
    if (verdict.verdict === 'fail') fail(verdict.reason);
    const after = snapshotPools().hashes;
    const pp = assertPoolsUnchanged(before, after);
    rec.spark.poolsUnchanged = pp.length === 0;
    rec.spark.poolHashes = Object.fromEntries(Object.entries(before).map(([k, v]) => [k, v.slice(0, 12)]));
    if (pp.length) fail(`shared Spark pool changed: ${pp.join('; ')}`);
    rec.result = 'PASS';
    console.log('PROBE PASS');
  } catch (e) {
    rec.result = 'FAIL';
    rec.failure = e.message;
    console.log(`::error::shared-by-default probe FAILED: ${e.message}`);
    process.exitCode = 1;
  } finally {
    receipt();
  }
}

async function teardown() {
  const st = loadState();
  if (!st.items?.length && !st.workspaceId) {
    console.log('nothing recorded to tear down (the probe did not get as far as creating anything).');
    summary('Teardown: nothing recorded.');
    return;
  }
  const { call } = client();
  const rows = [];
  let bad = 0;
  for (const it of [...st.items].reverse()) {
    const q = it.type === 'notebook' ? `?workspaceId=${it.workspaceId}` : '';
    let r = await call('DELETE', `/api/items/${it.type}/${it.id}${q}`);
    let via = 'items';
    if (r.status === 405) {
      r = await call('DELETE', `/api/cosmos-items/${it.type}/${it.id}`);
      via = 'cosmos-items';
    }
    const orphans = r.json?.teardown?.orphans || [];
    const ok = (r.status >= 200 && r.status < 300) || r.status === 404;
    if (!ok || orphans.length) bad++;
    rows.push(`${it.type} ${it.id}: DELETE via ${via} -> HTTP ${r.status}${orphans.length ? ` ORPHANS ${JSON.stringify(orphans)}` : ''}`);
  }
  if (st.workspaceId) {
    const r = await call('DELETE', `/api/workspaces/${st.workspaceId}?cascade=true`);
    const orphans = r.json?.orphans || r.json?.teardown?.orphans || [];
    const ok = (r.status >= 200 && r.status < 300) || r.status === 404;
    if (!ok || orphans.length) bad++;
    rows.push(`workspace ${st.workspaceId}: DELETE cascade -> HTTP ${r.status}${orphans.length ? ` ORPHANS ${JSON.stringify(orphans)}` : ''}`);
  }
  for (const l of rows) console.log(l);
  summary(['', '#### Teardown', ...rows.map((l) => `- ${l}`)]);
  if (bad) {
    console.log(`::error::teardown left ${bad} object(s) behind or errored; see the rows above. They are NOT cleaned.`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cmd = process.argv[2];
  const fn = cmd === 'probe' ? probe : cmd === 'teardown' ? teardown : null;
  if (!fn) {
    console.error('usage: gov-shared-by-default-probe.mjs probe|teardown');
    process.exit(2);
  }
  fn().catch((e) => {
    console.log(`::error::${e.message}`);
    process.exit(1);
  });
}
