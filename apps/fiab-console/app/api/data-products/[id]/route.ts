/**
 * Data-product BFF — adaptive consumer + owner surface for ONE marketplace data
 * product, against the SAME `items` Cosmos record (itemType 'data-product') the
 * marketplace lists and the create wizard writes — so an edit here changes
 * exactly what the marketplace shows (no separate copy). No Fabric / Power BI
 * workspace required (.claude/rules/no-fabric-dependency.md); real Cosmos
 * data-plane, never mocks (.claude/rules/no-vaporware.md).
 *
 *   GET   /api/data-products/[id]
 *     → { ok, item, doc, ownerTenantId, isOwner,
 *         product, dqScore, dqGate, dqGateId, dqMissing, dqMeasuredAt, dqStale,
 *         subscriberCount, displayName, workspaceId, preconditions, current }
 *       (+ ETag header)
 *
 *     `item`/`doc`/`isOwner` drive the F15 consumer read view and the owner edit
 *     dialog. `product` is the owner details (F3) projection of the same record,
 *     plus two best-effort derived fields:
 *       - dqScore : the LAST MEASURED data-quality score — the tenant's DQ rules
 *                   executed against the product's bound ADX tables, scored on
 *                   the rules that PASSED their own threshold, read from
 *                   `state.dqMeasurement` with `dqMeasuredAt`/`dqStale` saying
 *                   when. null (with `dqGate` naming the reason and `dqGateId`
 *                   naming the registry gate when one applies) when nothing has
 *                   been measured; the UI shows the honest gate instead of a
 *                   fabricated number (no-vaporware.md). The rules are NOT
 *                   executed here — this GET serves non-owners for any product
 *                   id, and per-rule ADX on that path is the #3493 amplifier.
 *       - subscriberCount : real count of approved access-requests.
 *
 *     `preconditions`/`current` (F13) are the four destructive-delete gates,
 *     mirroring the Microsoft Purview Unified Catalog "Delete data products"
 *     procedure — see DELETE below. They drive the delete-dialog preflight.
 *
 *     ── #3580 — GET IS DISCOVERY-GATED, AND RETURNS LESS TO A CATALOG READER ──
 *     This docblock used to say "GET is NOT ownership gated — published data
 *     products are discoverable to any catalog reader (Purview Unified Catalog
 *     model)". The second clause was the intent; the first was the whole
 *     implementation. `findItem` is an unscoped cross-partition
 *     `SELECT * FROM c WHERE c.id = @id AND c.itemType = @t` — no workspace, no
 *     tid, no lifecycle — so nothing established that a product was PUBLISHED or
 *     even in the CALLER'S TENANT, and the response handed back the raw
 *     `WorkspaceItem`. `state.ports` rides in that item, and a port `ref` is an
 *     infrastructure ADDRESS (`abfss://` container path, Synapse `schema.table`,
 *     ADX database) — the exact disclosure the sibling `[id]/ports` route was
 *     fixed for under GHSA-hf73-rp4q-66pf. That fix was keyed to one route file
 *     and this one, running the identical query, inherited none of it.
 *
 *     The decision now comes from `lib/dataproducts/discoverability.ts`, shared
 *     with `[id]/ports`, and it has THREE outcomes rather than two:
 *       - 'member'       (authorized on the owning workspace, any role) → the
 *                        full payload above, byte-for-byte as before.
 *       - 'discoverable' (not a member; the product is published/deprecated AND
 *                        positively confirmed to be in the caller's own Entra
 *                        tenant) → the CATALOG projection: BOTH a
 *                        field-ALLOWLISTED `item` AND an asset-redacted
 *                        `product`. No `doc` (the owner edit-dialog projection),
 *                        no raw `state` (so no port `ref`s, no dataset
 *                        `qualifiedName`s, no bound-contract internals), no
 *                        `product.dataAssets[].qualifiedName`/`guid`, no delete
 *                        preconditions. The exact key set and the reason for
 *                        each is on `catalogItemProjection` and
 *                        `catalogProductProjection`.
 *       - 'denied'       → 404, worded identically to "no such product".
 *
 *     WHY A REDACTED `item` AND NOT NO `item`. `ConsumerDataProductDetail`
 *     (lib/editors/data-product-detail.tsx) renders `item.displayName`,
 *     `item.description` and `state.displayName` and bails to a blank page on a
 *     null item — dropping the field outright would have turned the documented
 *     Purview-UC consumer read view into an empty screen, i.e. traded a
 *     disclosure for a broken surface. The redaction is an ALLOWLIST
 *     (`catalogItemProjection`), so a field added to `state` later is excluded by
 *     default rather than newly disclosed.
 *
 *     WHAT THIS DOES NOT CLOSE: the refusal is content-identical to a miss but
 *     costs one to three more Cosmos round-trips, so a timing side-channel
 *     remains (stated, not implied away — `id` is a GUID, so this is not an
 *     enumeration surface).
 *
 *   PATCH /api/data-products/[id]   → owner-only merge of the supplied fields
 *     into the same Cosmos WorkspaceItem. Loads via the tenant-scoped path
 *     (404s for non-owners) so a consumer can never write. Recognised callers:
 *       1. Attribute right-rail (F5/F11): { updateFrequency }, { termsOfUse[] },
 *          { documentation[] }.
 *       2. Edit dialog (F4 + F7 Endorse): { name, description, type, audience[],
 *          owners[], endorsed, governanceDomainId, useCase, customAttributes }.
 *       3. Owner details page (F3): { ownerLabels: { <ownerKey>: <label> } } —
 *          sets a per-owner contact label in place.
 *       4. Marketplace editor (lib/editors/data-marketplace.tsx): { publishStatus }
 *          (Draft/Published/Deprecated toggle) and the marketplace metadata
 *          fields { domain, productType, owner, sla, glossaryTerms[], CDEs[] }.
 *          Flipping publishStatus Draft → Published is what makes a product
 *          appear in consumer search; the re-save re-mirrors it into the
 *          loom-data-products AI Search index.
 *     Returns { ok, item, doc, product, patched } (+ ETag). Optimistic
 *     concurrency: an `If-Match` header conditions the replace; a stale ETag
 *     (concurrent write) returns HTTP 409 instead of clobbering.
 *
 *   DELETE /api/data-products/[id]  — F13 precondition-gated delete of the
 *     Cosmos doc. Preconditions mirror the Microsoft Purview Unified Catalog
 *     "Delete data products" procedure
 *     (https://learn.microsoft.com/purview/unified-catalog-data-products-create-manage):
 *       1. lifecycleStatus must be 'Draft' or 'Expired' (NOT 'Published').
 *       2. Zero data assets attached  (state.datasets empty).
 *       3. Zero glossary terms linked  (state.glossaryLinks empty).
 *       4. Zero open access requests   (no audit-log `access-requested` rows).
 *     Only when ALL four hold may the data product be deleted. The Cosmos delete
 *     is authoritative; Purview Unified Catalog cleanup is best-effort — on the
 *     deployed CLASSIC Data Map account it honestly gates and never blocks the
 *     Cosmos delete, per .claude/rules/no-vaporware.md.
 *     DELETE : 200 { ok, workspaceId, purviewDeleted, purviewNote? }
 *              422 { ok:false, error, code:'precondition_failed', blockers, current }
 *              401 unauthenticated · 404 not found · 500 unexpected.
 */

