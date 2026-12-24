/**
 * The shared per-workspace Event Hub names, re-derived from
 * apps/fiab-console/lib/azure/backing-name.ts for plain-node tooling.
 * No shebang and no imports: the console's vitest parity spec loads this file.
 */
export const HUB_PREFIX = 'loom-ws-';
const HUB_WS_SEGMENT_MAX = 64;

// ---- shared-hub naming (same derivation as lib/azure/backing-name.ts) ------

function fnv1a(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

const trimDashes = (s) => {
  let a = 0;
  let b = s.length;
  while (a < b && s[a] === '-') a++;
  while (b > a && s[b - 1] === '-') b--;
  return s.slice(a, b);
};

/** `loom-ws-<workspace>`, or null when the id yields no segment. Parity is pinned by a vitest spec. */
export function sharedHubBase(workspaceId) {
  const raw = typeof workspaceId === 'string' ? workspaceId.trim() : '';
  let seg = trimDashes(raw.toLowerCase().replace(/[^a-z0-9]+/g, '-'));
  if (!seg) return null;
  const changed = seg !== raw || seg.length > HUB_WS_SEGMENT_MAX;
  if (seg.length > HUB_WS_SEGMENT_MAX) seg = trimDashes(seg.slice(0, HUB_WS_SEGMENT_MAX));
  return `${HUB_PREFIX}${seg}${changed ? `-${fnv1a(raw)}` : ''}`;
}

/** The workspace's base hub, a `-N` spill hub (N >= 2), or the `-out` sink of either. */
export function isWorkspaceHub(name, workspaceId) {
  const base = sharedHubBase(workspaceId);
  if (!base) return false;
  let n = String(name || '').trim().toLowerCase();
  if (n.endsWith('-out')) n = n.slice(0, -'-out'.length);
  if (n === base.toLowerCase()) return true;
  return n.startsWith(`${base.toLowerCase()}-`) && /^([2-9]|[1-9][0-9]+)$/.test(n.slice(base.length + 1));
}
