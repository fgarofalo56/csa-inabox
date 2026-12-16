/**
 * deploy-classify.test.mjs — the Node half of the failure-taxonomy conformance.
 *
 * Runs the MJS classifier over the SHARED corpus
 * (apps/fiab-console/lib/deploy/__fixtures__/failure-corpus.json). The TS
 * classifier is run over the same corpus by
 * apps/fiab-console/lib/deploy/__tests__/failure-taxonomy.test.ts. Either
 * implementation drifting from the table, or from the other, turns its own
 * suite red.
 *
 * Run: node --test scripts/ci/__tests__/deploy-classify.test.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import {
  classify,
  classifyLeaves,
  worstLeafDiagnosis,
  render,
  classExitCode,
  isRetryableClass,
  TAXONOMY,
  TAXONOMY_PATH,
  REPO_ROOT,
} from '../deploy-classify.mjs';
// #3899 — the CI_PLUMBING loan that exempts deploy-classify.mjs from the
// deploy-path drift watch is asserted here, so the loan's stated boundary is
// executable rather than prose. See the block at the bottom of this file.
import { CI_PLUMBING } from '../check-deploy-paths-coverage.mjs';

const CORPUS = JSON.parse(
  fs.readFileSync(
    path.join(REPO_ROOT, 'apps', 'fiab-console', 'lib', 'deploy', '__fixtures__', 'failure-corpus.json'),
    'utf8',
  ),
);

const SCRIPT = path.join(REPO_ROOT, 'scripts', 'ci', 'deploy-classify.mjs');

test('the taxonomy the console imports is the same file CI reads', () => {
  assert.ok(fs.existsSync(TAXONOMY_PATH), `taxonomy missing at ${TAXONOMY_PATH}`);
  assert.match(TAXONOMY_PATH.replace(/\\/g, '/'), /apps\/fiab-console\/lib\/deploy\/failure-taxonomy\.json$/);
});

test('corpus is non-empty (an empty corpus would make this suite measure nothing)', () => {
  assert.ok(Array.isArray(CORPUS.cases));
  assert.ok(CORPUS.cases.length >= 15, `corpus has only ${CORPUS.cases?.length} cases`);
});

for (const c of CORPUS.cases) {
  test(`corpus: ${c.name}`, () => {
    const d = classify(c.input);
    assert.equal(d.class, c.expect.class, `class for: ${c.name}`);
    assert.equal(d.signalId, c.expect.signalId, `signalId for: ${c.name}`);
    assert.equal(d.retryable, c.expect.retryable, `retryable for: ${c.name}`);
  });
}

test('R7 — a classified diagnosis carries the literal strings it matched', () => {
  const d = classify('ERROR: QuotaExceeded: standardDDSv5Family Cores, Location: centralus');
  assert.equal(d.class, 'quota');
  assert.ok(d.evidence.length > 0, 'evidence must not be empty for a matched signal');
  assert.ok(
    d.evidence.every((e) => 'ERROR: QuotaExceeded: standardDDSv5Family Cores, Location: centralus'
      .toLowerCase()
      .includes(e.signal)),
    'every evidence signal must actually appear in the input',
  );
  assert.ok(d.evidence.some((e) => e.line.includes('QuotaExceeded')), 'evidence quotes the real line');
});

test('R7 — unknown asserts NOTHING and is not a pass', () => {
  const d = classify('ERROR: (SomeCodeNobodyHasEverSeen) the widget frobnicator declined');
  assert.equal(d.class, 'unknown');
  assert.equal(d.signalId, null);
  assert.equal(d.retryable, false);
  assert.deepEqual(d.evidence, []);
  assert.equal(d.remediation, null);

  const msg = render(d, 'provision');
  assert.match(msg, /could not classify/i);
  assert.doesNotMatch(msg, /does not exist/i);
  assert.doesNotMatch(msg, /not found/i);
  assert.notEqual(d.exitCode, 0, 'unknown must never exit 0');
});

test('R7 — an unreachable registry says "could not read", never "does not exist"', () => {
  // This is the exact incident deploy-integrity.md R7 was written about.
  const d = classify(
    'ERROR: Failed to connect: client with IP 20.1.2.3 is not allowed access. Refer to https://aka.ms/acr/firewall',
  );
  assert.equal(d.class, 'config');
  assert.equal(d.signalId, 'config.acr-unreachable');
  const msg = render(d);
  assert.doesNotMatch(
    msg,
    /tag does not exist|image does not exist|not in the registry/i,
    'an unreachable registry must never be rendered as absence',
  );
  assert.match(d.remediation, /network-locked|firewall lease/i);
});

test('R7 — absence may ONLY be claimed when the registry actually answered', () => {
  const answered = classify('ERROR: The specified tag does not exist in the repository loom-console');
  assert.equal(answered.signalId, 'config.image-tag-absent');
  assert.match(answered.remediation, /genuinely absent/i);

  const denied = classify('denied: requested access to the resource is denied');
  assert.notEqual(denied.signalId, 'config.image-tag-absent');
  assert.equal(denied.class, 'permission');
});

test('R6 — quota is never retryable, whatever else the message says', () => {
  for (const s of [
    'QuotaExceeded: standardDDSv5Family Cores',
    'ERROR: (SkuNotAvailable) The requested size for resource is currently not available in location',
    'ResourceQuotaExceeded',
  ]) {
    const d = classify(s);
    assert.equal(d.class, 'quota', s);
    assert.equal(d.retryable, false, s);
  }
});

test('R6 — the word "quota" reaches the operator-facing message', () => {
  const msg = render(classify('ERROR: QuotaExceeded: standardDDSv5Family Cores, Location: centralus'));
  assert.match(msg, /quota/i, 'the rendered message must name the cause');
});

test('precedence — a permanent class beats a transient one in the same output', () => {
  const d = classify(
    'ERROR: (AuthorizationFailed) does not have authorization to perform action. ' +
      'The service is temporarily unavailable to this principal.',
  );
  assert.equal(d.class, 'permission');
  assert.equal(d.retryable, false);
});

test('classPrecedence covers every class that any signal declares', () => {
  const declared = new Set(TAXONOMY.signals.map((s) => s.class));
  for (const c of declared) {
    assert.ok(
      TAXONOMY.classPrecedence.includes(c),
      `signal class "${c}" is missing from classPrecedence — it would sort LAST and could be ` +
        'silently outranked by every other class',
    );
    assert.ok(TAXONOMY.classes[c], `signal class "${c}" has no entry in classes{}`);
  }
});

test('every class has a DISTINCT non-zero exit code', () => {
  const codes = Object.entries(TAXONOMY.classes).map(([k, v]) => [k, v.exitCode]);
  for (const [k, code] of codes) assert.notEqual(code, 0, `${k} must not exit 0`);
  const seen = new Set(codes.map(([, c]) => c));
  assert.equal(seen.size, codes.length, 'exit codes collide; a caller could not branch on them');
});

test('every signal has evidence-bearing matchers and a remediation', () => {
  for (const s of TAXONOMY.signals) {
    assert.ok(
      (s.anyOf?.length ?? 0) > 0 || (s.allOf?.length ?? 0) > 0,
      `signal ${s.id} has neither anyOf nor allOf — it would match EVERY input`,
    );
    assert.ok(s.observed && s.observed.length > 20, `signal ${s.id} must record where it was observed`);
    assert.ok(s.remediation && s.remediation.length > 20, `signal ${s.id} must carry a remediation`);
    assert.ok(
      ['platform-will-fix', 'operator-action', 'not-remediable'].includes(s.remediationKind),
      `signal ${s.id} has an unknown remediationKind`,
    );
    for (const needle of [...(s.anyOf ?? []), ...(s.allOf ?? []), ...(s.not ?? [])]) {
      assert.equal(
        needle,
        needle.toLowerCase(),
        `signal ${s.id} matcher "${needle}" is not lower-case; matching lower-cases the input`,
      );
    }
  }
});

test('isRetryableClass / classExitCode agree with the table', () => {
  assert.equal(isRetryableClass('transient'), true);
  assert.equal(isRetryableClass('quota'), false);
  assert.equal(isRetryableClass('unknown'), false);
  assert.equal(classExitCode('quota'), TAXONOMY.classes.quota.exitCode);
  assert.equal(classExitCode('nope-not-a-class'), TAXONOMY.classes.unknown.exitCode);
});

// ── CLI behaviour ────────────────────────────────────────────────────────────

test('CLI exits with the class exit code, not 0', () => {
  const r = spawnSync(process.execPath, [SCRIPT, '--text', 'QuotaExceeded on the subscription'], {
    encoding: 'utf8',
  });
  assert.equal(r.status, TAXONOMY.classes.quota.exitCode);
  assert.match(r.stdout, /quota/i);
});

test('CLI --query returns the data and exits 0 (for callers that only want the verdict)', () => {
  const r = spawnSync(
    process.execPath,
    [SCRIPT, '--text', 'ContainerAppOperationInProgress', '--json', '--query'],
    { encoding: 'utf8' },
  );
  assert.equal(r.status, 0);
  const d = JSON.parse(r.stdout);
  assert.equal(d.class, 'transient');
  assert.equal(d.retryable, true);
});

test('CLI on a MISSING file says the file is missing — it does not classify ""', () => {
  const r = spawnSync(process.execPath, [SCRIPT, '--file', path.join(REPO_ROOT, 'no-such-file.txt')], {
    encoding: 'utf8',
  });
  assert.equal(r.status, 2, 'a missing input is a usage error, not an "unknown" classification');
  assert.match(r.stderr, /does not exist/);
  assert.match(r.stderr, /no cause asserted/i);
});

// ── D6: per-ARM-leaf classification (run 31100384405) ───────────────────────
// The defect this closes: classify() over the CONCATENATED nine leaves of that
// run returned `defect` (the InvalidTemplate leaf wins precedence), so the
// retryable CapacityNotAvailable leaf was never retried and never even
// reported as retryable. The leaf shapes below are the REAL drilled leaves of
// that run, trimmed to the read fields.

const LEAF_CAPACITY = {
  code: 'CapacityNotAvailable',
  message: 'Capacity is not available in this region/zone. Please retry after some time.',
  resourceType: 'Microsoft.DBforPostgreSQL/flexibleServers',
  resourceName: 'psql-loom-ducklake-k6mvh5sm6z7do',
};
const LEAF_DEFECT = {
  code: 'InvalidTemplate',
  message:
    "Unable to process template language expressions for resource '…/privateDnsZones/azure-api.net/A/apim-csa-loom-centralus'. 'The language expression property '0' can't be evaluated.'",
  resourceType: 'Microsoft.Network/privateDnsZones/A',
  resourceName: 'azure-api.net/apim-csa-loom-centralus',
};

test('D6: each leaf keeps ITS OWN class — capacity stays retryable, defect stays defect', () => {
  const dx = classifyLeaves([LEAF_CAPACITY, LEAF_DEFECT]);
  assert.equal(dx.length, 2);
  assert.equal(dx[0].diagnosis.class, 'capacity');
  assert.equal(dx[0].diagnosis.signalId, 'capacity.not-available');
  assert.equal(dx[0].diagnosis.retryable, true, 'the capacity leaf must be flagged retryable');
  assert.equal(dx[1].diagnosis.class, 'defect');
  assert.equal(dx[1].diagnosis.signalId, 'defect.invalid-template');
  assert.equal(dx[1].diagnosis.retryable, false);
});

test('D6: the CONCATENATED classify of the same two leaves is defect — the exact collapse per-leaf exists to avoid', () => {
  const concatenated = classify(
    `${LEAF_CAPACITY.code}: ${LEAF_CAPACITY.message}\n${LEAF_DEFECT.code}: ${LEAF_DEFECT.message}`,
  );
  assert.equal(concatenated.class, 'defect');
});

test('D6: worstLeafDiagnosis is the fail-fast headline (defect over capacity)', () => {
  const dx = classifyLeaves([LEAF_CAPACITY, LEAF_DEFECT]);
  assert.equal(worstLeafDiagnosis(dx).class, 'defect');
  assert.equal(worstLeafDiagnosis(classifyLeaves([LEAF_CAPACITY])).class, 'capacity');
});

test('D6: an unknown leaf among known ones does not bury the named cause; all-unknown stays unknown', () => {
  const junk = { code: 'Gibberish', message: 'no signal matches this', resourceType: null, resourceName: null };
  const mixed = classifyLeaves([junk, LEAF_CAPACITY]);
  assert.equal(worstLeafDiagnosis(mixed).class, 'capacity');
  const alone = classifyLeaves([junk]);
  assert.equal(worstLeafDiagnosis(alone).class, 'unknown');
  assert.equal(worstLeafDiagnosis([]), null);
});

test('D6: the capacity class is retryable in the taxonomy and quota is NOT — the split the class exists for', () => {
  assert.equal(isRetryableClass('capacity'), true);
  assert.equal(isRetryableClass('quota'), false);
  assert.equal(TAXONOMY.classPrecedence.includes('capacity'), true);
});

// ── #3449: the three GCC-High ARM leaves that classified `unknown` ───────────
//
// deploy-fiab-gcch runs 31941086712 (2026-08-16) and 32019775757 (2026-08-17)
// failed on the SAME three ARM leaves, and all three were `unknown`, so the
// whole sovereign lane failed carrying no cause at all. These tests pin the
// three signals added for them.
//
// THIS BLOCK MUST FAIL WHEN THE TABLE IS MUTATED — that is its only reason to
// exist, so it checks four independent things and every failure message names
// apps/fiab-console/lib/deploy/failure-taxonomy.json:
//
//   1. POPULATION. Re-read from disk rather than trusting the loaded TAXONOMY:
//      an empty or truncated `signals` list must be a FAILURE, never a quiet
//      pass. A test that measures nothing when the table is emptied is the
//      repo's dominant defect class.
//   2. MATCHER SET, exactly. deepEqual, not "includes" — a floor like
//      `includes(needle)` is satisfied by the good entry while a bad entry
//      ADDED alongside it stays invisible. Every blind spot found in sprint 1
//      came from an additive mutation, so additive mutations must fail here.
//   3. BEHAVIOUR. Each verbatim leaf classifies to its own signal, per leaf,
//      with evidence that literally occurs in that leaf.
//   4. DISCRIMINATION. Near misses stay `unknown`. This is what catches an
//      over-broad entry added anywhere in the table: a signal keyed on the bare
//      code `badrequest` or `parameteroutofrange` would turn these green-to-red.
//
// CLOUD PARITY: the taxonomy is one boundary-agnostic table — no signal carries
// a cloud condition — so these three are matched identically in Commercial,
// GCC, GCC-High and IL5. Where the three CONDITIONS occur is a separate
// question: they were observed only in GCC-High (usgovvirginia), and the DNS
// one has a recorded mirror-image Commercial occurrence (#2775, admin-plane/
// network.bicep). Classifying them does NOT make any lane green — it converts
// "nothing is known" into three named causes. deploy-fiab-gcch still fails.

const TAXONOMY_REL_3449 = 'apps/fiab-console/lib/deploy/failure-taxonomy.json';

/** The real drilled leaves, verbatim from both runs, trimmed to the read fields. */
const GCCH_3449 = [
  {
    signalId: 'config.adx-cluster-stopped',
    matchers: { allOf: ['clusternotvalidforprincipals'], anyOf: ["in state 'stopped'"] },
    leaf: {
      code: 'ClusterNotValidForPrincipals',
      message: "[BadRequest] Cluster is in state 'Stopped', cannot retrieve list of principals",
      resourceType: 'Microsoft.Kusto/clusters/principalAssignments',
      resourceName: 'adx-csa-loom-fmezxj/console-uami-alldatabasesadmin',
    },
    remediationMatches: /az kusto cluster start/,
  },
  {
    signalId: 'config.dns-resolver-ip-allocation-immutable',
    matchers: { allOf: undefined, anyOf: ['ip allocation method cannot be changed after creation'] },
    leaf: {
      code: 'BadRequest',
      message:
        'IP allocation method cannot be changed after creation. inboundEndpointResourceId=/subscriptions/<redacted>/resourceGroups/rg-csa-loom-admin-usgovvirginia/dnsResolvers/dnspr-loom-usgovvirginia/inboundEndpoints/inbound, ipAllocationMethod=Dynamic, existingIpAllocationMethod=Static',
      resourceType: 'Microsoft.Resources/deployments',
      resourceName: 'admin-plane',
    },
    remediationMatches: /immutable/i,
  },
  {
    signalId: 'config.version-allowed-set-empty',
    matchers: { allOf: ['parameteroutofrange'], anyOf: ["the value of the 'version' should be in: []"] },
    leaf: {
      code: 'ParameterOutOfRange',
      message:
        "The value of the 'Version' should be in: []. Verify that the specified parameter value is correct.",
      resourceType: 'Microsoft.DBforPostgreSQL/flexibleServers',
      resourceName: 'psql-loom-weave-default-dcmt6cqoezlgs',
    },
    remediationMatches: /list-skus/,
  },
];