import { NextRequest, NextResponse } from 'next/server';
import { type SessionPayload } from '@/lib/auth/session';
import { authorizeWorkspace } from '@/lib/auth/workspace-guard';
import {
  itemsContainer,
  accessRequestsContainer,
  auditLogContainer,
} from '@/lib/azure/cosmos-client';
import {
  upsertDataProductDoc, deleteDataProductDoc, docForDataProduct,
} from '@/lib/azure/loom-data-products-search';
import { deleteOwnedItem, loadOwnedItem as loadOwnedItemByType } from '../../items/_lib/item-crud';
import { evaluateContractGate, resolveContractTable } from '@/lib/dataproducts/contract-gate';
import { readCertificationDq } from '@/lib/dataproducts/certification-dq';
import { resolveOwnerTenantId, resolveDataProductDocTenant } from '@/lib/dataproducts/owner-tenant';
import type { DataContract } from '@/lib/dataproducts/contract';
import {
  deleteDataProductBestEffort,
  PurviewUnifiedCatalogGateError,
  PurviewNotConfiguredError,
} from '@/lib/azure/purview-client';
import { PUBLISH_STATUSES, type PublishStatus } from '@/lib/azure/loom-data-products-search';
import type { WorkspaceItem } from '@/lib/types/workspace';
import { isUpdateFrequency, sanitizeExternalLinks } from '@/lib/dataproducts/attributes';
import { sanitizeContract } from '@/lib/dataproducts/contract';
import type { DataProductDoc as EditDoc } from '@/lib/dataproducts/edit-model';
import type {
  DataProductDoc, DataProductOwner, DataProductCustomAttribute,
  DataProductLink, DataProductAsset,
} from '@/lib/types/data-product';
import {
  resolveLifecycleState, setLifecycleState, toStatus, type LifecycleState,
} from '@/lib/dataproducts/lifecycle';
import { sanitizePorts, portsSummary } from '@/lib/dataproducts/ports';
import { resolveDiscoveryAccess, NOT_FOUND } from '@/lib/dataproducts/discoverability';
import { apiError } from '@/lib/api/respond';
import { recordListingView } from '@/lib/marketplace/listing-analytics';
import { withSession } from '@/lib/api/route-toolkit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ITEM_TYPE = 'data-product';

function err(error: string, status: number, code?: string) {
  return apiError(error, status, code === undefined ? undefined : { code });
}

/** Cosmos stamps `_etag` on every read; it isn't on the WorkspaceItem type. */
type WithEtag = WorkspaceItem & { _etag?: string };

/** A stored owner can be a plain string or the rich { id, upn, displayName, label }. */
type OwnerRecord = string | { id?: string; upn?: string; displayName?: string; label?: string };

function ownerToString(o: OwnerRecord): string {
  if (typeof o === 'string') return o;
  return (o?.upn || o?.displayName || o?.id || '').toString();
}

/** Stable identity key for an owner record (id → upn → displayName → string). */
function ownerKey(o: OwnerRecord): string {
  if (typeof o === 'string') return o;
  return (o?.id || o?.upn || o?.displayName || '').toString();
}

/** Coerce a comma/semicolon/newline-delimited string or array to a clean string[]. */
function asArray(v: unknown): string[] {
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean);
  if (typeof v === 'string') return v.split(/[,;\n]/).map((x) => x.trim()).filter(Boolean);
  return [];
}

/**
 * Merge incoming owners onto stored owner records. DP-17: the edit dialog now
 * sends the people-picker's rich `{ id, upn, displayName }` records; legacy
 * callers may still send plain strings. A rich record is kept verbatim (so a
 * resolved UPN + display name persist without comma parsing); a bare string is
 * matched against an existing rich record (preserving its contact label) or
 * becomes `{ upn, displayName }`.
 */
function mergeOwners(incoming: Array<string | OwnerRecord>, existing: unknown): OwnerRecord[] {
  const existArr: OwnerRecord[] = Array.isArray(existing) ? (existing as OwnerRecord[]) : [];
  return incoming.map((o) => {
    if (o && typeof o === 'object') {
      // Rich record from the people-picker — reuse an existing record's label
      // when the same principal is already an owner.
      const key = o.id || o.upn || o.displayName;
      const match = existArr.find(
        (e) => e && typeof e === 'object' && key !== undefined &&
          (e.id === key || e.upn === key || e.displayName === key),
      );
      const label = (match && typeof match === 'object' ? match.label : undefined) ?? o.label;
      return { ...(label ? { label } : {}), id: o.id, upn: o.upn, displayName: o.displayName };
    }
    const s = String(o);
    const match = existArr.find(
      (e) => e && typeof e === 'object' && (e.upn === s || e.displayName === s || e.id === s),
    );
    return match ?? { upn: s, displayName: s };
  });
}

/**
 * Apply { <ownerKey>: <label> } from the F3 owner details page onto the stored
 * owner records, promoting plain-string owners to rich records so they can hold
 * a label. Owners whose key isn't in the map are left untouched.
 */
function applyOwnerLabels(existing: unknown, labels: Record<string, string>): OwnerRecord[] {
  const existArr: OwnerRecord[] = Array.isArray(existing) ? (existing as OwnerRecord[]) : [];
  return existArr.map((o) => {
    const key = ownerKey(o);
    if (!Object.prototype.hasOwnProperty.call(labels, key)) return o;
    const label = String(labels[key] ?? '').trim() || undefined;
    if (typeof o === 'string') return { id: o, upn: o, displayName: o, label };
    return { ...o, label };
  });
}

/** Project a WorkspaceItem to the editable EditDoc the edit dialog reads.
 *  DP-17: owners are returned as the rich `{id,upn,displayName}` shape the
 *  people-picker binds (falling back to the singular `state.owner` for legacy
 *  records). DP-1: `status` is the ONE canonical lifecycle resolved from
 *  whichever legacy field carries it, so the dialog never shows a stale badge. */
