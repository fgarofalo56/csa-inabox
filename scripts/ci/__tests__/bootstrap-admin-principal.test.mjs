/**
 * bootstrap-admin-principal.test.mjs — the runtime refusal and the static shape
 * guard for the bootstrap tenant-admin binding (refs #3109).
 *
 * MUTATION-PROVED THROUGHOUT. Every rule is exercised twice: once against the
 * REAL repo (or a correct binding), where it must PASS, and once against a
 * mutant, where it must FAIL with the code that names the defect. A rule only
 * ever observed passing is not a rule.
 *
 * The mutants are ADDITIVE wherever a shape allows it — a second env entry
 * appended after the good one, a second lane added beside the working one, an
 * extra oid appended to a valid one. Replacing the only good entry trips the
 * population floor and reads as proven while the additive blind spot survives;
 * that is how sprint-1's guards passed on trees that were already broken.
 *
 * Run: node --test scripts/ci/__tests__/bootstrap-admin-principal.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  classifyOdataType,
  evaluateBinding,
  lookupPrincipal,
  graphBase,
  splitIds,
  GUID_RE,
  main as refusalMain,
  SOVEREIGN_EXPLICIT_LANES,
} from '../bootstrap-admin-principal.mjs';
import {
  checkBicep,
  checkLanes,
  laneFromYaml,
  readLanes,
  rawRun,
  boundAdminParams,
  bicepVarExpression,
} from '../check-admin-principal-kind.mjs';
import { parseWorkflowSteps, ADMIN_PLANE } from '../check-reconcile-safety.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..', '..');
const BICEP = readFileSync(ADMIN_PLANE, 'utf8').replace(/\r\n/g, '\n');
const COMMERCIAL = readFileSync(
  path.join(REPO_ROOT, '.github', 'workflows', 'deploy-fiab-commercial.yml'),
  'utf8',
).replace(/\r\n/g, '\n');

/** Real object ids from the tenant this repo deploys, by KIND. */
const USER_OID = '866a2e12-0fee-4c99-923c-7cdfd61e08cd'; // FIAB_TENANT_ADMIN_OID repo variable
const GROUP_OID = '716f5ec5-20d0-4713-9e42-57ef931cd665'; // FIAB_ADMIN_GROUP_ID repo variable ("Loom Admins")
const SP_OID = 'b9c3cc65-522e-49c9-ad02-914676aa5a6b'; // the deploy service principal

/** A directory that answers the way the live tenant answered on 2026-08-11. */
const DIRECTORY = {
  [USER_OID]: { kind: 'user', detail: 'Graph @odata.type=#microsoft.graph.user' },
  [GROUP_OID]: { kind: 'group', detail: 'Graph @odata.type=#microsoft.graph.group' },
  [SP_OID]: { kind: 'servicePrincipal', detail: 'Graph @odata.type=#microsoft.graph.servicePrincipal' },
};
const lookup = (id) => DIRECTORY[id] ?? { kind: 'absent', detail: `Graph 404 Request_ResourceNotFound for ${id}` };

const codes = (r) => r.findings.map((f) => f.code);
const BOUND = { oid: USER_OID, oidSource: 'repo var', groupRaw: GROUP_OID, groupSource: 'repo var', deployAppsEnabled: 'true', lane: 'x.yml', lookup };

// ---------------------------------------------------------------------------
// classifyOdataType
// ---------------------------------------------------------------------------
test('classifyOdataType maps the three principal kinds and refuses to guess', () => {
  assert.equal(classifyOdataType('#microsoft.graph.user'), 'user');
  assert.equal(classifyOdataType('#microsoft.graph.servicePrincipal'), 'servicePrincipal');
  assert.equal(classifyOdataType('#microsoft.graph.group'), 'group');
  // An unknown type is NOT quietly a user.
  assert.equal(classifyOdataType('#microsoft.graph.device'), 'other');
  // EMPTY IS UNKNOWN, NOT SAFE.
  assert.equal(classifyOdataType(''), 'unresolved');
  assert.equal(classifyOdataType(undefined), 'unresolved');
});

// ---------------------------------------------------------------------------
// evaluateBinding — the verdict
// ---------------------------------------------------------------------------
test('BASELINE: the real repo-variable binding (user oid + group) passes', () => {
  const r = evaluateBinding(BOUND);
  assert.deepEqual(codes(r), []);
  assert.equal(r.ok, true);
  assert.equal(r.checked, 2, 'both bound ids must actually be classified');
});