test('#3449 population — the taxonomy on disk is non-empty and carries all three signals', () => {
  const onDisk = JSON.parse(fs.readFileSync(TAXONOMY_PATH, 'utf8'));
  assert.ok(
    Array.isArray(onDisk.signals) && onDisk.signals.length > 0,
    `${TAXONOMY_REL_3449} has an empty or missing "signals" list — an empty population means the ` +
      'table was gutted (or this test drifted off the schema), never that the repo is clean.',
  );
  // A floor, so a table truncated to a handful of entries cannot pass either.
  assert.ok(
    onDisk.signals.length >= 36,
    `${TAXONOMY_REL_3449} declares ${onDisk.signals.length} signals; 36 were present when the #3449 ` +
      'signals landed. A shrinking table is a deletion to justify, not a pass.',
  );
  for (const { signalId } of GCCH_3449) {
    assert.ok(
      onDisk.signals.some((s) => s.id === signalId),
      `${TAXONOMY_REL_3449} no longer declares signal "${signalId}" — the GCC-High leaf it names ` +
        '(deploy-fiab-gcch runs 31941086712 / 32019775757) would fall back to unknown.',
    );
  }
});

test('#3449 matcher sets are EXACTLY the observed strings — additive mutation fails here too', () => {
  const onDisk = JSON.parse(fs.readFileSync(TAXONOMY_PATH, 'utf8'));
  for (const { signalId, matchers } of GCCH_3449) {
    const sig = onDisk.signals.find((s) => s.id === signalId);
    assert.ok(sig, `${TAXONOMY_REL_3449} is missing signal "${signalId}"`);
    assert.deepEqual(
      sig.anyOf,
      matchers.anyOf,
      `${TAXONOMY_REL_3449}: the anyOf of "${signalId}" changed. Only strings OBSERVED in a real ` +
        'run belong here, and adding one alongside the observed entry is exactly the mutation this ' +
        'assertion exists to catch — update this test deliberately, with the run id, or revert.',
    );
    assert.deepEqual(
      sig.allOf,
      matchers.allOf,
      `${TAXONOMY_REL_3449}: the allOf of "${signalId}" changed. The allOf is the PIN that keeps ` +
        'this signal from claiming a condition it never established; loosening it silently is the ' +
        'defect.',
    );
    assert.equal(sig.class, 'config', `${TAXONOMY_REL_3449}: "${signalId}" changed class`);
    assert.ok(
      /31941086712|32019775757/.test(sig.observed ?? ''),
      `${TAXONOMY_REL_3449}: "${signalId}" must cite the run it was observed on — provenance is the ` +
        'only thing separating an observed signal from a guessed one.',
    );
  }
});