function toDoc(item: WithEtag): EditDoc {
  const st = (item.state ?? {}) as Record<string, unknown>;
  const ownerRecords: OwnerRecord[] = Array.isArray(st.owners) ? (st.owners as OwnerRecord[]) : [];
  const richOwners = ownerRecords.map((o) =>
    typeof o === 'string'
      ? { id: o, upn: o, displayName: o }
      : { id: o.id, upn: o.upn, displayName: o.displayName, label: o.label },
  );
  if (richOwners.length === 0 && typeof st.owner === 'string' && st.owner.trim()) {
    const s = st.owner.trim();
    richOwners.push({ id: s, upn: s, displayName: s });
  }
  return {
    id: item.id,
    governanceDomainId: (st.governanceDomainId as string) ?? '',
    name: item.displayName,
    description: item.description ?? '',
    type: st.type as string | undefined,
    audience: Array.isArray(st.audience) ? (st.audience as string[]) : [],
    owners: richOwners,
    endorsed: !!st.endorsed,
    useCase: (st.useCase as string) ?? '',
    customAttributes: (st.customAttributes as EditDoc['customAttributes']) ?? {},
    status: toStatus(resolveLifecycleState(st)),
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    createdBy: item.createdBy,
    _etag: item._etag,
  };
}

/** Project stored owner records to the rich DataProductOwner shape (F3 view).
 *  Falls back to the singular `state.owner` (the create-form "Owner (email)"
 *  field) when no `owners[]` array is present, so an owner entered at create
 *  time surfaces in the read-view's Owner contacts instead of "No owners". */
function toProductOwners(existing: unknown, singularFallback?: unknown): DataProductOwner[] {
  const arr: OwnerRecord[] = Array.isArray(existing) ? (existing as OwnerRecord[]) : [];
  if (arr.length === 0 && typeof singularFallback === 'string' && singularFallback.trim()) {
    const s = singularFallback.trim();
    return [{ id: s, upn: s, displayName: s }];
  }
  return arr.map((o) => {
    if (typeof o === 'string') return { id: o, upn: o, displayName: o };
    return { id: ownerKey(o), upn: o.upn, displayName: o.displayName, label: o.label };
  });
}

/** Normalise stored custom attributes (array OR record) to the F3 array shape. */
function toCustomAttributes(raw: unknown): DataProductCustomAttribute[] {
  if (Array.isArray(raw)) {
    return raw
      .filter((a) => a && typeof a === 'object')
      .map((a: any) => ({
        groupName: String(a.groupName ?? ''),
        name: String(a.name ?? ''),
        value: a.value ?? null,
      }));
  }
  if (raw && typeof raw === 'object') {
    return Object.entries(raw as Record<string, unknown>).map(([name, value]) => ({
      groupName: '',
      name,
      value: (value ?? null) as DataProductCustomAttribute['value'],
    }));
  }
  return [];
}

function toLinks(raw: unknown): DataProductLink[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw
    .filter((l) => l && typeof l === 'object' && (l as any).url)
    .map((l: any) => ({ label: String(l.label ?? l.url), url: String(l.url), assetId: l.assetId }));
}

/**
 * Fold a bundle-installed product's `state.content` (DataProductContent —
 * datasets/glossary/owner/endorsement per content-bundles/types.ts) into the
 * details projection so an app-installed data product renders its owner + data
 * assets on the Details page instead of an empty shell (DP-1 projection parity).
 * The record's own top-level fields always win; content only fills gaps.
 */
function contentFold(st: Record<string, unknown>): { owner?: string; dataAssets?: DataProductAsset[]; endorsed?: boolean } {
  const content = st.content as any;
  if (!content || content.kind !== 'data-product') return {};
  const owner = content.owner
    ? (content.owner.email ? `${content.owner.name} <${content.owner.email}>` : (content.owner.name || undefined))
    : undefined;
  const dataAssets: DataProductAsset[] | undefined = Array.isArray(content.datasets)
    ? content.datasets.map((d: any) => ({ guid: String(d.id || d.name), name: String(d.name), typeName: 'fabric_data_product' }))
    : undefined;
  const endorsed = content.endorsement ? content.endorsement === 'certified' : undefined;
  return { owner, dataAssets, endorsed };
}

/** Project a WorkspaceItem to the owner details (F3) DataProductDoc. */
function itemToProduct(item: WithEtag, tenantId: string | null): DataProductDoc {
  const st = (item.state ?? {}) as Record<string, unknown>;
  const folded = contentFold(st);
  const existingAssets = Array.isArray(st.dataAssets)
    ? (st.dataAssets as DataProductAsset[])
    : undefined;
  return {
    id: item.id,
    tenantId: tenantId ?? '',
    governanceDomainId: (st.governanceDomainId as string) ?? '',
    governanceDomainName: st.governanceDomainName as string | undefined,
    name: item.displayName,
    description: item.description ?? '',
    useCase: (st.useCase as string) ?? undefined,
    type: st.type as string | undefined,
    audience: Array.isArray(st.audience) ? (st.audience as string[]) : undefined,
    // DP-1: ONE canonical lifecycle → the details badge no longer stays "Draft"
    // after a ribbon/marketplace Publish that wrote a different legacy field.
    status: toStatus(resolveLifecycleState(st)),
    endorsed: st.endorsed !== undefined ? !!st.endorsed : (folded.endorsed ?? false),
    updateFrequency: st.updateFrequency as string | undefined,
    owners: toProductOwners(st.owners, st.owner ?? folded.owner),
    customAttributes: toCustomAttributes(st.customAttributes),
    termsOfUse: toLinks(st.termsOfUse),
    documentation: toLinks(st.documentation),
    dataAssets: existingAssets && existingAssets.length ? existingAssets : folded.dataAssets,
    contract: (st.contract && typeof st.contract === 'object' && !Array.isArray(st.contract))
      ? (st.contract as DataProductDoc['contract'])
      : undefined,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    _etag: item._etag,
  };
}

