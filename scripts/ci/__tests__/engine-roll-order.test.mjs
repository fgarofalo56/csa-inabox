/**
 * loom-duckdb is rolled only after a Console that signs its calls.
 *
 * What would break these: a Commercial roll that reaches loom-duckdb when
 * loom-console was not rolled in the same run, or a Gov apply that goes on when
 * the running Console does not sign, or when that is not known.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { main, SIGNING_FILE, SIGNING_TEXT } from '../../csa-loom/assert-console-signs-queries.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8').replace(/\r\n/g, '\n');

/** The roll loop of the workflow, run with `az` and `node` replaced by functions that print what they roll. */
function roll({ rollable, missing = '' }) {
  const yaml = read('.github/workflows/full-app-deploy-commercial.yml');
  const start = yaml.indexOf('          APPS=(loom-console ');
  const loop = yaml.slice(start, yaml.indexOf('\n          done\n', start) + 16)
    .replaceAll('${{ inputs.skip_build }}', 'false');
  assert.ok(!loop.includes('${{'), 'an expression in the loop has no value here');
  const script = [
    'set -e',
    'RG=rg ACR=acr ROLL_TAG=tag SUFFIX=s GITHUB_WORKSPACE=.',
    `ROLLABLE='${rollable}'`,
    `az() { case " $* " in *" -n ${missing || 'none'} "*) echo ResourceNotFound; return 1;; esac; }`,
    'node() { case "$1 $2" in',
    '  *deploy-classify*) return 0;;',
    // The real script, so the loop is tested with the mapping it ships with.
    `  *deploy-image-roles*) shift; command node "${join(ROOT, 'scripts/ci/deploy-image-roles.mjs').replaceAll('\\', '/')}" "$@";;`,
    '  *hold-dormant-apps.mjs\\ --plan) echo update;;',
    '  *hold-dormant-apps.mjs\\ --is-dormant) return 1;;',
    '  *deploy-retry*) while [ "$1" != "-n" ]; do shift; done; echo "ROLLED $2 $4";;',
    'esac; }',
    loop,
  ].join('\n');
  const dir = mkdtempSync(join(tmpdir(), 'roll-'));
  try {
    writeFileSync(join(dir, 'roll.sh'), script);
    const r = spawnSync('bash', ['roll.sh'], { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const lines = [...r.stdout.matchAll(/^ROLLED (\S+) (\S+)/gm)];
    return { rolled: lines.map((m) => m[1]), images: lines.map((m) => m[2]), out: r.stdout };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('Commercial rolls loom-duckdb after the Console', () => {
  assert.deepEqual(roll({ rollable: 'loom-console loom-azmcp loom-duckdb' }).rolled, ['loom-console', 'loom-mcp', 'loom-duckdb']);
});

test('the loom-mcp app is rolled to loom-azmcp, never to the stdio loom-mcp image', () => {
  // RED if the loop goes back to `$ACR/$app`, or tests ROLLABLE (image names) with the app name.
  assert.deepEqual(roll({ rollable: 'loom-console loom-azmcp' }).images, ['acr/loom-console:tag', 'acr/loom-azmcp:tag']);
  // Only the stdio image was built: the app stays where it is.
  assert.deepEqual(roll({ rollable: 'loom-console loom-mcp' }).rolled, ['loom-console']);
});

test('Commercial leaves loom-duckdb on its image when the Console was not rolled', () => {
  for (const r of [roll({ rollable: 'loom-azmcp loom-duckdb loom-migrate' }), roll({ rollable: 'loom-console loom-azmcp loom-duckdb loom-migrate', missing: 'loom-console' })]) {
    // The other apps still roll.
    assert.deepEqual(r.rolled, ['loom-mcp', 'loom-migrate']);
    assert.match(r.out, /::warning::loom-duckdb was not rolled, because loom-console was not rolled in this run/);
  }
});

/** `az` and `git` for a Console that runs `image`, in a repository with `commits` (commit to file text). */
const estate = (image, commits, { ready = 'rev-2', fail = '' } = {}) => ({
  run: (command, args) => {
    const line = [command, ...args].join(' ');
    if (fail && line.includes(fail)) return { status: 1, stdout: '', stderr: '(AuthorizationFailed) denied' };
    if (line.includes('latestReadyRevisionName')) return { status: 0, stdout: `${ready}\n`, stderr: '' };
    if (line.includes(`--revision ${ready}`)) return { status: 0, stdout: `${image}\n`, stderr: '' };
    const commit = Object.keys(commits).find((c) => args.at(-1).startsWith(c));
    if (args[0] === 'cat-file') return { status: commit ? 0 : 128, stdout: '', stderr: '' };
    assert.equal(args.at(-1), `${commit}:${SIGNING_FILE}`);
    return { status: 0, stdout: commits[commit], stderr: '' };
  },
});
const LIVE = 'acr.azurecr.us/loom-console:28de89fb';

test('Gov goes on when the running Console signs', () => {
  // The text looked for is in the file as it is now.
  assert.ok(read(SIGNING_FILE).includes(SIGNING_TEXT));
  assert.equal(main(['--rg', 'rg'], estate(LIVE, { '28de89fb': read(SIGNING_FILE) })), '28de89fb');
});

test('Gov stops when the running Console does not sign, or when that is not known', () => {
  const signs = { '28de89fb': read(SIGNING_FILE) };
  for (const [e, says] of [
    [estate(LIVE, { '28de89fb': 'export {}' }), /commit 28de89fb, which does not sign its calls to loom-duckdb.*gov-console-roll\.yml/],
    [estate(LIVE, {}), /commit 28de89fb, which this checkout does not have, so it is not known/],
    [estate('acr.azurecr.us/loom-console:v0.1', signs), /tag is not a commit, so it is not known/],
    [estate(LIVE, signs, { ready: '' }), /no ready revision/],
    [estate(LIVE, signs, { fail: 'containerapp show' }), /Could not read container app loom-console in rg.*AuthorizationFailed/],
    [estate(LIVE, signs, { fail: 'revision show' }), /Could not read revision rev-2.*AuthorizationFailed/],
  ]) assert.throws(() => main(['--rg', 'rg'], e), says);
  assert.throws(() => main([], estate(LIVE, signs)), /--rg/);
});

test('the Gov workflow checks the Console before it builds, with the history the check needs', () => {
  const gov = read('.github/workflows/gov-provision-dataplane-images.yml');
  const check = gov.indexOf('run: node scripts/csa-loom/assert-console-signs-queries.mjs --rg "$RG" --console "$APP"');
  assert.ok(check > 0 && check < gov.indexOf('az acr build --registry'), 'the check comes before the first build');
  assert.ok(gov.slice(gov.lastIndexOf('- name:', check), check).includes("if: ${{ inputs.apply == 'true' }}"));
  assert.ok(gov.slice(0, check).includes('fetch-depth: 0'));
});
