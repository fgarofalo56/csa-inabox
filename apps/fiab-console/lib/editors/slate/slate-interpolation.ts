/**
 * Pure `{{variable}}` helpers shared by the Slate builder and its widget
 * renderers. Kept free of React so widgets can import it without a cycle
 * back into `slate-app-builder.tsx` (type-only imports are erased).
 */
import type { SlateVariable, SlateRuntime } from './slate-app-builder';

/** Current value of a variable name (runtime override, else its default). */
export function resolveVarValue(name: string, variables: SlateVariable[], runtime: SlateRuntime): string {
  const v = variables.find((x) => x.name === name.trim());
  if (!v) return '';
  const rv = runtime[v.id];
  return rv !== undefined ? rv : (v.defaultValue ?? '');
}

/** Interpolate {{var}} tokens in a plain string (navigate URLs, literals, text widgets). */
export function interpolate(text: string, variables: SlateVariable[], runtime: SlateRuntime): string {
  return (text || '').replace(/\{\{(\w+)\}\}/g, (_, n) => resolveVarValue(String(n), variables, runtime));
}

/** Unique variable names referenced as {{name}} in a string, in first-seen order. */
export function varRefs(text: string | undefined): string[] {
  const out: string[] = [];
  for (const m of (text || '').matchAll(/\{\{(\w+)\}\}/g)) if (!out.includes(m[1])) out.push(m[1]);
  return out;
}
