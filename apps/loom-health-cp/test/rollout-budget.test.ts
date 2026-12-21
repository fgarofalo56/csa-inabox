// #5555 (probe run 47251417420): a 420 s `kubectl rollout status` inside one ARM runCommand outlived the client's 300 s poll
// budget, so a slow-but-healthy first dcm4chee boot was reported "run_command_timeout". These tests pin the three things that
// broke or could break that again. Each names the input that turns it red; the mutations that were run are in the PR.

import { describe, expect, it } from 'vitest';
import { pollsFor, RestAksRunCommand, RUN_COMMAND_OVERHEAD_SECONDS, type AksRunCommand, type RunCommandOptions, type RunCommandResult } from '../src/jobs/aks-run-command.js';
import { descriptorJobPolls, RunCommandDicomEngineHost } from '../src/jobs/dicom-tenant-host.js';
import { DESCRIPTOR_JOB_DEADLINE_SECONDS, type DicomEngineSpec } from '../src/jobs/dicom-tenant-engine.js';
import { STORAGE_SUFFIX_BY_CLOUD } from '../src/jobs/dicom-tenant-storage.js';
import { RunCommandFhirEngineHost, type EngineTarget } from '../src/jobs/fhir-engine-host.js';
import { renderEngineConfig } from '../src/jobs/fhir-tenant-config.js';
import { ROLLOUT_CHUNK_SECONDS, waitForRollout } from '../src/jobs/rollout-wait.js';
import { tenantNames } from '../src/jobs/tenant-arm.js';

const T = { resourceGroup: 'rg-x', cluster: 'aks-x' };
const ARM = 'https://management.azure.com';
const TIMER = 'error: timed out waiting for the condition';
const DEADLINE = 'error: deployment "x" exceeded its progress deadline';

// ── 1. the client's poll budget derives from the command's own timeout ──────────────────────────

function restClient(pendingPolls: number) {
  let gets = 0;
  const rc = new RestAksRunCommand({
    armEndpoint: ARM,
    subscriptionId: '00000000-0000-0000-0000-000000000001',
    token: async () => 't',
    fetchFn: (async (_u: string, init: RequestInit) => {
      if (init.method === 'POST') return new Response(JSON.stringify({ id: 'cmd-0123456789abcdef', properties: { provisioningState: 'Accepted' } }), { status: 202 });
      gets++;
      if (gets <= pendingPolls) return new Response('', { status: 202 });
      return new Response(JSON.stringify({ properties: { provisioningState: 'Succeeded', exitCode: 0, logs: 'ok' } }), { status: 200 });
    }) as unknown as typeof fetch,
    sleep: async () => {},
    log: () => {},
  });
  return { rc, gets: () => gets };
}

describe('runCommand client poll budget', () => {
  it('a command that declares a 420 s wait is polled past the 300 s default (150 pending polls x 3 s = 450 s), the live failure shape', async () => {
    // Breaks if the budget ignores opts.timeoutSeconds: 100 polls < 150 pending, so it throws run_command_timeout.
    const { rc, gets } = restClient(150);
    expect(await rc.run(T, 'kubectl rollout status x --timeout=420s', { timeoutSeconds: 420 })).toEqual({ exitCode: 0, logs: 'ok' });
    expect(gets()).toBe(151);
  });

  it('a command with NO declared wait keeps the default 100-poll budget and fails closed with the TRUE message (control: same 150 pending polls)', async () => {
    // Pairs with the test above: the same 150 pending polls must still time out without a declared timeout, so the success above
    // is the derivation and not a budget that became unbounded.
    const { rc, gets } = restClient(150);
    const err = (await rc.run(T, 'kubectl get ns').catch((e: unknown) => e)) as Error & { code: string };
    expect(err.code).toBe('run_command_timeout');
    expect(err.message).toContain('after 100 poll(s)');
    expect(err.message).toContain('NOT established');
    expect(gets()).toBe(100); // exactly the default budget was spent, not one poll more
  });

  it('pollsFor: covers timeout + 120 s overhead, never less than the floor', () => {
    expect(RUN_COMMAND_OVERHEAD_SECONDS).toBe(120);
    expect(pollsFor(420, 3000, 100)).toBe(180); // (420+120)/3 = 180; breaks if the margin is dropped (140) or timeout ignored (100)
    expect(pollsFor(10, 3000, 100)).toBe(100); // floor wins for short waits
    expect(pollsFor(undefined, 3000, 100)).toBe(100);
  });

  it('the descriptor Job poll budget outlasts the Job\'s own activeDeadlineSeconds (was 60 x 6 s = 360 s against 600 s)', () => {
    // Breaks if the default goes back to a constant below the Job's deadline.
    expect(descriptorJobPolls(6000) * 6).toBeGreaterThanOrEqual(DESCRIPTOR_JOB_DEADLINE_SECONDS + 60);
    expect(descriptorJobPolls(6000)).toBe(110);
  });
});

