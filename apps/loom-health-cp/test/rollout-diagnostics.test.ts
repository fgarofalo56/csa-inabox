// #5555: a stalled rollout self-diagnoses. Each test names the value that turns it red; the mutations run are in the PR.

import { describe, expect, it } from 'vitest';
import type { AksRunCommand, RunCommandResult } from '../src/jobs/aks-run-command.js';
import { RunCommandDicomEngineHost } from '../src/jobs/dicom-tenant-host.js';
import type { DicomEngineSpec } from '../src/jobs/dicom-tenant-engine.js';
import { STORAGE_SUFFIX_BY_CLOUD } from '../src/jobs/dicom-tenant-storage.js';
import type { EngineTarget } from '../src/jobs/fhir-engine-host.js';
import { buildDigest, DIAG_LOG_HEAD_BYTES, diagnosticsCommand, redactTail } from '../src/jobs/rollout-diagnostics.js';
import { tenantNames } from '../src/jobs/tenant-arm.js';

const TIMER = 'error: timed out waiting for the condition';
const ETARGET: EngineTarget = { resourceGroup: 'rg-x', cluster: 'aks-x', postgresFqdn: 'pg.example.postgres.database.azure.com', pgAdminName: 'lhds-pg-admin' };
const DIGEST = (c: string) => `acr.example/loom-health-dicom@sha256:${c.repeat(64)}`;
const spec = (): DicomEngineSpec => ({
  tenantId: 'acme-health',
  databaseName: tenantNames('dev01', 'acme-health').databaseName,
  identity: { name: tenantNames('dev01', 'acme-health').identityName, clientId: '11111111-2222-3333-4444-555555555555', principalId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' },
  blob: { account: 'sthpxacmehealth0a1b2c3d', endpoint: 'https://sthpxacmehealth0a1b2c3d.blob.core.windows.net', suffix: STORAGE_SUFFIX_BY_CLOUD.commercial, container: 'pixel' },
  stampBaseUrl: 'https://x.example',
});

// A JWT-shaped string assembled at runtime so the source holds no token-looking literal.
const JWT_PAYLOAD = 'eyJzdWIiOiJ4eHh4eHgifQ';
const FAKE_JWT = ['eyJhbGciOiJSUzI1NiJ9', JWT_PAYLOAD, 'c2lnbmF0dXJlLXNpZw'].join('.');

const CAPTURE = [
  '=== SECTION pods dcm-dc-a',
  'NAME READY STATUS RESTARTS',
  '=== SECTION status dcm-dc-a',
  'POD=dcm-dc-a-7d9 PHASE=Running RESTARTS=3 WAITING=CrashLoopBackOff INITWAITING=',
  '=== SECTION describe dcm-dc-a-7d9',
  'Conditions: Ready False',
  '=== SECTION events dcm-dc-a-7d9',
  '5m Normal Pulled pod/dcm-dc-a-7d9 NORMAL-PULLED-MARK',
  '4m Warning Unhealthy pod/dcm-dc-a-7d9 Readiness probe failed: HTTP probe failed with statuscode: 500',
  '3m Warning BackOff pod/dcm-dc-a-7d9 EVT-WARN-TWO',
  '2m Warning Failed pod/dcm-dc-a-7d9 EVT-WARN-THREE',
  '1m Warning Failed pod/dcm-dc-a-7d9 EVT-WARN-FOUR',
  '=== SECTION head dcm-dc-a-7d9 archive',
  '[pod/dcm-dc-a-7d9/archive] LOG-HEAD-MARK WildFly starting',
  '=== SECTION log dcm-dc-a-7d9 archive',
  `[pod/dcm-dc-a-7d9/archive] jdbc:postgresql://pg?user=x&password=hunter2secret&accessToken=${FAKE_JWT} LOG-TAIL-MARK`,
  '=== SECTION previous dcm-dc-a-7d9 archive',
  `[pod/dcm-dc-a-7d9/archive] PREVIOUS-CRASH-MARK entra exchange returned ${FAKE_JWT} end`, // a bare JWT: only the jwt rule masks it
].join('\n');

function host(script: (cmd: string) => RunCommandResult) {
  const sent: string[] = [];
  const logs: Array<{ event: string; fields: Record<string, string | number> }> = [];
  const run: AksRunCommand = {
    run: async (_t, cmd) => {
      sent.push(cmd);
      return script(cmd);
    },
  };
  const h = new RunCommandDicomEngineHost({
    run, target: async () => ETARGET, pg: { runPgJob: async () => '' }, images: { archive: DIGEST('a'), ldap: DIGEST('b'), pgClient: DIGEST('c'), gateway: DIGEST('d') },
    pdpUrl: 'http://pdp.example', sleep: async () => {}, log: (event, fields) => logs.push({ event, fields }),
  });
  return { h, sent, logs };
}
const isDiag = (c: string) => c.includes('SECTION pods');
const stalled = (c: string): RunCommandResult => (c.includes('rollout status') ? { exitCode: 1, logs: TIMER } : isDiag(c) ? { exitCode: 0, logs: CAPTURE } : { exitCode: 0, logs: '' });

describe('stalled rollout diagnostics', () => {
  it('a stalled archive rollout sends exactly ONE diagnostics command, after the 6 waits (720 s = 600 s startup window + 120 s margin; red if not attempted, sent twice, or sent first)', async () => {
    const { h, sent } = host(stalled);
    await h.rolloutArchive(spec(), false).catch(() => {});
    expect(sent.filter((c) => c.includes('rollout status'))).toHaveLength(6);
    expect(sent.filter(isDiag)).toHaveLength(1);
    expect(sent.findIndex(isDiag)).toBe(6);
    const diag = sent.find(isDiag) as string;
    for (const needle of ['kubectl get pods', '-o wide', 'SECTION conditions', '.status.initContainerStatuses[*]', 'kubectl get events', '--field-selector involvedObject.name=', '--prefix', '--previous', '-l app=dcm-']) expect(diag).toContain(needle);
  });

  it('the capture runs no sed/awk/grep/jq: the aks-command image has none (live: "sed: not found"; red if any is reintroduced)', async () => {
    const { h, sent } = host(stalled);
    await h.rolloutArchive(spec(), false).catch(() => {});
    const diag = sent.find(isDiag) as string;
    expect(diag).toContain('kubectl get pods'); // positive: the command is the real one, not empty
    // Only tools that are in the image: kubectl (+ the shell builtins and tail). Match a command word, after a pipe/;/&&/newline/$( or line start.
    expect(diag).not.toMatch(/(^|[|;&(`\n]\s*)(sed|awk|grep|jq|cut|tr)\s/m);
  });

  it('a ready rollout sends NO diagnostics (red if the capture runs on success)', async () => {
    const { h, sent } = host((c) => ({ exitCode: 0, logs: c.includes('rollout status') ? 'ok' : '' }));
    await h.rolloutArchive(spec(), false);
    expect(sent.filter(isDiag)).toHaveLength(0);
  });

  it('the job error carries phase, restartCount, probe failure, the last warnings, and both log tails; the stall wording survives', async () => {
    const { h } = host(stalled);
    const err = (await h.rolloutArchive(spec(), false).catch((e: unknown) => e)) as Error & { code: string };
    expect(err.code).toBe('dicom_archive_rollout_failed');
    expect(err.message).toContain('still not ready after 720 s'); // red if the digest replaces the message
    for (const needle of ['phase Running', 'restartCount 3', 'CrashLoopBackOff', 'no cause inferred']) expect(err.message).toContain(needle);
    expect(err.message).toContain('Readiness probe failed: HTTP probe failed with statuscode: 500'); // red if events are omitted
    expect(err.message).toContain('EVT-WARN-FOUR');
    expect(err.message).toContain('LOG-TAIL-MARK'); // red if logs are omitted
    expect(err.message).toContain('PREVIOUS-CRASH-MARK'); // red if --previous output is dropped
    expect(err.message).not.toContain('NORMAL-PULLED-MARK'); // a Normal event is not a warning
  });

  it('only the LAST 3 warnings are kept: the 4th-from-last is dropped (red if the cap is removed)', () => {
    const out = [
      '=== SECTION status a', 'POD=a-1 PHASE=Pending RESTARTS=0 WAITING= INITWAITING=',
      '=== SECTION events a-1', ...['W1', 'W2', 'W3', 'W4'].map((w) => `1m Warning X pod/a-1 ${w}-text`),
    ].join('\n');
    const d = buildDigest(out).digest;
    expect(d).not.toContain('W1-text');
    for (const w of ['W2', 'W3', 'W4']) expect(d).toContain(`${w}-text`);
  });

  it('the job error and the full log event are redacted: the JWT, its payload and password= do not survive (red if redaction is skipped)', async () => {
    const { h, logs } = host(stalled);
    const err = (await h.rolloutArchive(spec(), false).catch((e: unknown) => e)) as Error;
    const ev = logs.find((l) => l.event === 'dicom_engine.rollout_stalled_detail');
    expect(ev, 'the full tail must be logged as dicom_engine.rollout_stalled_detail').toBeDefined();
    expect(String(ev?.fields.detail)).toContain('LOG-TAIL-MARK'); // positive: the log is still there, redacted
    expect(String(ev?.fields.detail)).toContain('PREVIOUS-CRASH-MARK');
    for (const text of [err.message, String(ev?.fields.detail)]) {
      expect(text).not.toContain(FAKE_JWT);
      expect(text).not.toContain(JWT_PAYLOAD);
      expect(text).not.toContain('hunter2secret');
    }
  });

  it('redactTail masks token= / sig= / pwd= / secret: forms and keeps the surrounding text', () => {
    // Values are repeated single letters: distinct per key, and no entropy for the secret scanner to flag.
    const v = { token: 'a'.repeat(12), sig: 'b'.repeat(8), pwd: 'c'.repeat(6), secret: 'd'.repeat(10) };
    const t = redactTail(`x token=${v.token} y;sig=${v.sig};pwd=${v.pwd}&secret: ${v.secret} end`);
    for (const bad of Object.values(v)) expect(t).not.toContain(bad);
    expect(t).toContain('end');
  });

  it('when the capture throws, the error says "diagnostics unavailable" and keeps the stall cause (red if the capture error becomes the cause)', async () => {
    const { h } = host((c) => {
      if (isDiag(c)) throw Object.assign(new Error('ARM-EXPLODED'), { code: 'run_command_timeout' });
      return stalled(c);
    });
    const err = (await h.rolloutArchive(spec(), false).catch((e: unknown) => e)) as Error & { code: string };
    expect(err.code).toBe('dicom_archive_rollout_failed'); // not run_command_timeout
    expect(err.message).toContain('still not ready after 720 s');
    expect(err.message).toContain('Diagnostics unavailable');
    expect(err.message).not.toContain('ARM-EXPLODED');
  });

  it('a capture that exits non-zero with no sections is "diagnostics unavailable" with its exit code, stall message kept', async () => {
    const { h } = host((c) => (isDiag(c) ? { exitCode: 7, logs: 'the capture was refused' } : stalled(c)));
    const err = (await h.rolloutArchive(spec(), false).catch((e: unknown) => e)) as Error;
    expect(err.message).toContain('Diagnostics unavailable');
    expect(err.message).toContain('exited 7');
    expect(err.message).toContain('still not ready after 720 s');
  });

  it('a reported failure and the LDAP statefulset are diagnosed too (red if only the incomplete branch captures)', async () => {
    const a = host((c) => (c.includes('rollout status') ? { exitCode: 1, logs: 'error: deployment "x" exceeded its progress deadline' } : stalled(c)));
    const e1 = (await a.h.rolloutArchive(spec(), false).catch((e: unknown) => e)) as Error;
    expect(e1.message).toContain('reported a failed rollout');
    expect(e1.message).toContain('restartCount 3');
    const b = host((c) => (c.includes('kubectl apply') ? { exitCode: 1, logs: `LOOM_APPLIED=1\n${TIMER}` } : stalled(c)));
    const e2 = (await b.h.applyEngine(spec()).catch((e: unknown) => e)) as Error & { code: string };
    expect(e2.code).toBe('dicom_ldap_rollout_failed');
    expect(b.sent.filter(isDiag)).toHaveLength(1);
    expect(e2.message).toContain('restartCount 3');
  });

  it('a refused (Forbidden) wait is not followed by a capture that would be refused too', async () => {
    const { h, sent } = host((c) => (c.includes('rollout status') ? { exitCode: 1, logs: 'Error from server (Forbidden): deployments.apps is forbidden' } : { exitCode: 0, logs: '' }));
    const err = (await h.rolloutArchive(spec(), false).catch((e: unknown) => e)) as Error & { code: string };
    expect(err.code).toBe('permission');
    expect(sent.filter(isDiag)).toHaveLength(0);
  });

  it('diagnosticsCommand discards no stderr (R7): a refusal must be readable', () => {
    const c = diagnosticsCommand('ns', 'app-x');
    expect(c).not.toContain('/dev/null');
    expect(c).toContain('2>&1'); // positive: stderr is merged into the output instead
  });
});

describe('log HEAD capture (#5555: the tail alone hid what the boot was waiting on)', () => {
  it('the command reads the first DIAG_LOG_HEAD_BYTES of every container log (red if the head command is dropped or loses its byte limit)', () => {
    const cmd = diagnosticsCommand('ns', 'dcm-x');
    expect(DIAG_LOG_HEAD_BYTES).toBeGreaterThanOrEqual(3000);
    expect(cmd).toContain(`--limit-bytes=${DIAG_LOG_HEAD_BYTES}`);
    expect(cmd).toContain('SECTION head $p $c');
    expect(cmd).toContain('SECTION log $p $c'); // positive: the tail section is still there
    expect(cmd).not.toMatch(/(^|[|;&(`\n]\s*)head\s/m); // the aks-command image has no head binary: --limit-bytes does the cut
  });

  it('the digest and the full capture carry the head text next to the tail (red if the head section is parsed away)', () => {
    const b = buildDigest(CAPTURE);
    expect(b.digest).toContain('log head [archive]');
    expect(b.digest).toContain('LOG-HEAD-MARK');
    expect(b.digest).toContain('LOG-TAIL-MARK');
    expect(b.full).toContain('LOG-HEAD-MARK');
  });
});
