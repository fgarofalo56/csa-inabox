/**
 * BACKING-OBJECT NAMING — the single deterministic law that maps a Loom item's
 * `displayName` onto the NAME of its Azure backing object.
 *
 * Why this module exists (and why it has ZERO imports).
 * -----------------------------------------------------
 * `.claude/rules/auto-bind-by-default.md` §2: *"The backing Azure object carries
 * the SAME display name as the Loom item (sanitized only where the service's
 * naming rules force it — and then deterministically, and recorded in the item's
 * state so the mapping is inspectable, never guessed)."*
 *
 * Before this module, FIVE independent copies of the mappings auto-bind depends
 * on existed — each provisioner rolled its own inline `.replace(...)`:
 *
 *   lib/install/provisioners/adf-pipeline.ts      safePipelineName()
 *   lib/install/provisioners/synapse-pipeline.ts  safePipelineName()   (a copy)
 *   lib/install/provisioners/kql-db.ts            inline in the handler
 *   lib/azure/eventstream-standup.ts              safeHubName()
 *   lib/install/provisioners/lakehouse.ts         safeRelPath()
 *
 * (Other provisioners — notebook, ml-model, ai-search, databricks-job — carry
 * their own inline sanitizers too. Those are NOT moved here: auto-bind does not
 * back those item types, so there is no second computer of the same name to keep
 * in step, and moving them would be churn without a correctness payoff. This
 * module holds exactly the mappings that TWO code paths must agree on.)
 *
 * That duplication is not cosmetic — it is a CORRECTNESS hazard for auto-bind.
 * The install-time provisioner and the open-time auto-bind engine must compute
 * the SAME name for the same item, or auto-bind will "attach-if-exists" against
 * a name the provisioner never created and CREATE A DUPLICATE backing object
 * beside the real one. Sharing one function makes that impossible BY
 * CONSTRUCTION rather than by a test that re-implements its own subject.
 *
 * Zero imports is deliberate: every provisioner and `auto-bind.ts` import this,
 * and `auto-bind.ts` is itself imported by routes that provisioners can reach.
 * A dependency-free leaf cannot participate in an import cycle.
 *
 * DETERMINISM CONTRACT. `sanitizeBackingName` is a pure function of
 * (displayName, rules). Same input → same output, in every process, forever.
 * It never consults the clock, a random source, the item id, or the estate. A
 * name is therefore reproducible from the Loom displayName alone, which is what
 * makes the mapping inspectable rather than guessed.
 *
 * COLLISION SEMANTICS (deliberate, per the rule). Two Loom items with the same
 * displayName sanitize to the same backing name and therefore BIND TO THE SAME
 * Azure object. That is the operator's stated intent — "mapped and named exactly
 * the same as it is in Loom" plus attach-if-exists. We do NOT append an item-id
 * suffix to disambiguate, because that would break the "named exactly the same"
 * half of the rule and make the name unguessable from the Loom UI. The binding
 * record written by the auto-bind engine records `sourceName` alongside
 * `backingName`, so a shared backing object is always visible on the item.
 *
 * ONE EXCEPTION: lakehouse storage roots. A lakehouse root is a DATA directory,
 * and its contents belong to exactly one Loom item, so two same-name lakehouses
 * must not resolve to one directory. New lakehouses therefore get an item-unique
 * root from {@link lakehouseItemRootPath} (display name + item id), and the
 * directory carries an ownership marker ({@link LAKEHOUSE_OWNER_METADATA_KEY}).
 * {@link lakehouseRootPath} stays as the name-only root that items created
 * before {@link LAKEHOUSE_ITEM_ROOT_SINCE} (and the installer) already use —
 * existing roots are not moved.
 */

/** How one Azure service's naming rules constrain a Loom displayName. */
export interface BackingNameRules {
  /**
   * Global regex matching every character (or run of characters) the service
   * does NOT permit. Whether it collapses runs is encoded in the pattern
   * itself (`+` collapses, no quantifier does not) — the existing provisioners
   * differ on this and both behaviours must be reproducible exactly.
   */
  disallowed: RegExp;
  /** What each match of `disallowed` becomes. */
  replacement: string;
  /**
   * Characters trimmed from BOTH ends after replacement — each character of
   * this string is trimmable. '' / absent = no trim.
   */
  trimChars?: string;
  /** Lower-case the name (Event Hubs entity names are case-insensitive). */
  lowercase?: boolean;
  /** Hard truncation length imposed by the service. */
  maxLength: number;
  /** Used verbatim when sanitization leaves nothing (e.g. displayName '###'). */
  fallback: string;
}

export interface BackingName {
  /** The name to use in Azure. */
  name: string;
  /**
   * True when `name !== displayName` — i.e. the service's rules forced a
   * change. Recorded on the item so the divergence is inspectable.
   */
  sanitized: boolean;
  /** True when sanitization emptied the name and `rules.fallback` was used. */
  usedFallback: boolean;
}

/** Trim any of `chars` from both ends (no regex, no escaping). */
function trimEdges(s: string, chars: string): string {
  if (!chars) return s;
  let start = 0;
  let end = s.length;
  while (start < end && chars.includes(s[start])) start++;
  while (end > start && chars.includes(s[end - 1])) end--;
  return s.slice(start, end);
}