/**
 * The CATALOG projection of an item — what a caller admitted by discovery
 * (published/deprecated + confirmed same tenant) but NOT authorized on the
 * owning workspace may see of the raw record.
 *
 * An ALLOWLIST, deliberately, and not a `delete item.state.ports` denylist: the
 * disclosure this closes (#3580) arrived because `state` is an open bag that
 * grew a port `ref` — an `abfss://` / Synapse / ADX infrastructure ADDRESS —
 * long after the route decided to return the whole record. A denylist would have
 * to be edited every time `state` grows a field; this excludes new fields by
 * default and its omissions are visible in one screen.
 *
 * WHY IT IS NOT JUST `displayName`. The first cut kept ONLY `state.displayName`,
 * and review measured what that does to the surface it was meant to protect:
 * `ConsumerDataProductDetail` (`lib/editors/data-product-detail.tsx`) reads
 * `state.description/domain/owner/sla/certified/purviewDataProductId` for its
 * Overview grid and `state.contract` / `state.datasets` / `state.glossaryLinks`
 * for three whole tabs. With `{displayName}` a discoverable non-member got an
 * Overview of em-dashes and an empty Contract tab — "a tab that exists and
 * renders empty", which `ux-baseline.md` forbids — so the redaction traded a
 * disclosure for the broken surface it claimed to be avoiding.
 *
 * EVERY KEY BELOW, AND WHY IT IS SAFE TO SHOW THIS CALLER:
 *
 *   displayName, description, domain, owner, certified, contract
 *     ALREADY DISCLOSED ON THIS SAME RESPONSE via `product`
 *     (`itemToProduct` returns description, governanceDomainName, owners,
 *     endorsed and contract to this exact branch). Adding them to `state` moves
 *     no new byte to the caller; it only stops the component reading the copy
 *     that was blanked.
 *   sla
 *     NEW here, and named as new: a service-level string the catalog exists to
 *     publish. No address, no identifier, no credential.
 *   datasets, glossaryLinks
 *     REDACTED, not passed through. `DataProductDataset` carries
 *     `qualifiedName` — for an ADLS asset that IS the `abfss://` address #3580
 *     is about — and a `guid`. The table renders only name / typeName /
 *     classifications (`qualifiedName` and `guid` are React keys), and the
 *     glossary renders only `name`, so only those fields are projected.
 *
 *   purviewDataProductId
 *     PROJECTED, and this REVERSES an earlier cut of this same change — the
 *     reversal is the point, so it is recorded rather than quietly applied.
 *
 *     It was withheld, and the justification written here was that "the spec
 *     next to this route asserts it, so withholding it is a standing decision of
 *     this codebase". That was FALSE, and it was false in the specific way R7
 *     forbids: the only assertion in the console was the one THIS change had
 *     just written (`[id]/__tests__/route.test.ts`), so the comment cited its own
 *     new test back as pre-existing precedent. Measured across every spec in the
 *     console, the field is RETURNED to callers elsewhere —
 *     `app/api/items/__tests__/data-product-register-purview.test.ts` asserts
 *     `j.purviewDataProductId === 'pv-9999'` on the register response.
 *
 *     What withholding it actually bought was a NEW user-facing false sentence:
 *     `ConsumerDataProductDetail` renders `state.purviewDataProductId ?
 *     'Registered <guid>' : 'Not registered with the unified catalog'`
 *     (data-product-detail.tsx, Overview grid), so a REGISTERED product told
 *     every catalog reader it was not registered. Trading one R7 violation for
 *     another is not a redaction.
 *
 *     WHY IT IS SAFE HERE, NARROWLY. It is a Purview Unified Catalog data-product
 *     GUID — an opaque identifier for the catalog entry of a product this caller
 *     is already permitted to discover, in this caller's OWN Entra tenant, and
 *     only when it is published or deprecated. It is not an address: no host, no
 *     container, no schema, no database. Reading anything through it still
 *     requires Purview data-plane authorization the console never delegates. That
 *     is the whole difference between it and a port `ref` or a dataset
 *     `qualifiedName`, both of which stay redacted above.
 *
 *     THE ALTERNATIVE WAS CONSIDERED AND IS WORSE FROM HERE. Projecting a boolean
 *     marker instead only removes the false sentence if the COMPONENT reads the
 *     marker, and `lib/editors/data-product-detail.tsx` is outside this change's
 *     ownership — so that option ships the false sentence anyway and calls it a
 *     fix. Rendering "not shown at catalog scope" in the component remains the
 *     nicer end state and is a follow-up in that file, not a precondition for
 *     this one being honest.
 *
 * STILL EXCLUDED, and this is the point of the file: `state.ports` (and its
 * `ref`s), `state.content`, `state.bundle`, `state.lastRegisteredAt`, and every
 * key `state` grows after today.
 */
/**
 * The CATALOG projection of the MARKETPLACE doc — the second half of the same
 * decision, and the one the first cut missed.
 *
 * WHY THIS EXISTS. `item` was projected and `product` was not, on a response
 * that returns BOTH. `itemToProduct` reads `state.dataAssets` and hands it
 * straight out (`st.dataAssets as DataProductAsset[]`), and that cast does not
 * describe what is actually stored: `[id]/assets/route.ts` persists
 * `{ guid, name, qualifiedName, entityType, addedAt }` (see `DataAssetRef` in
 * `[id]/assets/asset-helpers.ts`), so the excess keys survive the cast and the
 * serializer. For an ADLS asset `qualifiedName` IS the `abfss://` address — the
 * exact class of value #3580 is about — so the redaction on `item.state.datasets`
 * was being undone one field over on the same JSON body. Measured before the
 * fix: adding `state.dataAssets` to the spec fixture turned THREE assertions red,
 * including the two pre-existing `not.toContain('abfss://')` ones, which is the
 * tell that the assertions were right and the FIXTURE could not reach the lie.
 *
 * WHAT IS KEPT. `name` and the type name — what the marketplace/Assets count and
 * list render — so this does not repeat the earlier mistake of trading a
 * disclosure for a blank surface. No console component reads
 * `product.dataAssets[].guid` or `.qualifiedName` (the create wizard reads
 * `.length`; the owner editor reads `state.dataAssets`, which this branch never
 * returns).
 *
 * WHAT IS NOT REDACTED HERE, AND WHY. Every other `state`-sourced field on the
 * doc — `governanceDomainName`, `useCase`, `audience`, `owners`,
 * `customAttributes`, `termsOfUse`/`documentation` links, `contract` — is
 * operator-authored catalog metadata that the marketplace list already publishes
 * to the same readers. `dataAssets[].qualifiedName` is the only field on the doc
 * the PLATFORM writes from an infrastructure address.
 */
type CatalogAsset = { name: string; typeName?: string; entityType?: string };
function catalogProductProjection(doc: DataProductDoc): Omit<DataProductDoc, 'dataAssets'> & { dataAssets?: CatalogAsset[] } {
  const { dataAssets, ...rest } = doc;
  if (!Array.isArray(dataAssets)) return rest;
  return {
    ...rest,
    dataAssets: dataAssets.map((a) => {
      const raw = a as unknown as Record<string, unknown>;
      return {
        name: typeof raw.name === 'string' ? raw.name : '',
        ...(typeof raw.typeName === 'string' ? { typeName: raw.typeName } : {}),
        ...(typeof raw.entityType === 'string' ? { entityType: raw.entityType } : {}),
      };
    }),
  };
}