test('#3449 each verbatim leaf classifies to its own signal, with evidence taken from that leaf', () => {
  const diagnoses = classifyLeaves(GCCH_3449.map((c) => c.leaf));
  assert.equal(diagnoses.length, 3);
  diagnoses.forEach((d, i) => {
    const want = GCCH_3449[i];
    assert.equal(
      d.diagnosis.signalId,
      want.signalId,
      `${TAXONOMY_REL_3449}: leaf ${want.leaf.code} classified "${d.diagnosis.signalId ?? 'unknown'}" ` +
        `instead of "${want.signalId}"`,
    );
    assert.equal(d.diagnosis.class, 'config');
    assert.equal(d.diagnosis.retryable, false, 'none of the three is retryable — the estate must change');
    assert.ok(d.diagnosis.evidence.length > 0, `${want.signalId} matched with no evidence`);
    const leafText = `${want.leaf.code}: ${want.leaf.message}`.toLowerCase();
    for (const e of d.diagnosis.evidence) {
      assert.ok(
        leafText.includes(e.signal),
        `${TAXONOMY_REL_3449}: "${want.signalId}" quoted "${e.signal}" as evidence, but that string ` +
          'does not occur in the leaf it matched — evidence must be a substring of the input (R7).',
      );
    }
    assert.match(d.diagnosis.remediation ?? '', want.remediationMatches);
    const msg = render(d.diagnosis, 'az deployment sub create (gcch derived)');
    assert.doesNotMatch(msg, /could not classify/i);
    assert.match(msg, /Remediation:/);
  });
});

test('#3449 discrimination — near misses stay unknown, so no signal over-claims', () => {
  // Synthesised inputs, deliberately NOT in the shared corpus (whose inputs are
  // observed strings). Every expectation here is NEGATIVE: the taxonomy must
  // decline to name a cause it has not established.
  const nearMisses = [
    // The bare ARM code of leaf 2. `BadRequest` carries no cause on its own, and
    // the leaf-1 message contains "[BadRequest]" too — a signal keyed on the
    // code would have labelled a stopped ADX cluster a DNS problem.
    'BadRequest: the request could not be processed',
    // ClusterNotValidForPrincipals for a state that is NOT Stopped: "start the
    // cluster" would be a remediation for a condition never established.
    'ClusterNotValidForPrincipals: [BadRequest] Cluster is in state \'Starting\', cannot retrieve list of principals',
    // The same ARM code with a NON-empty allowed set: that one really is "pick a
    // valid value", which is a different remediation from the empty-set case.
    "ParameterOutOfRange: The value of the 'StorageSizeGB' should be in: [32, 64, 128, 256, 512].",
  ];
  for (const input of nearMisses) {
    const d = classify(input);
    assert.equal(
      d.class,
      'unknown',
      `${TAXONOMY_REL_3449}: "${input.slice(0, 60)}…" classified as ${d.class} (${d.signalId}). ` +
        'Something in the table is over-broad — most likely a signal keyed on a bare ARM code.',
    );
    assert.equal(d.signalId, null);
    assert.equal(d.remediation, null, 'an unknown must carry no remediation');
  }
});

test('#3449 the three leaves TOGETHER still fail closed and name every cause', () => {
  // The real shape of both runs: three independent leaves, none retryable.
  const dx = classifyLeaves(GCCH_3449.map((c) => c.leaf));
  assert.equal(dx.filter((d) => d.diagnosis.class === 'unknown').length, 0);
  assert.equal(dx.filter((d) => d.diagnosis.retryable).length, 0, 'no leaf may become retryable');
  const worst = worstLeafDiagnosis(dx);
  assert.equal(worst.class, 'config');
  assert.notEqual(worst.exitCode, 0, 'a classified failure still exits non-zero');
});

// ── #3817: the PostgreSQL Entra-admin leaf that took a SCHEDULED deploy down ──
//
// deploy-fiab-commercial run 32341450273 (2026-08-20T06:52Z, schedule trigger,
// sha 043c1aa3) failed on ONE ARM leaf, and that leaf classified `unknown` — so
// decideRetryForLeaves failed closed on attempt 1 and the run exited 17. The
// classifier did the honest thing (that is R7 working, and it is not the bug).
// The bug is the OTHER half of R6: a GENUINELY TRANSIENT window took the whole
// scheduled Commercial deploy down on a single attempt, because nothing in the
// table named it.
//
// MEASURED AFTER THE RUN (Azure Resource Graph, 2026-08-20): that same server
// exists in rg-csa-loom-admin-centralus and reports state 'Ready'. The condition
// was therefore a WINDOW in which the server was not Entra-operable — not a
// dead, stopped, or missing resource — which is what makes it `transient` and
// not `config`. What PUT the server mid-operation during a scheduled reconcile
// is NOT established, is asserted nowhere in the entry, and is still open on
// #3817.
//
// WHY THIS BLOCK HAS TO BE ABLE TO FAIL. A RETRYABLE entry is the dangerous
// direction to get wrong: where an over-broad `config` entry merely mislabels, an
// over-broad `transient` entry converts a hard failure into a SLOW hard failure —
// it burns the whole retry budget and then reports "failed after N attempts",
// which is the exact 2026-08-05 quota shape this taxonomy exists to prevent. So
// the DISCRIMINATION test below is the load-bearing one: it pins that genuinely
// fatal Entra/auth failures never reach this signal.