test('MUTATION: a service-principal oid is REFUSED, with the good group still bound', () => {
  const r = evaluateBinding({ ...BOUND, oid: SP_OID });
  assert.equal(r.ok, false);
  assert.ok(codes(r).includes('oid-is-service-principal'), codes(r).join(','));
  const msg = r.findings.find((f) => f.code === 'oid-is-service-principal').message;
  assert.match(msg, /SERVICE PRINCIPAL/);
  assert.match(msg, /#microsoft\.graph\.servicePrincipal/, 'the message must cite what Graph actually said');
});

test('MUTATION (additive): appending the SP oid to a VALID oid still fails', () => {
  const r = evaluateBinding({ ...BOUND, oid: `${USER_OID},${SP_OID}` });
  assert.equal(r.ok, false);
  assert.ok(codes(r).includes('oid-is-service-principal'));
  // …and the comma itself is a defect: feature-gate.ts compares with ===.
  assert.ok(codes(r).includes('oid-multi-valued'));
});

test('MUTATION (additive): appending a NON-group to a valid group binding fails', () => {
  const r = evaluateBinding({ ...BOUND, groupRaw: `${GROUP_OID},${SP_OID}` });
  assert.equal(r.ok, false);
  assert.deepEqual(codes(r), ['group-not-a-group']);
});

test('MUTATION: a group oid in the OID slot is refused (and vice versa)', () => {
  assert.ok(codes(evaluateBinding({ ...BOUND, oid: GROUP_OID })).includes('oid-is-group'));
  assert.ok(codes(evaluateBinding({ ...BOUND, groupRaw: USER_OID })).includes('group-not-a-group'));
});

test('MUTATION: an oid that names nothing in the tenant is refused', () => {
  const r = evaluateBinding({ ...BOUND, oid: '00000000-1111-2222-3333-444444444444' });
  assert.equal(r.ok, false);
  assert.deepEqual(codes(r), ['oid-absent']);
});

test('UNRESOLVED IS NOT SAFE: a lookup that could not complete refuses', () => {
  const blind = () => ({ kind: 'unresolved', detail: 'az rest exited 1: Authorization_RequestDenied' });
  const r = evaluateBinding({ ...BOUND, lookup: blind });
  assert.equal(r.ok, false);
  assert.ok(codes(r).includes('oid-unresolved'));
  assert.ok(codes(r).includes('group-unresolved'));
  assert.match(
    r.findings[0].message,
    /NOT CLASSIFIED/,
    'the message must say the lookup did not complete — never assert a principal type it did not read',
  );
});

test('EMPTY POPULATION IS A FAILURE: bindings present but nothing classified', () => {
  // A resolver that quietly reports nothing must not read as "0 violations".
  const r = evaluateBinding({ ...BOUND, oid: '', groupRaw: 'not-a-guid' });
  assert.equal(r.ok, false);
  assert.deepEqual(codes(r), ['group-not-a-guid']);
  assert.equal(r.checked, 0);
});

test('no binding at all REFUSES when the Container Apps are rendered', () => {
  const r = evaluateBinding({ ...BOUND, oid: '', groupRaw: '' });
  assert.equal(r.ok, false);
  assert.deepEqual(codes(r), ['no-binding']);
});

test('no binding is ALLOWED only when DEPLOY_APPS_ENABLED is explicitly false', () => {
  const r = evaluateBinding({ ...BOUND, oid: '', groupRaw: '', deployAppsEnabled: 'false' });
  assert.equal(r.ok, true);
  assert.match(r.notes.join(' '), /no Container App is rendered/);
});

test('EMPTY VALUE IS UNKNOWN, NOT SAFE: a blank DEPLOY_APPS_ENABLED is treated as rendering', () => {
  const r = evaluateBinding({ ...BOUND, oid: '', groupRaw: '', deployAppsEnabled: '' });
  assert.equal(r.ok, false, 'an unknown apps flag must take the STRICT branch');
  assert.deepEqual(codes(r), ['no-binding']);
  assert.match(r.notes.join(' '), /not true\/false/);
});

test('a non-GUID binding is refused before any directory read', () => {
  let reads = 0;
  const counting = (id) => {
    reads++;
    return lookup(id);
  };
  const r = evaluateBinding({ ...BOUND, oid: 'my-user@contoso.com', lookup: counting });
  assert.ok(codes(r).includes('oid-not-a-guid'));
  assert.equal(reads, 1, 'only the group id should have been read');
});

test('GUID_RE / splitIds handle the shapes a repo variable can carry', () => {
  assert.ok(GUID_RE.test(USER_OID));
  assert.ok(!GUID_RE.test(`${USER_OID} `), 'trailing space is not part of the id');
  assert.deepEqual(splitIds(` ${USER_OID} , ${GROUP_OID} ,, `), [USER_OID, GROUP_OID]);
  assert.deepEqual(splitIds(''), []);
  assert.deepEqual(splitIds(undefined), []);
});

// ---------------------------------------------------------------------------
// lookupPrincipal — the Graph transport, driven by a fake `az`
// ---------------------------------------------------------------------------
const azOk = (body) => () => ({ code: 0, stdout: JSON.stringify(body), stderr: '' });
const azErr = (stderr, code = 1) => () => ({ code, stdout: '', stderr });

test('lookupPrincipal classifies a Graph 200 by @odata.type', () => {
  const r = lookupPrincipal(SP_OID, { exec: azOk({ '@odata.type': '#microsoft.graph.servicePrincipal' }), base: 'https://graph.example' });
  assert.equal(r.kind, 'servicePrincipal');
});

test('lookupPrincipal reports a 404 as ABSENT, not as a principal type', () => {
  const r = lookupPrincipal(USER_OID, { exec: azErr('ERROR: Not Found({"error":{"code":"Request_ResourceNotFound"}})'), base: 'https://graph.example' });
  assert.equal(r.kind, 'absent');
});

test('R7: a DENIED read is unresolved and names the remediation, never a type', () => {
  const r = lookupPrincipal(USER_OID, { exec: azErr('ERROR: Authorization_RequestDenied: Insufficient privileges to complete the operation.'), base: 'https://graph.example' });
  assert.equal(r.kind, 'unresolved');
  assert.match(r.detail, /REFUSED the directory read/);
  assert.match(r.detail, /Directory\.Read\.All/);
  assert.doesNotMatch(r.detail, /is a service principal/);
});

test('lookupPrincipal retries a TRANSIENT failure and fails closed on exhaustion', () => {
  let calls = 0;
  const flaky = () => {
    calls++;
    return calls < 3
      ? { code: 1, stdout: '', stderr: 'ERROR: 503 Service Unavailable' }
      : { code: 0, stdout: JSON.stringify({ '@odata.type': '#microsoft.graph.user' }), stderr: '' };
  };
  const ok = lookupPrincipal(USER_OID, { exec: flaky, base: 'https://graph.example', sleep: () => {} });
  assert.equal(ok.kind, 'user');
  assert.equal(calls, 3);

  let always = 0;
  const dead = () => {
    always++;
    return { code: 1, stdout: '', stderr: 'ERROR: 503 Service Unavailable' };
  };
  const exhausted = lookupPrincipal(USER_OID, { exec: dead, base: 'https://graph.example', sleep: () => {} });
  assert.equal(exhausted.kind, 'unresolved', 'a retry that cannot fail is forbidden');
  assert.equal(always, 3);
});

test('lookupPrincipal does not pass a body it could not parse', () => {
  const r = lookupPrincipal(USER_OID, { exec: () => ({ code: 0, stdout: '<html>login</html>', stderr: '' }), base: 'https://graph.example' });
  assert.equal(r.kind, 'unresolved');
});

test('CLOUD PARITY: the Graph host comes from az cloud show, never a literal', () => {
  const src = readFileSync(path.join(REPO_ROOT, 'scripts', 'ci', 'bootstrap-admin-principal.mjs'), 'utf8');
  const code = src
    .split('\n')
    .filter((l) => !/^\s*\*|^\s*\/\//.test(l))
    .join('\n');
  assert.doesNotMatch(code, /graph\.microsoft\.(com|us)/, 'a hard-coded Graph host classifies nothing in a sovereign boundary');

  const gov = graphBase(() => ({ code: 0, stdout: 'https://graph.microsoft.us/\n', stderr: '' }));
  assert.deepEqual(gov, { ok: true, base: 'https://graph.microsoft.us' });
  // …and an unreadable cloud is a refusal, not a Commercial assumption.
  const blind = graphBase(() => ({ code: 1, stdout: '', stderr: 'ERROR: Please run az login' }));
  assert.equal(blind.ok, false);
});

// ---------------------------------------------------------------------------
// check-bootstrap-admin-binding — B1/B2 against the REAL bicep, then mutants
// ---------------------------------------------------------------------------
test('BASELINE: the real admin-plane bicep satisfies B1 + B2', () => {
  const r = checkBicep(BICEP);
  assert.deepEqual(r.violations.map((v) => v.code), []);
  assert.ok(bicepVarExpression(BICEP, 'effectiveTenantAdminOid'), 'the guarded variable must exist to be guarded');
});

test('MUTATION B1: restoring the ungated deployer().objectId fallback FAILS, naming the file', () => {
  const mutant = BICEP.replace(
    /var effectiveTenantAdminOid = !empty\(loomTenantAdminOid\)\n[\s\S]*?deployer\(\)\.objectId\)\n/,
    "var effectiveTenantAdminOid = !empty(loomTenantAdminOid) ? loomTenantAdminOid : (hasRealAdminGroup ? '' : deployer().objectId)\n",
  );
  assert.notEqual(mutant, BICEP, 'the mutation must actually change the tree');
  const r = checkBicep(mutant);
  assert.deepEqual(r.violations.map((v) => v.code), ['deployer-oid-ungated']);
  assert.match(r.violations[0].msg, /admin-plane\/main\.bicep:\d+/);
});

test('MUTATION B1: the guard is keyed to the MISMATCH — removing the UPN test alone fails', () => {
  // The unsafe token (deployer().objectId) is untouched; only the discriminator
  // is dropped. A rule keyed to the unsafe string alone would stay quiet here.
  const mutant = BICEP.replace(/deployer\(\)\.\?userPrincipalName \?\? ''/, "'someone@example.com'");
  assert.notEqual(mutant, BICEP);
  assert.deepEqual(checkBicep(mutant).violations.map((v) => v.code), ['deployer-oid-ungated']);
});

test('MUTATION B2 (additive): a SECOND LOOM_TENANT_ADMIN_OID env entry FAILS', () => {
  // Azure keeps the LAST entry, so appending beside the good one is the shape
  // that actually ships the defect. The good entry is left in place.
  const mutant = BICEP.replace(
    "{ name: 'LOOM_TENANT_ADMIN_OID', value: effectiveTenantAdminOid }",
    "{ name: 'LOOM_TENANT_ADMIN_OID', value: effectiveTenantAdminOid }\n            { name: 'LOOM_TENANT_ADMIN_OID', value: deployer().objectId }",
  );
  assert.notEqual(mutant, BICEP);
  const found = checkBicep(mutant).violations.map((v) => v.code);
  assert.ok(found.includes('env-entry-duplicated'), found.join(','));
  assert.ok(found.includes('env-entry-unguarded'), found.join(','));
});

test('EMPTY POPULATION: if the guarded variable disappears, the guard FAILS', () => {
  const mutant = BICEP.replace(/var effectiveTenantAdminOid = /, 'var somethingElseEntirely = ');
  assert.deepEqual(checkBicep(mutant).violations.map((v) => v.code), ['bicep-var-missing']);
});

// ---------------------------------------------------------------------------
// check-bootstrap-admin-binding — W1/W2 against the REAL lanes, then mutants
// ---------------------------------------------------------------------------
const LANE_OK = `
jobs:
  deploy:
    steps:
      - name: Compose
        run: |
          add --parameters "loomTenantAdminOid=$OID"
      - name: Bootstrap admin binding is a HUMAN admin
        run: node scripts/ci/bootstrap-admin-principal.mjs
      - name: Apply
        run: az deployment sub create --name x
`;

test('BASELINE: the real workflow tree satisfies W1 + W2', () => {
  const r = checkLanes();
  assert.deepEqual(r.violations.map((v) => v.code), []);
  const commercial = r.lanes.find((l) => l.file === 'deploy-fiab-commercial.yml');
  assert.ok(commercial, 'the Commercial lane must be in the population');
  assert.ok(commercial.bound.has('loomTenantAdminOid'));
  assert.ok(commercial.refusal, 'the Commercial lane must run the refusal');
  assert.ok(
    commercial.refusal.startLine < commercial.firstMutating.startLine,
    'the refusal must precede the first ARM call',
  );
});

// #5533 — this test USED to pin the sovereign lanes as group-only. That state
// was the defect: group-only re-rendered the Gov console with an empty
// LOOM_TENANT_ADMIN_OID and gov-gates went red 48/48. It now pins the opposite.
// Breaking value: deleting the `loomTenantAdminOid` param line, or the refusal
// step, or moving `az cloud set` below the refusal, from ANY of these lanes.
const BOUNDARY_LANES = {
  'deploy-fiab-commercial.yml': { gov: false, cred: 'AZURE_CLIENT_ID' },
  'deploy-fiab-gcch.yml': { gov: true, cred: 'AZURE_GOV_CLIENT_ID' },
  'deploy-fiab-il5.yml': { gov: true, cred: 'AZURE_GOV_CLIENT_ID' },
  'deploy-fiab-gcc.yml': { gov: false, cred: 'AZURE_GCC_CLIENT_ID' },
};

test('CLOUD PARITY (#5533): every boundary lane binds an OID, refuses it before ARM, in the right cloud', () => {
  const lanes = readLanes();
  for (const [f, want] of Object.entries(BOUNDARY_LANES)) {
    const lane = lanes.find((l) => l.file === f);
    assert.ok(lane, `${f} must be in the derived per-cloud table`);
    assert.ok(lane.bound.has('loomTenantAdminGroupId'), `${f} binds the admin group`);
    assert.ok(lane.bound.has('loomTenantAdminOid'), `${f} must bind loomTenantAdminOid (group-only is the #5533 defect)`);
    assert.ok(lane.refusal, `${f} must run the refusal`);
    assert.equal(lane.refusal.if.trim(), '', `${f}: the refusal must be unconditional`);
    assert.ok(lane.refusal.startLine < lane.firstMutating.startLine, `${f}: refusal (L${lane.refusal.startLine}) must precede the first ARM call (L${lane.firstMutating.startLine})`);
    assert.ok(lane.steps.some((s) => s.body.join('\n').includes(`secrets.${want.cred}`)), `${f} logs in with ${want.cred}`);
    if (want.gov) {
      assert.ok(lane.cloudSet, `${f} must run az cloud set --name AzureUSGovernment`);
      assert.ok(lane.cloudSet.startLine < lane.refusal.startLine, `${f}: cloud set (L${lane.cloudSet.startLine}) must precede the refusal (L${lane.refusal.startLine})`);
    }
    if (f !== 'deploy-fiab-commercial.yml') {
      assert.equal(lane.commercialSource, undefined, `${f} must not read a Commercial admin binding`);
      const resolver = lane.steps.find((s) => s.raw.includes('scripts/ci/resolve-bootstrap-admin-oid.mjs'));
      assert.ok(resolver, `${f} must PRODUCE the oid with resolve-bootstrap-admin-oid.mjs`);
      assert.ok(resolver.startLine < lane.refusal.startLine, `${f}: the resolver must feed the refusal`);
      const refusalEnv = lane.refusal.body.join('\n');
      assert.match(refusalEnv, /TENANT_ADMIN_OID:\s*\$\{\{\s*steps\.admin_oid\.outputs\.tenant_admin_oid\s*\}\}/, `${f}: the refusal classifies the RESOLVED oid`);
    }
  }
});

test('MUTATION W3 (#5533): the GCC-High lane as it was on main (group-only) FAILS the guard', () => {
  // The REAL pre-fix shape, rebuilt from the current file by deleting exactly
  // what this change added: the OID param lines and the two new steps.
  const GCCH = readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'deploy-fiab-gcch.yml'), 'utf8').replace(/\r\n/g, '\n');
  const groupOnly = GCCH.split('\n').filter((l) => !l.includes('--parameters loomTenantAdminOid=')).join('\n');
  assert.notEqual(groupOnly, GCCH, 'the mutation must remove at least one OID binding');
  const others = readLanes().filter((l) => l.file !== 'deploy-fiab-gcch.yml');
  const r = checkLanes([...others, laneFromYaml('deploy-fiab-gcch.yml', groupOnly)]);
  assert.deepEqual(r.violations.map((v) => v.code), ['boundary-lane-group-only']);
  assert.match(r.violations[0].msg, /deploy-fiab-gcch\.yml/);
});