function catalogItemProjection(item: WithEtag): Partial<WorkspaceItem> {
  const st = (item.state ?? {}) as Record<string, unknown>;
  const str = (k: string): string | undefined => (typeof st[k] === 'string' ? (st[k] as string) : undefined);
  const state: Record<string, unknown> = {};
  for (const k of ['displayName', 'description', 'domain', 'owner', 'sla', 'purviewDataProductId']) {
    const v = str(k);
    if (v !== undefined) state[k] = v;
  }
  if (typeof st.certified === 'boolean') state.certified = st.certified;
  if (st.contract && typeof st.contract === 'object' && !Array.isArray(st.contract)) state.contract = st.contract;
  if (Array.isArray(st.datasets)) {
    state.datasets = (st.datasets as Record<string, unknown>[]).map((d) => ({
      name: typeof d?.name === 'string' ? d.name : '',
      ...(typeof d?.typeName === 'string' ? { typeName: d.typeName } : {}),
      ...(Array.isArray(d?.classifications)
        ? { classifications: (d.classifications as unknown[]).filter((c): c is string => typeof c === 'string') }
        : {}),
    }));
  }
  if (Array.isArray(st.glossaryLinks)) {
    state.glossaryLinks = (st.glossaryLinks as Record<string, unknown>[])
      .map((g) => ({ name: typeof g?.name === 'string' ? g.name : '' }));
  }
  return {
    id: item.id,
    itemType: item.itemType,
    workspaceId: item.workspaceId,
    displayName: item.displayName,
    description: item.description,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    state,
  } as Partial<WorkspaceItem>;
}

/**
 * Find the data-product item by id+itemType (cross-partition). NOT authorization
 * — every caller of this MUST then run `resolveDiscoveryAccess`. It was the
 * absence of that second step, not this query, that made GET a cross-tenant read
 * (#3580); the query is deliberately unscoped because the discovery model admits
 * readers from outside the owning workspace and the scoping decision is the
 * shared one in `lib/dataproducts/discoverability.ts`.
 */
async function findItem(itemId: string): Promise<WithEtag | null> {
  const items = await itemsContainer();
  const { resources } = await items.items
    .query<WithEtag>({
      query: 'SELECT * FROM c WHERE c.id = @id AND c.itemType = @t',
      parameters: [
        { name: '@id', value: itemId },
        { name: '@t', value: ITEM_TYPE },
      ],
    })
    .fetchAll();
  return resources[0] ?? null;
}

/** The owning workspace's tenantId (best-effort) for the isOwner flag. ONE shared
 *  implementation with every DQ measure site — see lib/dataproducts/owner-tenant.ts
 *  for why the caller's oid is never a substitute for it. */

/**
 * Load the data product and AUTHORIZE the caller to mutate it.
 *
 * Was an owner-only partition point read —
 * `workspacesContainer().item(item.workspaceId, callerOid)` plus
 * `resource.tenantId !== tenantId` — which is the shape #2947 ratchets out. The
 * `workspaces` container is partitioned on `/tenantId` and `Workspace.tenantId`
 * holds the workspace CREATOR's oid, so that read can only ever answer "did this
 * caller CREATE the workspace", never "may this caller ACCESS it". A tenant
 * admin or a write-capable shared-ACL member was refused: for PATCH that is a
 * live defect, because PATCH replaces the Cosmos doc directly and this function
 * IS its authorization. (DELETE also re-checks through `deleteOwnedItem`, whose
 * access ladder already admitted those callers — so the two disagreed.)
 *
 * Now the canonical ladder: owner → tenant admin → write-capable ACL member.
 * WRITE-scoped deliberately — `allowReadRoles` is NOT passed, so a read-only
 * Viewer can never mutate through it. 404-not-403 is preserved via the caller's
 * own wording, so nothing leaks and no error string changes.
 *
 * This is the same ownership-vs-access confusion that produced the wrong-tenant
 * DQ measurement in this PR (lib/dataproducts/owner-tenant.ts), one layer down.
 */
async function loadWritableItem(itemId: string, session: SessionPayload): Promise<WithEtag | null> {
  const item = await findItem(itemId);
  if (!item) return null;
  const denied = await authorizeWorkspace(session, item.workspaceId);
  if (denied) return null;
  return item;
}

/** Real count of approved subscribers (access-requests). Best-effort → 0. */
async function countSubscribers(dataProductId: string): Promise<number> {
  try {
    const ar = await accessRequestsContainer();
    const { resources } = await ar.items
      .query<{ id: string }>({
        query: 'SELECT c.id FROM c WHERE c.dataProductId = @id AND c.status = "approved"',
        parameters: [{ name: '@id', value: dataProductId }],
      })
      .fetchAll();
    return resources.length;
  } catch {
    return 0;
  }
}

interface DeletePreconditions {
  statusAllowed: boolean;
  datasetsEmpty: boolean;
  glossaryEmpty: boolean;
  noOpenAccessRequests: boolean;
  canDelete: boolean;
}
interface DeleteCurrent {
  lifecycleStatus: string;
  datasetCount: number;
  glossaryCount: number;
  openAccessRequestCount: number;
}

/**
 * Resolve the four destructive-delete preconditions (F13) from an already-loaded
 * item. Shared by the GET preflight and the DELETE enforcement so the checks can
 * never drift apart.
 */
async function computePreconditions(
  item: WithEtag,
  id: string,
): Promise<{ preconditions: DeletePreconditions; current: DeleteCurrent }> {
  const state = (item.state || {}) as Record<string, unknown>;
  const lifecycleStatus = (state.lifecycleStatus as string) || 'DRAFT';
  const datasets = Array.isArray(state.datasets) ? state.datasets : [];
  const glossaryLinks = Array.isArray(state.glossaryLinks) ? state.glossaryLinks : [];

  // Single-partition aggregate on audit-log (PK = /itemId) — counts the open
  // access requests recorded by POST /api/catalog/request-access. There is no
  // resolution tracking today, so every such row counts as "open".
  let openAccessRequestCount = 0;
  try {
    const audit = await auditLogContainer();
    const { resources: counts } = await audit.items
      .query<number>(
        {
          query: 'SELECT VALUE COUNT(1) FROM c WHERE c.action = @a',
          parameters: [{ name: '@a', value: 'access-requested' }],
        },
        { partitionKey: id },
      )
      .fetchAll();
    openAccessRequestCount = Number(counts?.[0] ?? 0);
  } catch {
    // Audit container is best-effort; absence of rows means zero open requests.
    openAccessRequestCount = 0;
  }

  const statusAllowed = lifecycleStatus !== 'PUBLISHED';
  const datasetsEmpty = datasets.length === 0;
  const glossaryEmpty = glossaryLinks.length === 0;
  const noOpenAccessRequests = openAccessRequestCount === 0;
  const canDelete = statusAllowed && datasetsEmpty && glossaryEmpty && noOpenAccessRequests;

  return {
    preconditions: { statusAllowed, datasetsEmpty, glossaryEmpty, noOpenAccessRequests, canDelete },
    current: {
      lifecycleStatus,
      datasetCount: datasets.length,
      glossaryCount: glossaryLinks.length,
      openAccessRequestCount,
    },
  };
}