/**
 * Map a Loom `displayName` onto a legal Azure backing-object name under
 * `rules`. Pure and deterministic — see the DETERMINISM CONTRACT above.
 *
 * Order of operations matters and is fixed: lower-case → replace disallowed →
 * trim edges → truncate → trim edges again → fallback. The second trim exists
 * because truncation can expose a trailing replacement character (e.g. a 140th
 * character that is a `-`), which several services reject.
 */
export function sanitizeBackingName(displayName: string, rules: BackingNameRules): BackingName {
  const source = typeof displayName === 'string' ? displayName : '';
  let n = source;
  if (rules.lowercase) n = n.toLowerCase();
  n = n.replace(rules.disallowed, rules.replacement);
  n = trimEdges(n, rules.trimChars ?? '');
  if (n.length > rules.maxLength) n = n.slice(0, rules.maxLength);
  n = trimEdges(n, rules.trimChars ?? '');
  const usedFallback = n.length === 0;
  if (usedFallback) n = rules.fallback;
  return { name: n, sanitized: n !== source, usedFallback };
}

// ---------------------------------------------------------------------------
// The per-service rule sets.
//
// Each of these REPRODUCES the sanitizer that its provisioner already shipped,
// character for character, so that adopting this module changes no existing
// name. The provisioners now import these instead of re-implementing them.
// ---------------------------------------------------------------------------

/**
 * ADF + Synapse pipeline names. Azure allows letters, digits, `_` and `-`, up
 * to 140 characters. Runs of disallowed characters COLLAPSE to a single `-`
 * (the `+` quantifier), matching `safePipelineName` in both pipeline
 * provisioners and the `NAME_RE` the bind route validates against.
 */
export const PIPELINE_NAME_RULES: BackingNameRules = {
  disallowed: /[^A-Za-z0-9_-]+/g,
  replacement: '-',
  trimChars: '-',
  maxLength: 140,
  fallback: 'loom-pipeline',
};

/**
 * Event Hubs entity names — lower-cased, letters/digits/`.`/`_`/`-`, 256 max
 * (we keep the 200 the existing `safeHubName` uses so an auto-bind attach
 * resolves the hub the eventstream provisioner already created).
 */
export const EVENT_HUB_NAME_RULES: BackingNameRules = {
  disallowed: /[^a-z0-9._-]+/g,
  replacement: '-',
  trimChars: '-',
  lowercase: true,
  maxLength: 200,
  fallback: 'loom-eventstream',
};

/**
 * Azure Data Explorer database names. NOTE the single-character (NOT `+`)
 * replacement and the ABSENCE of edge-trimming: this reproduces
 * `kql-db.ts`'s shipped `displayName.replace(/[^A-Za-z0-9_]/g, '_').slice(0,50)`
 * exactly, including its quirk that `"a  b"` becomes `"a__b"` rather than
 * `"a_b"`. Changing it would silently orphan every ADX database the installer
 * has already created.
 */
export const ADX_DATABASE_NAME_RULES: BackingNameRules = {
  disallowed: /[^A-Za-z0-9_]/g,
  replacement: '_',
  maxLength: 50,
  fallback: 'loomdb',
};

/**
 * The ADLS Gen2 relative path a Loom `displayName` maps to.
 *
 * This is NOT a `BackingNameRules` charset mapping, and deliberately so. A
 * lakehouse root is a PATH, not a single name: `lib/install/provisioners/
 * lakehouse.ts` has always mapped `"a/b"` to the two-level `a/b`, and it keeps
 * spaces (`"Demo lakehouse"` stays `"Demo lakehouse"` — ADLS permits both).
 * A charset rule cannot express that, and a charset rule that flattened `/` to
 * `-` would compute a DIFFERENT root than the installer's, so an auto-bind
 * attach would miss the installer's directory and create a second lakehouse
 * root beside it with the user's data in the wrong one.
 *
 * So this is the installer's own `safeRelPath`, moved here verbatim and now
 * imported by BOTH call sites. Its containment guarantee is structural, not
 * charset-based: it normalises `\` to `/`, splits on `/`, trims each segment,
 * and DROPS every empty, `.`, and `..` segment — so no traversal can survive to
 * take a lakehouse root outside its `lakehouses/` prefix, and `".."` reduces to
 * the empty string (which `lakehouseRootPath` then replaces with the item id).
 */
export function safeAdlsRelPath(p: string): string {
  return String(p ?? '')
    .replace(/\\/g, '/')
    .split('/')
    .map((seg) => seg.trim())
    .filter((seg) => seg && seg !== '.' && seg !== '..')
    .join('/');
}

/** Every Loom lakehouse's Delta root lives under this prefix in its container. */
export const LAKEHOUSE_ROOT_PREFIX = 'lakehouses/';

