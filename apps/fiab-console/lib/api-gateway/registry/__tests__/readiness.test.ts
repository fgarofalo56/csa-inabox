/**
 * W2-3 readiness verdicts. Each case names the value that would break it:
 *  - project-scoped assignment -> narrowerScope / canInvoke false; a `ready` verdict breaks it.
 *  - conditional assignment -> notConfirmed / canInvoke null; `confirmed`/true breaks it.
 *  - public access disabled, no private endpoint -> networkUnreachable even with a perfect role; `ready` breaks it.
 *  - role whose dataActions lack chat completions -> noRole; a role NAME match (OpenAI User guid) with the
 *    wrong data actions must not pass, which is what separates data-action evaluation from name matching.
 */
import { describe, expect, it } from 'vitest';
import { assessEndpointReadiness, INVOKE_DATA_ACTION } from '../readiness';
import { ACCOUNT, GW_PRINCIPAL, OPENAI_USER_ACTIONS, PROJECT, RG_SCOPE, assignment, readinessRoutes, routedArm, type Reply, type Routes } from './endpoint-fixtures';

const ep = (over: Record<string, unknown> = {}) => ({ accountScope: ACCOUNT, publicNetworkAccess: 'Enabled', approvedPrivateEndpoints: 0, ...over });
const run = (routes: ReturnType<typeof readinessRoutes>, e = ep()) => assessEndpointReadiness(routedArm(routes), e, GW_PRINCIPAL, () => new Date('2026-12-19T00:00:00Z'));

describe('assessEndpointReadiness', () => {
  it('direct assignment at the account: ready, canInvoke true', async () => {
    const v = await run(readinessRoutes({ assignments: [assignment(ACCOUNT)] }));
    expect(v.state).toBe('ready');
    expect(v.canInvoke).toBe(true);
    expect(v.evidence[0]).toMatchObject({ relation: 'direct', grantsAction: true, conditional: false });
    expect(v.denyChecked).toBe(true);
  });

  it('inherited assignment from the resource group: ready', async () => {
    const v = await run(readinessRoutes({ assignments: [assignment(RG_SCOPE)] }));
    expect(v.state).toBe('ready');
    expect(v.evidence[0].relation).toBe('inherited');
  });

  it('project-scoped assignment only: narrowerScope, cannot invoke, recommends the role at the ACCOUNT', async () => {
    const v = await run(readinessRoutes({ assignments: [assignment(PROJECT)] }));
    expect(v.state).toBe('narrowerScope');
    expect(v.canInvoke).toBe(false);
    expect(v.recommendedRole?.scope).toBe(ACCOUNT);
    expect(v.recommendedRole?.roleName).toBe('Cognitive Services OpenAI User');
    expect(v.recommendedRole?.azCommand).toContain(`--scope ${ACCOUNT}`);
  });

  it('conditional assignment only: notConfirmed, canInvoke null (never ready)', async () => {
    const v = await run(readinessRoutes({ assignments: [assignment(ACCOUNT, undefined, "@Resource[Microsoft.CognitiveServices/accounts/deployments:name] StringEquals 'gpt-4o'")] }));
    expect(v.state).toBe('notConfirmed');
    expect(v.canInvoke).toBeNull();
    expect(v.evidence[0].conditional).toBe(true);
  });

  it('an unconditional assignment beats a conditional one', async () => {
    const v = await run(readinessRoutes({ assignments: [assignment(ACCOUNT, undefined, 'cond'), assignment(RG_SCOPE)] }));
    expect(v.state).toBe('ready');
  });

  it('public access disabled and no private endpoint: networkUnreachable even with a perfect role', async () => {
    const arm = routedArm(readinessRoutes({ assignments: [assignment(ACCOUNT)] }));
    const v = await assessEndpointReadiness(arm, ep({ publicNetworkAccess: 'Disabled' }), GW_PRINCIPAL);
    expect(v.state).toBe('networkUnreachable');
    expect(v.canInvoke).toBe(false);
    expect(arm.calls).toHaveLength(0); // decided from the account read alone
  });

  it('public access disabled WITH an approved private endpoint is not refused on network grounds', async () => {
    const v = await run(readinessRoutes({ assignments: [assignment(ACCOUNT)] }), ep({ publicNetworkAccess: 'Disabled', approvedPrivateEndpoints: 1 }));
    expect(v.state).toBe('ready');
  });

  it('a role with the right NAME but without the chat-completions data action is noRole', async () => {
    const v = await run(readinessRoutes({ assignments: [assignment(ACCOUNT)], roleDataActions: ['Microsoft.CognitiveServices/accounts/OpenAI/models/read'] }));
    expect(v.state).toBe('noRole');
    expect(v.evidence[0].grantsAction).toBe(false);
    expect(OPENAI_USER_ACTIONS).toEqual([INVOKE_DATA_ACTION]);
  });

  it('no assignments: noRole and says group grants are not evaluated', async () => {
    const v = await run(readinessRoutes({ assignments: [] }));
    expect(v.state).toBe('noRole');
    expect(v.reason).toContain('group membership');
  });

  it('a deny assignment covering the principal wins over a grant; an excluded principal does not', async () => {
    const deny = (exclude: string[]) => ({ properties: { permissions: [{ dataActions: ['Microsoft.CognitiveServices/*'] }], principals: [{ id: '00000000-0000-0000-0000-000000000000' }], excludePrincipals: exclude.map((id) => ({ id })) } });
    const denied = await run(readinessRoutes({ assignments: [assignment(ACCOUNT)], denies: [deny([])] }));
    expect(denied.state).toBe('denied');
    const excluded = await run(readinessRoutes({ assignments: [assignment(ACCOUNT)], denies: [deny([GW_PRINCIPAL])] }));
    expect(excluded.state).toBe('ready');
  });

  it('deny assignments unreadable: a grant is notConfirmed, not ready', async () => {
    const v = await run(readinessRoutes({ assignments: [assignment(ACCOUNT)], denies: 'fail' }));
    expect(v.state).toBe('notConfirmed');
    expect(v.denyChecked).toBe(false);
  });

  it('a failed assignments read is unknown, never noRole', async () => {
    const v = await run([['/roleAssignments?', { status: 403, body: { error: { code: 'AuthorizationFailed' } } }]]);
    expect(v.state).toBe('unknown');
    expect(v.canInvoke).toBeNull();
  });

  it('URL-registered endpoint or missing principal: unknown with a reason', async () => {
    const arm = routedArm([]);
    expect((await assessEndpointReadiness(arm, { accountScope: undefined }, GW_PRINCIPAL)).state).toBe('unknown');
    expect((await assessEndpointReadiness(arm, ep(), undefined)).state).toBe('unknown');
  });
});