export const GET = withSession<{ id: string }>(async (_req: NextRequest, { session, params }) => {
  const { id } = params;
  try {
    const item = await findItem(id);
    if (!item) return err(NOT_FOUND, 404, 'not_found');
    // #3580 — the discovery decision, shared with [id]/ports. 'denied' is worded
    // identically to "no such product" so this is not an existence oracle.
    const access = await resolveDiscoveryAccess(session, item);
    if (access === 'denied') return err(NOT_FOUND, 404, 'not_found');
    const ownerTenantId = await resolveOwnerTenantId(item.workspaceId);
    const isOwner = ownerTenantId !== null && ownerTenantId === session.claims.oid;
    // W18 — count a real consumer view (owner self-views excluded so the
    // publisher-analytics number reflects genuine demand). Fire-and-forget.
    if (!isOwner) void recordListingView(id);

    if (access === 'discoverable') {
      // CATALOG READER. Not a member of the owning workspace; admitted only
      // because the product is published/deprecated in this caller's own tenant.
      // BOTH projections, not one: `item` is field-allowlisted AND `product` has
      // its `dataAssets[].qualifiedName`/`guid` removed. Returning a projected
      // `item` next to a raw `product` is how the first cut of this branch left
      // the same `abfss://` address on the response it was redacting.
      // No `doc`, no destructive-delete preconditions, no subscriber/DQ
      // internals. `isOwner` is false by construction here: a 'member' would not
      // be on this branch.
      return NextResponse.json({
        ok: true,
        item: catalogItemProjection(item),
        product: catalogProductProjection(itemToProduct(item, ownerTenantId)),
        ownerTenantId,
        isOwner: false,
        displayName: item.displayName,
        workspaceId: item.workspaceId,
      });
    }

    const [subscriberCount, gates] = await Promise.all([
      countSubscribers(id),
      computePreconditions(item, id),
    ]);
    // PURE read of the last persisted measurement. This GET takes any product id
    // the caller can discover, so executing the tenant's DQ rules here (one live
    // ADX query PER RULE, unbounded) let a user amplify a Cosmos point-read into
    // serial KQL fan-out — #3493. Measurement happens on the owner-gated writes
    // that persist it.
    const { dqScore, dqGate, dqGateId, dqMissing, measuredAt, stale } = readCertificationDq(item);
    return NextResponse.json(
      {
        ok: true,
        item,
        doc: toDoc(item),
        // Marketplace-shape projection so lib/editors/data-marketplace.tsx can
        // read a single product the same way it reads the list (state-based).
        product: itemToProduct(item, ownerTenantId),
        ownerTenantId,
        isOwner,
        dqScore,
        dqGate,
        dqGateId,
        dqMissing,
        dqMeasuredAt: measuredAt,
        dqStale: stale,
        subscriberCount,
        displayName: item.displayName,
        workspaceId: item.workspaceId,
        preconditions: gates.preconditions,
        current: gates.current,
      },
      { headers: { ETag: item._etag ?? '' } },
    );
  } catch (e: any) {
    return err(e?.message || 'Failed to fetch data product', 500, 'cosmos_error');
  }
});

/**
 * Merge only the recognised fields. Each is independently optional so the client
 * sends just what it changed. Validation rejects bad shapes so the Cosmos doc
 * never holds an invalid frequency / malformed link. Owner-only: loads the item
 * via the tenant-scoped path, so a consumer (non-owner) gets 404 and can't write.
 */
