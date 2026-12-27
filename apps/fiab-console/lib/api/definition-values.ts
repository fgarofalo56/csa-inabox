/**
 * Reading the values of a Synapse or Data Factory definition. The service does
 * not tell the case of a key or a type apart, so neither does this.
 */

/** The reason why Loom cannot tell what a definition uses. */
export class UnclearDefinition extends Error {}

export type Obj = Record<string, unknown>;
export const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
export const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/** The value of a key in any case. */
export function read(o: unknown, key: string): unknown {
  if (!isObj(o)) return undefined;
  const keys = Object.keys(o).filter((k) => k.toLowerCase() === key);
  if (keys.length > 1) throw new UnclearDefinition(`This names "${key}" more than once, so Loom cannot check which one it uses.`);
  return keys.length ? o[keys[0]] : undefined;
}

/** Names of the filled in settings, in lower case. */
export const settingsOf = (o: unknown): string[] =>
  (isObj(o) ? Object.keys(o).filter((k) => o[k] !== undefined && o[k] !== null && o[k] !== '').map((k) => k.toLowerCase()) : []);
