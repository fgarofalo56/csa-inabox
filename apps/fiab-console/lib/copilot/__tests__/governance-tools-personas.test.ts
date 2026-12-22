/**
 * Every persona that advertises governance_inventory must also advertise the three
 * W7a read tools: a tool missing from a persona's toolCatalog is never offered to the model.
 */
import { describe, it, expect } from 'vitest';
import { PERSONA_REGISTRY } from '@/lib/azure/copilot-personas';
import { buildDefaultRegistry } from '@/lib/azure/copilot-orchestrator';

const NEW_TOOLS = ['governance_status', 'governance_coverage', 'governance_scan_results'];
const advertised = (catalog: string[]) =>
  (buildDefaultRegistry().toAoaiToolsByName(catalog) as Array<{ function: { name: string } }>).map((t) => t.function.name);

describe('governance read tools persona reachability', () => {
  const withInventory = Object.entries(PERSONA_REGISTRY).filter(([, p]) => p.toolCatalog.includes('governance_inventory'));

  it('the population is non-trivial (an empty filter would make the loop below vacuous)', () => {
    expect(withInventory.length).toBeGreaterThanOrEqual(7);
  });

  it.each(withInventory)('persona %s advertises all three new tools through the real registry', (_slug, p) => {
    // Break value: dropping one name from one persona's catalog fails that persona's row.
    for (const t of NEW_TOOLS) {
      expect(p.toolCatalog, t).toContain(t);
      expect(advertised(p.toolCatalog), t).toContain(t);
    }
  });

  it('is not added to personas that lack governance_inventory, and the default persona still has them', () => {
    for (const [slug, p] of Object.entries(PERSONA_REGISTRY)) {
      if (!p.toolCatalog.includes('governance_inventory') && p.toolCatalog.length > 0) {
        for (const t of NEW_TOOLS) expect(p.toolCatalog, `${slug} ${t}`).not.toContain(t);
      }
    }
    expect(advertised([])).toEqual(expect.arrayContaining(NEW_TOOLS));
  });
});