const TAXONOMY_REL_3817 = 'apps/fiab-console/lib/deploy/failure-taxonomy.json';
const SIGNAL_3817 = 'transient.postgres-entra-admin-server-not-accessible';

/** The real drilled leaf, verbatim from run 32341450273 (object id redacted). */
const LEAF_3817 = {
  code: 'AadAuthOperationCannotBePerformedWhenServerIsNotAccessible',
  message:
    "Server 'psql-loom-weave-default-k6mvh5sm6z7do' is not in an accessible state to perform a " +
    'Microsoft Entra authentication principal operation. Make sure that the server is in an ' +
    'accessible before executing any Microsoft Entra authentication principal operation.',
  resourceType: 'Microsoft.DBforPostgreSQL/flexibleServers/administrators',
  resourceName: 'psql-loom-weave-default-k6mvh5sm6z7do/<console-uami-object-id>',
};

test('#3817 population — the taxonomy on disk still carries the signal', () => {
  const onDisk = JSON.parse(fs.readFileSync(TAXONOMY_PATH, 'utf8'));
  assert.ok(
    Array.isArray(onDisk.signals) && onDisk.signals.length > 0,
    `${TAXONOMY_REL_3817} has an empty or missing "signals" list — an empty population means the ` +
      'table was gutted, never that the repo is clean.',
  );
  assert.ok(
    onDisk.signals.length >= 37,
    `${TAXONOMY_REL_3817} declares ${onDisk.signals.length} signals; 37 were present when the ` +
      '#3817 signal landed. A shrinking table is a deletion to justify, not a pass.',
  );
  assert.ok(
    onDisk.signals.some((s) => s.id === SIGNAL_3817),
    `${TAXONOMY_REL_3817} no longer declares "${SIGNAL_3817}" — the leaf from run 32341450273 ` +
      'would fall back to unknown and a transient window would again fail the deploy on attempt 1.',
  );
});

test('#3817 matcher set is EXACTLY the observed strings — additive mutation fails here too', () => {
  const onDisk = JSON.parse(fs.readFileSync(TAXONOMY_PATH, 'utf8'));
  const sig = onDisk.signals.find((s) => s.id === SIGNAL_3817);
  assert.ok(sig, `${TAXONOMY_REL_3817} is missing signal "${SIGNAL_3817}"`);
  assert.deepEqual(
    sig.anyOf,
    [
      'aadauthoperationcannotbeperformedwhenserverisnotaccessible',
      'is not in an accessible state to perform a microsoft entra authentication principal operation',
    ],
    `${TAXONOMY_REL_3817}: the anyOf of "${SIGNAL_3817}" changed. Both entries are self-describing ` +
      'and name the CONDITION, not a bare ARM code; widening either (to "not in an accessible ' +
      'state", say, or to a bare auth code) would let this RETRYABLE signal swallow failures ' +
      'retrying cannot fix. Update this test deliberately, with the run id, or revert.',
  );
  assert.equal(
    sig.allOf,
    undefined,
    `${TAXONOMY_REL_3817}: "${SIGNAL_3817}" grew an allOf. Both anyOf strings are already specific ` +
      'enough to pin the condition on their own; an allOf here would only reduce recall.',
  );
  assert.equal(sig.class, 'transient', `${TAXONOMY_REL_3817}: "${SIGNAL_3817}" changed class`);
  assert.ok(
    /32341450273/.test(sig.observed ?? ''),
    `${TAXONOMY_REL_3817}: "${SIGNAL_3817}" must cite the run it was observed on — provenance is ` +
      'the only thing separating an observed signal from a guessed one.',
  );
});

test('#3817 the verbatim leaf classifies transient + retryable, with evidence taken from that leaf', () => {
  const [d] = classifyLeaves([LEAF_3817]);
  assert.equal(
    d.diagnosis.signalId,
    SIGNAL_3817,
    `${TAXONOMY_REL_3817}: the leaf classified "${d.diagnosis.signalId ?? 'unknown'}"`,
  );
  assert.equal(d.diagnosis.class, 'transient');
  assert.equal(d.diagnosis.retryable, true, 'the whole point of #3817 is that this leaf is retryable');
  assert.equal(d.diagnosis.exitCode, TAXONOMY.classes.transient.exitCode);
  assert.notEqual(d.diagnosis.exitCode, 0, 'a classified failure still exits non-zero');
  assert.ok(d.diagnosis.evidence.length > 0, 'matched with no evidence');
  const leafText = `${LEAF_3817.code}: ${LEAF_3817.message}`.toLowerCase();
  for (const e of d.diagnosis.evidence) {
    assert.ok(
      leafText.includes(e.signal),
      `${TAXONOMY_REL_3817}: quoted "${e.signal}" as evidence, but that string does not occur in ` +
        'the leaf it matched — evidence must be a substring of the input (R7).',
    );
  }
  const msg = render(d.diagnosis, 'az deployment sub create (commercial)');
  assert.doesNotMatch(msg, /could not classify/i);
  assert.match(msg, /Remediation:/);
});

test('#3817 discrimination — genuinely FATAL Entra/auth failures never reach this signal', () => {
  // The load-bearing negative control. Without it an over-broad retryable entry
  // looks exactly like a pass: the real error goes green and the damage (a
  // permission denial retried until the budget dies) is invisible.
  const mustNotBeTransient = [
    // A real RBAC denial on the very same sub-resource this signal covers.
    "ERROR: (AuthorizationFailed) The client does not have authorization to perform action " +
      "'Microsoft.DBforPostgreSQL/flexibleServers/administrators/write' over scope",
    // The MSAL shape behind a recorded production outage — never retryable.
    'AADSTS7000215: Invalid client secret provided. Ensure the secret being sent in the request is ' +
      'the client secret value, not the client secret ID.',
    'ERROR: (InvalidAuthenticationTokenTenant) The access token is from the wrong issuer.',
    // An Entra principal that is genuinely invalid: deterministic, not a window.
    "ERROR: (InvalidPrincipalId) The principal id is not a valid Microsoft Entra principal.",
    // The GENERIC half of this signal's own message, WITHOUT the Entra
    // principal-operation clause. If someone widens the matcher to "not in an
    // accessible state", this is what starts being retried.
    "Server 'psql-loom-weave-default-k6mvh5sm6z7do' is not in an accessible state.",
    // Entra words with no condition attached.
    'Microsoft Entra authentication is enabled on this server.',
  ];
  for (const input of mustNotBeTransient) {
    const d = classify(input);
    assert.notEqual(
      d.class,
      'transient',
      `${TAXONOMY_REL_3817}: "${input.slice(0, 60)}…" classified TRANSIENT (${d.signalId}). ` +
        'Something is over-broad — a retryable match on a fatal failure burns the whole budget ' +
        'and then reports "failed after N attempts" without naming the cause.',
    );
    assert.equal(
      d.retryable,
      false,
      `${TAXONOMY_REL_3817}: "${input.slice(0, 60)}…" became RETRYABLE (${d.class}/${d.signalId}).`,
    );
  }
});