describe('paging and hardening (review round)', () => {
  const denyAll = { properties: { permissions: [{ dataActions: ['Microsoft.CognitiveServices/*'] }], principals: [{ id: GW_PRINCIPAL }] } };
  const base = readinessRoutes({ assignments: [assignment(ACCOUNT)] });
  const withDenyPages = (page2: Reply): Routes => [
    ['denyPage2', page2],
    ['/denyAssignments?', { status: 200, body: { value: [], nextLink: 'https://management.azure.com/denyPage2' } }],
    ...base,
  ];

  it('a matching deny on PAGE 2 gives denied (page-1-only reads would say ready)', async () => {
    const v = await run(withDenyPages({ status: 200, body: { value: [denyAll] } }));
    expect(v.state).toBe('denied');
  });

  it('page 2 failing makes the deny read incomplete: notConfirmed, never ready', async () => {
    const v = await run(withDenyPages({ status: 500, body: {} }));
    expect(v.state).toBe('notConfirmed');
    expect(v.denyChecked).toBe(false);
  });

  it('role assignments paged: a grant only on page 2 is found', async () => {
    const v = await run([
      ['asgPage2', { status: 200, body: { value: [assignment(ACCOUNT)] } }],
      ['/roleAssignments?', { status: 200, body: { value: [], nextLink: 'https://management.azure.com/asgPage2' } }],
      ...base.slice(1),
    ]);
    expect(v.state).toBe('ready');
  });

  it('role assignments page failure is unknown, not noRole', async () => {
    const v = await run([
      ['asgPage2', { status: 500, body: {} }],
      ['/roleAssignments?', { status: 200, body: { value: [], nextLink: 'https://management.azure.com/asgPage2' } }],
      ...base.slice(1),
    ]);
    expect(v.state).toBe('unknown');
  });

  it('the ready reason states what was actually evaluated', async () => {
    const v = await run(base);
    expect(v.reason).toContain('names this identity or Everyone');
    expect(v.reason).toContain('not evaluated');
  });

  it('a roleDefinitionId that is not an ARM path is refused, not fetched', async () => {
    const arm = routedArm(readinessRoutes({ assignments: [{ properties: { roleDefinitionId: 'https://evil.example/x', scope: ACCOUNT } }] }));
    const v = await assessEndpointReadiness(arm, ep(), GW_PRINCIPAL);
    expect(v.state).toBe('unknown');
    expect(arm.calls.some((u) => u.includes('evil.example'))).toBe(false);
  });
});