test('MUTATION W1 (#5533): the refusal step removed from GCC-High FAILS (oid bound, unclassified)', () => {
  const GCCH = readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'deploy-fiab-gcch.yml'), 'utf8').replace(/\r\n/g, '\n');
  const mutant = GCCH.replace('        run: node scripts/ci/bootstrap-admin-principal.mjs\n', '        run: echo skipped\n');
  assert.notEqual(mutant, GCCH);
  const others = readLanes().filter((l) => l.file !== 'deploy-fiab-gcch.yml');
  assert.deepEqual(checkLanes([...others, laneFromYaml('deploy-fiab-gcch.yml', mutant)]).violations.map((v) => v.code), ['oid-lane-without-refusal']);
});

test('MUTATION W4: a Gov lane whose refusal runs before `az cloud set` FAILS', () => {
  const yaml = `
jobs:
  deploy:
    steps:
      - name: Login
        with:
          creds: '{"clientId": "\${{ secrets.AZURE_GOV_CLIENT_ID }}"}'
      - name: Bootstrap admin binding is a HUMAN admin
        run: node scripts/ci/bootstrap-admin-principal.mjs
      - name: Set Azure cloud to Gov
        run: az cloud set --name AzureUSGovernment
      - name: Apply
        run: az deployment sub create --parameters loomTenantAdminOid=$O --parameters loomTenantAdminGroupId=$G
`;
  assert.deepEqual(checkLanes([laneFromYaml('deploy-fiab-x.yml', yaml)]).violations.map((v) => v.code), ['gov-graph-step-before-cloud-set']);
  // Breaking value for the positive arm: the SAME lane with the two steps swapped passes.
  const fixed = yaml.replace(
    '      - name: Bootstrap admin binding is a HUMAN admin\n        run: node scripts/ci/bootstrap-admin-principal.mjs\n      - name: Set Azure cloud to Gov\n        run: az cloud set --name AzureUSGovernment\n',
    '      - name: Set Azure cloud to Gov\n        run: az cloud set --name AzureUSGovernment\n      - name: Bootstrap admin binding is a HUMAN admin\n        run: node scripts/ci/bootstrap-admin-principal.mjs\n',
  );
  assert.notEqual(fixed, yaml);
  assert.deepEqual(checkLanes([laneFromYaml('deploy-fiab-x.yml', fixed)]).violations.map((v) => v.code), []);
});