test('#3817 R7 — the remediation asserts no server state, and names how to establish one', () => {
  // The taxonomy reads TEXT; it never queries the server. So the one thing this
  // remediation must not do is tell the operator what state the server is in —
  // the R7 incident this repo records is a message asserting "the tag does not
  // exist" when the truth was "I could not reach the registry".
  const [d] = classifyLeaves([LEAF_3817]);
  const rem = d.diagnosis.remediation ?? '';
  assert.ok(rem.length > 0, 'a classified signal must carry a remediation');
  assert.match(
    rem,
    /does not establish/i,
    'the remediation must say plainly that it read no server state',
  );
  assert.match(
    rem,
    /az postgres flexible-server show/,
    'it must name the exact command that WOULD establish the state',
  );
  assert.match(
    rem,
    /stopped/i,
    'it must name the case where this same code is NOT a transient window, so an exhausted ' +
      'budget is not read as "the window just had not closed yet"',
  );
  // It must not claim the server is fine — that is precisely what it did not read.
  assert.doesNotMatch(rem, /the server is (healthy|fine|ready|up)\b/i);
});

/* ── #4075 / #4076 — the CAE leaf, and the bare substring that mis-classed it ─
 *
 * On deploy-fiab-commercial run 32874774243 ONE spurious 109 ms refusal aborted
 * an apply whose other two leaves were both retryable. It was classed `config`
 * — non-retryable — not by a signal about Container Apps, but by
 * `config.resource-group-not-found`'s bare `could not be found` substring. So an
 * ACA vnet error rendered a RESOURCE-GROUP remediation and stopped the deploy.
 */

const CAE_LEAF =
  'ManagedEnvironmentInvalidNetworkConfiguration: The environment network configuration is ' +
  'invalid: Invalid vnet resource ID provided, or the virtual network could not be found.';

const RG_MISSING =
  "ERROR: (ResourceGroupNotFound) Resource group 'rg-csa-loom-admin-eastus2' could not be found." +
  String.fromCharCode(10) +
  'Code: ResourceGroupNotFound';

/** The taxonomy with one signal removed, for mutation proofs. */
function without(id) {
  return { ...TAXONOMY, signals: TAXONOMY.signals.filter((s) => s.id !== id) };
}

test('#4075: the CAE leaf classifies TRANSIENT, so the apply can retry it', () => {
  const d = classify(CAE_LEAF);
  assert.equal(d.signalId, 'transient.aca-env-network-config');
  assert.equal(d.class, 'transient');
  assert.equal(TAXONOMY.classes[d.class].retryable, true);
});

test('#4075 MUTATION: without the signal the leaf is UNKNOWN — which fails closed and blocks', () => {
  // The control that proves the signal is what makes the deploy retry. Unknown
  // is the correct fail-closed answer for an unrecognised error, and it is also
  // exactly what stranded the two retryable leaves.
  assert.equal(classify(CAE_LEAF, without('transient.aca-env-network-config')).signalId, null);
});

test('#4076: the CAE leaf must NOT borrow the resource-group remediation', () => {
  // The defect, stated as an assertion. A remediation that names a different
  // resource kind than the error is a deploy-integrity R7 violation.
  const d = classify(CAE_LEAF);
  assert.notEqual(d.signalId, 'config.resource-group-not-found');
  assert.doesNotMatch(render(d), /resource group/i);
});

test('#4076 MUTATION: restore the bare substring and the mis-classification returns', () => {
  // Proves the removal is load-bearing and not cosmetic: put `could not be
  // found` back on the RG signal and the CAE leaf is captured by it again.
  const mutated = {
    ...TAXONOMY,
    signals: TAXONOMY.signals.map((s) =>
      s.id === 'config.resource-group-not-found'
        ? { ...s, anyOf: [...s.anyOf, 'could not be found'] }
        : s,
    ),
  };
  const d = classify(CAE_LEAF, mutated);
  assert.equal(d.class, 'config', 'the bare substring re-captures it');
  assert.equal(d.signalId, 'config.resource-group-not-found');
});

test('#4076: a genuinely missing resource group still classifies, via the CODE', () => {
  // Nothing was lost by dropping the prose: ARM emits the code alongside it.
  const d = classify(RG_MISSING);
  assert.equal(d.signalId, 'config.resource-group-not-found');
  assert.equal(d.class, 'config');
});

test('#4075 SAFETY: transient can never upgrade a permanent failure into a retry', () => {
  // classPrecedence sorts transient LAST. A config/permission/quota signal in
  // the same output still wins, so adding this signal cannot make a genuinely
  // deterministic failure look retryable.
  const both =
    CAE_LEAF + String.fromCharCode(10) + 'ERROR: (AuthorizationFailed) The client does not have authorization';
  const d = classify(both);
  assert.equal(d.class, 'permission');
  assert.equal(TAXONOMY.classes[d.class].retryable, false);
  assert.ok(
    TAXONOMY.classPrecedence.indexOf('transient') > TAXONOMY.classPrecedence.indexOf('config'),
    'transient must sort below config, or this signal could mask a real misconfiguration',
  );
});

test('#4075: the remediation does not claim the network config is correct', () => {
  // It read no resource state. Saying "the config is fine, just retry" would be
  // the R7 defect in the other direction — a retry class asserting health.
  const rem = TAXONOMY.signals.find((s) => s.id === 'transient.aca-env-network-config').remediation;
  assert.match(rem, /does not establish/i);
  assert.match(rem, /az containerapp env show/);
  // It must disclaim BOTH directions, not just one. A remediation that said
  // only "this does not prove it is broken" would still leave the reader with
  // "so it is probably fine" — which is the assumption that costs a deploy.
  assert.match(rem, /neither/i, 'it must disclaim health AND fault, not just one');
  assert.match(rem, /nor/i);
  // And it must not assert health in an UNQUALIFIED sentence. Matching the bare
  // phrase is too crude — the honest text contains it inside "evidence NEITHER
  // that the network configuration is correct NOR that it is wrong" — so pin
  // the shape that would actually be wrong: a claim with no disclaimer near it.
  assert.doesNotMatch(rem, /(?<!neither that )the network configuration is (correct|fine|valid)\b/i);
});

// ---------------------------------------------------------------------------
// #3899 — the CI_PLUMBING loan for THIS FILE, made executable.
//
// deploy-classify.mjs is exempted from the deploy-path drift watch by a named
// loan in check-deploy-paths-coverage.mjs. That loan is not decorative: the
// hazard it discharges is real. `--assert-signal config.resource-group-not-found`
// IS A PASS — deploy-fiab-commercial.yml:1322, gcch:625 and il5:370 each `exit 0`
// on it and SKIP the image-tag preflight, and assert-no-silent-image-tag-revert
// and adopt-image-tags both return {greenfield:true} on it. A classifier that
// emitted that signal for a failure which was really an auth denial would turn
// "I could not read the estate" into "there is no estate", skipping a gate on a
// LIVE one.
//
// The loan named `classPrecedence` as what holds that shut, and stated that it
// voids if that order changes. MEASURED during review of #3889: reordering
// classPrecedence to config > permission left EVERY suite green, AND the
// auth-denial input STILL classified as permission.authorization-failed. So the
// stated void condition was unenforced, and it credited a mechanism that is not
// the one doing the work.
//
// What actually holds it shut is upstream of precedence: the
// `config.resource-group-not-found` signal carries `authorizationfailed` in its
// `not[]`, so the match is refused before precedence is ever consulted. Remove
// that entry and the loan's stated condition would remain satisfied while the
// boundary it claims was gone.
//
// So both are pinned here, and the OUTCOME is pinned above either mechanism —
// a mechanism assertion can be satisfied by code that no longer behaves.
// `deploy-watched-completeness.test.mjs` set the precedent one file away: an
// exclusion cannot outlive its reason because the reason is executable.
// ---------------------------------------------------------------------------

const RG_SIGNAL_ID = 'config.resource-group-not-found';

/** An auth denial that ALSO carries the resource-group-not-found prose. */
const AUTHZ_DENIED_ON_RG =
  "ERROR: (AuthorizationFailed) The client does not have authorization to perform action " +
  "'Microsoft.Resources/subscriptions/resourcegroups/read' over scope " +
  "'/subscriptions/00000000-0000-0000-0000-000000000000/resourcegroups/rg-csa-loom-admin-centralus'." +
  String.fromCharCode(10) +
  "ERROR: (ResourceGroupNotFound) Resource group 'rg-csa-loom-admin-centralus' could not be found." +
  String.fromCharCode(10) +
  'Code: ResourceGroupNotFound';

