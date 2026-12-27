/**
 * Why a caller without the Scale role may not save or run an object of the
 * shared Synapse workspace or Data Factory: the first part of its definition, or
 * of what it uses, that is refused. The same walk serves both services; what
 * differs between them is a `DefinitionSource`.
 */
import type { SessionPayload } from '@/lib/auth/session';
import { read, text, UnclearDefinition, type Obj } from '@/lib/api/definition-values';
import { checkParts, PART_KINDS, type PartKind } from '@/lib/api/pipeline-parts';
import {
  admitDatasetFolder, admitEventFolder, admitWorkFolder, foldersIn, namesIn, referencesIn, type ReferenceKind,
} from '@/lib/api/synapse-references';
import { objectRef } from '@/lib/azure/created-objects';
import { EndpointRefusedError } from '@/lib/azure/endpoint-host-policy';
import { withObjectClaim, type StillHeld } from '@/lib/azure/object-claims';
import { logSafeError } from '@/lib/util/log-safe';

/** What only one of the two installers may set. It says that Loom made the object, so it is taken off what a request sends. */
const INSTALLER_MARK = 'loom-autoprovisioned';

/** Take the mark of the installer off the definition in a request, in place. */
export function dropInstallerMark(properties: unknown): void {
  if (!properties || typeof properties !== 'object') return;
  const o = properties as Obj;
  for (const key of Object.keys(o)) {
    if (key.toLowerCase() === 'annotations' && Array.isArray(o[key])) o[key] = (o[key] as unknown[]).filter((a) => a !== INSTALLER_MARK);
  }
}

export interface DefinitionSource {
  /** What a message calls an object of this kind. */
  label(kind: ReferenceKind): string;
  /** The stored definition, or null when there is no such object. */
  get(kind: ReferenceKind, name: string): Promise<{ properties?: unknown } | null>;
  /** True for an object that Loom made, or the deployment names, for everyone. */
  shared(kind: ReferenceKind, name: string): Promise<boolean>;
  /** Why the caller may not use this object at all, or null. */
  refuses(kind: ReferenceKind, name: string): Promise<string | null>;
  /** Every stored object of a kind. Throws when it cannot read all of them. */
  all(kind: PartKind): Promise<{ name: string; properties?: unknown }[]>;
}

export interface DefinitionCheck {
  session: SessionPayload | null;
  source: DefinitionSource;
  /** A run needs every object to be there. A save does not: what does not exist gives access to nothing. */
  run: boolean;
  seen: Set<string>;
}

const hasParts = (kind: string): kind is PartKind => (PART_KINDS as readonly string[]).includes(kind);

/** `stored`: the service returned this definition, rather than a request. */
export async function refusedDefinition(check: DefinitionCheck, kind: string, spec: unknown, stored: boolean): Promise<string | null> {
  const { session, source, run, seen } = check;
  const serviceOf = async (name: unknown) => (typeof name === 'string' && name ? (await source.get('linkedservice', name))?.properties as Obj | undefined : undefined);
  try {
    if (hasParts(kind)) checkParts(kind, spec, stored);
    if (kind === 'trigger' && text(read(spec, 'type')).toLowerCase() === 'blobeventstrigger') {
      const at = read(spec, 'typeproperties');
      await admitEventFolder(session, read(at, 'scope'), read(at, 'blobpathbeginswith'));
    }
    for (const ref of referencesIn(spec)) {
      const key = objectRef(`synapse-${ref.kind}`, ref.name);
      const again = seen.has(key);
      if (again && ref.kind !== 'dataset') continue;
      seen.add(key);
      const found = ref.name ? await source.get(ref.kind, ref.name) : null;
      if (!found) {
        if (run) return `This uses the ${source.label(ref.kind)} "${ref.name}", which does not exist.`;
        continue;
      }
      const shared = await source.shared(ref.kind, ref.name);
      if (!shared && !again) {
        const refused = await source.refuses(ref.kind, ref.name);
        if (refused) return refused;
      }
      if (ref.kind === 'dataset') {
        const [service] = referencesIn(found.properties).filter((r) => r.kind === 'linkedservice');
        await admitDatasetFolder(session, ref, found.properties as Obj, await serviceOf(service?.name));
      }
      // Loom or the deployment wrote a shared linked service, also one that signs in with an identity.
      const nested = again || (shared && ref.kind === 'linkedservice') ? null : await refusedDefinition(check, ref.kind, found.properties, true);
      if (nested) return nested;
    }
    for (const folder of foldersIn(spec)) await admitWorkFolder(session, folder.path, await serviceOf(folder.linkedService));
  } catch (e) {
    if (e instanceof UnclearDefinition || e instanceof EndpointRefusedError) return e.message;
    throw e;
  }
  return null;
}

/** A pipeline can use all of these, a data flow what comes after it, and so on. */
const CHAIN = ['pipeline', 'dataflow', 'dataset', 'linkedservice'] as const;
const rankOf = (kind: string) => (CHAIN as readonly string[]).indexOf(kind);
/** More lookups than this for one save are refused. */
const MAX_LOOKUPS = 400;
const nodeOf = (kind: string, name: string) => `${kind}/${name.trim().toLowerCase()}`;
const STOP_FIRST = 'Stop the schedule first.';

