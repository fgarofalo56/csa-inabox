/**
 * #5614 AC10 - classifyBacking: shared | dedicated | dedicated-legacy | unbound,
 * read from the SERVER-OWNED receipt only.
 *
 * Imports the classifier through the `@/lib/azure/backing-classification` alias
 * so a sandbox vitest config can swap in a mutated copy (assertion-design.md:
 * mutations run in a sandbox, never on the tracked tree).
 *
 * What breaks each assertion is named at its site.
 */
import { describe, it, expect } from 'vitest';
import { classifyBacking, classifyEventstreamBacking, classifyKqlBacking } from '@/lib/azure/backing-classification';
import { eventstreamAutoBind, adxDatabaseAutoBind } from '../auto-bind-providers';
import { resolveEventstreamHubPlacement, sharedWorkspaceEventHubName } from '../backing-name';
import { resolveKqlPlacement, workspaceDatabaseName } from '../kql-workspace-db';
import type { AutoBindContext } from '../auto-bind';

const WS = '11111111-2222-3333-4444-555555555555';
const SHARED_HUB = sharedWorkspaceEventHubName(WS);
const SHARED_DB = workspaceDatabaseName(WS);

const receipt = (sids: Record<string, string>, extra: Record<string, unknown> = {}) => ({
  provisioning: { status: 'created', secondaryIds: sids, ...extra },
});
const ctx = (itemType: string, state: Record<string, unknown>): AutoBindContext => ({
  itemId: 'item-1', itemType, displayName: 'Foo', workspaceId: WS, state,
});

describe('eventstream classification', () => {
  it('flat pre-#5614 receipt {eventHub:"es-foo"} is dedicated-legacy AND the item still resolves its OWN hub', () => {
    const state = { ...receipt({ eventHub: 'es-foo' }), transportHub: 'es-foo' };
    // Breaks if a flat receipt were treated as shared (-> 'shared') or unbound.
    expect(classifyEventstreamBacking(state)).toBe('dedicated-legacy');
    expect(classifyBacking({ type: 'eventstream', workspaceId: WS, state })).toBe('dedicated-legacy');
    // The real binding path: breaks if legacy is forced onto the shared hub (hub would be SHARED_HUB).
    expect(eventstreamAutoBind.existingBinding!(ctx('eventstream', state))).toBe('es-foo');
    const place = resolveEventstreamHubPlacement({ itemId: 'item-1', displayName: 'Foo', workspaceId: WS, state });
    expect(place.mode).toBe('legacy');
    expect(place.hub).toBe('es-foo');
    expect(place.hub).not.toBe(SHARED_HUB);
  });

  it('{shared:"false", eventHub} is dedicated (an explicit opt-in), not legacy', () => {
    // Breaks if the shared:'false' marker is ignored (-> 'dedicated-legacy').
    expect(classifyEventstreamBacking(receipt({ eventHub: 'es-foo', shared: 'false' }))).toBe('dedicated');
  });

  it('the dedicated opt-in flag on the receipt also classifies as dedicated', () => {
    expect(classifyEventstreamBacking(receipt({ eventHub: 'es-foo' }, { dedicatedEventHub: true }))).toBe('dedicated');
  });

  it('a shared receipt is shared', () => {
    // Breaks if shared:'true' were classified by hub shape alone but the marker dropped for a spill hub name.
    expect(classifyEventstreamBacking(receipt({ shared: 'true', eventHub: SHARED_HUB, consumerGroups: 'a' }))).toBe('shared');
    expect(classifyEventstreamBacking(receipt({ shared: 'true', eventHub: `${SHARED_HUB}-2` }))).toBe('shared');
  });

  it('PATCHable state alone (transportHub / ehId) with no receipt is unbound, never legacy', () => {
    // Breaks if the classifier reads user-writable state: it would answer dedicated-legacy.
    expect(classifyEventstreamBacking({ transportHub: 'es-forged' })).toBe('unbound');
    expect(classifyEventstreamBacking({ ehId: '/subscriptions/s/resourceGroups/r/providers/Microsoft.EventHub/namespaces/n/eventhubs/es-forged' })).toBe('unbound');
    expect(classifyEventstreamBacking({})).toBe('unbound');
    expect(classifyEventstreamBacking(null)).toBe('unbound');
  });

  it('a forged state.transportHub does not override what the receipt says', () => {
    // Receipt says shared; a user PATCHes transportHub to an own-hub name. Breaks if state wins -> 'dedicated-legacy'.
    const state = { ...receipt({ shared: 'true', eventHub: SHARED_HUB }), transportHub: 'es-forged' };
    expect(classifyEventstreamBacking(state)).toBe('shared');
  });
});

describe('KQL classification', () => {
  it('flat pre-#5614 receipt {database:"kql_foo"} is dedicated-legacy AND the item still resolves kql_foo', () => {
    const state = { ...receipt({ database: 'kql_foo' }), kqlDatabase: 'kql_foo' };
    expect(classifyKqlBacking(state, WS)).toBe('dedicated-legacy');
    expect(classifyBacking({ type: 'kql-database', workspaceId: WS, state })).toBe('dedicated-legacy');
    expect(classifyBacking({ type: 'eventhouse', workspaceId: WS, state })).toBe('dedicated-legacy');
    // Breaks if legacy is forced onto the shared database (database would be SHARED_DB).
    expect(adxDatabaseAutoBind.existingBinding!(ctx('kql-database', state))).toBe('kql_foo');
    const place = resolveKqlPlacement({ itemId: 'item-1', displayName: 'Foo', workspaceId: WS, state });
    expect(place.mode).toBe('legacy');
    expect(place.database).toBe('kql_foo');
    expect(place.database).not.toBe(SHARED_DB);
  });

  it('{shared:"false", database} is dedicated', () => {
    expect(classifyKqlBacking(receipt({ database: 'kql_foo', shared: 'false' }), WS)).toBe('dedicated');
    expect(classifyKqlBacking(receipt({ database: 'kql_foo' }, { dedicatedKqlDatabase: true }), WS)).toBe('dedicated');
  });

  it('a shared receipt is shared', () => {
    expect(classifyKqlBacking(receipt({ shared: 'true', database: SHARED_DB, tablePrefix: 't_', folder: 'F' }), WS)).toBe('shared');
  });

  it('PATCHable state alone (kqlDatabase / database / databaseName) is unbound, never legacy', () => {
    // Breaks if the classifier reads user-writable state: it would answer dedicated-legacy.
    expect(classifyKqlBacking({ kqlDatabase: 'kql_forged' }, WS)).toBe('unbound');
    expect(classifyKqlBacking({ database: 'kql_forged', databaseName: 'x' }, WS)).toBe('unbound');
    expect(classifyKqlBacking({}, WS)).toBe('unbound');
  });

  it('a receipt naming a platform database is unbound (never labelled legacy)', () => {
    expect(classifyKqlBacking(receipt({ database: 'loomdb_default' }), WS)).toBe('unbound');
  });

  it('a failed receipt is no receipt', () => {
    expect(classifyKqlBacking({ provisioning: { status: 'failed', secondaryIds: { database: 'kql_foo' } } }, WS)).toBe('unbound');
  });
});

describe('classifyBacking by type', () => {
  it('types without a shared/dedicated split are unbound even with a receipt-shaped record', () => {
    expect(classifyBacking({ type: 'lakehouse', workspaceId: WS, state: receipt({ eventHub: 'es-foo' }) })).toBe('unbound');
    expect(classifyBacking({})).toBe('unbound');
  });
});