test('#3899 OUTCOME: an auth denial is never classified into the greenfield pass signal', () => {
  // THE ASSERTION THAT MATTERS. Both mechanisms below are means; this is the
  // end. A control keyed only to a mechanism goes green over code that keeps
  // the mechanism and loses the behaviour.
  const d = classify(AUTHZ_DENIED_ON_RG);
  assert.equal(
    d.signalId,
    'permission.authorization-failed',
    'an auth denial that also carries resource-group prose must classify as PERMISSION. Classifying it as ' +
      `${RG_SIGNAL_ID} makes --assert-signal exit 0 and SKIPS the image-tag preflight on a LIVE estate.`,
  );
  assert.equal(d.class, 'permission');
  assert.notEqual(d.signalId, RG_SIGNAL_ID);
  assert.equal(isRetryableClass(d.class), false, 'a permission denial is not something to retry into');
});

test('#3899 MECHANISM A: the resource-group signal excludes authorizationfailed in its not[]', () => {
  // THE LOAD-BEARING ONE, and unasserted anywhere before this. It is what
  // refuses the match BEFORE precedence is consulted.
  const sig = TAXONOMY.signals.find((s) => s.id === RG_SIGNAL_ID);
  // POPULATION FLOOR: an assertion over a signal that no longer exists is green
  // and blind — `undefined?.not` would simply not be inspected.
  assert.ok(sig, `${RG_SIGNAL_ID} is not in the taxonomy — the loan's whole hazard has moved and it must be re-argued`);
  assert.ok(Array.isArray(sig.not), `${RG_SIGNAL_ID} lost its not[] entirely`);
  assert.ok(
    sig.not.includes('authorizationfailed'),
    `${RG_SIGNAL_ID}'s not[] no longer excludes 'authorizationfailed'. That entry is what stops an auth denial ` +
      'being read as "there is no estate", which is a PASS on three deploy lanes. The CI_PLUMBING loan for ' +
      'deploy-classify.mjs depends on it.',
  );
});

test('#3899 MECHANISM B: classPrecedence still ranks permission above config', () => {
  // The condition the loan actually STATES. Weaker than mechanism A — measured:
  // reordering this alone did not change the verdict — but the loan names it, so
  // it is enforced rather than described.
  const p = TAXONOMY.classPrecedence;
  assert.ok(Array.isArray(p) && p.length > 0, 'classPrecedence is empty — nothing orders the classes at all');
  const iPerm = p.indexOf('permission');
  const iConf = p.indexOf('config');
  assert.ok(iPerm >= 0, "classPrecedence no longer contains 'permission'");
  assert.ok(iConf >= 0, "classPrecedence no longer contains 'config'");
  assert.ok(
    iPerm < iConf,
    `classPrecedence must rank permission (${iPerm}) above config (${iConf}). The CI_PLUMBING loan for ` +
      'deploy-classify.mjs names this order as its self-voiding condition; if it is deliberately reordered, ' +
      'delete the loan and watch the file.',
  );
});

test('#3899: the loan names the mechanism that actually holds it shut', () => {
  // The loan credited classPrecedence alone. If someone later removed the not[]
  // — the thing genuinely holding it — the stated condition would still be
  // satisfied and the loan would keep claiming a boundary it no longer had.
  const loan = CI_PLUMBING['scripts/ci/deploy-classify.mjs'];
  assert.ok(loan, 'the CI_PLUMBING loan for deploy-classify.mjs is gone — these three tests now guard nothing');
  assert.match(
    loan,
    /not\[\]/,
    "the loan no longer names the signal's not[] — it would again be crediting a weaker mechanism than the one " +
      'protecting it',
  );
  assert.match(loan, /authorizationfailed/i, 'the loan no longer names the specific excluded term');
  assert.match(
    loan,
    /deploy-classify\.test\.mjs/,
    'the loan does not point at the tests that ENFORCE it, so a reader cannot tell the condition is executable',
  );
});

test('#3899: report the population these assertions evaluate', () => {
  // An assertion over an empty signal set is green and blind, so the numbers it
  // rests on are printed, not implied.
  const signals = TAXONOMY.signals.length;
  const configSignals = TAXONOMY.signals.filter((s) => s.class === 'config').length;
  const withNot = TAXONOMY.signals.filter((s) => Array.isArray(s.not) && s.not.length > 0).length;
  console.log(
    `#3899 population: ${signals} taxonomy signal(s), ${configSignals} in class 'config', ${withNot} carrying a ` +
      `not[]; classPrecedence has ${TAXONOMY.classPrecedence.length} class(es); ` +
      `${Object.keys(CI_PLUMBING).length} CI_PLUMBING loan(s) declared.`,
  );
  assert.ok(signals >= 20, `only ${signals} signals — the taxonomy collapsed and this suite measures nothing`);
  assert.ok(configSignals >= 1, 'no config-class signals at all');
  assert.ok(withNot >= 1, 'no signal carries a not[] — the exclusion mechanism this loan rests on is gone');
});

// ── #3886: the ACR task run that failed and said only that it had failed ─────
//
// gov-provision-runner-images run 33191237788 (2026-08-28, sha 5a219efc,
// gcc-high) failed building loom-copilot-evaluator, and the ENTIRE captured
// stderr was three upload warnings and a pointer:
//
//   ERROR: The run with ID 'ha7w' finished with unsuccessful status
//   'RunStatus.FAILED'. Show run logs by 'az acr task logs …'
//
// That classified `unknown` and the lane exited 17 — R7 working exactly as
// designed, and NOT the bug. The bug was that the operator was handed a pointer
// with no cause and no verdict on whether a retry could help. The real cause
// (four TS2307s from an incomplete Dockerfile copy closure) existed only inside
// the ACR task, because the build runs with `--no-logs`.
//
// WHY THIS BLOCK HAS TO BE ABLE TO FAIL. The dangerous direction here is
// OVER-BREADTH, in two different ways. Widen the matcher to "finished with
// unsuccessful status" and it swallows RunStatus.TIMEOUT / ERROR / CANCELED —
// which are the run not completing, not a build failing, and at least the first
// two can be genuinely transient. Widen it toward a bare "failed" and it eats
// most of the taxonomy. So the DISCRIMINATION tests below are the load-bearing
// ones, and the corpus carries a permanent TIMEOUT negative control.

const TAXONOMY_REL_3886 = 'apps/fiab-console/lib/deploy/failure-taxonomy.json';
const SIGNAL_3886 = 'defect.acr-task-run-failed';

/** The captured stderr, verbatim from run 33191237788. */
const STDERR_3886 =
  'WARNING: Sending context (63.518 MiB) to registry: acrloomdcmt6cqoezlgs...\n' +
  'WARNING: Queued a build with ID: ha7w\n' +
  'WARNING: Waiting for an agent...\n' +
  "ERROR: The run with ID 'ha7w' finished with unsuccessful status 'RunStatus.FAILED'. " +
  "Show run details by 'az acr task show-run -r acrloomdcmt6cqoezlgs --run-id ha7w'. " +
  "Show run logs by 'az acr task logs -r acrloomdcmt6cqoezlgs --run-id ha7w'.";

/** The ACR task log for that same run, as the #3416 diagnose step fetched it. */
const TASKLOG_3886 =
  'Step 11/20 : RUN npm run build && node scripts/stage-evals.mjs\n' +
  "../../apps/fiab-console/lib/azure/cloud-endpoints.ts(54,8): error TS2307: Cannot find module './cloud-boundary' or its corresponding type declarations.\n" +
  "The command '/bin/sh -c npm run build && node scripts/stage-evals.mjs' returned a non-zero code: 2\n" +
  '2026/08/28 16:47:18 Container failed during run: build. No retries remaining.\n' +
  'Run ID: ha7w failed after 35s. Error: failed during run, err: exit status 1';