test('MUTATION W4 (#5533): the OID RESOLVER moved above `az cloud set` in GCC-High FAILS', () => {
  // Breaking value: the resolver reading Graph while az is still on AzureCloud.
  const GCCH = readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'deploy-fiab-gcch.yml'), 'utf8').replace(/\r\n/g, '\n');
  const block = GCCH.match(/      - name: Resolve the bootstrap tenant-admin OID[\s\S]*?node scripts\/ci\/resolve-bootstrap-admin-oid\.mjs\n/)[0];
  const anchor = '      - name: Set Azure cloud to Gov\n';
  assert.equal(GCCH.split(anchor).length, 2, 'exactly one cloud-set anchor');
  const mutant = GCCH.replace(block, '').replace(anchor, block + anchor);
  assert.notEqual(mutant, GCCH);
  const others = readLanes().filter((l) => l.file !== 'deploy-fiab-gcch.yml');
  const r = checkLanes([...others, laneFromYaml('deploy-fiab-gcch.yml', mutant)]);
  assert.deepEqual(r.violations.map((v) => v.code), ['gov-graph-step-before-cloud-set']);
  assert.match(r.violations[0].msg, /resolve-bootstrap-admin-oid\.mjs/);
});

test('MUTATION W5: a sovereign lane reading the COMMERCIAL admin oid FAILS', () => {
  const GCCH = readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'deploy-fiab-gcch.yml'), 'utf8').replace(/\r\n/g, '\n');
  const mutant = GCCH.replace('REPO_VAR_OID: ${{ vars.FIAB_GOV_TENANT_ADMIN_OID }}', 'REPO_VAR_OID: ${{ vars.FIAB_TENANT_ADMIN_OID }}');
  assert.notEqual(mutant, GCCH);
  const others = readLanes().filter((l) => l.file !== 'deploy-fiab-gcch.yml');
  assert.deepEqual(checkLanes([...others, laneFromYaml('deploy-fiab-gcch.yml', mutant)]).violations.map((v) => v.code), ['sovereign-lane-commercial-admin-source']);
});

