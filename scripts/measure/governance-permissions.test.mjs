/**
 * Tests for governance-permissions.mjs. Run: node --test scripts/measure/governance-permissions.test.mjs
 *
 * assertion-design.md: each test states the input that would break it. Fixture ids are
 * short fake values (no high-entropy strings, gitleaks) and the CLI test writes its
 * fixture to the OS temp dir, never into the tracked tree.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  expectedAssignments, armMatches, kustoMatches, readBack, render, exitCodeFor, fixtureReaders, ROLE, KUSTO_ROLE,
} from './governance-permissions.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, 'governance-permissions.mjs');

const PV = 'pppppppp-0000-0000-0000-000000000001'; // Purview MSI
const CON = 'cccccccc-0000-0000-0000-000000000002'; // Console UAMI
const SA = '/subscriptions/s1/resourceGroups/rg-lake/providers/Microsoft.Storage/storageAccounts/salake';
const ADX = '/subscriptions/s1/resourceGroups/rg-admin/providers/Microsoft.Kusto/clusters/adxloom';
const RG = '/subscriptions/s1/resourceGroups/rg-lake';

const arm = (principalId, scope, role) => ({ principalId, scope, roleDefinitionName: role });
const FULL = () => ({
  purviewPrincipalId: PV,
  consolePrincipalId: CON,
  storageIds: [SA],
  adxIds: [ADX],
  armAssignments: [
    arm(PV, SA, ROLE.STORAGE_BLOB_DATA_READER.name),
    arm(CON, SA, ROLE.READER.name),
    arm(CON, ADX, ROLE.READER.name),
  ],
  kustoAssignments: { [ADX]: [{ properties: { principalId: PV, role: KUSTO_ROLE } }] },
});
const run = (fx) => {
  const rb = readBack(expectedAssignments(fx), fixtureReaders(fx));
  return { rb, exit: exitCodeFor(rb) };
};

test('all four expected assignments present -> exit 0 and 4/4', () => {
  const { rb, exit } = run(FULL());
  // Breaks if expectedAssignments emits fewer/more than 4 rows (2 storage + 2 ADX) or any present flag is wrong.
  assert.equal(rb.results.length, 4);
  assert.equal(rb.present.length, 4);
  assert.equal(exit, 0);
});

test('deleting ONE Purview-MSI storage assignment -> exit 1 and the line names principal, role and scope', () => {
  const fx = FULL();
  fx.armAssignments = fx.armAssignments.filter((a) => !(a.principalId === PV)); // the deleted assignment
  const { rb, exit } = run(fx);
  assert.equal(exit, 1, 'a missing Purview-MSI assignment must be a non-zero exit');
  assert.equal(rb.missing.length, 1, 'exactly the one deleted assignment is missing, not the other three');
  const text = render(rb);
  const line = text.split('\n').find((l) => l.startsWith('MISSING'));
  assert.ok(line.includes(PV) && line.includes('Storage Blob Data Reader') && line.includes(SA), `MISSING line must name principal, role and scope, got: ${line}`);
  // Positive pair: the three untouched assignments still read OK, so the script is not simply failing everything.
  assert.equal(text.split('\n').filter((l) => l.startsWith('OK')).length, 3);
});

test('an assignment at the PARENT resource group does not satisfy an account-scope expectation', () => {
  const fx = FULL();
  fx.armAssignments = fx.armAssignments.map((a) => (a.principalId === PV ? { ...a, scope: RG } : a));
  // Breaks (turns exit 0) if scope comparison is dropped or loosened to a prefix match.
  assert.equal(run(fx).exit, 1);
  assert.equal(armMatches({ principalId: PV, scope: SA, role: 'Storage Blob Data Reader', roleId: ROLE.STORAGE_BLOB_DATA_READER.id }, arm(PV, RG, 'Storage Blob Data Reader')), false);
});

test('the right role held by the WRONG principal is missing (Console holds what Purview needs)', () => {
  const fx = FULL();
  fx.armAssignments = [arm(CON, SA, ROLE.STORAGE_BLOB_DATA_READER.name), arm(CON, SA, ROLE.READER.name), arm(CON, ADX, ROLE.READER.name)];
  // Breaks (turns exit 0) if the principal comparison is dropped.
  const { rb, exit } = run(fx);
  assert.equal(exit, 1);
  assert.deepEqual(rb.missing.map((m) => m.label), ['purview-msi']);
  // The fixture reader and `az --assignee` both pre-filter by principal, so the matcher's own principal check
  // is only reached directly. Breaks (returns true) if armMatches stops comparing principals: an assignment
  // for the Console on the right scope with the right role must not satisfy the Purview expectation.
  const exp = { principalId: PV, scope: SA, role: 'Storage Blob Data Reader', roleId: ROLE.STORAGE_BLOB_DATA_READER.id };
  assert.equal(armMatches(exp, arm(CON, SA, 'Storage Blob Data Reader')), false);
  assert.equal(kustoMatches({ principalId: PV, role: KUSTO_ROLE }, { properties: { principalId: CON, role: KUSTO_ROLE } }), false);
});

test('a role matches by definition id when the name is absent, and a different role does not match', () => {
  const exp = { principalId: PV, scope: SA, role: 'Storage Blob Data Reader', roleId: ROLE.STORAGE_BLOB_DATA_READER.id };
  const byId = { principalId: PV, scope: SA, roleDefinitionId: `/subscriptions/s1/providers/Microsoft.Authorization/roleDefinitions/${ROLE.STORAGE_BLOB_DATA_READER.id}` };
  assert.equal(armMatches(exp, byId), true);
  // Breaks if matching ignores the role: Contributor on the same scope for the same principal is not a read grant.
  assert.equal(armMatches(exp, arm(PV, SA, 'Contributor')), false);
});

test('ADX: the cluster principal assignment must carry AllDatabasesViewer, a lesser/other role is missing', () => {
  const fx = FULL();
  fx.kustoAssignments = { [ADX]: [{ properties: { principalId: PV, role: 'User' } }] };
  const { rb, exit } = run(fx);
  assert.equal(exit, 1);
  assert.deepEqual(rb.missing.map((m) => `${m.label}:${m.role}`), [`purview-msi:${KUSTO_ROLE}`]);
  assert.equal(kustoMatches({ principalId: PV, role: KUSTO_ROLE }, { properties: { principalId: PV, role: KUSTO_ROLE } }), true);
});

test('a reader that cannot answer is UNKNOWN (throws), never an empty list read as "missing" or "present"', () => {
  const fx = FULL();
  fx.kustoAssignments = {}; // no entry for the cluster at all
  assert.throws(() => run(fx), /UNKNOWN/);
  assert.throws(() => readBack(expectedAssignments(FULL()), { arm: () => null, kusto: () => [] }), /non-array/);
});

test('nothing to check (no principals, no targets) exits 2, it cannot pass vacuously', () => {
  // Breaks (returns 0) if exitCodeFor treats zero expectations as success.
  assert.equal(exitCodeFor({ results: [], missing: [], present: [] }), 2);
  assert.equal(run({ purviewPrincipalId: '', consolePrincipalId: '', storageIds: [SA], adxIds: [ADX] }).exit, 2);
});

test('CLI on a sandbox fixture file: exit 0 when all exist, exit 1 after one Purview-MSI assignment is deleted', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'gov-perm-'));
  try {
    const okFile = path.join(dir, 'ok.json');
    writeFileSync(okFile, JSON.stringify(FULL()));
    const bad = FULL();
    bad.armAssignments = bad.armAssignments.filter((a) => a.principalId !== PV);
    const badFile = path.join(dir, 'bad.json');
    writeFileSync(badFile, JSON.stringify(bad));
    const ok = spawnSync(process.execPath, [SCRIPT, '--fixture', okFile], { encoding: 'utf8' });
    const ko = spawnSync(process.execPath, [SCRIPT, '--fixture', badFile], { encoding: 'utf8' });
    // Breaks (status 1 or 2) if the process exit code stops following exitCodeFor, or if the fixture path is not read.
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    // Breaks (status 0) if a deleted Purview-MSI assignment no longer turns the process exit non-zero.
    assert.equal(ko.status, 1, ko.stdout + ko.stderr);
    assert.match(ko.stdout, new RegExp(`MISSING purview-msi \\(${PV}\\) Storage Blob Data Reader @ ${SA.replace(/\//g, '\\/')}`));
    assert.match(ko.stdout, /3\/4 expected assignments present, 1 missing/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI without --fixture and without --cloud is UNKNOWN (exit 2), not a pass', () => {
  const r = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' });
  // Breaks (status 0) if a run with no inputs is ever allowed to report success.
  assert.equal(r.status, 2);
  assert.match(r.stderr, /UNKNOWN: --cloud must be one of/);
});