test('#3886 population — the taxonomy on disk still carries the signal', () => {
  const onDisk = JSON.parse(fs.readFileSync(TAXONOMY_PATH, 'utf8'));
  assert.ok(
    Array.isArray(onDisk.signals) && onDisk.signals.length > 0,
    `${TAXONOMY_REL_3886} has an empty or missing "signals" list — an empty population means the ` +
      'table was gutted, never that the repo is clean.',
  );
  assert.ok(
    onDisk.signals.length >= 40,
    `${TAXONOMY_REL_3886} declares ${onDisk.signals.length} signals; 40 were present when the ` +
      '#3886 signal landed. A shrinking table is a deletion to justify, not a pass.',
  );
  assert.ok(
    onDisk.signals.some((s) => s.id === SIGNAL_3886),
    `${TAXONOMY_REL_3886} no longer declares "${SIGNAL_3886}" — run 33191237788's stderr would fall ` +
      'back to unknown and the operator would again get a pointer with no cause.',
  );
});

test('#3886 matcher set is EXACTLY the two observed strings', () => {
  const onDisk = JSON.parse(fs.readFileSync(TAXONOMY_PATH, 'utf8'));
  const sig = onDisk.signals.find((s) => s.id === SIGNAL_3886);
  assert.ok(sig, `${TAXONOMY_REL_3886} is missing signal "${SIGNAL_3886}"`);
  assert.deepEqual(
    sig.anyOf,
    ['runstatus.failed', 'failed during run, err: exit status'],
    `${TAXONOMY_REL_3886}: the anyOf of "${SIGNAL_3886}" changed. The first is what az prints to ` +
      'stderr, the second is what the ACR task log says, and BOTH are needed because a caller ' +
      'classifying the fetched log never sees the first. Widening either — to "finished with ' +
      'unsuccessful status", say — would swallow TIMEOUT/ERROR/CANCELED into a non-retryable ' +
      'verdict. Update this test deliberately, with the run id, or revert.',
  );
  assert.deepEqual(
    sig.not,
    ['runstatus.timeout', 'runstatus.error', 'runstatus.canceled', 'runstatus.cancelled', 'is not allowed access', 'client with ip'],
    `${TAXONOMY_REL_3886}: the exclusions on "${SIGNAL_3886}" changed. They exist so a mixed input ` +
      'carrying a non-FAILED terminal status, OR a firewall-denial shape (#4461, run 34570892009), ' +
      'falls to a different (or unknown) class rather than being labelled a build failure.',
  );
  assert.equal(sig.class, 'defect', `${TAXONOMY_REL_3886}: "${SIGNAL_3886}" changed class`);
  assert.equal(
    TAXONOMY.classes[sig.class].retryable,
    false,
    'this signal must never become retryable — the same context and Dockerfile fail identically',
  );
  assert.ok(
    /33191237788/.test(sig.observed ?? ''),
    `${TAXONOMY_REL_3886}: "${SIGNAL_3886}" must cite the run it was observed on — provenance is ` +
      'the only thing separating an observed signal from a guessed one.',
  );
});

test('#3886 the verbatim stderr classifies defect + non-retryable, with evidence from that stderr', () => {
  const d = classify(STDERR_3886);
  assert.equal(d.class, 'defect');
  assert.equal(d.signalId, SIGNAL_3886);
  assert.equal(d.retryable, false);
  assert.equal(isRetryableClass(d.class), false);
  assert.equal(d.exitCode, classExitCode('defect'));
  assert.notEqual(d.exitCode, 17, 'this shape must no longer land on the unknown exit code');
  assert.deepEqual(
    d.evidence.map((e) => e.signal),
    ['runstatus.failed'],
  );
  assert.match(d.evidence[0].line, /RunStatus\.FAILED/);
});

test('#3886 the fetched ACR task log classifies to the SAME signal', () => {
  const d = classify(TASKLOG_3886);
  assert.equal(d.signalId, SIGNAL_3886);
  assert.equal(d.retryable, false);
  assert.deepEqual(
    d.evidence.map((e) => e.signal),
    ['failed during run, err: exit status'],
  );
});