test('MUTATION W1 (additive): a NEW lane that binds an oid without the refusal FAILS', () => {
  const good = readLanes();
  const rogue = laneFromYaml('deploy-fiab-newcloud.yml', LANE_OK.replace('      - name: Bootstrap admin binding is a HUMAN admin\n        run: node scripts/ci/bootstrap-admin-principal.mjs\n', ''));
  const r = checkLanes([...good, rogue]);
  assert.deepEqual(r.violations.map((v) => v.code), ['oid-lane-without-refusal']);
  assert.match(r.violations[0].msg, /deploy-fiab-newcloud\.yml/);
});

test('MUTATION W1: a refusal behind an `if:` is not a refusal', () => {
  const lane = laneFromYaml(
    'deploy-x.yml',
    LANE_OK.replace(
      '      - name: Bootstrap admin binding is a HUMAN admin\n',
      "      - name: Bootstrap admin binding is a HUMAN admin\n        if: github.event_name == 'workflow_dispatch'\n",
    ),
  );
  assert.deepEqual(checkLanes([lane]).violations.map((v) => v.code), ['refusal-conditional']);
});

test('MUTATION W1: a refusal placed AFTER the apply FAILS', () => {
  const lane = laneFromYaml(
    'deploy-x.yml',
    `
jobs:
  deploy:
    steps:
      - name: Compose
        run: |
          add --parameters "loomTenantAdminOid=$OID"
      - name: Apply
        run: az deployment sub create --name x
      - name: Bootstrap admin binding is a HUMAN admin
        run: node scripts/ci/bootstrap-admin-principal.mjs
`,
  );
  assert.deepEqual(checkLanes([lane]).violations.map((v) => v.code), ['refusal-after-arm']);
});