/**
 * The container-relative root directory of a lakehouse. THE one definition —
 * `lakehouse.ts`'s provisioner and `auto-bind-providers.lakehouseAutoBind` both
 * call this, so a lakehouse that was installed and then opened resolves to the
 * same directory rather than gaining a second one.
 *
 * `itemId` is the fallback for a displayName that sanitizes to nothing (`".."`,
 * `"///"`, `""`), matching the installer's `|| input.cosmosItemId`. It keeps the
 * root unique and inspectable instead of collapsing every unnameable lakehouse
 * onto one shared directory.
 */
export function lakehouseRootPath(displayName: string, itemId: string): string {
  return `${LAKEHOUSE_ROOT_PREFIX}${safeAdlsRelPath(displayName) || itemId}`;
}

/**
 * The ITEM-UNIQUE root of a lakehouse created on or after
 * {@link LAKEHOUSE_ITEM_ROOT_SINCE}: `lakehouses/<name>--<itemId>`.
 *
 * Why this shape, and not the name-only {@link lakehouseRootPath}:
 *   - Display names are neither unique nor stable (two items may share one, and
 *     an item can be renamed), so a root derived from the name alone would be
 *     shared by every same-name lakehouse. The full item id makes it unique.
 *   - The name part is FLATTENED to a single segment (`/` becomes `-`), so every
 *     item root is exactly one level under `lakehouses/` and no item root can
 *     ever sit inside another one.
 *   - The name is kept as a prefix so the directory is still recognisable in
 *     Storage Explorer next to the Loom item (auto-bind-by-default §2), and the
 *     exact mapping is recorded in the item's state (`lakehouseRoot`).
 *
 * `itemId` alone is the root when the name sanitizes to nothing.
 */
