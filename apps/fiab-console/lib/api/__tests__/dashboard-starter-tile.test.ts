/**
 * The dashboard that "Analyze in Power BI" builds has one tile, which shows the
 * first rows of the source table. Its creator needs no Scale role to run it.
 */
import { describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ saved: [] as any[] }));
vi.mock('@/lib/auth/session', async (orig) => ({ ...(await orig<object>()), getSession: () => ({ claims: { oid: 'ann', tid: 't', upn: 'ann@x' }, exp: 9e9 }) }));
vi.mock('@/app/api/items/_lib/item-crud', async (orig) => ({
  ...(await orig<object>()),
  loadOwnedItem: async () => ({ id: 'src', itemType: 'warehouse', workspaceId: 'w', displayName: 'Sales', state: {} }),
  createOwnedItem: async (_s: unknown, itemType: string) => ({ ok: true, item: { id: `new-${itemType}` } }),
}));
vi.mock('@/lib/azure/pbi-source-resolver', async (orig) => ({
  ...(await orig<object>()),
  resolvePbiSource: async () => ({
    connector: 'synapse-sql', server: 's', database: 'd', defaultTable: "dbo.Ann's sales", loomNativeDataSource: { kind: 'direct-query', target: 'warehouse' },
  }),
}));
vi.mock('@/lib/azure/synapse-sql-client', async (orig) => ({ ...(await orig<object>()), executeQuery: async () => ({ columns: ['a'], rows: [[1]] }) }));
vi.mock('@/lib/thread/thread-edges', () => ({ recordThreadEdge: async () => undefined }));
vi.mock('@/lib/azure/cosmos-client', async (orig) => ({
  ...(await orig<object>()),
  pbiDashboardOverlaysContainer: async () => ({ items: { upsert: async (d: unknown) => { h.saved.push(structuredClone(d)); return {}; } } }),
}));
vi.mock('@/lib/auth/load-domains', () => ({ loadTenantDomains: async () => [] }));
vi.mock('@/lib/auth/domain-role', async (orig) => ({ ...(await orig<object>()), canAccessDlzPanes: async () => false }));

describe('the starter tile of a new dashboard', () => {
  it('is saved with its author, and runs for a creator without the Scale role', async () => {
    const { POST } = await import('@/app/api/thread/analyze-in-powerbi/route');
    const res = await POST(new Request('http://localhost/x', {
      method: 'POST', body: JSON.stringify({ from: { id: 'src', type: 'warehouse', name: 'Sales' }, values: { targetType: 'dashboard' } }),
    }) as never);
    expect({ status: res.status, saved: h.saved.length }).toEqual({ status: 200, saved: 1 });
    const [tile] = h.saved[0].loomTiles;
    // Breaking inputs: a tile without its author, and a quote that ends the table name.
    expect(tile).toMatchObject({ query: "EVALUATE TOPN(100, 'Ann''s sales')", writtenBy: { oid: 'ann', tid: 't', upn: 'ann@x' } });

    const { denyTileDax } = await import('@/lib/api/own-dax');
    const ann = { claims: { oid: 'ann', tid: 't' }, exp: 9e9 } as never;
    expect(await denyTileDax(ann, tile.query, h.saved[0])).toBeNull();
    // Breaking inputs for a looser match: text around the table name.
    for (const query of [
      "EVALUATE TOPN(100, 'T') ORDER BY [a]", "EVALUATE TOPN(100, FILTER('T', TRUE()))", "EVALUATE TOPN(100, 'T', INFO.TABLES())",
      "EVALUATE TOPN(100, 'T')\nEVALUATE INFO.TABLES()", "EVALUATE TOPN(100, 'a'b')", 'EVALUATE INFO.TABLES()',
    ]) {
      expect({ query, status: (await denyTileDax(ann, query, h.saved[0]))?.status }).toEqual({ query, status: 403 });
    }
  });
});
