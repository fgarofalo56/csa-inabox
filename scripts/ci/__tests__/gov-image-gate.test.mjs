/**
 * Gov image-lane supply-chain gate contract (#4584, #5123). The Gov equivalent
 * of the Commercial SC1 gate's workflow contract.
 *
 * WHAT IS PROVEN: statically, that every workflow able to reach Azure
 * Government which runs a live `az acr build` either carries its own inline
 * Trivy+cosign gate (the three lanes that already had one) or gates EVERY image
 * it builds through .github/actions/sc1-gate, from a job that holds
 * `id-token: write`, naming itself as the signer; and that a reusable workflow
 * which signs is only called from a job that grants `id-token: write`.
 * NOT PROVEN: that Trivy/Sigstore pass against the live Gov registry. That
 * needs a Gov Actions run (cloud-parity.md: supported-in-code, not exercised).
 *
 * The root is overridable (GATE_ROOT) so the same file can be run against a
 * sandbox copy of main to show it RED (assertion-design.md).
 *
 * Run: node --test scripts/ci/__tests__/gov-image-gate.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = process.env.GATE_ROOT
  || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const WF_DIR = path.join(ROOT, '.github', 'workflows');
const ACTION = path.join(ROOT, '.github', 'actions', 'sc1-gate', 'action.yml');

const read = (p) => readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const live = (t) => t.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');

const workflows = Object.fromEntries(
  readdirSync(WF_DIR).filter((f) => f.endsWith('.yml')).map((f) => [f, read(path.join(WF_DIR, f))]),
);

// Lanes that carried their own inline gate before #4584.
const INLINE_GATED = ['build-fiab-images-acr-tasks.yml', 'gov-build-images.yml', 'gov-console-roll.yml'];
// Lanes this change moves onto the composite. A LITERAL list, so a census that
// silently shrinks cannot pass (positive control).
const COMPOSITE_LANES = [
  'gov-provision-dataplane-images.yml', 'gov-provision-dbt.yml', 'gov-provision-dbx-sql-invnet.yml',
  'gov-provision-maps.yml', 'gov-provision-runner-images.yml', 'gov-provision-streaming-migrate.yml',
  'gov-provision-wrangler.yml', 'gov-uc-purview-wire.yml', 'gov-provision-trino.yml', 'console-bluegreen-roll.yml',
];

const isGov = (t) => /AZURE_GOV_|AzureUSGovernment/.test(t);
const builtImages = (t) => {
  const src = live(t);
  if (!/az acr build/.test(src)) return [];
  return [...new Set([...src.matchAll(/--image "([a-z][a-z0-9-]*):/g)].map((m) => m[1]))];
};
const compositeUses = (t) => [...live(t).matchAll(
  /uses: \.\/\.github\/actions\/sc1-gate\n\s+with:\n((?:\s+[a-z-]+: .*\n)+)/g,
)].map((m) => Object.fromEntries(
  m[1].trim().split('\n').map((l) => { const i = l.indexOf(':'); return [l.slice(0, i).trim(), l.slice(i + 1).trim()]; }),
));
const inlineGated = (t) => /aquasecurity\/trivy-action/.test(t) && /cosign-sign-retry\.sh/.test(t);

const govBuilders = Object.entries(workflows).filter(([, t]) => isGov(t) && builtImages(t).length > 0);

test('positive control: the census sees every known Gov image lane', () => {
  const names = govBuilders.map(([f]) => f);
  // The two matrix-driven producers name their image as ${{ matrix.* }}, so the
  // `--image "<literal>:` census cannot see them; they are pinned directly.
  for (const f of INLINE_GATED) {
    assert.ok(inlineGated(workflows[f]), `${f} lost its inline Trivy + cosign gate`);
  }
  for (const f of ['gov-console-roll.yml', ...COMPOSITE_LANES]) {
    assert.ok(names.includes(f), `census missed ${f}; it found ${names.join(', ')} - the matcher drifted off the code`);
  }
  assert.ok(!names.includes('full-app-deploy-commercial.yml'), 'a Commercial-only lane must not be in the Gov census');
});

test('every Gov image lane is gated, per image, by one of the two mechanisms', () => {
  const failures = [];
  for (const [f, t] of govBuilders) {
    if (inlineGated(t)) continue;
    const uses = compositeUses(t);
    for (const img of builtImages(t)) {
      const u = uses.find((x) => x.image === img);
      if (!u) failures.push(`${f}: builds ${img} with no SC1 gate (Trivy CRITICAL + cosign sign/verify)`);
      else if (u['workflow-file'] !== f) failures.push(`${f}: gate for ${img} names signer ${u['workflow-file']}, not itself, so verify could never pass`);
    }
    if (!/^permissions:\n(?:  .*\n)*?  id-token: write$/m.test(t)) {
      failures.push(`${f}: no top-level id-token: write, so keyless signing cannot get a Fulcio certificate`);
    }
  }
  assert.deepEqual(failures, [], failures.join('\n'));
});

test('the composite gate is fail-closed and reuses the shared helpers', () => {
  assert.ok(existsSync(ACTION), `${ACTION} does not exist`);
  const a = read(ACTION);
  const src = live(a);
  assert.match(src, /aquasecurity\/trivy-action@ed142fd0673e97e23eac54620cfb913e5ce36c25/, 'Trivy must be the pinned action');
  assert.match(src, /severity: CRITICAL/);
  assert.match(src, /exit-code: '1'/);
  assert.match(src, /scripts\/ci\/cosign-install-retry\.sh --version v2\.6\.1/);
  assert.match(src, /scripts\/ci\/cosign-sign-retry\.sh --ref/);
  assert.match(src, /cosign verify/);
  assert.match(src, /certificate-oidc-issuer https:\/\/token\.actions\.githubusercontent\.com/);
  assert.doesNotMatch(src, /continue-on-error|\|\| true|2>\s*\/dev\/null/, 'a discarded result makes the gate unable to fail');
  assert.doesNotMatch(src, /^  [a-z-]*skip[a-z-]*:/m,'the composite must expose no bypass input');
  // The digest is what is scanned, signed and verified (a tag can move).
  assert.match(src, /image-ref: .*@\$\{\{ steps\.digest\.outputs\.digest \}\}/);
});

test('a reusable workflow that signs is only called from a job granting id-token: write', () => {
  const signers = Object.entries(workflows)
    .filter(([f, t]) => /on:\s*\n(?:.*\n)*?\s+workflow_call:/.test(t) && compositeUses(t).length > 0)
    .map(([f]) => f);
  assert.ok(signers.includes('gov-provision-streaming-migrate.yml'), 'positive control: streaming-migrate is a reusable signer');
  const failures = [];
  let calls = 0;
  for (const [f, t] of Object.entries(workflows)) {
    for (const s of signers) {
      const idx = t.indexOf(`uses: ./.github/workflows/${s}`);
      if (idx < 0) continue;
      calls++;
      const head = t.slice(0, idx);
      const jobHeader = [...head.matchAll(/\n  [A-Za-z0-9_-]+:\n/g)].pop();
      const segment = jobHeader ? head.slice(jobHeader.index) : head;
      const topLevel = /^permissions:\n(?:  .*\n)*?  id-token: write$/m.test(t);
      if (!/id-token: write/.test(segment) && !topLevel) failures.push(`${f}: calls ${s} without id-token: write`);
    }
  }
  assert.ok(calls >= 2, `expected the gcch and il5 callers, saw ${calls}`);
  assert.deepEqual(failures, [], failures.join('\n'));
});