export function lakehouseItemRootPath(displayName: string, itemId: string): string {
  const flat = safeAdlsRelPath(displayName).replace(/\//g, '-');
  return `${LAKEHOUSE_ROOT_PREFIX}${flat ? `${flat}--${itemId}` : itemId}`;
}

/**
 * Is `root` a path of the shape a lakehouse root takes — `lakehouses/<sanitised
 * segments>`, a fixpoint of {@link safeAdlsRelPath}? Anything else is not a root
 * Loom wrote.
 */
export function isLakehouseRootShape(root: string): boolean {
  if (!root.startsWith(LAKEHOUSE_ROOT_PREFIX)) return false;
  if (root.length <= LAKEHOUSE_ROOT_PREFIX.length) return false;
  return safeAdlsRelPath(root) === root;
}

/**
 * Is `root` this item's own item root — `lakehouses/<name>--<itemId>` or
 * `lakehouses/<itemId>`, one segment, as {@link lakehouseItemRootPath} builds?
 */
export function isLakehouseItemRootOf(root: string, itemId: string): boolean {
  if (!itemId || !isLakehouseRootShape(root)) return false;
  const seg = root.slice(LAKEHOUSE_ROOT_PREFIX.length);
  if (seg.includes('/')) return false;
  return seg === itemId || seg.endsWith(`--${itemId}`);
}

/**
 * ADLS directory-metadata key naming the Loom item that owns a lakehouse root.
 * ADLS metadata keys are case-insensitive and are returned lower-cased, so the
 * key is lower-case here and is read case-insensitively.
 */
export const LAKEHOUSE_OWNER_METADATA_KEY = 'loomitemid';

/**
 * Lakehouses created before this instant may keep files under a name-only root
 * they never recorded, so the resolver also looks for one there
 * ({@link lakehouseRootPath}). This is the ONLY thing the instant decides: a
 * RECORDED root is honoured whatever the item's age, so an item created by an
 * older build after this instant keeps the root it recorded. An item whose
 * `createdAt` is missing or unparsable is treated as created before it, which
 * only ever adds the name-only root to what is probed.
 */
export const LAKEHOUSE_ITEM_ROOT_SINCE = '2026-09-29T00:00:00.000Z';

/** Was this lakehouse created on or after {@link LAKEHOUSE_ITEM_ROOT_SINCE}? */
export function lakehouseUsesItemRoot(createdAt: unknown): boolean {
  if (typeof createdAt !== 'string') return false;
  const t = Date.parse(createdAt);
  return Number.isFinite(t) && t >= Date.parse(LAKEHOUSE_ITEM_ROOT_SINCE);
}

/**
 * The item fields that say where a lakehouse's files are. Read by the resolver
 * (before it adopts an unmarked name root) and by the readiness check
 * `lib/admin/env-checks/lakehouse-shared-roots.ts`, so both compare the same thing.
 */
export interface LakehouseRootFacts {
  id: string;
  /** The item's workspace (its Cosmos partition), for links and for writes. */
  workspaceId?: unknown;
  displayName?: unknown;
  createdAt?: unknown;
  /** state._recycled — truthy for a recycled item, whose files remain until purge. */
  recycled?: unknown;
  /** state.lakehouseRoot / state.adlsContainer — the binding auto-bind records. */
  lakehouseRoot?: unknown;
  adlsContainer?: unknown;
  /** state.storageAccount — an explicit external account. */
  storageAccount?: unknown;
  /** state.provisioning.secondaryIds.{adlsRoot,container,rootPath} — the installer's stamp. */
  provAdlsRoot?: unknown;
  provContainer?: unknown;
  provRootPath?: unknown;
}

/** Where one lakehouse's files are, as far as its item record says. */
export interface LakehouseRootLocation {
  id: string;
  /** '' = the primary Loom account; null = not known from the record (matches any). */
  account: string | null;
  /** null = not recorded; the resolver would probe for it (matches any). */
  container: string | null;
  segments: string[];
  /** true when read from a recorded binding, false when derived from the name. */
  recorded: boolean;
}

function factStr(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

function rootSegments(p: string): string[] {
  return p.split('/').map((s) => s.trim()).filter(Boolean);
}

/**
 * The root a lakehouse item uses: the installer's stamp, else the recorded
 * auto-bind binding, else the root the resolver would look for — the name-only
 * root for an item created before {@link LAKEHOUSE_ITEM_ROOT_SINCE} (it may have
 * files there from before item roots existed), the item root otherwise.
 *
 * A recorded root counts whatever the item's age, exactly as the resolver
 * treats it: an item created by an older build keeps the name-only root it
 * recorded.
 */
export function lakehouseRootLocation(f: LakehouseRootFacts): LakehouseRootLocation | null {
  const id = factStr(f.id);
  if (!id) return null;
  const explicitAccount = factStr(f.storageAccount).toLowerCase();
  const stamped = factStr(f.provAdlsRoot).match(/^abfss:\/\/([^@]+)@[^/]+\/(.*)$/i);
  if (stamped) {
    // The stamped URI names the account, but whether that is the primary one is
    // not knowable here, so it is compared as "any account".
    return { id, account: null, container: stamped[1], segments: rootSegments(stamped[2]), recorded: true };
  }
  const provContainer = factStr(f.provContainer);
  const provRoot = factStr(f.provRootPath);
  if (provContainer && provRoot) {
    return { id, account: explicitAccount, container: provContainer, segments: rootSegments(provRoot), recorded: true };
  }
  const boundRoot = factStr(f.lakehouseRoot);
  if (boundRoot) {
    return { id, account: explicitAccount, container: factStr(f.adlsContainer) || null, segments: rootSegments(boundRoot), recorded: true };
  }
  const name = factStr(f.displayName);
  const derived = lakehouseUsesItemRoot(f.createdAt) ? lakehouseItemRootPath(name, id) : lakehouseRootPath(name, id);
  return { id, account: explicitAccount, container: null, segments: rootSegments(derived), recorded: false };
}

/**
 * The {@link LakehouseRootFacts} of one item document: the same fields
 * `listLakehouseRootFacts` projects in its query, read from the document.
 */
export function lakehouseRootFactsOfItem(item: {
  id: string;
  workspaceId?: unknown;
  displayName?: unknown;
  createdAt?: unknown;
  state?: unknown;
}): LakehouseRootFacts {
  const state = (item.state && typeof item.state === 'object' ? item.state : {}) as Record<string, any>;
  const sec = (state.provisioning?.secondaryIds || {}) as Record<string, unknown>;
  return {
    id: item.id,
    workspaceId: item.workspaceId,
    displayName: item.displayName,
    createdAt: item.createdAt,
    recycled: state._recycled,
    lakehouseRoot: state.lakehouseRoot,
    adlsContainer: state.adlsContainer,
    storageAccount: state.storageAccount,
    provAdlsRoot: sec.adlsRoot,
    provContainer: sec.container,
    provRootPath: sec.rootPath,
  };
}

/**
 * Do two lakehouse roots share files? Same account and container (an unknown
 * one matches any), and one root's segments are a prefix of the other's —
 * `lakehouses/Sales` overlaps `lakehouses/Sales/2024`, not `lakehouses/Sales-archive`.
 */
export function lakehouseRootsOverlap(a: LakehouseRootLocation, b: LakehouseRootLocation): boolean {
  if (a.account !== null && b.account !== null && a.account !== b.account) return false;
  if (a.container !== null && b.container !== null && a.container !== b.container) return false;
  const n = Math.min(a.segments.length, b.segments.length);
  for (let i = 0; i < n; i++) if (a.segments[i] !== b.segments[i]) return false;
  return true;
}

/**
 * The lakehouse `state` keys that record WHERE its data lives. They are written
 * only by the server (auto-bind and the resolver's persist), never by a request
 * body: see `app/api/items/_lib/server-derived-scope.ts`.
 */
export const LAKEHOUSE_SERVER_OWNED_STATE_KEYS = ['lakehouseRoot', 'adlsContainer', 'ownedContainers'] as const;

/**
 * The lakehouse `state` keys a NEW item never takes from the state it was
 * created with: the storage location keys above, plus the installer's receipt
 * (`provisioning`, whose `secondaryIds` name a container and root) and an
 * explicit account (`storageAccount`). Every one of them says where an item's
 * files are, so when a create copies state from somewhere else (a template, a
 * bundle, a promoted or branched item) they describe the SOURCE item's location,
 * not the new one's. The new item gets its own root from auto-bind or the
 * installer instead. `sqlDatabase` / `sqlEndpointDatabase` name the database
 * the SQL tab runs a tenant admin's query in; the server chooses it, so a create
 * does not carry one over either. Stripped by `createOwnedItem`, by the auto-bind
 * create hook and by the bundle import's create arm.
 */
export const LAKEHOUSE_CREATE_CLEARED_STATE_KEYS = [
  ...LAKEHOUSE_SERVER_OWNED_STATE_KEYS,
  'provisioning',
  'storageAccount',
  'sqlDatabase',
  'sqlEndpointDatabase',
] as const;

/**
 * `state` without {@link LAKEHOUSE_CREATE_CLEARED_STATE_KEYS} (and any `extra`
 * keys), plus the names that were present and removed. Pure; never mutates.
 */
export function withoutLakehouseCreateState(
  state: Record<string, unknown> | null | undefined,
  extra: readonly string[] = [],
): { state: Record<string, unknown>; removed: string[] } {
  const next: Record<string, unknown> = { ...(state && typeof state === 'object' ? state : {}) };
  const removed: string[] = [];
  for (const k of [...LAKEHOUSE_CREATE_CLEARED_STATE_KEYS, ...extra]) {
    if (Object.prototype.hasOwnProperty.call(next, k)) {
      delete next[k];
      removed.push(k);
    }
  }
  return { state: next, removed };
}

/**
 * The containers a NEW lakehouse root prefers, in order: `landing` (the raw
 * zone, a new lakehouse's natural home — the installer provisioner at
 * `lib/install/provisioners/lakehouse.ts` makes the same choice), then
 * `bronze`. Anything else configured follows in the order given.
 */
export const LAKEHOUSE_CONTAINER_PREFERENCE = ['landing', 'bronze'] as const;

/**
 * THE container decision for a lakehouse root (#4759) — ONE function, read by
 * both halves of the binding:
 *
 *   - `lakehouseAutoBind.preflight` (auto-bind-providers.ts) takes element [0]
 *     as the container it CREATES the root in;
 *   - `resolveLakehouseAbfss` (lakehouse-abfss.ts) walks the same order to FIND
 *     a root no binding was persisted for.
 *
 * #4759 was these two disagreeing: auto-bind created `landing/lakehouses/<n>`
 * while the resolver's fallback walked `KNOWN_CONTAINERS` and answered
 * `bronze`, so every freshly created lakehouse opened on a 404.
 *
 * It lives HERE, in a module with no imports, because the resolver is reached
 * from a dozen routes: importing it from the provider module would pull every
 * provider's backend into each of them (`docs/fiab/route-inventory.md`).
 *
 * Order: `pinned` (if configured), then {@link LAKEHOUSE_CONTAINER_PREFERENCE},
 * then every other configured container in the order given. Only CONFIGURED
 * containers are returned; an empty result means there is nowhere for a
 * lakehouse to live.
 */
export function lakehouseContainerOrder(
  configured: readonly string[],
  pinned?: string | null,
): string[] {
  const order: string[] = [];
  const push = (c: string | null | undefined) => {
    if (c && configured.includes(c) && !order.includes(c)) order.push(c);
  };
  push(pinned);
  for (const c of LAKEHOUSE_CONTAINER_PREFERENCE) push(c);
  for (const c of configured) push(c);
  return order;
}

// ---------------------------------------------------------------------------
// Named wrappers — THE call sites.
//
// These exist so the install-time provisioner and the open-time auto-bind
// provider are LITERALLY THE SAME FUNCTION CALL, fallback string included. The
// fallback matters: `adf-pipeline.ts` fell back to 'loom-adf-pipeline' and
// `synapse-pipeline.ts` to 'loom-synapse-pipeline', so a shared rule object
// with one baked-in fallback would have quietly changed the name for any item
// whose displayName sanitizes to empty — creating a second backing object next
// to the one the installer had already made. Parameterising the fallback keeps
// every existing name byte-identical.
// ---------------------------------------------------------------------------

/**
 * ADF / Synapse pipeline name for a Loom displayName. `fallback` MUST match
 * the caller's historical value ('loom-adf-pipeline' / 'loom-synapse-pipeline')
 * so an auto-bind attach resolves the object the provisioner created.
 */
export function safePipelineName(displayName: string, fallback: string): string {
  return sanitizeBackingName(displayName, { ...PIPELINE_NAME_RULES, fallback }).name;
}

/** The Data Factory pipeline of a `data-pipeline` item. The end of the item id keeps two items with one display name apart. */
export function itemAdfPipelineName(displayName: string, itemId: string): string {
  const base = displayName.replace(/[^A-Za-z0-9 _()-]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200) || 'pipeline';
  return `${base}_${itemId.replace(/[^A-Za-z0-9]/g, '').slice(-6) || 'loom'}`;
}

/** The name an item's object gets when another object has the plain one. */
export function suffixedArtifactName(name: string, itemId: string, maxLength = 140): string {
  return `${name.slice(0, maxLength - 9)}-${itemId.replace(/[^A-Za-z0-9]/g, '').slice(0, 8)}`;
}

/** ADX database name for a Loom displayName (kql-db provisioner's mapping). */
export function safeAdxDatabaseName(displayName: string): string {
  return sanitizeBackingName(displayName, ADX_DATABASE_NAME_RULES).name;
}

// ---------------------------------------------------------------------------
// #5614 - SHARED BY DEFAULT: one Event Hub per Loom workspace, a consumer-group
// slice per eventstream item (`.claude/rules/shared-by-default.md`, ADR 0013).
//
// These are the ONLY derivations of the shared hub name and of an item's
// consumer groups. `auto-bind-providers.eventstreamAutoBind` and
// `eventstream-standup.standUpEventstreamAzure` both call them, so the
// open-time binder and the stand-up path cannot compute different names
// (`__tests__/backing-name-parity.test.ts` pins the parity).
//
// Name rules relied on (Event Hubs ARM naming for Microsoft.EventHub):
//   - event hub entity: 1-256 chars; letters, digits, `.`, `-`, `_`; starts
//     and ends with a letter or digit. Case-insensitive on the data plane.
//   - consumer group: 1-50 chars; letters, digits, `.`, `-`, `_`; starts and
//     ends with a letter or digit.
// Both derivations below emit only `[a-z0-9-]`, start with a letter and end
// with a letter or digit, so they sit inside the intersection of both rules.
// ---------------------------------------------------------------------------

/** Every shared workspace hub starts with this. */
export const SHARED_EVENT_HUB_PREFIX = 'loom-ws-';
/** Suffix of the shared workspace SINK hub (one per workspace, never per item). */
export const SHARED_EVENT_HUB_SINK_SUFFIX = '-out';
/** The longest workspace-id segment kept verbatim in a shared hub name. */
const SHARED_HUB_WS_SEGMENT_MAX = 64;
/** Event Hubs consumer-group name ceiling. */
export const CONSUMER_GROUP_NAME_MAX = 50;
/** The id characters kept in an item's consumer-group slice (fixed length, zero-padded). */
const CG_SLICE_ID_CHARS = 12;

/**
 * FNV-1a 32-bit, as 8 lower-case hex chars. Dependency-free (this module has
 * zero imports by design) and deterministic; used only to disambiguate a
 * truncated or case-folded segment, never as a security primitive.
 */
export function shortNameHash(s: string): string {
  let h = 0x811c9dc5;
  const str = String(s ?? '');
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/**
 * The SHARED Event Hub every eventstream in `workspaceId` binds to by default:
 * `loom-ws-<sanitised workspace id>`.
 *
 * Sanitising: lower-case, runs outside `[a-z0-9]` become `-`, edges trimmed. A
 * workspace id the sanitiser CHANGED (upper case, other punctuation) or longer
 * than 64 chars gets `-<fnv1a(raw id)>` appended, so two workspace ids that
 * differ only in case or punctuation never share a hub. A canonical lower-case
 * GUID passes through untouched.
 *
 * Throws on an empty workspace id: a fallback name would merge every
 * workspace without an id onto one hub - the cross-workspace sharing this
 * boundary exists to prevent.
 */
export function sharedWorkspaceEventHubName(workspaceId: string): string {
  const raw = typeof workspaceId === 'string' ? workspaceId.trim() : '';
  let seg = trimEdges(raw.toLowerCase().replace(/[^a-z0-9]+/g, '-'), '-');
  if (!seg) {
    throw new Error('sharedWorkspaceEventHubName: a workspace id is required to name the shared workspace Event Hub.');
  }
  const changed = seg !== raw || seg.length > SHARED_HUB_WS_SEGMENT_MAX;
  if (seg.length > SHARED_HUB_WS_SEGMENT_MAX) seg = trimEdges(seg.slice(0, SHARED_HUB_WS_SEGMENT_MAX), '-');
  return `${SHARED_EVENT_HUB_PREFIX}${seg}${changed ? `-${shortNameHash(raw)}` : ''}`;
}

/** The ONE shared workspace sink hub EH destinations write to: `<shared hub>-out`. */
export function sharedWorkspaceSinkHubName(workspaceId: string): string {
  return `${sharedWorkspaceEventHubName(workspaceId)}${SHARED_EVENT_HUB_SINK_SUFFIX}`;
}

/**
 * The sink hub that belongs to ONE shared hub: `<hub>-out`. DECISION (#5614
 * item 5): sinks are PER SHARED HUB, not per workspace. A spill hub
 * `<base>-2` therefore sinks to `<base>-2-out` in the SAME namespace as the
 * hub, so an item's transport and its sink never straddle two namespaces and
 * the ASA job needs ONE namespace's keys. The primary hub's sink is still
 * `sharedWorkspaceSinkHubName(ws)` (`<base>-out`), unchanged.
 */
export function sinkHubForSharedHub(hub: string): string {
  return `${hub}${SHARED_EVENT_HUB_SINK_SUFFIX}`;
}

/** The Nth (N >= 1) hub of a workspace: `<base>` for 1, `<base>-<N>` after. */
export function sharedWorkspaceSpillHubName(workspaceId: string, n: number): string {
  const base = sharedWorkspaceEventHubName(workspaceId);
  if (!Number.isInteger(n) || n < 1) throw new Error('sharedWorkspaceSpillHubName: n must be an integer >= 1.');
  return n === 1 ? base : `${base}-${n}`;
}

/**
 * The 1-based ordinal of `name` among THIS workspace's shared hubs (1 for the
 * base hub, N for `<base>-N`, N >= 2), or null when `name` is not one of them.
 * Strict on purpose: `<base>-out` and `<base>-0`/`-1`/`-02` are not workspace
 * hubs. (A workspace whose id sanitises to `<other>-2` could alias; real
 * workspace ids are GUIDs, whose 12-hex tail cannot be extended that way.)
 */
export function sharedWorkspaceHubOrdinal(name: unknown, workspaceId: string): number | null {
  if (typeof name !== 'string' || !name.trim()) return null;
  let base: string;
  try { base = sharedWorkspaceEventHubName(workspaceId).toLowerCase(); } catch { return null; }
  const n = name.trim().toLowerCase();
  if (n === base) return 1;
  if (!n.startsWith(`${base}-`)) return null;
  const m = /^([2-9]|[1-9][0-9]+)$/.exec(n.slice(base.length + 1));
  return m ? Number(m[1]) : null;
}

/** True when `name` has the shape of a shared workspace hub (transport or sink). */
export function isSharedWorkspaceHubName(name: unknown): boolean {
  return typeof name === 'string' && name.trim().toLowerCase().startsWith(SHARED_EVENT_HUB_PREFIX);
}

/**
 * An eventstream item's consumer-group SLICE on the shared hub, derived from
 * the ITEM ID (never the display name, which is mutable and can collide):
 *
 *   `es` + the first 12 `[a-z0-9]` chars of the id (zero-padded) + fnv1a(id) + `-`
 *
 * Always 23 chars. PREFIX-FREE by construction: the body before the trailing
 * `-` contains no `-`, so no slice - and no consumer group built from a slice -
 * can start with ANOTHER item's slice unless the two bodies are identical (same
 * 12 id chars AND same 32-bit hash of the full id). The hash separates ids that
 * share their first 12 characters.
 */
export function eventstreamConsumerGroupSlice(itemId: string): string {
  const raw = typeof itemId === 'string' ? itemId.trim() : '';
  if (!raw) throw new Error('eventstreamConsumerGroupSlice: an item id is required.');
  const body = raw.toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, CG_SLICE_ID_CHARS).padEnd(CG_SLICE_ID_CHARS, '0');
  return `es${body}${shortNameHash(raw)}-`;
}

/** The consumer group the item's Stream Analytics input (and its own readers) use on the shared hub. */
export function eventstreamAsaConsumerGroup(itemId: string): string {
  return `${eventstreamConsumerGroupSlice(itemId)}asa`;
}

/**
 * The consumer group for one DESTINATION of the item on the shared hub:
 * `<slice>to-<dest>`. `to-` keeps a destination literally named `asa` from
 * colliding with the item's ASA group. The destination part is lower-cased,
 * runs outside `[a-z0-9]` become `-`, edges trimmed; when that changed the name
 * or it is longer than the room left under the 50-char ceiling, it is cut and
 * `<fnv1a(dest)>`-suffixed so two destinations still get two groups.
 */
export function eventstreamDestinationConsumerGroup(itemId: string, destName: string, index: number): string {
  const prefix = `${eventstreamConsumerGroupSlice(itemId)}to-`;
  const room = CONSUMER_GROUP_NAME_MAX - prefix.length;
  const raw = typeof destName === 'string' && destName.trim() ? destName.trim() : `dest${index}`;
  let part = trimEdges(raw.toLowerCase().replace(/[^a-z0-9]+/g, '-'), '-');
  if (!part || part !== raw || part.length > room) {
    const h = shortNameHash(raw);
    part = trimEdges(part.slice(0, Math.max(0, room - h.length - 1)), '-');
    part = part ? `${part}-${h}` : h;
  }
  return `${prefix}${part}`;
}

/**
 * Every consumer group an eventstream item owns on the shared hub, in a stable
 * order: its ASA/reader group first, then one per destination (deduplicated).
 * This list IS the item's slice and is what its shared receipt records.
 */
export function eventstreamItemConsumerGroups(itemId: string, destNames: readonly string[]): string[] {
  const out = [eventstreamAsaConsumerGroup(itemId)];
  destNames.forEach((d, i) => {
    const cg = eventstreamDestinationConsumerGroup(itemId, d, i);
    if (!out.includes(cg)) out.push(cg);
  });
  return out;
}

/**
 * The destination names of an eventstream item's topology, read from its
 * state the SAME way the stand-up path reads them: a designer-saved
 * `state.sinks[]` / `state.sink` (by `name`), else a bundle-installed
 * `state.content.destinations[]` (by `id || name || type || 'destination'`,
 * matching `bundleContentToTopology`). Pure.
 */
export function eventstreamDestinationNames(state: Record<string, unknown> | null | undefined): string[] {
  const s = (state || {}) as Record<string, any>;
  const sinks: any[] = Array.isArray(s.sinks) && s.sinks.length ? s.sinks : s.sink && typeof s.sink === 'object' ? [s.sink] : [];
  if (sinks.length) return sinks.map((n) => (typeof n?.name === 'string' ? n.name : ''));
  const dests: any[] = Array.isArray(s.content?.destinations) ? s.content.destinations : [];
  return dests.map((n) => String(n?.id || n?.name || n?.type || 'destination'));
}

/**
 * A DEDICATED (opt-in) hub's name: the display-name mapping used before #5614,
 * so `auto-bind-by-default.md` §2 name-match still holds for an own hub. A
 * display name that would land in the reserved `loom-ws-` namespace is
 * prefixed `es-`, so a dedicated hub can never be mistaken for a shared one.
 */
export function dedicatedEventHubName(displayName: string): string {
  const n = sanitizeBackingName(displayName, EVENT_HUB_NAME_RULES).name;
  return isSharedWorkspaceHubName(n) ? `es-${n}`.slice(0, EVENT_HUB_NAME_RULES.maxLength) : n;
}

/** Where an eventstream item's transport lives. */
export interface EventstreamHubPlacement {
  /**
   * `shared`    - the workspace hub (default);
   * `dedicated` - the item's own hub, opted into via the server-owned receipt;
   * `legacy`    - the item's own hub from before #5614 (kept, never migrated).
   */
  mode: 'shared' | 'dedicated' | 'legacy';
  hub: string;
  /** The item's consumer groups on the shared hub; empty for an own hub (it keeps its historical names). */
  consumerGroups: string[];
}

/** The dedicated opt-in, read ONLY from the server-owned `state.provisioning` receipt. */
export function eventstreamDedicatedOptIn(state: Record<string, unknown> | null | undefined): boolean {
  const prov = (state as Record<string, any> | null | undefined)?.provisioning;
  return !!prov && typeof prov === 'object' && (prov as Record<string, unknown>).dedicatedEventHub === true;
}

/** The hub an item is already on: `state.transportHub`, else the leaf of `state.ehId`. */
export function eventstreamRecordedHub(state: Record<string, unknown> | null | undefined): string | null {
  const s = (state || {}) as Record<string, unknown>;
  if (typeof s.transportHub === 'string' && s.transportHub.trim()) return s.transportHub.trim();
  if (typeof s.ehId === 'string') {
    const m = /\/eventhubs\/([^/]+)\s*$/i.exec(s.ehId);
    if (m) return decodeURIComponent(m[1]).trim() || null;
  }
  return null;
}

/**
 * The Event Hubs namespace an item's hub is recorded in: the server-owned
 * receipt (`state.provisioning.secondaryIds.eventHubNamespace`) first, else the
 * `state.eventHubNamespace` key the bind/stand-up stamps. Null when none is
 * recorded (an item from before spill-over: its namespace is the configured
 * main one). The caller MUST validate it against the configured namespaces
 * before use (`eventHubsConfigForItem`): the top-level key is item state.
 */
export function eventstreamRecordedNamespace(state: Record<string, unknown> | null | undefined): string | null {
  const s = (state || {}) as Record<string, any>;
  const fromReceipt = s.provisioning?.secondaryIds?.eventHubNamespace;
  if (typeof fromReceipt === 'string' && fromReceipt.trim()) return fromReceipt.trim();
  if (typeof s.eventHubNamespace === 'string' && s.eventHubNamespace.trim()) return s.eventHubNamespace.trim();
  return null;
}

/**
 * Decide an eventstream item's hub. Pure; the ONE decision both the auto-bind
 * provider and the stand-up path make.
 *
 *   1. Already on an OWN hub (a recorded hub that is not a shared `loom-ws-`
 *      hub) -> stay there: `dedicated` when the receipt opted in, else `legacy`.
 *      Legacy items are never migrated (ADR 0013).
 *   2. Dedicated opt-in recorded in `state.provisioning` -> the item's own hub,
 *      named from the display name exactly as before #5614.
 *   3. Otherwise -> the shared workspace hub plus this item's consumer groups.
 *
 * A top-level `state.dedicatedEventHub` (user-writable through PUT) is NOT
 * read: only the server-owned receipt counts.
 */
export function resolveEventstreamHubPlacement(input: {
  itemId: string;
  displayName: string;
  workspaceId: string;
  state?: Record<string, unknown> | null;
}): EventstreamHubPlacement {
  const state = input.state || {};
  const dedicated = eventstreamDedicatedOptIn(state);
  const recorded = eventstreamRecordedHub(state);
  if (recorded && !isSharedWorkspaceHubName(recorded)) {
    return { mode: dedicated ? 'dedicated' : 'legacy', hub: recorded, consumerGroups: [] };
  }
  if (dedicated) {
    return { mode: 'dedicated', hub: dedicatedEventHubName(input.displayName), consumerGroups: [] };
  }
  // Sticky across spill-over: an item already on `<base>-N` of ITS workspace
  // stays there (the allocator's concrete choice is recorded, never re-placed).
  const sharedHub = recorded && sharedWorkspaceHubOrdinal(recorded, input.workspaceId) !== null
    ? recorded
    : sharedWorkspaceEventHubName(input.workspaceId);
  return {
    mode: 'shared',
    hub: sharedHub,
    consumerGroups: eventstreamItemConsumerGroups(input.itemId, eventstreamDestinationNames(state)),
  };
}