test('EMPTY POPULATION: zero lanes, or zero OID-binding lanes, both FAIL', () => {
  assert.deepEqual(checkLanes([]).violations.map((v) => v.code), ['no-lanes-found']);
  const groupOnly = laneFromYaml('deploy-gov.yml', `
jobs:
  deploy:
    steps:
      - name: Apply
        run: az deployment sub create --parameters loomTenantAdminGroupId=$G
`);
  assert.deepEqual(checkLanes([groupOnly]).violations.map((v) => v.code), ['no-oid-lane-found']);
});

// ---------------------------------------------------------------------------
// The parser the lane rules stand on
// ---------------------------------------------------------------------------
test('COMMENTS DO NOT COUNT, and QUOTING IS UNWRAPPED before a name is judged', () => {
  const steps = parseWorkflowSteps(`
jobs:
  j:
    steps:
      - name: prose only
        run: |
          # add --parameters "loomTenantAdminOid=$X"   <- a comment, not a binding
          echo hello
      - name: quoted binding
        run: |
          add --parameters "loomTenantAdminOid=$X"
      - name: unquoted binding
        run: |
          az deployment sub create --parameters loomTenantAdminGroupId=$G
`).map((s) => ({ ...s, raw: rawRun(s.body) }));
  assert.equal(boundAdminParams(steps[0].raw).size, 0, 'a commented-out binding must not count');
  assert.deepEqual([...boundAdminParams(steps[1].raw)], ['loomTenantAdminOid']);
  assert.deepEqual([...boundAdminParams(steps[2].raw)], ['loomTenantAdminGroupId']);
});

