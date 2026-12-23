/**
 * The rule for a Fabric REST path before a token is attached to it.
 *
 * A path is built from ids a request can supply. `encodeURIComponent` keeps `.`
 * and `..`, and a URL resolves those, so each segment is judged here in its
 * decoded form. Workspace, item, pipeline and stage ids are GUIDs in Fabric.
 */
const GUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const DOT = /^(?:\.|%2e){1,2}$/i;
/** Collections with an id in the segment after them, at the start of a path. */
const ROOTS = new Set(['workspaces', 'deploymentPipelines']);

export function isFabricId(value: unknown): value is string {
  return typeof value === 'string' && GUID.test(value);
}

/** What is wrong with a path below the Fabric API root; `null` when nothing is. */
export function fabricPathProblem(path: string): string | null {
  const segments: string[] = [];
  for (const raw of path.split('?')[0].split('/').slice(1)) {
    let segment: string;
    try { segment = decodeURIComponent(raw); } catch { return 'The Fabric request path is not valid.'; }
    // Only the folder of a OneLake shortcut has levels of its own (Files/raw).
    const parts = segments[segments.length - 1] === 'shortcuts' ? segment.split('/') : [segment];
    if (parts.some((p) => !p || DOT.test(p) || p.includes('/') || p.includes('\\'))) {
      return 'A Fabric id or name cannot be empty, "." or "..", or contain a path separator.';
    }
    segments.push(segment);
  }
  if (!ROOTS.has(segments[0])) return null;
  const ids = [segments[1], segments[3]].filter((s) => s !== undefined);
  // `git/<action>` is the one workspace child that is not a collection.
  const checked = segments[2] === 'git' ? ids.slice(0, 1) : ids;
  return checked.every(isFabricId) ? null : 'A Fabric workspace, item, pipeline or stage id must be a GUID.';
}