test('#3886 the remediation names the task-log command and asserts no cause it did not establish', () => {
  const sig = TAXONOMY.signals.find((s) => s.id === SIGNAL_3886);
  assert.match(sig.remediation, /az acr task logs -r <acr> --run-id <id>/);
  assert.match(sig.remediation, /--no-logs/, 'it must say WHY the cause is not in this output');
  assert.match(sig.remediation, /#3416/, 'it must say the Gov lane now fetches the log automatically');
  // R7 — it may not state which step failed or why, because it did not read the
  // task log. The honest sentence is the disclaimer; pin it.
  assert.match(sig.remediation, /asserts nothing about WHY/i);
  // ...and it must not silently absorb the upstream-outage case as a Loom bug.
  assert.match(sig.remediation, /NOT a Loom defect/);
});

test('#3886 DISCRIMINATION — a non-FAILED terminal RunStatus is NOT this signal', () => {
  // Each of these is the run not completing, not a build step returning
  // non-zero. TIMEOUT and ERROR can be genuinely transient, so classifying them
  // here would convert a retryable condition into a hard stop — the exact
  // inversion classPrecedence exists to prevent, in the other direction.
  for (const status of ['RunStatus.TIMEOUT', 'RunStatus.ERROR', 'RunStatus.CANCELED', 'RunStatus.SUCCEEDED']) {
    const input = `ERROR: The run with ID 'ha7w' finished with unsuccessful status '${status}'.`;
    const d = classify(input);
    assert.equal(
      d.signalId,
      null,
      `${status} classified as ${d.signalId}; only RunStatus.FAILED means a step in the build failed`,
    );
    assert.equal(d.class, 'unknown');
    assert.equal(d.remediation, null, 'an unknown must carry no remediation');
  }
});

test('#3886 DISCRIMINATION — an ACR failure that never reached a task run is untouched', () => {
  // QuotaExceeded is refused at SCHEDULING time: there is no run, so no
  // RunStatus at all. It must keep its own, more specific class.
  const d = classify(
    'ERROR: Failed to schedule the task: QuotaExceeded: standardDDSv5Family Cores, Location: usgovvirginia, Current Limit: 200, Current Usage: 196, Additional Required: 8',
  );
  assert.equal(d.class, 'quota');
  assert.notEqual(d.signalId, SIGNAL_3886);
});

test('#3886 the fail-closed default survives — an unrelated ACR build failure is still unknown', () => {
  // The whole point of the entry is to name ONE observed shape, not to become a
  // catch-all for "something went wrong in a build". A shape the table has
  // never seen must still fall to unknown and fail closed.
  const d = classify('ERROR: could not upload the build context: connection closed by peer');
  assert.equal(d.class, 'unknown');
  assert.equal(d.signalId, null);
  assert.match(render(d, 'az acr build'), /Could not classify this failure/);
});

// #4461 — the precedence bug this entry's own `observed` field called
// "hypothetical" on 2026-08-28 (co-occurrence with a more-specific cause "has
// not been observed") was observed for real on 2026-09-11, run 34570892009:
// an ACR firewall denial, once its task log reached a human or this
// classifier, carries `failed during run, err: exit status` (this signal)
// SIDE BY SIDE WITH `client with IP ... is not allowed access`
// (config.acr-unreachable). Before the `not:` fix above, `defect` — being
// first in classPrecedence — won regardless, asserting a Loom-code bug over
// an operator-fixable network/lease condition. These two tests are the ones
// that would have caught it: a positive control proving the firewall-denial
// shape no longer reaches this signal, and a negative control proving a
// genuine Dockerfile break still does.

test('#4461 POSITIVE CONTROL — an ACR firewall denial classifies config, not defect, even carrying RunStatus.FAILED', () => {
  // Verbatim shape from run 34570892009 (job 103186485753, loom-console):
  // az's own client-side wrapper line PLUS the firewall-denial text the task
  // log carried. Before the fix, the mere presence of "RunStatus.FAILED" let
  // SIGNAL_3886 win on precedence even though this evidence is more specific.
  const d = classify(
    "ERROR: The run with ID 'cj778' finished with unsuccessful status 'RunStatus.FAILED'. " +
      "Show run logs by 'az acr task logs -r acrloomk6mvh5sm6z7do --run-id cj778'.\n" +
      'failed to login, ran out of retries: failed to set docker credentials: Error response from ' +
      "daemon: Get \"https://acrloomk6mvh5sm6z7do.azurecr.io/v2/\": denied: client with IP " +
      "'104.43.250.100' is not allowed access. Refer https://aka.ms/acr/firewall",
  );
  assert.equal(d.class, 'config');
  assert.equal(d.signalId, 'config.acr-unreachable');
  assert.notEqual(d.signalId, SIGNAL_3886);
  assert.match(d.remediation, /network-locked|firewall lease/i);
});

test('#4461 NEGATIVE CONTROL — a genuine Dockerfile break with no firewall text still classifies defect', () => {
  // Same RunStatus.FAILED wrapper as the positive control, but none of the
  // excluded firewall markers — this must NOT be swept into config by an
  // over-broad exclusion. Re-uses the original #3886 stderr verbatim.
  const d = classify(STDERR_3886);
  assert.equal(d.class, 'defect');
  assert.equal(d.signalId, SIGNAL_3886);
  assert.equal(d.retryable, false);
});

test('#4461 the `not` exclusions on the signal now include the firewall-denial markers', () => {
  const onDisk = JSON.parse(fs.readFileSync(TAXONOMY_PATH, 'utf8'));
  const sig = onDisk.signals.find((s) => s.id === SIGNAL_3886);
  assert.ok(sig.not.includes('is not allowed access'));
  assert.ok(sig.not.includes('client with ip'));
});

// #4472 — an ACR TASK's own 1-hour ceiling, hit mid-download (not a build step
// failing), was previously unclassifiable and therefore `unknown` (correct,
// R7-compliant, but not actionable since a genuinely transient condition then
// never gets retried). These pin the new signal and that it cannot be
// confused with the two existing, differently-scoped ACR signals.

test('#4472 POSITIVE CONTROL — an ACR task-run timeout classifies transient, not unknown', () => {
  // Verbatim tail from the ACR task log, run cj79a (loom-risingwave, 2026-09-11).
  const d = classify(
    'Get:65 http://archive.ubuntu.com/ubuntu noble-updates/main amd64 libssl3t64 amd64 3.0.13-0ubuntu3.5 [1859 kB]\n' +
      'Run ID: cj79a timed out after 1h0m0s',
  );
  assert.equal(d.class, 'transient');
  assert.equal(d.signalId, 'transient.acr-task-run-timeout');
  assert.match(d.remediation, /ACR task ran out of its 1-hour ceiling/i);
});

test('#4472 DISCRIMINATION — a genuine Dockerfile break (no "timed out after") stays on its own signal', () => {
  const d = classify(STDERR_3886);
  assert.notEqual(d.signalId, 'transient.acr-task-run-timeout');
  assert.equal(d.signalId, SIGNAL_3886);
});

test('#4472 DISCRIMINATION — the stricter lease-budget signal still wins when its own three terms are all present', () => {
  // transient.acr-lease-held-past-roll-budget requires 'waiting for the acr
  // firewall lease' and 'lease-wait budget' IN ADDITION to 'timed out after' —
  // a shape that also satisfies the new, looser 'run id' + 'timed out after'
  // pair. Both are `transient`, so a collision would be silent (same class),
  // which is exactly why this must be pinned to the SIGNAL ID, not the class.
  const d = classify(
    "[acr-lease] TIMED OUT after 25m waiting for the ACR firewall lease on 'acr'. " +
      'lease-wait budget exhausted. Run ID abc123 did not start.',
  );
  assert.equal(d.class, 'transient');
  assert.equal(d.signalId, 'transient.acr-lease-held-past-roll-budget');
});

test('#4472 the taxonomy on disk carries the new signal with the exact two-term allOf', () => {
  const onDisk = JSON.parse(fs.readFileSync(TAXONOMY_PATH, 'utf8'));
  const sig = onDisk.signals.find((s) => s.id === 'transient.acr-task-run-timeout');
  assert.ok(sig, 'apps/fiab-console/lib/deploy/failure-taxonomy.json is missing transient.acr-task-run-timeout');
  assert.deepEqual(sig.allOf, ['run id', 'timed out after']);
  assert.equal(sig.class, 'transient');
  assert.equal(TAXONOMY.classes.transient.retryable, true);
});


// ---------------------------------------------------------------------------
// #5772: APIM's system-assigned identity credential fetch returned Unauthorized
// (deploy-fiab-gcch run 49677745815). Breaks if: the signal is deleted (the leaf
// goes back to unknown), either allOf string is dropped or misspelled (the leaf
// stops matching), or the matcher is widened to a bare "unauthorized" (the
// discrimination cases below start classifying transient).
const SIGNAL_5772 = 'transient.apim-system-identity-credential-unauthorized';

/** The real leaf, verbatim from run 49677745815 (subscription, guids and sig redacted). */
const LEAF_5772 = {
  code: 'BadRequest',
  message:
    "Request to resource 'https://control-usgovvirginia.identity.usgovcloudapi.net/subscriptions/" +
    '<sub>/resourcegroups/rg-csa-loom-admin-usgovvirginia/providers/Microsoft.ApiManagement/service/' +
    'apim-csa-loom-usgovvirginia/credentials/v2/systemassigned?arpid=<guid>&keyid=<guid>&said=<guid>' +
    "&sigver=1.0&tid=<guid>&sig=<redacted>&api-version=2023-01-31-PREVIEW' failed with StatusCode: " +
    'Unauthorized',
  resourceType: 'Microsoft.ApiManagement/service',
  resourceName: 'apim-csa-loom-usgovvirginia',
};

test('#5772 the verbatim APIM leaf classifies transient + retryable, evidence from that leaf', () => {
  const [d] = classifyLeaves([LEAF_5772]);
  assert.equal(
    d.diagnosis.signalId,
    SIGNAL_5772,
    `the APIM identity leaf classified "${d.diagnosis.signalId ?? 'unknown'}"; run 49677745815 failed ` +
      'closed on attempt 1 because it was unknown',
  );
  assert.equal(d.diagnosis.class, 'transient');
  assert.equal(d.diagnosis.retryable, true);
  assert.notEqual(d.diagnosis.exitCode, 0, 'a classified failure still exits non-zero');
  const leafText = `${LEAF_5772.code}: ${LEAF_5772.message}`.toLowerCase();
  assert.ok(d.diagnosis.evidence.length > 0, 'matched with no evidence');
  for (const e of d.diagnosis.evidence) {
    assert.ok(leafText.includes(e.signal), `evidence "${e.signal}" is not a substring of the leaf (R7)`);
  }
  assert.doesNotMatch(render(d.diagnosis, 'az deployment sub create (gcch)'), /could not classify/i);
});

test('#5772 discrimination: Unauthorized without the identity-credential path is never this signal', () => {
  // Each input carries ONE of the two allOf halves, or an RBAC denial on the same
  // service. If the matcher is narrowed to either half alone, one of these turns
  // transient and the test fails.
  const mustNotMatch = [
    "Request to resource 'https://management.usgovcloudapi.net/subscriptions/<sub>/resourceGroups/rg/" +
      "providers/Microsoft.KeyVault/vaults/kv/secrets/x' failed with StatusCode: Unauthorized",
    "Request to resource 'https://control-usgovvirginia.identity.usgovcloudapi.net/subscriptions/<sub>/" +
      "providers/Microsoft.ApiManagement/service/apim/credentials/v2/systemassigned' failed with " +
      'StatusCode: NotFound',
    "ERROR: (AuthorizationFailed) The client does not have authorization to perform action " +
      "'Microsoft.ApiManagement/service/write' over scope",
  ];
  for (const input of mustNotMatch) {
    const d = classify(input);
    assert.notEqual(d.signalId, SIGNAL_5772, `"${input.slice(0, 70)}..." reached ${SIGNAL_5772}`);
    assert.notEqual(d.class, 'transient', `"${input.slice(0, 70)}..." classified TRANSIENT (${d.signalId})`);
  }
});

test('#5772 the entry cites its run and says what it does not establish', () => {
  const sig = TAXONOMY.signals.find((s) => s.id === SIGNAL_5772);
  assert.ok(sig, `failure-taxonomy.json is missing "${SIGNAL_5772}"`);
  assert.match(sig.observed, /49677745815/, 'provenance: the observed run id');
  assert.match(sig.observed, /49853853927/, 'the evidence for transient: the run that succeeded');
  assert.match(sig.remediation, /does not establish/i, 'the remediation must not assert identity state');
});