test('the Commercial lane hands the COMPOSED values to the refusal, not the raw inputs', () => {
  // A second resolution of the binding is a second copy that can drift (#3022).
  const step = parseWorkflowSteps(COMMERCIAL).find((s) => rawRun(s.body).includes('bootstrap-admin-principal.mjs'));
  assert.ok(step, 'the Commercial lane must carry the refusal step');
  const env = step.body.join('\n');
  assert.match(env, /TENANT_ADMIN_OID:\s*\$\{\{\s*steps\.params\.outputs\.tenant_admin_oid\s*\}\}/);
  assert.match(env, /TENANT_ADMIN_GROUP_ID:\s*\$\{\{\s*steps\.params\.outputs\.tenant_admin_group\s*\}\}/);
  assert.match(env, /DEPLOY_APPS_ENABLED:/);
});

// ---------------------------------------------------------------------------
// #5545 — on a SOVEREIGN lane an EXPLICIT oid is shape-checked with NO Graph
// read; Commercial, and the sovereign derive/carry path, still classify.
// ---------------------------------------------------------------------------
/** An `az` that records every call and answers like the live tenant. */
function recordingAz() {
  const calls = [];
  const exec = (args) => {
    calls.push(args);
    if (args[0] === 'cloud') return { code: 0, stdout: args.includes('name') ? 'AzureUSGovernment\n' : 'https://graph.microsoft.us\n', stderr: '' };
    const id = String(args[args.indexOf('--url') + 1]).split('/').pop();
    const kind = DIRECTORY[id]?.kind === 'group' ? '#microsoft.graph.group' : '#microsoft.graph.user';
    return { code: 0, stdout: JSON.stringify({ '@odata.type': kind }), stderr: '' };
  };
  return { exec, calls };
}
const SOVEREIGN_ENV = {
  DEPLOY_LANE: '.github/workflows/deploy-fiab-gcch.yml',
  BOUNDARY: 'GCC-High',
  TENANT_ADMIN_OID: USER_OID,
  TENANT_ADMIN_OID_SOURCE: 'the FIAB_GOV_TENANT_ADMIN_OID repo variable',
  TENANT_ADMIN_OID_EXPLICIT: 'true',
  TENANT_ADMIN_GROUP_ID: GROUP_OID,
  DEPLOY_APPS_ENABLED: 'true',
};