// ── 2. the chunked wait is bounded and stops on an answer ───────────────────────────────────────

function scripted(script: (cmd: string, n: number) => RunCommandResult) {
  const sent: Array<{ cmd: string; opts: RunCommandOptions | undefined }> = [];
  const run: AksRunCommand = {
    run: async (_t, cmd, opts) => {
      sent.push({ cmd, opts });
      // A loop with no bound would spin here forever; throwing makes "never fails" a RED test rather than a hang.
      if (sent.length > 20) throw new Error('UNBOUNDED: more than 20 runCommands sent');
      return script(cmd, sent.length);
    },
  };
  return { run, sent };
}

describe('waitForRollout', () => {
  it('420 s in 120 s chunks: exactly 4 sends (120,120,120,60), each told its own timeout, then "incomplete" (not "failed")', async () => {
    const { run, sent } = scripted(() => ({ exitCode: 1, logs: TIMER }));
    const res = await waitForRollout(run, T, 'deployment/x', 'ns', 420);
    expect(sent.map((s) => s.cmd.match(/--timeout=(\d+)s/)?.[1])).toEqual(['120', '120', '120', '60']);
    expect(sent.map((s) => s.opts?.timeoutSeconds)).toEqual([120, 120, 120, 60]);
    expect(res).toMatchObject({ state: 'incomplete', chunks: 4, waitedSeconds: 420 });
  });

  it('ready on the 3rd chunk stops sending (3, not 4): a slow first boot succeeds instead of failing', async () => {
    const { run, sent } = scripted((_c, n) => (n < 3 ? { exitCode: 1, logs: TIMER } : { exitCode: 0, logs: 'deployment "x" successfully rolled out' }));
    expect(await waitForRollout(run, T, 'deployment/x', 'ns', 420)).toEqual({ state: 'ready', chunks: 3 });
    expect(sent).toHaveLength(3);
  });

  it('a reported failure (progress deadline) stops at the FIRST chunk with state failed; it is not retried until the budget is spent', async () => {
    const { run, sent } = scripted(() => ({ exitCode: 1, logs: DEADLINE }));
    const res = await waitForRollout(run, T, 'deployment/x', 'ns', 420);
    expect(res).toMatchObject({ state: 'failed', chunks: 1 });
    expect(sent).toHaveLength(1);
  });

  it('every chunk fits the client budget: polls(chunk) x pollMs covers the chunk plus overhead', async () => {
    const { run, sent } = scripted(() => ({ exitCode: 1, logs: TIMER }));
    await waitForRollout(run, T, 'deployment/x', 'ns', 420);
    for (const s of sent) expect(pollsFor(s.opts?.timeoutSeconds, 3000, 100) * 3).toBeGreaterThanOrEqual((s.opts?.timeoutSeconds ?? 0) + RUN_COMMAND_OVERHEAD_SECONDS);
    expect(ROLLOUT_CHUNK_SECONDS).toBeLessThanOrEqual(120);
  });
});

// ── 3. the hosts: every rollout command carries its own timeout to the client, and the message tells the truth ──

