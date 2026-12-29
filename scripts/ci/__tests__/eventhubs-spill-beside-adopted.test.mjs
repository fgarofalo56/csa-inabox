/**
 * #5614 item 5c - Event Hubs spill namespaces beside an ADOPTED Loom-owned namespace.
 *
 * THE DEFECT. Item 5 deployed `<main>-spill<N>` only from landing-zone/eventhubs.bicep
 * (single-sub / multi-sub / dlz-attach). The live Commercial estate runs
 * `topology=tenant` and ADOPTS its namespace, so spill was never deployed AND the admin
 * plane forced LOOM_EVENTHUB_SPILL_NAMESPACES='' whenever a namespace was adopted: the
 * adopted namespace sat at 10/10 hubs and every new workspace eventstream failed
 * `eventhubs_capacity_exhausted`.
 *
 * HOW THIS TESTS IT. Like adopt-arm-expressions.test.mjs, it does NOT re-implement the
 * decision: it reads the SHIPPED compiled template (apps/fiab-console/deploy-templates/
 * main.json - kept byte-identical to the bicep by check-deploy-template-sync) and
 * EVALUATES the compiled ARM expressions. The evaluator below is a deliberately small
 * copy of that test's (it is not exported there); it supports only the ops these
 * expressions use and THROWS on anything else, so an unsupported op can never read as a
 * pass.
 *
 * Each test names the input that turns it red (assertion-design.md). Mutation receipts
 * are in the PR body (sandbox copy of the bicep, rebuilt, this file run RED).
 *
 * Run: node --test scripts/ci/__tests__/eventhubs-spill-beside-adopted.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const tpl = JSON.parse(readFileSync(resolve(REPO, 'apps/fiab-console/deploy-templates/main.json'), 'utf8'));
const userFns = tpl.functions?.[0]?.members ?? {};
const admin = tpl.resources.adminPlane.properties.template;

// --- minimal ARM expression evaluator --------------------------------------
function tokenize(src) {
  const t = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === ' ' || c === '\n') { i++; continue; }
    if (c === '(' || c === ')' || c === ',') { t.push({ k: c }); i++; continue; }
    if (c === "'") {
      let s = '';
      i++;
      while (i < src.length && src[i] !== "'") { s += src[i]; i++; }
      i++;
      t.push({ k: 'str', v: s });
      continue;
    }
    let id = '';
    while (i < src.length && /[A-Za-z0-9_.-]/.test(src[i])) { id += src[i]; i++; }
    if (!id) throw new Error(`unexpected character ${JSON.stringify(c)} in ${src}`);
    t.push({ k: 'id', v: id });
  }
  return t;
}

function parse(tokens) {
  let p = 0;
  function expr() {
    const t = tokens[p];
    if (!t) throw new Error('unexpected end of expression');
    if (t.k === 'str') { p++; return { type: 'str', value: t.v }; }
    if (t.k !== 'id') throw new Error(`unexpected token ${t.k}`);
    const name = t.v;
    p++;
    if (tokens[p]?.k !== '(') {
      if (/^-?\d+$/.test(name)) return { type: 'str', value: Number(name) };
      return { type: 'str', value: name };
    }
    p++;
    const args = [];
    if (tokens[p]?.k !== ')') {
      args.push(expr());
      while (tokens[p]?.k === ',') { p++; args.push(expr()); }
    }
    if (tokens[p]?.k !== ')') throw new Error(`expected ) in call to ${name}`);
    p++;
    return { type: 'call', name, args };
  }
  const e = expr();
  if (p !== tokens.length) throw new Error('trailing tokens in expression');
  return e;
}

function evaluate(node, scope) {
  if (node.type === 'str') return node.value;
  const { name, args } = node;
  const lower = name.toLowerCase();
  const ev = (a) => evaluate(a, scope);
  if (lower === 'parameters') return scope[ev(args[0])];
  if (lower === 'false') return false;
  if (lower === 'true') return true;
  if (lower === 'coalesce') {
    for (const a of args) { const v = ev(a); if (v !== null && v !== undefined) return v; }
    return null;
  }
  if (lower === 'tryget') {
    const obj = ev(args[0]);
    const key = ev(args[1]);
    if (obj === null || obj === undefined || typeof obj !== 'object') return null;
    return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : null;
  }
  if (lower === 'equals') return ev(args[0]) === ev(args[1]);
  if (lower === 'empty') {
    const v = ev(args[0]);
    if (v === null || v === undefined) return true;
    if (typeof v === 'string' || Array.isArray(v)) return v.length === 0;
    if (typeof v === 'object') return Object.keys(v).length === 0;
    return false;
  }
  if (lower === 'tolower') return String(ev(args[0])).toLowerCase();
  if (lower === 'startswith') return String(ev(args[0])).startsWith(String(ev(args[1])));
  if (lower === 'greaterorequals') return ev(args[0]) >= ev(args[1]);
  if (lower === 'and') return args.every((a) => ev(a) === true);
  if (lower === 'or') return args.some((a) => ev(a) === true);
  if (lower === 'not') return ev(args[0]) !== true;
  if (lower === 'variables') {
    const key = ev(args[0]);
    assert.ok(Object.prototype.hasOwnProperty.call(scope.__variables ?? {}, key), `variable ${key} not supplied to the evaluator`);
    return scope.__variables[key];
  }
  if (name.startsWith('__bicep.')) {
    const fn = userFns[name.slice('__bicep.'.length)];
    if (!fn) throw new Error(`user function ${name} not found in the compiled template`);
    const inner = {};
    fn.parameters.forEach((p, idx) => { inner[p.name] = ev(args[idx]); });
    return evalArm(fn.output.value, inner);
  }
  throw new Error(`unsupported ARM function in this evaluator: ${name}`);
}

function evalArm(expression, scope) {
  if (typeof expression !== 'string') return expression;
  if (!expression.startsWith('[') || !expression.endsWith(']')) return expression;
  return evaluate(parse(tokenize(expression.slice(1, -1))), scope);
}

const ADOPTED = 'evhns-loom-default-centralus';
const decide = (ns, rg, optIn, count) =>
  evalArm("[__bicep.eventHubSpillBesideAdopted(parameters('ns'), parameters('rg'), parameters('o'), parameters('c'))]", { ns, rg, o: optIn, c: count });

// ---------------------------------------------------------------------------

test('the evaluator reads the SHIPPED artifact: the decision function and the admin-plane wiring exist', () => {
  assert.ok(userFns.eventHubSpillBesideAdopted, 'compiled template must export __bicep.eventHubSpillBesideAdopted');
  assert.ok(admin.variables.eventHubSpillBesideAdopted, 'admin-plane must compile the eventHubSpillBesideAdopted variable');
  assert.match(
    JSON.stringify(tpl.resources.adminPlane.properties.parameters.byoExisting.value.eventHubSpillBeside),
    /__bicep\.eventHubSpillBesideAdopted/,
    'the root must feed the decision into byoExisting.eventHubSpillBeside',
  );
});

test('LOOM-OWNED adopted namespace (rg-csa-loom-*) => spill is deployed beside it', () => {
  // The live Commercial case. Breaking input: the pre-5c behaviour (adopted => never) returns false here.
  assert.equal(decide(ADOPTED, 'rg-csa-loom-dlz-default-centralus', '', 1), true);
  assert.equal(decide(ADOPTED, 'RG-CSA-LOOM-DLZ-X', '', 2), true, 'the prefix match is case-insensitive');
});

test('CUSTOMER-OWNED adopted namespace => NO spill (deploy-integrity R5), unless the adopt entry opts in', () => {
  // Breaking input: dropping the ownership test (treating every adopt as owned) flips this to true.
  assert.equal(decide(ADOPTED, 'rg-corp-eventing', '', 1), false);
  assert.equal(decide(ADOPTED, 'rg-corp-eventing', 'false', 1), false, 'an explicit non-true opt-in is not an opt-in');
  // Positive pair: the explicit opt-in is what turns it on, so this is not an always-false function.
  assert.equal(decide(ADOPTED, 'rg-corp-eventing', 'true', 1), true);
  assert.equal(decide(ADOPTED, 'rg-corp-eventing', 'TRUE', 1), true);
  // OPT-OUT: a customer whose RG happens to be named rg-csa-loom-* can decline with spill=false.
  // Breaking input: the pre-rework function (no opt-out) returns true here.
  assert.equal(decide(ADOPTED, 'rg-csa-loom-dlz-default-centralus', 'false', 1), false);
  assert.equal(decide(ADOPTED, 'rg-csa-loom-dlz-default-centralus', 'FALSE', 1), false);
  // Positive pair: the same rg with the opt-in unset / "true" still spills.
  assert.equal(decide(ADOPTED, 'rg-csa-loom-dlz-default-centralus', '', 1), true);
  assert.equal(decide(ADOPTED, 'rg-csa-loom-dlz-default-centralus', 'true', 1), true);
  // A prefix that merely CONTAINS the Loom name is not Loom-owned.
  assert.equal(decide(ADOPTED, 'corp-rg-csa-loom-x', '', 1), false);
});

test('no adopted namespace, an adopt entry with no resource group, or spill count 0 => no spill from this path', () => {
  assert.equal(decide('', 'rg-csa-loom-dlz-default-centralus', '', 1), false, 'greenfield: the DLZ module owns spill, not this path');
  assert.equal(decide(ADOPTED, '', '', 1), false, 'an adopt with no rg is never assumed Loom-owned');
  assert.equal(decide(ADOPTED, 'rg-csa-loom-dlz-default-centralus', 'true', 0), false, 'eventHubSpillNamespaceCount=0 disables spill');
});

test('admin plane: byoExisting.eventHubSpillBeside gates the deploy, and BOTH inputs are needed', () => {
  const v = (byo, ns, count) => evalArm(admin.variables.eventHubSpillBesideAdopted, {
    byoExisting: byo, loomEventHubSpillNamespaceCount: count, __variables: { existingEventHubNamespace: ns },
  });
  assert.equal(v({ eventHubSpillBeside: true }, ADOPTED, 1), true);
  // Breaking inputs: each missing precondition on its own.
  assert.equal(v({ eventHubSpillBeside: false }, ADOPTED, 1), false, 'root said customer-owned');
  assert.equal(v({}, ADOPTED, 1), false, 'key absent (e.g. dlz-attach callers) is not an opt-in');
  assert.equal(v({ eventHubSpillBeside: true }, '', 1), false, 'no adopted namespace');
  assert.equal(v({ eventHubSpillBeside: true }, ADOPTED, 0), false, 'count 0');
});

test('LOOM_EVENTHUB_SPILL_NAMESPACES is no longer forced empty for an adopted namespace', () => {
  const expr = admin.variables.effEventHubSpillNamespaces;
  // Positive: the env value is gated on the new variable ...
  assert.match(expr, /not\(variables\('eventHubSpillBesideAdopted'\)\)/);
  // ... and the OLD unconditional "adopted => empty" clause is gone. The breaking input is the old text.
  assert.doesNotMatch(expr, /or\(empty\(variables\('effEventHubNamespace'\)\), not\(empty\(variables\('existingEventHubNamespace'\)\)\)\)/);
  assert.match(expr, /join\(map\(range\(1, parameters\('loomEventHubSpillNamespaceCount'\)\)/, 'it still emits the names when allowed');
});

test('the spill module is deployed ONLY under that variable, at the adopted namespace RG, with the same grants and posture', () => {
  const m = admin.resources.eventHubsSpillAdopted;
  assert.equal(m.condition, "[variables('eventHubSpillBesideAdopted')]");
  assert.match(m.subscriptionId, /byoEventHubSub/, 'scoped to the ADOPTED namespace subscription, not the admin plane');
  assert.match(m.resourceGroup, /effEventHubRg/, 'scoped to the ADOPTED namespace resource group');
  const res = m.properties.template.resources;
  const ns = res.find((r) => r.type === 'Microsoft.EventHub/namespaces');
  assert.equal(ns.sku.name, 'Standard');
  assert.equal(ns.properties.disableLocalAuth, true, 'Entra-only');
  assert.equal(ns.properties.publicNetworkAccess, 'Disabled');
  assert.equal(ns.properties.isAutoInflateEnabled, false, 'cost bounded to the approved ~1 TU');
  // Console UAMI: Data Owner + Contributor + Data Receiver (same three as landing-zone spill); ADX receiver.
  const roleGuids = res.filter((r) => r.type === 'Microsoft.Authorization/roleAssignments').map((r) => r.properties.roleDefinitionId);
  for (const g of ['f526a384-b230-433a-b45c-95f59c4a2dec', 'b24988ac-6180-42a0-ab88-20f7382dd24c', 'a638d3c7-ab3a-418d-83e6-5f17a39d4fde']) {
    assert.ok(roleGuids.some((r) => r.includes(g)), `spill namespaces must carry role ${g}`);
  }
  assert.equal(roleGuids.length, 4, 'three Console grants + ADX receiver, nothing extra (the ADF grant is a nested module)');
});

test('the ADOPTED ADF factory MI gets Event Hubs Data Sender on every spill namespace (CDC sources)', () => {
  // Breaking input: the module without spillAdfDataSenderRole (the review round 1 blocker):
  // no assignment carries 2b629674-..., and CDC pipelines 403 writing to a spill hub.
  const m = admin.resources.eventHubsSpillAdopted;
  const res = m.properties.template.resources;
  const nested = res.filter((r) => String(r.name).includes('eh-spill-adf-sender'));
  assert.equal(nested.length, 1, 'exactly one (looped) grant module');
  assert.ok(nested[0].copy, 'looped over every spill namespace');
  // Conditional on a factory being named: with none there is nothing to grant to (no grant, no lookup).
  assert.match(nested[0].condition, /adfGrantActive|adfFactoryName/);
  // The principal is the FACTORY's system-assigned identity, resolved from the adopted coordinates.
  assert.match(JSON.stringify(nested[0].properties.parameters.adfPrincipalId), /Microsoft.DataFactory.factories/);
  const grants = nested[0].properties.template.resources.filter((r) => r.type === 'Microsoft.Authorization/roleAssignments');
  assert.equal(grants.length, 1);
  assert.ok(grants[0].properties.roleDefinitionId.includes('2b629674-e913-4c01-ae53-ef4638d8f975'));
  // Named from the principal id, as landing-zone does. Any other name is refused with RoleAssignmentExists
  // once the landing zone has made the same grant (Gov, 2026-12-29).
  assert.ok(grants[0].name.includes("parameters('adfPrincipalId'), '2b629674-e913-4c01-ae53-ef4638d8f975'"), grants[0].name);
  // The admin plane feeds it the adopted factory (adopt.adf), not an empty string.
  assert.match(JSON.stringify(m.properties.parameters.adfFactoryName), /existingAdfFactory/);
});

test('each spill namespace gets a private endpoint AND the servicebus DNS zone group (no dangling PE)', () => {
  const pe = admin.resources.eventHubsSpillAdoptedPe;
  const dns = admin.resources.eventHubsSpillAdoptedPeDns;
  assert.equal(pe.type, 'Microsoft.Network/privateEndpoints');
  assert.match(JSON.stringify(pe.properties), /eventHubsSpillAdopted'\)\.outputs\.spillNamespaceIds/, 'PE targets the module output (ordering + id)');
  assert.deepEqual(pe.properties.privateLinkServiceConnections[0].properties.groupIds, ['namespace']);
  assert.equal(dns.type, 'Microsoft.Network/privateEndpoints/privateDnsZoneGroups');
  assert.match(JSON.stringify(dns.properties), /privateDnsZoneIds\.value\.servicebus/, 'the zone group registers in the servicebus zone');
  // Both loops are empty when the variable is false: count is gated on it.
  for (const r of [pe, dns]) assert.match(r.copy.count, /if\(variables\('eventHubSpillBesideAdopted'\), parameters\('loomEventHubSpillNamespaceCount'\), 0\)/);
});

test('spill names: adopted base follows the SAME 50-char rule as landing-zone/eventhubs.bicep', () => {
  const moduleVars = admin.resources.eventHubsSpillAdopted.properties.template.variables;
  const lz = readFileSync(resolve(REPO, 'platform/fiab/bicep/modules/landing-zone/eventhubs.bicep'), 'utf8');
  const mod = readFileSync(resolve(REPO, 'platform/fiab/bicep/modules/admin-plane/eventhubs-spill-adopted.bicep'), 'utf8');
  const norm = (s) => s.replace(/nsName|mainNamespaceName/g, 'BASE');
  const pick = (s) => norm(s.match(/var spillBase = (.*)/)[1]);
  assert.equal(pick(mod), pick(lz), 'the two spillBase expressions must stay byte-identical modulo the base variable name');
  assert.ok(moduleVars.spillBase, 'the module compiles spillBase');
});