test('SOVEREIGN EXPLICIT: ZERO Graph calls and exit 0 — breaking value: any az call on this path', () => {
  for (const [lane, boundary] of SOVEREIGN_EXPLICIT_LANES) {
    const { exec, calls } = recordingAz();
    const logs = [];
    assert.equal(refusalMain({ ...SOVEREIGN_ENV, DEPLOY_LANE: lane, BOUNDARY: boundary }, { exec, log: (l) => logs.push(l) }), 0, logs.join('\n'));
    assert.equal(calls.length, 0, `${lane}: az was called ${JSON.stringify(calls)}`);
    assert.match(logs.join('\n'), /SHAPE only/);
  }
});

test('SOVEREIGN EXPLICIT: a non-GUID, a placeholder, or a list is REFUSED with zero Graph calls', () => {
  for (const bad of ['not-a-guid', '00000000-0000-0000-0000-000000000001', `${USER_OID},${GROUP_OID}`]) {
    const { exec, calls } = recordingAz();
    assert.equal(refusalMain({ ...SOVEREIGN_ENV, TENANT_ADMIN_OID: bad }, { exec, log: () => {} }), 1, `breaking value: accepting ${bad}`);
    assert.equal(calls.length, 0);
  }
});

test('the skip is gated on LANE + BOUNDARY + explicit — breaking value: Commercial (or derive) skipping Graph', () => {
  const variants = [
    ['Commercial lane, even with explicit=true', { DEPLOY_LANE: '.github/workflows/deploy-fiab-commercial.yml', BOUNDARY: '' }],
    ['sovereign lane, derived oid (explicit=false)', { TENANT_ADMIN_OID_EXPLICIT: 'false' }],
    ['sovereign lane with a mismatched BOUNDARY', { BOUNDARY: 'AzureCloud' }],
  ];
  for (const [label, override] of variants) {
    const { exec, calls } = recordingAz();
    assert.equal(refusalMain({ ...SOVEREIGN_ENV, ...override }, { exec, log: () => {} }), 0, label);
    assert.ok(calls.some((c) => c[0] === 'rest'), `${label}: must classify through Graph`);
  }
});

test('each sovereign lane wires the explicit flag from the resolver, and Commercial does not', () => {
  for (const f of ['deploy-fiab-gcch.yml', 'deploy-fiab-il5.yml', 'deploy-fiab-gcc.yml']) {
    const y = readFileSync(path.join(REPO_ROOT, '.github', 'workflows', f), 'utf8').replace(/\r\n/g, '\n');
    const step = parseWorkflowSteps(y).find((s) => rawRun(s.body).includes('bootstrap-admin-principal.mjs'));
    assert.match(step.body.join('\n'), /TENANT_ADMIN_OID_EXPLICIT:\s*\$\{\{\s*steps\.admin_oid\.outputs\.tenant_admin_oid_explicit\s*\}\}/, f);
    assert.ok(SOVEREIGN_EXPLICIT_LANES.has(`.github/workflows/${f}`), f);
  }
  // Absence paired with the positive arm above (the sovereign lanes DO carry it).
  assert.doesNotMatch(COMMERCIAL, /TENANT_ADMIN_OID_EXPLICIT/, 'Commercial must never opt into the skip');
  assert.equal(SOVEREIGN_EXPLICIT_LANES.has('.github/workflows/deploy-fiab-commercial.yml'), false);
});
