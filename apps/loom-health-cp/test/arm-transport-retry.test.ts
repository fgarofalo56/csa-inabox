// #5555 (live 2026-12-07, run 47842541857): a fetch that REJECTS (no HTTP answer) used to fail the whole job as
// `internal`. These pin the bounded transport retry in RestAksRunCommand and RestTenantArm.
// Every assertion names the value that breaks it.

import { describe, expect, it } from 'vitest';
import { RestAksRunCommand } from '../src/jobs/aks-run-command.js';
import { RestTenantArm, TRANSPORT_ATTEMPTS } from '../src/jobs/tenant-arm.js';
import { JobFailure } from '../src/jobs/types.js';

const ARM = 'https://management.example.test';
const SUB = '00000000-0000-0000-0000-000000000000';
const T = { resourceGroup: 'rg-x', cluster: 'aks-x' };

/** undici shape: TypeError('fetch failed') whose .cause carries the errno code. */
function fetchFailed(code = 'ECONNRESET'): TypeError {
  return Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('read ECONNRESET'), { code }) });
}

type Step = Error | Response;
function rig(steps: Step[]) {
  const calls: string[] = [];
  const sleeps: number[] = [];
  const logs: Array<{ event: string; fields: Record<string, string | number> }> = [];
  let i = 0;
  const fetchFn = (async (url: string, init: RequestInit) => {
    calls.push(`${init.method} ${url}`);
    const s = steps[Math.min(i++, steps.length - 1)]; // repeats the last step forever, so an unbounded retry shows as a huge count
    if (calls.length > 50) throw new Error('runaway: more than 50 requests');
    if (s instanceof Error) throw s;
    return s!.clone();
  }) as unknown as typeof fetch;
  const common = {
    armEndpoint: ARM,
    subscriptionId: SUB,
    token: async (scope: string) => `tok:${scope}`,
    fetchFn,
    sleep: async (ms: number) => void sleeps.push(ms),
    log: (event: string, fields: Record<string, string | number>) => void logs.push({ event, fields }),
  };
  return { common, calls, sleeps, logs };
}
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const done = () => json(200, { properties: { provisioningState: 'Succeeded', exitCode: 0, logs: 'ok' } });

describe('RestAksRunCommand transport retry (#5555)', () => {
  it('one TypeError(fetch failed) then an answer: succeeds, exactly 2 requests, 2 s backoff, retry logged with the errno', async () => {
    const r = rig([fetchFailed('ECONNRESET'), done()]);
    const out = await new RestAksRunCommand(r.common).run(T, 'kubectl get ns');
    expect(out).toEqual({ exitCode: 0, logs: 'ok' });
    expect(r.calls).toHaveLength(2); // breaks if the retry is removed (the first rejection would escape) or a success is re-sent
    expect(r.sleeps).toEqual([2000]); // breaks if the first backoff is not 2 s
    expect(r.logs).toEqual([{ event: 'arm.transport_retry', fields: { op: 'start runCommand', method: 'POST', attempt: 1, of: 3, outcome: 'retrying', cause: 'ECONNRESET' } }]);
  });

  it('always rejecting: throws after EXACTLY 3 attempts with an honest message that claims neither run nor no-run', async () => {
    const r = rig([fetchFailed('ETIMEDOUT')]);
    const e = await new RestAksRunCommand(r.common).run(T, 'kubectl get ns').catch((x: unknown) => x);
    expect(e).toBeInstanceOf(JobFailure);
    expect((e as JobFailure).code).toBe('transient'); // breaks if exhaustion is labelled internal/permission (not retryable as a job)
    expect(r.calls).toHaveLength(TRANSPORT_ATTEMPTS); // breaks if unbounded (runaway guard trips at 50) or the bound is 2/4
    expect(TRANSPORT_ATTEMPTS).toBe(3); // pins the literal so the line above cannot drift with the constant
    expect(r.sleeps).toEqual([2000, 5000]); // breaks if backoff is absent or not 2 s / 5 s
    const m = (e as JobFailure).message;
    expect(m).toContain('start runCommand'); // names the op
    expect(m).toContain('did not get an HTTP answer');
    expect(m).toContain('after 3 attempt(s)');
    expect(m).toContain('ETIMEDOUT');
    expect(m).toContain('not established'); // R7: breaks if the message asserts the command did / did not run
    expect(m).not.toMatch(/did not run|was not sent|did run|was sent/);
  });

  it('an HTTP 400 is NOT retried by the transport path: 1 request, an arm_error JobFailure', async () => {
    const r = rig([json(400, { error: { code: 'MissingAADClusterToken', message: 'x' } })]);
    const e = await new RestAksRunCommand(r.common).run(T, 'kubectl get ns').catch((x: unknown) => x);
    expect(r.calls).toHaveLength(1); // breaks if the retry is applied to any thrown error rather than only rejections
    expect(r.sleeps).toEqual([]);
    expect((e as JobFailure).code).toBe('arm_error'); // positive: the 400 still surfaces as the ARM answer
    expect(r.logs.filter((l) => l.event === 'arm.transport_retry')).toEqual([]);
  });

  it('a rejection on a poll GET is retried too (GET is read-only), then the run completes', async () => {
    const r = rig([json(202, { id: 'cmd-0123456789abcdef', properties: { provisioningState: 'Accepted' } }), fetchFailed('EAI_AGAIN'), done()]);
    const out = await new RestAksRunCommand({ ...r.common, pollMs: 1 }).run(T, 'c');
    expect(out.exitCode).toBe(0);
    expect(r.calls.map((c) => c.split(' ')[0])).toEqual(['POST', 'GET', 'GET']); // breaks if the poll rejection fails the run or the POST is re-sent
  });
});

describe('RestTenantArm transport retry (#5555, same class)', () => {
  const mk = (steps: Step[]) => {
    const r = rig(steps);
    return { ...r, arm: new RestTenantArm({ ...r.common, vaultScope: 'https://vault.azure.net/.default', loadTemplate: async () => ({ $schema: 'x' }), maxPolls: 3 }) };
  };
  const found = () => json(200, { properties: { outputs: { stamp: { value: { stampName: 'dev01' } } } } });

  it('one rejection then an answer: success after 2 requests', async () => {
    const { arm, calls, sleeps } = mk([fetchFailed(), found()]);
    expect(await arm.getStampManifest('rg-x', 'dev01')).toEqual({ state: 'found', value: { stampName: 'dev01' } });
    expect(calls).toHaveLength(2); // breaks if the retry is removed
    expect(sleeps).toEqual([2000]);
  });

  it('always rejecting: 3 requests then a transient JobFailure naming the op', async () => {
    const { arm, calls } = mk([fetchFailed()]);
    const e = await arm.getStampManifest('rg-x', 'dev01').catch((x: unknown) => x);
    expect(calls).toHaveLength(3); // breaks if unbounded or removed
    expect(e).toBeInstanceOf(JobFailure);
    expect((e as JobFailure).message).toContain('read stamp deployment');
    expect((e as JobFailure).message).toContain('after 3 attempt(s)');
  });

  it('an HTTP 400 is not retried: 1 request', async () => {
    const { arm, calls } = mk([json(400, { error: { code: 'BadRequest', message: 'x' } })]);
    await arm.getStampManifest('rg-x', 'dev01').catch(() => undefined);
    expect(calls).toHaveLength(1); // breaks if the transport retry swallows HTTP errors
  });
});