export const PATCH = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {
  const { id } = params;

  let body: any;
  try {
    body = await req.json();
  } catch {
    return err('Invalid JSON', 400, 'bad_json');
  }
  if (!body || typeof body !== 'object') return err('Body must be an object', 400, 'bad_body');

  // The marketplace editor (data-marketplace.tsx) may nest its metadata under a
  // `state` object; the Purview callers send fields at the top level. Flatten a
  // nested `state` onto the body so both shapes hit the same field handlers.
  if (body.state && typeof body.state === 'object' && !Array.isArray(body.state)) {
    const { state, ...rest } = body;
    body = { ...state, ...rest };
  }

  // state-level partial patch (set undefined → delete key); collected logical
  // field names for the edit-dialog success message + onSaved.
  const statePatch: Record<string, unknown> = {};
  const patched: string[] = [];
  let nextDisplayName: string | undefined;
  let nextDescription: string | undefined;

  // ---- F5/F11 attribute right-rail fields ----------------------------------
  if ('updateFrequency' in body) {
    if (body.updateFrequency === null || body.updateFrequency === '') {
      statePatch.updateFrequency = undefined;
    } else if (isUpdateFrequency(body.updateFrequency)) {
      statePatch.updateFrequency = body.updateFrequency;
    } else {
      return err('updateFrequency must be one of the supported values', 400, 'bad_frequency');
    }
    patched.push('updateFrequency');
  }
  if ('termsOfUse' in body) {
    const links = sanitizeExternalLinks(body.termsOfUse);
    if (!links) return err('termsOfUse must be an array of { label, url, assetId? }', 400, 'bad_terms');
    statePatch.termsOfUse = links;
    patched.push('termsOfUse');
  }
  if ('documentation' in body) {
    const links = sanitizeExternalLinks(body.documentation);
    if (!links) return err('documentation must be an array of { label, url, assetId? }', 400, 'bad_docs');
    statePatch.documentation = links;
    patched.push('documentation');
  }

  // ---- Data contract (schema + SLOs + quality expectations) ----------------
  if ('contract' in body) {
    if (body.contract === null) {
      statePatch.contract = undefined; // explicit clear
    } else {
      const contract = sanitizeContract(body.contract);
      if (!contract) return err('contract must be a { version?, schema[], slo{}, quality[] } object', 400, 'bad_contract');
      statePatch.contract = contract;
    }
    patched.push('contract');
  }

  // ---- Marketplace editor fields (data-marketplace.tsx) --------------------
  // DP-1: a publishStatus change is a LIFECYCLE change — route it through the
  // one canonical mutator (applied after the merge) so the canonical
  // `lifecycleState` and the whole legacy trio move together (publish-here is
  // publish-there), rather than writing publishStatus in isolation.
  let nextLifecycle: LifecycleState | undefined;
  if ('publishStatus' in body) {
    const ps = String(body.publishStatus) as PublishStatus;
    const valid: PublishStatus = PUBLISH_STATUSES.includes(ps) ? ps : 'Draft';
    nextLifecycle = valid === 'Published' ? 'published' : valid === 'Deprecated' ? 'deprecated' : 'draft';
    patched.push('publishStatus');
  }
  if ('domain' in body) {
    statePatch.domain = body.domain ? String(body.domain) : undefined;
    patched.push('domain');
  }
  if ('productType' in body) {
    statePatch.productType = body.productType ? String(body.productType) : undefined;
    patched.push('productType');
  }
  if ('owner' in body) {
    statePatch.owner = body.owner ? String(body.owner) : undefined;
    patched.push('owner');
  }
  if ('sla' in body) {
    statePatch.sla = body.sla ? String(body.sla) : undefined;
    patched.push('sla');
  }
  if ('glossaryTerms' in body) {
    statePatch.glossaryTerms = asArray(body.glossaryTerms);
    patched.push('glossaryTerms');
  }
  if ('CDEs' in body) {
    statePatch.CDEs = asArray(body.CDEs);
    patched.push('CDEs');
  }

  // ---- DP-3 guided-wizard fields (template provenance + access model) ------
  if ('templateSlug' in body) {
    statePatch.templateSlug = body.templateSlug ? String(body.templateSlug) : undefined;
    patched.push('templateSlug');
  }
  // accessModel drives the subscribe flow (governed | self-serve | request);
  // a structured dropdown value, never freeform.
  if ('accessModel' in body) {
    const AM = ['governed', 'self-serve', 'request'];
    const am = body.accessModel ? String(body.accessModel) : undefined;
    if (am !== undefined && !AM.includes(am)) return err(`accessModel must be one of ${AM.join(', ')}`, 400, 'bad_access_model');
    statePatch.accessModel = am;
    patched.push('accessModel');
  }
  // ---- DP-8 — the structured input/output/management ports model -----------
  // Supersedes DP-3's flat ports declaration. Accepts either the structured
  // object or the legacy flat array (DP-3 wizard); sanitizePorts normalizes +
  // constrains kinds per direction (no freeform).
  if ('ports' in body) {
    if (body.ports === null) statePatch.ports = undefined;
    else {
      const model = sanitizePorts(body.ports);
      statePatch.ports = portsSummary(model).total > 0 ? model : undefined;
    }
    patched.push('ports');
  }

  // ---- F4 edit-dialog fields (Basic / Business / Custom) -------------------
  if ('name' in body) {
    if (typeof body.name !== 'string' || !body.name.trim()) {
      return err('name must be a non-empty string', 400, 'bad_name');
    }
    nextDisplayName = body.name.trim();
    patched.push('name');
  }
  if ('displayName' in body && !('name' in body)) {
    if (typeof body.displayName !== 'string' || !body.displayName.trim()) {
      return err('displayName must be a non-empty string', 400, 'bad_name');
    }
    nextDisplayName = body.displayName.trim();
    patched.push('name');
  }
  if ('description' in body) {
    if (typeof body.description !== 'string') return err('description must be a string', 400, 'bad_desc');
    nextDescription = body.description;
    patched.push('description');
  }
  if ('type' in body) {
    if (body.type !== undefined && body.type !== null && typeof body.type !== 'string') {
      return err('type must be a string', 400, 'bad_type');
    }
    statePatch.type = body.type || undefined;
    patched.push('type');
  }
  if ('audience' in body) {
    if (!Array.isArray(body.audience) || body.audience.some((a: unknown) => typeof a !== 'string')) {
      return err('audience must be an array of strings', 400, 'bad_audience');
    }
    statePatch.audience = body.audience;
    patched.push('audience');
  }
  if ('endorsed' in body) {
    if (typeof body.endorsed !== 'boolean') return err('endorsed must be a boolean', 400, 'bad_endorsed');
    statePatch.endorsed = body.endorsed;
    patched.push('endorsed');
  }
  if ('governanceDomainId' in body) {
    if (body.governanceDomainId !== undefined && body.governanceDomainId !== null && typeof body.governanceDomainId !== 'string') {
      return err('governanceDomainId must be a string', 400, 'bad_domain');
    }
    statePatch.governanceDomainId = body.governanceDomainId || null;
    patched.push('governanceDomainId');
  }
  if ('useCase' in body) {
    if (typeof body.useCase !== 'string') return err('useCase must be a string', 400, 'bad_usecase');
    statePatch.useCase = body.useCase;
    patched.push('useCase');
  }
  if ('customAttributes' in body) {
    if (!body.customAttributes || typeof body.customAttributes !== 'object') {
      return err('customAttributes must be an object or array', 400, 'bad_custom');
    }
    statePatch.customAttributes = body.customAttributes;
    patched.push('customAttributes');
  }
  // owners handled after the item loads (needs the existing records to merge).
  // DP-17: the people-picker sends rich `{id?,upn?,displayName?}` records; a
  // legacy caller may send plain strings. Accept either.
  const ownersProvided = 'owners' in body;
  const ownerShapeOk = (o: unknown): boolean =>
    typeof o === 'string' || (!!o && typeof o === 'object' && !Array.isArray(o));
  if (ownersProvided && (!Array.isArray(body.owners) || body.owners.some((o: unknown) => !ownerShapeOk(o)))) {
    return err('owners must be an array of strings or { id?, upn?, displayName? } records', 400, 'bad_owners');
  }
  // F3 owner details page — per-owner contact labels.
  const ownerLabelsProvided = 'ownerLabels' in body;
  if (
    ownerLabelsProvided &&
    (!body.ownerLabels || typeof body.ownerLabels !== 'object' || Array.isArray(body.ownerLabels))
  ) {
    return err('ownerLabels must be an object of { <ownerKey>: <label> }', 400, 'bad_owner_labels');
  }

  if (
    patched.length === 0 &&
    !ownersProvided &&
    !ownerLabelsProvided &&
    nextDisplayName === undefined &&
    nextDescription === undefined
  ) {
    return err('No recognised fields to update', 400, 'no_fields');
  }

  try {
    const item = await loadWritableItem(id, session);
    if (!item) return err('Data product not found', 404, 'not_found');

    let mergedState: Record<string, unknown> = { ...(item.state ?? {}) };
    for (const [k, v] of Object.entries(statePatch)) {
      if (v === undefined) delete mergedState[k];
      else mergedState[k] = v;
    }
    if (ownersProvided) {
      const merged = mergeOwners(body.owners as Array<string | OwnerRecord>, mergedState.owners);
      mergedState.owners = merged;
      // DP-17: reconcile the singular `state.owner` (marketplace metadata + the
      // AI-Search owner facet) into owners[0] so both surfaces stay in sync
      // instead of drifting between a picker array and a free-text string.
      mergedState.owner = merged.length ? ownerToString(merged[0]) : undefined;
      if (mergedState.owner === undefined) delete mergedState.owner;
      patched.push('owners');
    }
    if (ownerLabelsProvided) {
      mergedState.owners = applyOwnerLabels(mergedState.owners, body.ownerLabels as Record<string, string>);
      patched.push('ownerLabels');
    }
    // DP-1: a publishStatus change routes through the ONE canonical mutator so
    // lifecycleState + the legacy trio (lifecycleStatus/status/publishStatus)
    // all move together — the re-projection below then makes the index match.
    if (nextLifecycle) {
      mergedState = setLifecycleState(mergedState, nextLifecycle);
    }
    // Changing the governance domain invalidates any cached domain name.
    if ('governanceDomainId' in statePatch && mergedState.governanceDomainName) {
      delete mergedState.governanceDomainName;
    }

    // BR-CONTRACT-GATE (W10) — the marketplace "publish" transition
    // (publishStatus → Published) is guarded by the bound/inline data contract.
    // A REAL error-severity contract-quality failure against the bound ADX table
    // blocks the publish with a MessageBar-style 422; missing infra never blocks.
    if (statePatch.publishStatus === 'Published') {
      let contract: DataContract | undefined =
        mergedState.contract && typeof mergedState.contract === 'object' ? (mergedState.contract as DataContract) : undefined;
      const boundId = typeof mergedState.dataContractId === 'string' ? mergedState.dataContractId.trim() : '';
      if (boundId) {
        try {
          const bound = await loadOwnedItemByType(boundId, 'data-contract', session.claims.oid, { allowReadRoles: true });
          const c = (bound?.state as Record<string, unknown> | undefined)?.contract;
          if (c && typeof c === 'object') contract = c as DataContract;
        } catch { /* fall back to inline contract */ }
      }
      const { database, tableName } = resolveContractTable(mergedState);
      const gate = await evaluateContractGate({ contract, database, tableName, session, workspaceId: item.workspaceId });
      if (gate.blocked && gate.block) {
        return NextResponse.json(
          { ok: false, error: gate.block.message, preconditionFailed: { reason: gate.block.reason, message: gate.block.message, field: gate.block.field } },
          { status: 422 },
        );
      }
    }

    const next: WorkspaceItem = {
      ...item,
      ...(nextDisplayName !== undefined ? { displayName: nextDisplayName } : {}),
      ...(nextDescription !== undefined ? { description: nextDescription } : {}),
      state: mergedState,
      updatedAt: new Date().toISOString(),
    };

    const ifMatch = req.headers.get('if-match') || '';
    const items = await itemsContainer();
    try {
      const { resource } = await items
        .item(item.id, item.workspaceId)
        .replace<WorkspaceItem>(
          next,
          ifMatch ? { accessCondition: { type: 'IfMatch', condition: ifMatch } } : undefined,
        );
      const saved = resource as WithEtag;
      // Re-mirror to the consumer-discovery index so publish / unpublish / edit
      // is reflected in Discover. Published → upserted + visible; Draft/Deprecated
      // → upserted but filtered out by the Published-only consumer search. This
      // was missing — the PATCH wrote Cosmos but never updated the index, so
      // publishing a draft never surfaced it. AWAITED (not fire-and-forget) so it
      // actually completes within the request — a floating promise after the
      // response isn't reliably run on the serverless/container runtime, which is
      // why products never indexed. Best-effort: never fails the request.
      try {
        // #3501 — the OWNER's tenant, not the caller's: this field is the
        // mandatory marketplace search filter (see owner-tenant.ts).
        const ownerTid = await resolveDataProductDocTenant(saved);
        if (ownerTid) await upsertDataProductDoc(docForDataProduct(saved, ownerTid));
      } catch { /* index is derived */ }
      return NextResponse.json(
        {
          ok: true,
          item: saved,
          doc: toDoc(saved),
          product: itemToProduct(saved, session.claims.oid),
          patched,
        },
        { headers: { ETag: saved._etag ?? '' } },
      );
    } catch (e: any) {
      // Cosmos returns 412 Precondition Failed when the If-Match ETag is stale.
      if (e?.code === 412 || e?.statusCode === 412 || e?.status === 412) {
        return err('document changed since last read — re-open the dialog to reload', 409, 'etag_conflict');
      }
      throw e;
    }
  } catch (e: any) {
    return err(e?.message || 'Failed to update data product', 500, 'cosmos_error');
  }
});