const spec = (): DicomEngineSpec => ({
  tenantId: 'acme-health',
  databaseName: tenantNames('dev01', 'acme-health').databaseName,
  identity: { name: tenantNames('dev01', 'acme-health').identityName, clientId: '11111111-2222-3333-4444-555555555555', principalId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' },
  blob: { account: 'sthpxacmehealth0a1b2c3d', endpoint: 'https://sthpxacmehealth0a1b2c3d.blob.core.windows.net', suffix: STORAGE_SUFFIX_BY_CLOUD.commercial, container: 'pixel' },
  stampBaseUrl: 'https://x.example',
});
const DIGEST = (c: string) => `acr.example/loom-health-dicom@sha256:${c.repeat(64)}`;
const ETARGET: EngineTarget = { resourceGroup: 'rg-x', cluster: 'aks-x', postgresFqdn: 'pg.example.postgres.database.azure.com', pgAdminName: 'lhds-pg-admin' };

function dicomHost(script: (cmd: string, n: number) => RunCommandResult) {
  const s = scripted(script);
  const host = new RunCommandDicomEngineHost({
    run: s.run,
    target: async () => ETARGET,
    pg: { runPgJob: async () => '' },
    images: { archive: DIGEST('a'), ldap: DIGEST('b'), pgClient: DIGEST('c'), gateway: DIGEST('d') },
    pdpUrl: 'http://pdp.example',
    sleep: async () => {},
  });
  return { host, sent: s.sent };
}

/** The invariant behind the incident: no command asks kubectl to wait longer than the client was told to allow for. */
function expectClientBudgetCoversEveryWait(sent: Array<{ cmd: string; opts: RunCommandOptions | undefined }>): void {
  const waits = sent.flatMap((s) => [...s.cmd.matchAll(/--timeout=(\d+)s/g)].map((m) => ({ cmd: s.cmd, wait: Number(m[1]), declared: s.opts?.timeoutSeconds })));
  expect(waits.length).toBeGreaterThan(0); // positive: the scan found the waits it is meant to check
  for (const w of waits) expect(w.declared, `a ${w.wait} s wait with no/short declared timeout: ${w.cmd.slice(0, 80)}`).toBeGreaterThanOrEqual(w.wait);
}

describe('hosts: rollout waits', () => {
  it('archive rollout: restart is its own command, then the derived budget in bounded chunks, each declaring its timeout to the client', async () => {
    const { host, sent } = dicomHost((cmd) => (cmd.includes('rollout status') ? { exitCode: 0, logs: 'ok' } : { exitCode: 0, logs: '' }));
    await host.rolloutArchive(spec(), true);
    expect(sent[0]?.cmd).toMatch(/^kubectl rollout restart deployment\//);
    expect(sent[0]?.cmd).not.toContain('rollout status'); // breaks if the restart is folded back into the wait command
    expectClientBudgetCoversEveryWait(sent);
  });

  it('archive rollout that stays incomplete for its derived 720 s sends exactly 6 waits and says INCOMPLETE, not failed', async () => {
    const { host, sent } = dicomHost((cmd) => (cmd.includes('rollout status') ? { exitCode: 1, logs: TIMER } : { exitCode: 0, logs: '' }));
    const err = (await host.rolloutArchive(spec(), false).catch((e: unknown) => e)) as Error & { code: string };
    expect(sent.filter((s) => s.cmd.includes('rollout status'))).toHaveLength(6);
    expect(err.code).toBe('dicom_archive_rollout_failed');
    // The message must claim only what was measured: kubectl's timer ran out, Kubernetes never reported a failure.
    expect(err.message).toContain('still not ready after 720 s');
    expect(err.message).toContain('did not report the rollout as failed');
    expect(err.message).not.toContain('reported a failed rollout');
  });

  it('archive rollout that Kubernetes reports as failed says FAILED, after one attempt, and does not claim it was merely slow', async () => {
    const { host, sent } = dicomHost((cmd) => (cmd.includes('rollout status') ? { exitCode: 1, logs: DEADLINE } : { exitCode: 0, logs: '' }));
    const err = (await host.rolloutArchive(spec(), false).catch((e: unknown) => e)) as Error & { code: string };
    expect(sent.filter((s) => s.cmd.includes('rollout status'))).toHaveLength(1);
    expect(err.message).toContain('reported a failed rollout');
    expect(err.message).not.toContain('still not ready');
    expect(err.message).toContain('exceeded its progress deadline'); // kubectl's own words survive in the excerpt
  });

  it('gateway rollout (180 s) is two bounded chunks and declares each timeout', async () => {
    const { host, sent } = dicomHost(() => ({ exitCode: 1, logs: TIMER }));
    await host.rolloutGateway(spec()).catch(() => {});
    expect(sent.filter((s) => s.cmd.includes("rollout status")).map((s) => s.opts?.timeoutSeconds)).toEqual([120, 60]);
    expectClientBudgetCoversEveryWait(sent);
  });

  it('applyEngine (LDAP rollout, 420 s): the apply command holds at most one chunk and declares it; the rest is bounded status commands', async () => {
    const { host, sent } = dicomHost((cmd) => (cmd.includes('kubectl apply') ? { exitCode: 1, logs: `LOOM_APPLIED=1\n${TIMER}` } : { exitCode: 1, logs: TIMER }));
    const err = (await host.applyEngine(spec()).catch((e: unknown) => e)) as Error & { code: string };
    expect(sent[0]?.opts?.timeoutSeconds).toBe(120);
    expect(sent[0]?.cmd).toContain('--timeout=120s'); // breaks if the apply command still carries the full 420 s
    expect(sent.slice(1).filter((s) => s.cmd.includes("rollout status")).map((s) => s.opts?.timeoutSeconds)).toEqual([120, 120, 60]); // 420 - 120 = 300 s remaining
    expect(err.code).toBe('dicom_ldap_rollout_failed');
    expectClientBudgetCoversEveryWait(sent);
  });

  it('FHIR engine apply (240 s) and ensurePartitions rollouts are chunked and declare their timeouts', async () => {
    const mk = (script: (cmd: string) => RunCommandResult) => {
      const s = scripted((cmd) => script(cmd));
      const host = new RunCommandFhirEngineHost({
        run: s.run, target: async () => ETARGET, fhirImage: 'acrx.azurecr.io/loom-health-fhir:v0.1', pgClientImage: `acrx.azurecr.io/postgres@sha256:${'a'.repeat(64)}`, pgScope: 's', scrubberImage: `acrx.azurecr.io/loom-health-scrubber@sha256:${'c'.repeat(64)}`, sleep: async () => {}, jobMaxPolls: 1, log: () => {},
      });
      return { host, sent: s.sent };
    };
    const a = mk((cmd) => (cmd.includes('kubectl apply') ? { exitCode: 1, logs: `LOOM_APPLIED=1\n${TIMER}` } : { exitCode: 1, logs: TIMER }));
    const cfg = renderEngineConfig({ tenantId: 'acme-health', stampId: 'dev01', stampBaseUrl: 'https://x.example', postgresFqdn: ETARGET.postgresFqdn as string, identity: { name: 'id-x', clientId: '11111111-2222-3333-4444-555555555555', principalId: 'aaaaaaaa-2222-3333-4444-555555555555' }, maxRequestsPerMinute: 600, pdpUrl: 'http://pdp.example', pgAdminName: ETARGET.pgAdminName });
    await a.host.applyEngineConfig(cfg).catch(() => {});
    expect(a.sent[0]?.opts?.timeoutSeconds).toBe(120);
    expect(a.sent.slice(1).filter((s) => s.cmd.includes("rollout status")).map((s) => s.opts?.timeoutSeconds)).toEqual([120]); // 240 - 120 remaining
    expectClientBudgetCoversEveryWait(a.sent);

    const p = mk((cmd) => (cmd.includes('rollout status') ? { exitCode: 1, logs: TIMER } : { exitCode: 1, logs: 'unreadable' }));
    await p.host.ensurePartitions('acme-health', [{ id: 7, name: 'site-a' }, { id: 8, name: 'site-b' }]).catch(() => {});
    expect(p.sent.filter((s) => s.cmd.includes('rollout status')).map((s) => s.opts?.timeoutSeconds)).toEqual([120, 120]);
  });
});