/**
 * Why `changed` may not take its new definition while schedules run, or null. A
 * started trigger runs what is stored, without a person who asks. So each one
 * that reaches `changed`, also through other pipelines, is checked like a start
 * by this caller, with the new definition in place.
 */
export async function refusedBySchedules(
  session: SessionPayload | null, source: DefinitionSource, changed: { kind: PartKind; name: string; properties: unknown },
): Promise<string | null> {
  const target = nodeOf(changed.kind, changed.name);
  const isChanged = (kind: string, name: string) => nodeOf(kind, name) === target;
  const unknown = (why: string) => `Loom cannot tell which running schedules use this ${source.label(changed.kind)}: ${why}. ${STOP_FIRST}`;
  let started: { name: string; properties?: unknown }[];
  const stored = new Map<string, unknown>();
  try {
    started = (await source.all('trigger')).filter((t) => !['stopped', 'disabled'].includes(text(read(t.properties, 'runtimestate')).toLowerCase()));
    if (!started.length) return null;
    if (changed.kind !== 'trigger') {
      // What can use an object of this kind. Pipelines and data flows also use their own kind.
      const users = CHAIN.filter((k, i) => i < rankOf(changed.kind) || (k === changed.kind && i < 2));
      for (const kind of users) for (const o of await source.all(kind)) stored.set(nodeOf(kind, o.name), o.properties);
    }
  } catch (e) {
    if (e instanceof UnclearDefinition) return unknown(e.message.replace(/\.$/, ''));
    console.warn('[pipeline-definitions] the running schedules were not read:', logSafeError(e));
    return unknown('it could not read them all');
  }
  /** The objects that a definition names and that can lead to `changed`. */
  const uses = (spec: unknown): string[] => namesIn(spec).flatMap(({ kind, name }) => {
    if (rankOf(kind) < 0 || rankOf(kind) > rankOf(changed.kind)) return [];
    if (name === null) throw new UnclearDefinition(`a definition names a ${kind} with an expression`);
    return [nodeOf(kind, name)];
  });
  const reaches = (spec: unknown): boolean => {
    const seen = new Set<string>();
    const open = uses(spec);
    while (open.length) {
      const node = open.pop()!;
      if (node === target) return true;
      if (seen.has(node)) continue;
      seen.add(node);
      open.push(...uses(stored.get(node)));
    }
    return false;
  };
  const found = new Map<string, Awaited<ReturnType<DefinitionSource['get']>>>();
  const withChange: DefinitionSource = {
    ...source,
    get: async (kind, name) => {
      if (isChanged(kind, name)) return { properties: changed.properties };
      const node = nodeOf(kind, name);
      if (!found.has(node)) {
        if (found.size >= MAX_LOOKUPS) throw new UnclearDefinition('The running schedules use too many objects, so Loom cannot check them all.');
        found.set(node, stored.has(node) ? { properties: stored.get(node) } : await source.get(kind, name));
      }
      return found.get(node)!;
    },
    shared: async (kind, name) => !isChanged(kind, name) && source.shared(kind, name),
    refuses: async (kind, name) => (isChanged(kind, name) ? null : source.refuses(kind, name)),
  };
  for (const t of started) {
    let spec = t.properties;
    try {
      if (changed.kind === 'trigger') {
        if (!isChanged('trigger', t.name)) continue;
        spec = changed.properties;
      } else if (!reaches(spec)) continue;
    } catch (e) {
      if (e instanceof UnclearDefinition) return unknown(e.message.replace(/\.$/, ''));
      throw e;
    }
    const refused = await refusedDefinition({ session, source: withChange, run: true, seen: new Set([objectRef('synapse-trigger', t.name)]) }, 'trigger', spec, true);
    if (refused) return `The schedule "${t.name}" is running and uses this ${source.label(changed.kind)}. ${refused} ${STOP_FIRST}`;
  }
  return null;
}

/** Another request was changing the same service the whole time. */
export const SERVICE_BUSY = 'Loom is still finishing another change in this service. Try again in a moment.';

/**
 * One save, run or start of a trigger at a time in a service (`key`), so that a check
 * holds until the change is written. `work` calls `held` right before it writes;
 * when its turn is over by then, it starts again. Null when it stays busy.
 */
export async function inTurn<T>(key: string, work: (held: StillHeld) => Promise<T>): Promise<{ value: T } | null> {
  for (let i = 0; i < 20; i += 1) {
    if (i) await new Promise((r) => { setTimeout(r, 500); });
    const turn = await withObjectClaim(`definitions:${key}`, work);
    if (!turn.busy) return { value: turn.value };
  }
  return null;
}

export const SCALE_OR_OWN = {
  who: 'Only a tenant admin or someone with the Scale role can save or run it.',
  remediation: 'Use objects that your item created and folders of a lakehouse you can open, or ask a tenant admin or someone with the Scale role.',
};