/**
 * Precondition-gated delete (F13). Owner-only: loads the item via the
 * tenant-scoped path so a consumer (non-owner) gets 404 and can't delete. All
 * four preconditions must hold; otherwise 422 with the specific blockers. On
 * success the Cosmos record is the source of truth — Purview cleanup is
 * best-effort and never blocks.
 */
export const DELETE = withSession<{ id: string }>(async (_req: NextRequest, { session, params }) => {
  const { id } = params;
  try {
    const item = await loadWritableItem(id, session);
    if (!item) return err('Data product not found', 404, 'not_found');

    const { preconditions, current } = await computePreconditions(item, id);
    if (!preconditions.canDelete) {
      const blockers: string[] = [];
      if (!preconditions.statusAllowed)
        blockers.push(
          `Status is '${current.lifecycleStatus}' — unpublish the data product first (set its lifecycle status to Draft or Expired).`,
        );
      if (!preconditions.datasetsEmpty)
        blockers.push(
          `${current.datasetCount} data asset(s) attached — remove all data assets (Datasets tab) before deleting.`,
        );
      if (!preconditions.glossaryEmpty)
        blockers.push(
          `${current.glossaryCount} glossary term(s) linked — unlink all terms (Glossary tab) before deleting.`,
        );
      if (!preconditions.noOpenAccessRequests)
        blockers.push(
          `${current.openAccessRequestCount} open access request(s) exist — delete all access requests (Governance → Policies) before deleting.`,
        );
      return NextResponse.json(
        {
          ok: false,
          error: 'Delete blocked: preconditions not met.',
          code: 'precondition_failed',
          blockers,
          current,
        },
        { status: 422 },
      );
    }

    // 1. Delete from Cosmos (authoritative). deleteOwnedItem also removes the
    //    AI Search mirror (deleteLoomDoc) on success.
    const deleted = await deleteOwnedItem(id, ITEM_TYPE, session.claims.oid);
    if (!deleted) return err('data-product not found or already deleted', 404, 'not_found');

    // 2. Best-effort: delete from the Purview Unified Catalog. The expected
    //    PurviewUnifiedCatalogGateError on the deployed classic Data Map account
    //    NEVER fails the Cosmos delete — the Cosmos record is the source of truth.
    const state = (item.state || {}) as Record<string, unknown>;
    const purviewId = state.purviewDataProductId as string | undefined;
    let purviewDeleted = false;
    let purviewNote: string | undefined;
    if (purviewId) {
      try {
        const r = await deleteDataProductBestEffort(purviewId);
        purviewDeleted = r.deleted;
        purviewNote = r.note;
      } catch (e: any) {
        if (e instanceof PurviewUnifiedCatalogGateError) {
          purviewNote =
            'Purview Unified Catalog delete skipped (classic Data Map account). If this product was registered via a unified-catalog account, delete it manually in the Purview portal.';
        } else if (e instanceof PurviewNotConfiguredError) {
          purviewNote = 'Purview not configured (LOOM_PURVIEW_ACCOUNT unset) — no catalog cleanup needed.';
        } else {
          purviewNote = `Purview cleanup failed (best-effort, ignored): ${e?.message || String(e)}`;
        }
      }
    }

    return NextResponse.json({
      ok: true,
      workspaceId: item.workspaceId,
      purviewDeleted,
      ...(purviewNote ? { purviewNote } : {}),
    });
  } catch (e: any) {
    return err(e?.message || 'Failed to delete data product', 500, 'cosmos_error');
  }
});
