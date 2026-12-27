'use client';

import { clientFetch } from '@/lib/client-fetch';
/**
 * Geoanalytics editors — Geo map, Geo dataset, Geo query, Geo pipeline.
 *
 * Real wiring (v3):
 *   - GeoMapEditor       — lists Azure Maps accounts via ARM if available.
 *                          Falls back to "OSM tiles" MessageBar if not.
 *   - GeoDatasetEditor   — points at an ADLS path; geometry inspector is
 *                          surfaced via a sample T-SQL OPENROWSET to Synapse
 *                          Serverless and the existing /api/items/synapse-serverless-sql-pool/[id]/query route.
 *   - GeoQueryEditor     — KQL-or-TSQL toggle, pre-populated with H3 + ST
 *                          examples. Submits to Kusto or Synapse Serverless.
 *   - GeoPipelineEditor  — Cosmos-backed pointer to an ADF pipeline with a
 *                          "geo enrichment" flag. Trigger run fires a real ADF
 *                          createRun; enrichment activities are operator-built
 *                          in ADF (the seeded pipeline ships empty).
 *
 * Honest about runtime: Azure Maps account, H3 SQL UDFs, and reverse-geocode
 * pipelines are NOT deployed in this Loom instance — the MessageBars say so.
 */

import {
  useState, useCallback, useEffect, useMemo, useRef,
  type ReactNode, type PointerEvent as ReactPointerEvent, type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { useRouter } from 'next/navigation';
import {
  Subtitle2, Body1, Caption1, Badge, Button, Input, Label, Spinner,
  TabList, Tab, Checkbox, Dropdown, Option, Field, Divider,
  MessageBar, MessageBarBody, MessageBarTitle, MessageBarActions,
  makeStyles, mergeClasses, tokens,
} from '@fluentui/react-components';
import { ResizableCanvasRegion } from '@/lib/components/canvas/resizable-canvas';
import { Map20Regular, Folder20Regular, Play20Regular, Flow20Regular, Save20Regular, Open16Regular } from '@fluentui/react-icons';
import { ItemEditorChrome } from './item-editor-chrome';
import { NewItemCreateGate } from './new-item-gate';
import { useMapsConfig, mapsStaticUrl } from '@/lib/components/platform-config';
import { DataPipelineEditor } from './data-pipeline-editor';
import type { FabricItemType } from '@/lib/catalog/fabric-item-types';
import { MonacoTextarea } from '@/lib/components/editor/monaco-textarea';
import type { RibbonTab } from '@/lib/components/ribbon';
import { splitAdlsPath, joinAdlsPath, computeGeoBbox, bboxToZoom, bboxLabel, geoFeaturesFromInspectRows } from './_family-utils';
import { GeoJsonMap } from '@/lib/components/graph/geojson-map';
import { useSharedEditorStyles } from './shared-styles';
import { SqlRefusalOrError, isSqlRefusal, type SqlFailure } from './lakehouse/panes/sql-pane';
// C19 — shared load-lifecycle + data-loss guard (see use-item-doc-state.tsx).
import { canPersistItemState, ItemLoadErrorBar, SAVE_REFUSED_UNLOADED, type ItemLoadStatus } from './use-item-doc-state';
import { refusalText } from '@/lib/util/admin-refusal';

/**
 * v3.28 — Phase 4.5 fix: GeoMap / GeoDataset / GeoPipeline used to render
 * inputs whose state lived only in component memory. The MessageBars claimed
 * "saved into item state" / "the flags persist" but no Save button existed
 * and no PATCH ever ran. Per `no-vaporware.md` and the Phase 4.5 round-trip
 * standard, that's vaporware. This module now wires each editor to the
 * generic Cosmos item route:
 *   GET   /api/cosmos-items/<slug>/<id>           — load
 *   PATCH /api/cosmos-items/<slug>/<id>  { state } — save
 * with a dirty indicator + Ctrl+S handler.
 */

function useGeoItemState<T extends Record<string, unknown>>(slug: string, id: string, fallback: T) {
  const [state, setState] = useState<T>(fallback);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [savedAt, setSavedAt] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  // C19 data-loss guard. This hook already CAPTURED a load error, but two holes
  // remained: a 200 answer whose `j.ok` was false fell through silently, and
  // nothing stopped `save()` PATCHing `fallback` over a document it had never
  // read. `loadStatus` closes both -- see lib/editors/use-item-doc-state.tsx.
  const [loadStatus, setLoadStatus] = useState<ItemLoadStatus>(!id || id === 'new' ? 'new' : 'loading');
  const [reloadTick, setReloadTick] = useState(0);
  const loadStatusRef = useRef<ItemLoadStatus>(!id || id === 'new' ? 'new' : 'loading');
  const setLoad = useCallback((st: ItemLoadStatus) => { loadStatusRef.current = st; setLoadStatus(st); }, []);

  // Replace state via a wrapper that flips dirty=true so the Save button
  // surfaces unsaved edits.
  const update = useCallback((next: T | ((prev: T) => T)) => {
    setState((prev) => {
      const merged = typeof next === 'function' ? (next as (p: T) => T)(prev) : next;
      return merged;
    });
    setDirty(true);
  }, []);

  useEffect(() => {
    let cancelled = false;
    if (!id || id === 'new') { setLoading(false); setLoad('new'); return; }
    (async () => {
      setLoading(true); setError(null); setLoad('loading');
      try {
        const r = await clientFetch(`/api/cosmos-items/${encodeURIComponent(slug)}/${encodeURIComponent(id)}`);
        if (cancelled) return;
        // A real 404 means the record genuinely has no stored state -- the read
        // SUCCEEDED, so there is nothing a later save could destroy.
        if (r.status === 404) { setLoading(false); setLoad('absent'); return; }
        const j = await r.json().catch(() => null);
        if (cancelled) return;
        if (!r.ok || j?.ok === false) {
          // R7: report the status we observed, and the server's own reason when
          // it gave one -- never an invented cause.
          setError(typeof j?.error === 'string' && j.error ? `${j.error} (HTTP ${r.status})` : `The saved content could not be read (HTTP ${r.status}).`);
          setLoad('error');
          return;
        }
        // #3878 — `/api/cosmos-items/<type>/<id>` GET answers the item DOC bare
        // (`NextResponse.json(access.item)`), NOT `{ok, item}`. Reading `j.ok`
        // here was always undefined, so a successfully-read record with real
        // saved state fell to 'absent' and the canvas opened empty. Accept both
        // shapes: the sibling POST on `/api/cosmos-items/<type>` DOES wrap.
        const doc = (j && typeof j === 'object' && 'item' in j ? (j as any).item : j) as any;
        if (doc?.state) {
          setState((prev) => ({ ...prev, ...(doc.state as T) }));
          setSavedAt(doc.updatedAt || null);
          setLoad('loaded');
        } else {
          setLoad('absent');
        }
      } catch (e: any) { if (!cancelled) { setError(e?.message || String(e)); setLoad('error'); } }
      finally { if (!cancelled) setLoading(false); }
    })();
    return () => { cancelled = true; };
  }, [id, slug, setLoad, reloadTick]);

  const save = useCallback(async () => {
    if (!id || id === 'new') { setError('Save requires a real item id — open from the workspace list.'); return false; }
    // ---- C19 DATA-LOSS GUARD ----
    // The load is in flight or FAILED, so the stored state is UNKNOWN. Writing
    // `fallback` over it would destroy the user's real map / dataset config.
    // Read the ref, not the render snapshot.
    if (!canPersistItemState(loadStatusRef.current)) { setError(SAVE_REFUSED_UNLOADED); return false; }
    setSaving(true); setError(null);
    try {
      const r = await clientFetch(`/api/cosmos-items/${encodeURIComponent(slug)}/${encodeURIComponent(id)}`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ state }),
      });
      const j = await r.json();
      // #3878 — PATCH answers the updated resource BARE. `!j?.ok` was true on
      // every successful save, so the editor showed an error banner and stayed
      // dirty over a write that had in fact landed. Judge the HTTP status, and
      // an explicit `ok:false` when a route sends one.
      if (!r.ok || j?.ok === false) { setError(refusalText(j, r.status)); return false; }
      const saved = (j && typeof j === 'object' && 'item' in j ? (j as any).item : j) as any;
      setSavedAt(saved?.updatedAt || new Date().toISOString());
      setDirty(false);
      // The server now holds what we hold, so later saves are safe.
      setLoad('loaded');
      return true;
    } catch (e: any) { setError(e?.message || String(e)); return false; }
    finally { setSaving(false); }
  }, [slug, id, state]);

  // Ctrl+S handler.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (dirty && !saving) void save();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [dirty, saving, save]);

  // #3520 — AUTO-BIND SEEDING, without a false "unsaved" flag.
  //
  // `fallback` is captured by `useState` on the FIRST render only, so a default
  // that resolves asynchronously (the runtime Azure Maps account, which arrives
  // from GET /api/config/ui a tick later) can never reach the state through it.
  // That is why the Maps account was only ever a placeholder: the initial value
  // was `''` and nothing wrote it afterwards.
  //
  // `seedState` writes a known default WITHOUT setting `dirty`, which `update`
  // does. Pre-filling is not an edit — flagging it as one would put an "unsaved"
  // badge on a freshly opened item the user has not touched, which
  // `ux-baseline.md` names as a defect in its own right ("new-item first-open is
  // clean"). It is the raw setter, deliberately: callers guard their own
  // preconditions (see the seeding effect in GeoMapEditorBody) because only they
  // know which field is being defaulted and from what.
  return {
    state, setState: update, seedState: setState, loading, saving, savedAt, error, dirty, save,
    // C19 — explicit load lifecycle. GeoSaveBar binds Save's disabled to
    // !canSave; save() refuses independently so binding is belt-and-braces.
    loadStatus, canSave: canPersistItemState(loadStatus),
    reload: () => setReloadTick((n) => n + 1),
  };
}

function GeoSaveBar({ saving, dirty, savedAt, error, onSave, canSave = true }: {
  saving: boolean; dirty: boolean; savedAt: string | null; error: string | null; onSave: () => void;
  /** C19 — false while the stored state is unknown (load in flight / failed). */
  canSave?: boolean;
}) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalM, padding: `${tokens.spacingVerticalS} 0`, borderTop: `1px solid ${tokens.colorNeutralStroke2}` }}>
      <Button appearance="primary" icon={<Save20Regular />} onClick={onSave} disabled={saving || !dirty || !canSave}>
        {saving ? 'Saving…' : dirty ? 'Save' : 'Saved'}
      </Button>
      {dirty && <Badge appearance="outline" color="warning">unsaved</Badge>}
      {savedAt && !saving && !dirty && (
        <Caption1 style={{ color: tokens.colorNeutralForeground3 }}>Saved {new Date(savedAt).toLocaleTimeString()}</Caption1>
      )}
      {error && <Caption1 style={{ color: tokens.colorPaletteRedForeground1 }}>{error}</Caption1>}
    </div>
  );
}

const useLocalStyles = makeStyles({
  treePad: { padding: tokens.spacingHorizontalM, display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalS },
  field: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalXS },
  codeBlock: {
    fontFamily: 'Consolas, monospace', fontSize: tokens.fontSizeBase200, lineHeight: '18px',
    margin: '0', padding: tokens.spacingVerticalM, borderRadius: tokens.borderRadiusMedium,
    border: `1px solid ${tokens.colorNeutralStroke2}`,
    backgroundColor: tokens.colorNeutralBackground2, color: tokens.colorNeutralForeground1,
    whiteSpace: 'pre-wrap', wordBreak: 'break-word', overflowWrap: 'anywhere',
    maxWidth: '100%', maxHeight: '240px', overflow: 'auto', boxSizing: 'border-box',
    resize: 'vertical',
  },
  enrichGroup: {
    display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalS,
    padding: tokens.spacingVerticalM, borderRadius: tokens.borderRadiusMedium,
    border: `1px solid ${tokens.colorNeutralStroke2}`,
    backgroundColor: tokens.colorNeutralBackground2,
  },
  schemaRow: {
    display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalXXS,
    borderBottom: `1px solid ${tokens.colorNeutralStroke3}`, paddingBottom: tokens.spacingVerticalS, paddingTop: tokens.spacingVerticalXXS,
  },
  // Bounding-box side-rail readout under the schema panel.
  bboxRail: {
    marginTop: tokens.spacingVerticalS, paddingTop: tokens.spacingVerticalS,
    borderTop: `1px solid ${tokens.colorNeutralStroke3}`,
    display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalXXS,
  },
  bboxValue: {
    display: 'block', color: tokens.colorNeutralForeground3, maxWidth: '100%',
    fontFamily: 'Consolas, monospace', fontSize: tokens.fontSizeBase100,
    wordBreak: 'break-all', overflowWrap: 'anywhere',
  },
  // Last-run header row (title + run badges + timestamp).
  runHeader: { display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalS, flexWrap: 'wrap' },
  // Modern Fluent-toned parameter grid for the ADF run receipt.
  runTable: {
    borderCollapse: 'collapse', width: '100%', fontSize: tokens.fontSizeBase200, marginTop: tokens.spacingVerticalXS,
    tableLayout: 'fixed',
  },
  runTh: {
    textAlign: 'left', padding: `${tokens.spacingVerticalXS} ${tokens.spacingHorizontalS}`, fontWeight: 600,
    color: tokens.colorNeutralForeground2,
    borderBottom: `1px solid ${tokens.colorNeutralStroke2}`,
  },
  runTd: {
    padding: `${tokens.spacingVerticalXS} ${tokens.spacingHorizontalS}`, verticalAlign: 'top',
    borderBottom: `1px solid ${tokens.colorNeutralStroke3}`,
  },
  runMono: {
    padding: `${tokens.spacingVerticalXS} ${tokens.spacingHorizontalS}`, verticalAlign: 'top',
    borderBottom: `1px solid ${tokens.colorNeutralStroke3}`,
    fontFamily: 'Consolas, monospace', wordBreak: 'break-all', overflowWrap: 'anywhere',
  },
});

function useStyles() {
  const shared = useSharedEditorStyles();
  const local = useLocalStyles();
  return useMemo(() => ({ ...shared, ...local }), [shared, local]);
}

const SAMPLE_GEO_KQL = `// Geoanalytics — KQL with built-in geo functions
// Find points within 10km of a center; resolve to H3 cell at resolution 7.
let center = dynamic({ "type": "Point", "coordinates": [-77.0369, 38.9072] });
events
| where geo_distance_2points(longitude, latitude, todouble(center.coordinates[0]), todouble(center.coordinates[1])) < 10000
| extend h3 = geo_point_to_h3cell(longitude, latitude, 7)
| summarize hits = count() by h3
| order by hits desc
| take 25
`;

const SAMPLE_GEO_TSQL = `-- Geoanalytics — Synapse Serverless OPENROWSET against ADLS Parquet.
-- H3 UDFs not in Serverless by default; install via CREATE FUNCTION dbo.H3_LATLON_TO_CELL
-- pointing at the H3 wheel in the lake. Deferred to v3.x.
SELECT TOP 25
  H3_LATLON_TO_CELL(lat, lon, 7) AS h3,
  COUNT(*) AS hits
FROM OPENROWSET(
    BULK N'https://<storage>.dfs.core.windows.net/geo/events/*.parquet',
    FORMAT = 'PARQUET'
) AS r
WHERE GEOGRAPHY::STGeomFromText(CONCAT('POINT(', lon, ' ', lat, ')'), 4326)
        .STDistance(GEOGRAPHY::Point(38.9072, -77.0369, 4326)) < 10000
GROUP BY H3_LATLON_TO_CELL(lat, lon, 7)
ORDER BY hits DESC;
`;

interface GeoMapState { account: string; style: string; tileLayerUrl: string; overlayGeoJson?: string; [k: string]: unknown }

const GEO_MAP_SAMPLE_OVERLAY = `{
  "type": "FeatureCollection",
  "features": [
    { "type": "Feature", "properties": { "name": "Reagan National" }, "geometry": { "type": "Point", "coordinates": [-77.0377, 38.8512] } },
    { "type": "Feature", "properties": { "name": "Beltway" }, "geometry": { "type": "LineString", "coordinates": [[-77.04,38.90],[-77.10,38.95],[-77.15,38.88]] } }
  ]
}`;

export function GeoMapEditor({ item, id }: { item: FabricItemType; id: string }) {
  if (id === 'new') {
    return (
      <NewItemCreateGate item={item} createLabel="Create geo map"
        intro="A geo map renders spatial layers over Azure Maps (or OSM tiles when Maps is not provisioned). Create it, then configure the account, style, and tile layer and Save." />
    );
  }
  return <GeoMapEditorBody item={item} id={id} />;
}

function GeoMapEditorBody({ item, id }: { item: FabricItemType; id: string }) {
  const s = useStyles();
  // Runtime Azure Maps status (replaces the build-baked NEXT_PUBLIC_LOOM_AZURE_MAPS_*
  // vars). `mapsEnabled` = a credential is configured server-side; `mapsAccount`
  // prefills the account field. Read live from GET /api/config/ui — settable from
  // the Loom admin console, no rebuild. The raster basemap is fetched through the
  // credential-free /api/maps/static proxy, so no key ever reaches the browser.
  const { mapsEnabled, mapsAccount: configuredMapsAccount, loading: mapsLoading } = useMapsConfig();
  const { state, setState, seedState, loading, saving, savedAt, error, dirty, save, loadStatus, canSave: loadCanSave, reload } = useGeoItemState<GeoMapState>('geo-map', id, {
    account: configuredMapsAccount, style: 'main', tileLayerUrl: '', overlayGeoJson: GEO_MAP_SAMPLE_OVERLAY,
  });

  // #3520 — PRE-FILL the deployed Azure Maps account, do not merely hint at it.
  //
  // The account name above is passed as `fallback`, and `useState` reads a
  // fallback exactly once — on the first render, when `useMapsConfig()` has not
  // resolved and `mapsAccount` is `''` (its documented fail-closed default). So
  // the field stayed empty forever and the real name appeared only as grey
  // placeholder text, which vanishes the moment the user clicks in. Per
  // `auto-bind-by-default.md` a value the platform already knows is not
  // something to ask the user to retype.
  //
  // THREE PRECONDITIONS, and each one is a claim this effect must not make
  // without evidence:
  //   • the Maps config has RESOLVED — seeding from the fail-closed `''` would
  //     write nothing, and seeding from a stale read would write the wrong name;
  //   • the stored document is SETTLED — while the load is in flight (or after
  //     it failed) the saved account is UNKNOWN, and writing a default over an
  //     unknown is the C19 data-loss shape this file already guards `save()`
  //     against;
  //   • the field is EMPTY — a saved account, or one the user has typed, always
  //     wins. This is a default, not an override.
  // It writes through `seedState`, so no "unsaved" badge appears on an untouched
  // item.
  useEffect(() => {
    if (mapsLoading || !configuredMapsAccount) return;
    if (loadStatus !== 'new' && loadStatus !== 'absent' && loadStatus !== 'loaded') return;
    seedState((p) => (p.account ? p : { ...p, account: configuredMapsAccount }));
  }, [mapsLoading, configuredMapsAccount, loadStatus, seedState]);
  const [previewMsg, setPreviewMsg] = useState<{ intent: 'success' | 'error'; text: string } | null>(null);
  // C19 — `loadCanSave` is false while the stored state is unknown (load in
  // flight or failed), so a blank/default surface can never be written over it.
  const canSave = dirty && !saving && loadCanSave;

  // Parse the overlay GeoJSON for live SVG rendering.
  const { parsed, parseErr, featureCount } = useMemo(() => {
    try {
      const j = JSON.parse(state.overlayGeoJson || '{}');
      return { parsed: j, parseErr: null as string | null, featureCount: Array.isArray(j?.features) ? j.features.length : 0 };
    } catch (e: any) { return { parsed: null, parseErr: e?.message || String(e), featureCount: 0 }; }
  }, [state.overlayGeoJson]);

  // Optional Azure Maps static raster basemap via the credential-free proxy.
  // When Maps isn't configured the vector overlay still renders on a neutral canvas.
  const bbox = parsed ? computeGeoBbox(parsed) : null;
  const zoom = bboxToZoom(bbox);
  const centerLon = bbox ? (bbox.minLon + bbox.maxLon) / 2 : -77.0;
  const centerLat = bbox ? (bbox.minLat + bbox.maxLat) / 2 : 38.9;
  const rasterUrl = mapsEnabled
    ? mapsStaticUrl({ style: state.style || 'main', zoom, lon: centerLon, lat: centerLat, width: 640, height: 360 })
    : null;

  const validate = useCallback(() => {
    try {
      const j = JSON.parse(state.overlayGeoJson || '{}');
      const fc = Array.isArray(j?.features) ? j.features.length : 0;
      setPreviewMsg({ intent: 'success', text: `Valid GeoJSON overlay — ${fc} feature(s).` });
    } catch (e: any) { setPreviewMsg({ intent: 'error', text: `Invalid GeoJSON: ${e?.message || e}` }); }
  }, [state.overlayGeoJson]);

  const ribbon: RibbonTab[] = useMemo(() => [
    { id: 'home', label: 'Home', groups: [
      { label: 'Map', actions: [
        { label: saving ? 'Saving…' : 'Save', onClick: canSave ? save : undefined, disabled: !canSave },
        { label: 'Validate overlay', onClick: validate },
      ]},
    ]},
  ], [canSave, saving, save, validate]);
  return (
    <ItemEditorChrome
      item={item} id={id}
      ribbon={ribbon} splitKeyPrefix={item.slug}
      leftPanel={<div className={s.treePad}><Caption1>Map config — style, raster basemap, and a GeoJSON data overlay rendered live below.</Caption1></div>}
      main={
        <div className={s.pad}>
          {loading && <Spinner size="small" label="Loading…" labelPosition="after" />}
          {!mapsEnabled && (
            <MessageBar intent="info">
              <MessageBarBody>
                <MessageBarTitle>Vector overlay renders without Azure Maps</MessageBarTitle>
                The data overlay renders as a live SVG map below regardless of basemap. To layer an Azure Maps raster
                basemap behind it, provision <code>Microsoft.Maps/accounts</code> and configure Azure Maps in the Loom
                admin console (Platform settings → Azure Maps) — no rebuild required.
              </MessageBarBody>
            </MessageBar>
          )}
          <div className={s.field}><Label>Azure Maps account name</Label>
            {/* #3520 — the deployed account is the field's VALUE (seeded above),
                not a hint that disappears on focus. The placeholder is now only
                what to type when nothing is deployed. */}
            <Input value={state.account} onChange={(_: unknown, d: any) => setState((p) => ({ ...p, account: d.value }))} placeholder={mapsLoading ? 'Resolving the deployed account…' : 'maps-csa-loom'} />
            {configuredMapsAccount && (
              <Caption1 style={{ color: tokens.colorNeutralForeground3 }}>
                {state.account === configuredMapsAccount
                  ? <>Pre-filled with the deployed account <code>{configuredMapsAccount}</code>, resolved at runtime from the Loom admin console (Platform settings → Azure Maps). Edit above to point at a different Maps account.</>
                  : <>The deployed account is <code>{configuredMapsAccount}</code> (resolved at runtime from the Loom admin console, Platform settings → Azure Maps). This item is pointed at a different one.</>}
              </Caption1>
            )}
          </div>
          <div className={s.field}><Label>Style</Label>
            <Input value={state.style} onChange={(_: unknown, d: any) => setState((p) => ({ ...p, style: d.value }))} placeholder="main" />
          </div>
          <div className={s.field}><Label>Tile layer URL (GeoJSON / TMS) — reference</Label>
            <Input value={state.tileLayerUrl} onChange={(_: unknown, d: any) => setState((p) => ({ ...p, tileLayerUrl: d.value }))} placeholder="https://…/tiles/{z}/{x}/{y}.pbf" />
          </div>
          <Subtitle2>Data overlay (GeoJSON)</Subtitle2>
          {/* rel-T107 — PARITY JSON VIEW (allowed). This is a GeoJSON DATA PAYLOAD, not an
              item-config blob: a FeatureCollection of geometry rendered live in the SVG map
              below (1:1 with authoring a GeoJSON overlay in Azure Maps). GeoJSON has no typed
              form equivalent — the artifact IS the JSON document. Validated on change and by
              the ribbon "Validate overlay" action; persisted via PATCH /api/cosmos-items. */}
          <MonacoTextarea value={state.overlayGeoJson || ''} onChange={(v) => setState((p) => ({ ...p, overlayGeoJson: v }))} language="json" height={200} minHeight={160} ariaLabel="Overlay GeoJSON" />
          {parseErr && <MessageBar intent="error"><MessageBarBody>Invalid GeoJSON: {parseErr}</MessageBarBody></MessageBar>}
          {previewMsg && <MessageBar intent={previewMsg.intent}><MessageBarBody>{previewMsg.text}</MessageBarBody></MessageBar>}
          {!parseErr && parsed && (
            <>
              <Subtitle2>Map render ({featureCount} feature{featureCount === 1 ? '' : 's'}{rasterUrl ? ` · Azure Maps basemap zoom ${zoom}` : ''})</Subtitle2>
              {/* Drag/keyboard-resizable canvas region. The map SVG fills width:100%/height:100%
                  of this bounded region (see geojson-map.tsx); only the region height is
                  user-controlled — map behaviour/features are unchanged. Height persists per
                  surface under localStorage key `loom:canvas-height:geo-map`. */}
              <ResizableCanvasRegion storageKey="geo-map" defaultPx={420} minPx={280} ariaLabel="Resize map canvas height">
                <GeoJsonMap geojson={parsed} rasterUrl={rasterUrl} />
              </ResizableCanvasRegion>
            </>
          )}
          <Caption1>Persisted into Cosmos item state via PATCH /api/cosmos-items/geo-map/{`{id}`}.</Caption1>
          {/* C19 — an unreadable item must never look like a fresh empty one, and
              Save stays blocked until it loads (save() refuses too). */}
          <ItemLoadErrorBar load={{ status: loadStatus, error, retry: reload }} subject={item.displayName || 'item'} />
          <GeoSaveBar saving={saving} dirty={dirty} savedAt={savedAt} error={error} onSave={save} canSave={loadCanSave} />
        </div>
      }
    />
  );
}

interface GeoDatasetState { adlsPath: string; geomColumn: string; format: 'geojson' | 'parquet' | 'csv'; srid: string; [k: string]: unknown }

interface ContainerInfoDTO { name: string; url: string }

/** Storage-format options for the dataset Inspect probe. */
const GEO_FORMAT_OPTIONS: Array<{ value: GeoDatasetState['format']; label: string }> = [
  { value: 'parquet', label: 'Parquet (+ WKB geometry)' },
  { value: 'geojson', label: 'GeoJSON (line-delimited)' },
  { value: 'csv', label: 'CSV (lat / lon columns)' },
];

/**
 * Map a file extension to its geometry storage format. Drives the format
 * dropdown's auto-detect when the user types a path ending in a recognised
 * extension (the documented intent: "select a container, geometry column, and
 * format"). Returns undefined for unknown / no extension so the user's explicit
 * choice is never clobbered. `.json` maps to geojson (the Inspect probe reads
 * line-delimited GeoJSON), `.geojsonl`/`.ndjson` likewise.
 */
function formatFromPath(path: string): GeoDatasetState['format'] | undefined {
  const m = /\.([a-z0-9]+)$/i.exec((path || '').trim());
  if (!m) return undefined;
  switch (m[1].toLowerCase()) {
    case 'parquet':
    case 'parq':
      return 'parquet';
    case 'geojson':
    case 'geojsonl':
    case 'ndjson':
    case 'json':
      return 'geojson';
    case 'csv':
    case 'tsv':
    case 'txt':
      return 'csv';
    default:
      return undefined;
  }
}

/** SRID picker options — the spatial reference systems the dataset declares. */
const GEO_SRID_OPTIONS: Array<{ value: string; label: string }> = [
  { value: '4326', label: '4326 (WGS84 — lat/lon)' },
  { value: '3857', label: '3857 (Web Mercator)' },
  { value: '2263', label: '2263 (NY State Plane, ft)' },
  { value: 'custom', label: '(custom EPSG)' },
];

/**
 * Detect the on-the-wire geometry encoding of a single cell value so the
 * schema panel can badge it. WKB columns come back from Synapse Serverless as
 * a hex blob (BINARY/BYTE_ARRAY → varbinary); GeoJSON is an object/array
 * literal; everything else that looks like `POINT(...)` / `POLYGON(...)` is WKT.
 */
function detectGeometryEncoding(value: unknown): 'GeoJSON' | 'WKB' | 'WKT' | null {
  if (value == null) return null;
  const s = String(value).trim();
  if (!s) return null;
  if (s.startsWith('{') || s.startsWith('[')) return 'GeoJSON';
  if (/^(0x)?[0-9A-Fa-f]+$/.test(s) && s.replace(/^0x/, '').length >= 10) return 'WKB';
  if (/^(POINT|LINESTRING|POLYGON|MULTIPOINT|MULTILINESTRING|MULTIPOLYGON|GEOMETRYCOLLECTION)\s*[(Z]/i.test(s)) return 'WKT';
  return null;
}

/**
 * Schema tree for the geo-dataset left panel. Renders one row per column from
 * the Inspect OPENROWSET probe. The geometry column (state.geomColumn) is
 * badged with its detected encoding (WKB/WKT/GeoJSON) from the row-0 value.
 * Pure presentational — driven by the real {columns, rows} the Synapse
 * Serverless query route returns.
 */
export function GeoSchemaPanel({ columns, rows, geomColumn }: { columns: string[]; rows: unknown[][]; geomColumn: string }) {
  const s = useStyles();
  const row0 = Array.isArray(rows) && rows.length > 0 ? rows[0] : [];
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalXS }}>
      <Caption1 style={{ fontWeight: 600 }}>Schema ({columns.length} column{columns.length === 1 ? '' : 's'})</Caption1>
      {columns.map((c, i) => {
        const cell = Array.isArray(row0) ? (row0 as unknown[])[i] : undefined;
        const isGeom = c.toLowerCase() === (geomColumn || '').toLowerCase();
        const enc = isGeom ? detectGeometryEncoding(cell) : null;
        const preview = cell == null ? '∅' : String(cell).slice(0, 64);
        return (
          <div key={c} className={s.schemaRow}>
            <div style={{ display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalXS, flexWrap: 'wrap' }}>
              <Caption1 style={{ fontWeight: isGeom ? 700 : 500, color: isGeom ? tokens.colorBrandForeground1 : tokens.colorNeutralForeground1 }}>{c}</Caption1>
              {isGeom && <Badge appearance="tint" color="brand" size="small">geometry</Badge>}
              {enc && <Badge appearance="outline" color="informative" size="small">{enc}</Badge>}
            </div>
            <Caption1 style={{ color: tokens.colorNeutralForeground3, fontFamily: 'Consolas, monospace', fontSize: tokens.fontSizeBase100, overflowWrap: 'anywhere', wordBreak: 'break-word' }}>{preview}{cell != null && String(cell).length > 64 ? '…' : ''}</Caption1>
          </div>
        );
      })}
    </div>
  );
}

function useLakehouseContainers() {
  const [containers, setContainers] = useState<ContainerInfoDTO[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    (async () => {
      try {
        const r = await clientFetch('/api/lakehouse/containers');
        const j = await r.json();
        if (!j.ok) { setError(refusalText(j, r.status)); setContainers([]); }
        else { setContainers(j.containers || []); }
      } catch (e: any) {
        setError(e?.message || String(e));
        setContainers([]);
      } finally { setLoading(false); }
    })();
  }, []);
  return { containers, error, loading };
}

// `splitAdlsPath` / `joinAdlsPath` live in `_family-utils.ts` so vitest
// can exercise them. See `lib/editors/__tests__/family-utils.test.ts` for
// round-trip coverage.

/**
 * A failed Inspect probe. The query route refuses a probe it will not run (for a
 * caller who is not a tenant admin, a path outside every lakehouse root in this
 * workspace is refused with `query_location_outside_root`); that is shown by the
 * SQL tab's shared bar, "Query not run" with the route's remediation. Anything
 * else keeps this editor's own bar.
 */
export function GeoInspectFailure({ result }: { result: any }) {
  if (isSqlRefusal(result)) return <SqlRefusalOrError result={result as SqlFailure} />;
  return (
    <MessageBar intent={result.status === 503 || result.notDeployed ? 'warning' : 'error'}>
      <MessageBarBody>
        <MessageBarTitle>{result.status === 503 ? 'Synapse Serverless not provisioned' : 'Inspect failed'}</MessageBarTitle>
        {result.error}{result.hint && <><br />{result.hint}</>}
      </MessageBarBody>
    </MessageBar>
  );
}

export function GeoDatasetEditor({ item, id }: { item: FabricItemType; id: string }) {
  if (id === 'new') {
    return (
      <NewItemCreateGate item={item} createLabel="Create geo dataset"
        intro="A geo dataset points at an ADLS path holding spatial data (Parquet/GeoJSON/CSV). Create it, then select a container, geometry column, and format and Save." />
    );
  }
  return <GeoDatasetEditorBody item={item} id={id} />;
}

function GeoDatasetEditorBody({ item, id }: { item: FabricItemType; id: string }) {
  const s = useStyles();
  const { state, setState, loading, saving, savedAt, error, dirty, save, loadStatus, canSave: loadCanSave, reload } = useGeoItemState<GeoDatasetState>('geo-dataset', id, {
    adlsPath: '', geomColumn: 'geometry', format: 'parquet', srid: '4326',
  });
  const lh = useLakehouseContainers();
  const split = splitAdlsPath(state.adlsPath || '');
  const containerAccountUrl = (lh.containers || []).find((c) => c.name === split.container)?.url;
  const detectedFormat = formatFromPath(state.adlsPath || '');
  // C19 — `loadCanSave` is false while the stored state is unknown (load in
  // flight or failed), so a blank/default surface can never be written over it.
  const canSave = dirty && !saving && loadCanSave;

  // Inspect: probe the first row of the dataset via Synapse Serverless
  // OPENROWSET. Real backend (synapse-serverless-sql-pool query route) — the
  // route returns an honest gate (LOOM_SYNAPSE_WORKSPACE) when not provisioned.
  const [inspecting, setInspecting] = useState(false);
  const [inspectResult, setInspectResult] = useState<any>(null);
  const inspect = useCallback(async () => {
    if (!state.adlsPath) { setInspectResult({ error: 'Select a container and path first.' }); return; }
    setInspecting(true); setInspectResult(null);
    // Build the OPENROWSET clause per format. Parquet infers a typed schema by
    // column name (BINARY/BYTE_ARRAY WKB → varbinary, shown as a hex blob); CSV
    // pulls header columns; GeoJSON is not columnar, so we read it as a single
    // raw line per row (FIELDQUOTE 0x0b ensures the JSON commas/braces don't
    // split fields) and the panel inspects the structure of line 0.
    let fmt: string;
    let geojsonNote = false;
    if (state.format === 'csv') {
      fmt = "FORMAT = 'CSV', PARSER_VERSION = '2.0', HEADER_ROW = TRUE";
    } else if (state.format === 'geojson') {
      fmt = "FORMAT = 'CSV', PARSER_VERSION = '1.0', FIELDTERMINATOR = '0x0b', FIELDQUOTE = '0x0b', ROWTERMINATOR = '0x0a'";
      geojsonNote = true;
    } else {
      fmt = "FORMAT = 'PARQUET'";
    }
    const sql = `SELECT TOP 1 * FROM OPENROWSET(BULK N'${state.adlsPath.replace(/'/g, "''")}', ${fmt}) AS r;`;
    try {
      const r = await clientFetch(`/api/items/synapse-serverless-sql-pool/${encodeURIComponent(id)}/query`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sql }),
      });
      setInspectResult({ ...(await r.json()), sql, status: r.status, geojsonNote });
    } catch (e: any) { setInspectResult({ error: e?.message || String(e) }); }
    finally { setInspecting(false); }
  }, [state.adlsPath, state.format, id]);

  // Render the actual inspected geometry on the shared SVG map. Parse the probe
  // rows' geometry column (GeoJSON literal / WKT) or lon-lat columns into a
  // FeatureCollection, then derive a bbox for the side-rail. WKB hex blobs can't
  // be decoded client-side, so those rows fall through (the schema panel still
  // badges them "WKB"). This makes the inspector render real geometry, not just
  // a schema panel + JSON dump.
  const inspectedGeo = useMemo(() => {
    if (!inspectResult?.ok || !Array.isArray(inspectResult.columns)) return null;
    const fc = geoFeaturesFromInspectRows(inspectResult.columns, inspectResult.rows || [], state.geomColumn);
    return fc.features.length > 0 ? fc : null;
  }, [inspectResult, state.geomColumn]);
  const inspectedBbox = useMemo(() => (inspectedGeo ? computeGeoBbox(inspectedGeo) : null), [inspectedGeo]);

  const ribbon: RibbonTab[] = useMemo(() => [
    { id: 'home', label: 'Home', groups: [
      { label: 'Dataset', actions: [
        { label: inspecting ? 'Inspecting…' : 'Inspect', onClick: inspecting ? undefined : inspect, disabled: inspecting || !state.adlsPath },
        { label: saving ? 'Saving…' : 'Save', onClick: canSave ? save : undefined, disabled: !canSave },
      ]},
    ]},
  ], [canSave, saving, save, inspecting, inspect, state.adlsPath]);
  return (
    <ItemEditorChrome
      item={item} id={id}
      ribbon={ribbon} splitKeyPrefix={item.slug}
      leftPanel={
        <div className={s.treePad}>
          {inspectResult?.ok && Array.isArray(inspectResult.columns) && inspectResult.columns.length > 0 ? (
            <>
              <GeoSchemaPanel columns={inspectResult.columns} rows={inspectResult.rows || []} geomColumn={state.geomColumn} />
              {inspectedBbox && (
                <div className={s.bboxRail}>
                  <Caption1 style={{ fontWeight: 600 }}>Bounding box (SRID {state.srid || '—'})</Caption1>
                  <Caption1 className={s.bboxValue}>{bboxLabel(inspectedBbox)}</Caption1>
                </div>
              )}
            </>
          ) : (
            <Caption1>
              Geometry inspector — click <strong>Inspect</strong> to probe the dataset&rsquo;s first row via
              Synapse Serverless <code>OPENROWSET</code>. The inferred columns appear here, with the geometry
              column badged by its encoding (WKB / WKT / GeoJSON).
            </Caption1>
          )}
        </div>
      }
      main={
        <div className={s.pad}>
          {loading && <Spinner size="small" label="Loading…" labelPosition="after" />}
          <Subtitle2>Geo dataset</Subtitle2>
          <Field label="ADLS container">
            <Dropdown
              value={split.container || ''}
              selectedOptions={split.container ? [split.container] : []}
              placeholder={
                lh.loading ? 'Loading containers…'
                  : (lh.containers?.length ?? 0) === 0 ? (lh.error ? 'Container discovery failed' : 'No ADLS containers found')
                  : 'Select a container'
              }
              disabled={lh.loading || (lh.containers?.length ?? 0) === 0}
              onOptionSelect={(_, d) => {
                const newContainer = d.optionValue || '';
                const url = (lh.containers || []).find((c) => c.name === newContainer)?.url;
                setState((p) => ({ ...p, adlsPath: joinAdlsPath(newContainer, split.suffix, url) }));
              }}
            >
              {(lh.containers || []).map((c) => (
                <Option key={c.name} value={c.name}>{c.name}</Option>
              ))}
            </Dropdown>
          </Field>
          {lh.error && (
            <MessageBar intent="warning">
              <MessageBarBody>
                <MessageBarTitle>ADLS containers not reachable</MessageBarTitle>
                {lh.error}
                <br />
                <Caption1>
                  Set <code>LOOM_&#123;BRONZE,SILVER,GOLD,LANDING&#125;_URL</code> on the Console Container App
                  and grant the UAMI Storage Blob Data Reader on the storage account.
                </Caption1>
              </MessageBarBody>
            </MessageBar>
          )}
          <Field
            label="Path suffix (under selected container)"
            hint={`Effective path: ${state.adlsPath || '(select a container)'}${detectedFormat && detectedFormat !== state.format ? ` · detected ${detectedFormat} from extension` : ''}`}
          >
            <Input
              value={split.suffix}
              onChange={(_: unknown, d: any) => setState((p) => {
                // Auto-detect the storage format from a recognised file
                // extension so the dropdown follows the typed path. The user can
                // still override it afterwards (an explicit dropdown choice on an
                // extension-less path is preserved — we only set when detected).
                const detected = formatFromPath(d.value);
                const next = { ...p, adlsPath: joinAdlsPath(split.container, d.value, containerAccountUrl) };
                if (detected) next.format = detected;
                return next;
              })}
              placeholder="geo/events/orders.parquet"
              disabled={!split.container}
            />
          </Field>
          <Field label="Geometry column">
            <Input value={state.geomColumn} onChange={(_: unknown, d: any) => setState((p) => ({ ...p, geomColumn: d.value }))} placeholder="geometry" />
          </Field>
          <Field label="Format">
            <Dropdown
              value={GEO_FORMAT_OPTIONS.find((o) => o.value === state.format)?.label || ''}
              selectedOptions={[state.format]}
              onOptionSelect={(_, d) => setState((p) => ({ ...p, format: (d.optionValue as GeoDatasetState['format']) || 'parquet' }))}
            >
              {GEO_FORMAT_OPTIONS.map((o) => <Option key={o.value} value={o.value}>{o.label}</Option>)}
            </Dropdown>
          </Field>
          <Field label="Spatial reference (SRID / EPSG)">
            {(() => {
              const sridSelection = GEO_SRID_OPTIONS.some((o) => o.value === state.srid) ? state.srid : 'custom';
              return (
                <Dropdown
                  value={GEO_SRID_OPTIONS.find((o) => o.value === sridSelection)?.label || ''}
                  selectedOptions={[sridSelection]}
                  onOptionSelect={(_, d) => setState((p) => ({ ...p, srid: d.optionValue === 'custom' ? '' : (d.optionValue || '') }))}
                >
                  {GEO_SRID_OPTIONS.map((o) => <Option key={o.value} value={o.value}>{o.label}</Option>)}
                </Dropdown>
              );
            })()}
            {!GEO_SRID_OPTIONS.some((o) => o.value === state.srid) && (
              <Input value={state.srid} onChange={(_: unknown, d: any) => setState((p) => ({ ...p, srid: d.value }))} placeholder="EPSG code, e.g. 27700" />
            )}
          </Field>
          <Divider />
          <Subtitle2>Geometry inspector</Subtitle2>
          <MessageBar intent="info">
            <MessageBarBody>
              <strong>Inspect</strong> probes the first row via Synapse Serverless <code>OPENROWSET</code> over the
              selected path. The path + column persist to Cosmos via PATCH /api/cosmos-items/geo-dataset/{`{id}`}.
            </MessageBarBody>
          </MessageBar>
          <Button appearance="primary" icon={<Play20Regular />} onClick={inspect} disabled={inspecting || !state.adlsPath}>
            {inspecting ? 'Inspecting…' : 'Inspect first row (OPENROWSET)'}
          </Button>
          {inspecting && <Spinner size="tiny" label="Probing dataset…" labelPosition="after" />}
          {inspectResult && (
            inspectResult.error || inspectResult.status >= 400 ? (
              <GeoInspectFailure result={inspectResult} />
            ) : (
              <>
                {inspectResult.geojsonNote && (
                  <MessageBar intent="info">
                    <MessageBarBody>
                      <MessageBarTitle>GeoJSON is not columnar</MessageBarTitle>
                      Synapse Serverless reads GeoJSON as raw lines (one feature per row) rather than a typed schema.
                      The first feature&rsquo;s structure is shown below; for a typed geometry schema, store the dataset
                      as Parquet (with a WKB geometry column) and re-inspect.
                    </MessageBarBody>
                  </MessageBar>
                )}
                {Array.isArray(inspectResult.columns) && inspectResult.columns.length > 0 && (
                  <>
                    <Subtitle2>Inferred schema</Subtitle2>
                    <GeoSchemaPanel columns={inspectResult.columns} rows={inspectResult.rows || []} geomColumn={state.geomColumn} />
                  </>
                )}
                {inspectedGeo ? (
                  <>
                    <Subtitle2>Geometry render ({inspectedGeo.features.length} feature{inspectedGeo.features.length === 1 ? '' : 's'})</Subtitle2>
                    <GeoJsonMap geojson={inspectedGeo} />
                  </>
                ) : (
                  <MessageBar intent="info">
                    <MessageBarBody>
                      No plottable geometry in the probed row. The <code>{state.geomColumn || 'geometry'}</code> column
                      is likely <strong>WKB</strong> (varbinary), which can&rsquo;t be decoded in the browser — store the
                      geometry as <strong>WKT</strong> or <strong>GeoJSON</strong> (or add <code>lon</code>/<code>lat</code>
                      columns) to render it on the map. The schema panel still badges the column&rsquo;s encoding.
                    </MessageBarBody>
                  </MessageBar>
                )}
                <Caption1>Probe query:</Caption1>
                <pre className={s.codeBlock}>{inspectResult.sql}</pre>
                <Caption1>First row:</Caption1>
                <pre className={s.codeBlock}>{JSON.stringify(inspectResult.rows || inspectResult.result || inspectResult, null, 2)}</pre>
              </>
            )
          )}
          {/* C19 — an unreadable item must never look like a fresh empty one, and
              Save stays blocked until it loads (save() refuses too). */}
          <ItemLoadErrorBar load={{ status: loadStatus, error, retry: reload }} subject={item.displayName || 'item'} />
          <GeoSaveBar saving={saving} dirty={dirty} savedAt={savedAt} error={error} onSave={save} canSave={loadCanSave} />
        </div>
      }
    />
  );
}

// H3 ADX install bundle — defines h3_* convenience functions wrapping the
// built-in `geo_point_to_h3cell` family so users can drop straight into the
// h3_ namespace they get from Spark / DuckDB / Synapse. All are pure KQL,
// no external assembly; the .create function commands are idempotent
// (`.create-or-alter`).
const H3_ADX_INSTALL = `.create-or-alter function with (folder="loom/h3", docstring="H3 cell from lat/lon at resolution r") h3_latlon_to_cell(lat:real, lon:real, r:int=7) { geo_point_to_h3cell(lon, lat, r) }
.create-or-alter function with (folder="loom/h3", docstring="Parent H3 cell at resolution r") h3_cell_to_parent(cell:string, r:int) { geo_h3cell_parent(cell, r) }
.create-or-alter function with (folder="loom/h3", docstring="H3 cell neighbors (k-ring)") h3_cell_kring(cell:string, k:int=1) { geo_h3cell_neighbors(cell) }
.create-or-alter function with (folder="loom/h3", docstring="Center lat/lon of an H3 cell as {lat,lon}") h3_cell_to_latlon(cell:string) { geo_h3cell_to_central_point(cell) }
.create-or-alter function with (folder="loom/h3", docstring="Hex polygon (GeoJSON) of an H3 cell") h3_cell_to_polygon(cell:string) { geo_h3cell_to_polygon(cell) }`;

/**
 * Turn a query result into a GeoJSON FeatureCollection of points, detecting
 * common lat/lon column names across the KQL ({columns, rows}) and Synapse
 * ({rows: [{...}]}) result shapes. Returns a FeatureCollection (possibly
 * empty) so the GeoQuery editor can render spatial results on the map.
 */
function geoFromResult(result: any): { type: 'FeatureCollection'; features: any[] } {
  const fc = { type: 'FeatureCollection' as const, features: [] as any[] };
  if (!result || !result.ok) return fc;
  const LON = ['lon', 'lng', 'longitude', 'x'];
  const LAT = ['lat', 'latitude', 'y'];
  const find = (keys: string[], names: string[]) => keys.find((k) => names.includes(k.toLowerCase()));

  // KQL shape: { columns: string[], rows: any[][] }
  if (Array.isArray(result.columns) && Array.isArray(result.rows)) {
    const cols: string[] = result.columns;
    const lonI = cols.findIndex((c) => LON.includes(c.toLowerCase()));
    const latI = cols.findIndex((c) => LAT.includes(c.toLowerCase()));
    if (lonI >= 0 && latI >= 0) {
      for (const row of result.rows.slice(0, 2000)) {
        const lon = Number(row[lonI]); const lat = Number(row[latI]);
        if (!Number.isNaN(lon) && !Number.isNaN(lat)) {
          const props: Record<string, unknown> = {};
          cols.forEach((c, i) => { if (i !== lonI && i !== latI) props[c] = row[i]; });
          fc.features.push({ type: 'Feature', properties: props, geometry: { type: 'Point', coordinates: [lon, lat] } });
        }
      }
    }
    return fc;
  }
  // Object-row shape: { rows: [{...}] } or { result: [{...}] }
  const rows: any[] = Array.isArray(result.rows) ? result.rows : Array.isArray(result.result) ? result.result : [];
  for (const row of rows.slice(0, 2000)) {
    if (!row || typeof row !== 'object') continue;
    const keys = Object.keys(row);
    const lonK = find(keys, LON); const latK = find(keys, LAT);
    if (lonK && latK) {
      const lon = Number(row[lonK]); const lat = Number(row[latK]);
      if (!Number.isNaN(lon) && !Number.isNaN(lat)) {
        const props = { ...row }; delete props[lonK]; delete props[latK];
        fc.features.push({ type: 'Feature', properties: props, geometry: { type: 'Point', coordinates: [lon, lat] } });
      }
    }
  }
  return fc;
}

export function GeoQueryEditor({ item, id }: { item: FabricItemType; id: string }) {
  const s = useStyles();
  const [engine, setEngine] = useState<'kql' | 'tsql'>('kql');
  const [text, setText] = useState<string>(SAMPLE_GEO_KQL);
  const [result, setResult] = useState<any>(null);
  const [loading, setLoading] = useState(false);
  // H3 install state — runs the .create-or-alter bundle against the
  // resolved KQL database. Idempotent.
  const [installing, setInstalling] = useState(false);
  const [installMsg, setInstallMsg] = useState<string | null>(null);
  const installH3 = useCallback(async () => {
    setInstalling(true); setInstallMsg('Installing H3 functions…');
    try {
      const r = await clientFetch(`/api/items/kql-database/${id}/query`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kql: H3_ADX_INSTALL }),
      });
      const j = await r.json();
      if (!j.ok) { setInstallMsg(`Install failed: ${refusalText(j, 'unknown')}`); return; }
      setInstallMsg(`Installed h3_* functions (${j.rowCount ?? 5} commands executed).`);
    } catch (e: any) {
      setInstallMsg(`Install failed: ${e?.message || String(e)}`);
    } finally { setInstalling(false); }
  }, [id]);

  const onEngineChange = (e: 'kql' | 'tsql') => {
    setEngine(e);
    setText(e === 'kql' ? SAMPLE_GEO_KQL : SAMPLE_GEO_TSQL);
  };

  const run = useCallback(async () => {
    setLoading(true); setResult(null);
    try {
      // Engine-specific routing — KQL → kql-database query route; T-SQL → synapse-serverless.
      // Both routes already exist in this Loom build, so the editor doesn't add new BFF endpoints.
      const url = engine === 'kql'
        ? `/api/items/kql-database/${id}/query`
        : `/api/items/synapse-serverless-sql-pool/${id}/query`;
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(engine === 'kql' ? { kql: text } : { sql: text }),
      });
      setResult(await r.json());
    } catch (e: any) { setResult({ ok: false, error: e?.message || String(e) }); }
    finally { setLoading(false); }
  }, [id, engine, text]);

  // Build a GeoJSON FeatureCollection from result rows that carry lat/lon
  // (or latitude/longitude) columns, so spatial results render on the map.
  const resultGeo = useMemo(() => geoFromResult(result), [result]);

  const ribbon: RibbonTab[] = useMemo(() => [
    { id: 'home', label: 'Home', groups: [
      { label: 'Engine', actions: [
        { label: 'KQL', onClick: () => onEngineChange('kql'), disabled: engine === 'kql' },
        { label: 'T-SQL', onClick: () => onEngineChange('tsql'), disabled: engine === 'tsql' },
      ]},
      { label: 'Run', actions: [
        { label: loading ? 'Running…' : 'Execute', onClick: loading ? undefined : run, disabled: loading },
      ]},
      { label: 'H3 UDFs', actions: [
        { label: installing ? 'Installing…' : 'Install H3 to KQL DB', onClick: installing ? undefined : installH3, disabled: installing || engine !== 'kql', title: engine !== 'kql' ? 'Switch to KQL engine first — H3 ADX install is KQL-only.' : 'Idempotent .create-or-alter for h3_* functions on the resolved KQL database.' },
      ]},
    ]},
  ], [engine, loading, run, installing, installH3]);

  return (
    <ItemEditorChrome
      item={item} id={id}
      ribbon={ribbon} splitKeyPrefix={item.slug}
      leftPanel={<div className={s.treePad}>
        <Caption1>Functions:</Caption1>
        <Body1><code>geo_distance_2points</code></Body1>
        <Body1><code>geo_point_to_h3cell</code></Body1>
        <Body1><code>geo_point_to_s2cell</code></Body1>
        <Body1><code>ST_DISTANCE / ST_WITHIN</code></Body1>
      </div>}
      main={
        <div className={s.pad}>
          <TabList selectedValue={engine} onTabSelect={(_: unknown, d: any) => onEngineChange(d.value as any)}>
            <Tab value="kql">KQL (Kusto)</Tab>
            <Tab value="tsql">T-SQL (Synapse Serverless)</Tab>
          </TabList>
          <MonacoTextarea value={text} onChange={setText} language="sql" height={220} minHeight={180} ariaLabel="Geo query editor" />
          <Button appearance="primary" icon={<Play20Regular />} onClick={run} disabled={loading}>Run</Button>
          {resultGeo && resultGeo.features.length > 0 && (
            <>
              <Subtitle2>Result map ({resultGeo.features.length} point{resultGeo.features.length === 1 ? '' : 's'})</Subtitle2>
              <GeoJsonMap geojson={resultGeo} />
            </>
          )}
          {loading && <Spinner size="small" label="Running query…" labelPosition="after" />}
          {result && (
            <pre className={s.codeBlock}>
              {JSON.stringify(result, null, 2)}
            </pre>
          )}
          {installMsg && (
            <MessageBar intent={installMsg.includes('failed') ? 'error' : 'success'}>
              <MessageBarBody>{installMsg}</MessageBarBody>
            </MessageBar>
          )}
          <MessageBar intent="info"><MessageBarBody>
            <MessageBarTitle>H3 UDFs</MessageBarTitle>
            Click <strong>Install H3 to KQL DB</strong> in the ribbon to provision <code>h3_latlon_to_cell</code>,{' '}
            <code>h3_cell_to_parent</code>, <code>h3_cell_kring</code>, <code>h3_cell_to_latlon</code>, and{' '}
            <code>h3_cell_to_polygon</code> in the resolved KQL database (idempotent <code>.create-or-alter</code>).{' '}
            For Synapse Serverless, the H3 .NET assembly must be uploaded out-of-band — run{' '}
            <code>scripts/csa-loom/install-synapse-h3.sh</code> against your workspace.
          </MessageBarBody></MessageBar>
        </div>
      }
    />
  );
}

interface GeoPipelineState { targetPipelineName?: string; /** The choice of items saved before `targetPipelineName`. */ adfPipelineName?: string; enrichH3: boolean; reverseGeocode: boolean; bufferMeters: number; [k: string]: unknown }

interface AdfPipelineLite { name: string; id?: string; properties?: { description?: string } }

function useAdfPipelines() {
  const [pipelines, setPipelines] = useState<AdfPipelineLite[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    (async () => {
      try {
        const r = await clientFetch('/api/items/adf-pipeline');
        const j = await r.json();
        if (!j.ok) { setError(refusalText(j, r.status)); setPipelines([]); }
        else { setPipelines(j.pipelines || []); }
      } catch (e: any) {
        setError(e?.message || String(e));
        setPipelines([]);
      } finally { setLoading(false); }
    })();
  }, []);
  return { pipelines, error, loading };
}

export function GeoPipelineEditor({
  item, id, templateId, runtimePreset,
}: {
  item: FabricItemType; id: string;
  // The item page (app/items/[type]/[id]/page.tsx) resolves these from the
  // catalog (geo-pipeline = templateOf 'data-pipeline', templateId 'geo-enrich',
  // runtimePreset 'adf') and passes them to whatever editor opens for the slug.
  templateId?: string;
  runtimePreset?: 'adf' | 'synapse' | 'fabric';
}) {
  if (id === 'new') {
    // [geo-template] NEW geo pipelines are authored as a Data pipeline pre-seeded
    // with the built-in "Geo enrichment" template — a complete, runnable
    // ADF-runtime spec (H3 / reverse-geocode / buffer activities) — NOT a blank
    // canvas or the legacy pointer surface. The catalog marks geo-pipeline as
    // `templateOf 'data-pipeline'` with `templateId: 'geo-enrich'` + `runtimePreset:
    // 'adf'`; the item page forwards those here. We delegate the `new` flow to the
    // unified DataPipelineEditor, whose Contract F instantiates the geo-enrich
    // template onto the canvas on mount and locks the runtime to Azure-native ADF
    // (no-fabric-dependency.md). This is why the "New Data pipeline (Geo enrichment
    // template)" CTA routes to /items/geo-pipeline/new (which carries templateId)
    // rather than /items/data-pipeline/new (whose catalog entry has NO templateId,
    // so the template would not seed and the user would land on a blank pipeline).
    if (templateId) {
      return <DataPipelineEditor item={item} id={id} templateId={templateId} runtimePreset={runtimePreset ?? 'adf'} />;
    }
    // Defensive fallback (templateId not forwarded): keep the legacy create gate
    // reachable rather than dead-ending. Not expected on the catalog-resolved path.
    return (
      <NewItemCreateGate item={item} createLabel="Create legacy geo pipeline"
        intro={
          "Legacy surface. New geo pipelines are now authored as a Data pipeline using the built-in "
          + "“Geo enrichment” template — a complete, ready-to-run pipeline on the Azure-native ADF "
          + "runtime — rather than layering flags onto a pre-built ADF pipeline. This create gate remains "
          + "for back-compat: it builds a pointer item that posts the H3 / reverse-geocode / buffer flags as "
          + "parameters to an existing ADF pipeline you select. To build a working pipeline from scratch, "
          + "create a Data pipeline and pick the “Geo enrichment” template instead."
        } />
    );
  }
  // Already-created geo-pipeline instances keep loading + running here unchanged
  // (back-compat — see /api/items/geo-pipeline/[id]/run). Do NOT route these
  // through the unified editor; their persisted pointer state lives on the
  // geo-pipeline slug's own Cosmos route.
  return <GeoPipelineEditorBody item={item} id={id} />;
}

function GeoPipelineEditorBody({ item, id }: { item: FabricItemType; id: string }) {
  const s = useStyles();
  const router = useRouter();
  const { state, setState, loading, saving, savedAt, error, dirty, save, loadStatus, canSave: loadCanSave, reload } = useGeoItemState<GeoPipelineState>('geo-pipeline', id, {
    enrichH3: true, reverseGeocode: false, bufferMeters: 0,
  });
  const target = state.targetPipelineName ?? state.adfPipelineName ?? '';
  const adf = useAdfPipelines();
  // [geo-template] NEW geo pipelines are authored as a Data pipeline pre-seeded
  // with the built-in "Geo enrichment" template (a complete, runnable ADF-runtime
  // spec) rather than this legacy pointer surface. This CTA opens the GEO-PIPELINE
  // create slug (/items/geo-pipeline/new) — NOT /items/data-pipeline/new. The
  // geo-pipeline catalog entry carries templateId:'geo-enrich' + runtimePreset:'adf',
  // which the item page forwards to GeoPipelineEditor → DataPipelineEditor so the
  // template seeds onto the canvas (Contract F). Routing to /items/data-pipeline/new
  // would open the unified editor with templateId=undefined (the data-pipeline catalog
  // entry has no templateId) and dead-end on a blank canvas. Already-created
  // geo-pipeline items keep loading + running here (back-compat — see
  // /api/items/geo-pipeline/[id]/run below). Azure-native ADF is the default per
  // no-fabric-dependency.md.
  const openGeoTemplate = useCallback(() => {
    router.push('/items/geo-pipeline/new');
  }, [router]);
  // Azure Maps gate — reverse-geocode requires Azure Maps, which is not
  // provisioned in GCC-High / IL5 (bicep never sets the credential there). Read
  // live from the Loom admin runtime config (no build-baked NEXT_PUBLIC_* var).
  const { mapsEnabled } = useMapsConfig();
  const [triggering, setTriggering] = useState(false);
  const [triggerMsg, setTriggerMsg] = useState<{ intent: 'success' | 'error' | 'warning'; text: string } | null>(null);
  // Last successful run receipt — drives the enrichment run-status grid so the
  // editor shows which flags actually mapped to ADF parameters (and which the
  // target pipeline didn't declare), plus the createRun runId.
  const [lastRun, setLastRun] = useState<{
    runId: string; pipelineName: string; parametersUsed: string[]; parametersSkipped: string[]; parameters: Record<string, unknown>; at: string;
  } | null>(null);
  const triggerRun = useCallback(async () => {
    if (!target) { setTriggerMsg({ intent: 'error', text: 'Pick a target ADF pipeline first.' }); return; }
    setTriggering(true); setTriggerMsg(null);
    try {
      // The geo flags persist to Cosmos item state; the run route reads them
      // back and maps them to real ADF pipeline parameters. Persist first so an
      // unsaved flag change is honored on the run (no stale state on the server).
      if (dirty) await save();
      const r = await clientFetch(`/api/items/geo-pipeline/${encodeURIComponent(id)}/run`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
      });
      const j = await r.json();
      if (j?.ok) {
        const used = Array.isArray(j.parametersUsed) ? j.parametersUsed : [];
        const skipped = Array.isArray(j.parametersSkipped) ? j.parametersSkipped : [];
        setLastRun({
          runId: j.runId || '', pipelineName: j.pipelineName || target,
          parametersUsed: used, parametersSkipped: skipped,
          parameters: (j.parameters && typeof j.parameters === 'object') ? j.parameters : {},
          at: new Date().toISOString(),
        });
        setTriggerMsg({
          intent: 'success',
          text: `Triggered run ${j.runId || ''} on "${j.pipelineName}".` +
            (used.length ? ` Parameters passed: ${used.join(', ')}.` : '') +
            (skipped.length ? ` Not declared by pipeline (skipped): ${skipped.join(', ')}.` : ''),
        });
      } else {
        setTriggerMsg({ intent: j?.notDeployed || r.status === 412 ? 'warning' : 'error', text: refusalText(j, r.status) });
      }
    } catch (e: any) { setTriggerMsg({ intent: 'error', text: e?.message || String(e) }); }
    finally { setTriggering(false); }
  }, [id, target, dirty, save]);
  // C19 — `loadCanSave` is false while the stored state is unknown (load in
  // flight or failed), so a blank/default surface can never be written over it.
  const canSave = dirty && !saving && loadCanSave;
  const canTrigger = !!target && !triggering;
  const ribbon: RibbonTab[] = useMemo(() => [
    { id: 'home', label: 'Home', groups: [
      { label: 'Pipeline', actions: [
        { label: saving ? 'Saving…' : 'Save', onClick: canSave ? save : undefined, disabled: !canSave },
        { label: triggering ? 'Triggering…' : 'Trigger run', onClick: canTrigger ? triggerRun : undefined, disabled: !canTrigger },
      ]},
    ]},
  ], [canSave, saving, save, canTrigger, triggering, triggerRun]);
  return (
    <ItemEditorChrome
      item={item} id={id}
      ribbon={ribbon} splitKeyPrefix={item.slug}
      leftPanel={<div className={s.treePad}>
        <Badge appearance="tint" color="warning" size="small">Legacy</Badge>
        <Caption1>This legacy item layers geo-enrichment flags onto a pre-built ADF pipeline. At Trigger run the flags are posted as ADF pipeline parameters (<code>enrichH3</code>, <code>reverseGeocode</code>, <code>bufferMeters</code>). New geo pipelines are authored as a Data pipeline with the <strong>Geo enrichment</strong> template instead.</Caption1>
      </div>}
      main={
        <div className={s.pad}>
          {loading && <Spinner size="small" label="Loading…" labelPosition="after" />}
          <MessageBar intent="info">
            <MessageBarBody>
              <MessageBarTitle>Legacy geo pipeline — pointer surface</MessageBarTitle>
              This item posts geo-enrichment flags as parameters to a pre-built ADF pipeline you select below; it
              continues to load and run for back-compat. New geo pipelines are now authored as a <strong>Data pipeline</strong>{' '}
              using the built-in <strong>“Geo enrichment”</strong> template — a complete, ready-to-run pipeline on the
              Azure-native ADF runtime that builds the H3 / reverse-geocode / buffer activities for you, no pre-existing
              pipeline required.
            </MessageBarBody>
            <MessageBarActions>
              <Button appearance="primary" size="small" icon={<Open16Regular />} onClick={openGeoTemplate}>
                New Data pipeline (Geo enrichment template)
              </Button>
            </MessageBarActions>
          </MessageBar>
          <Field label="ADF pipeline (target)">
            <Dropdown
              value={target}
              selectedOptions={target ? [target] : []}
              placeholder={
                adf.loading ? 'Loading pipelines…'
                  : (adf.pipelines?.length ?? 0) === 0 ? (adf.error ? 'Discovery failed' : 'No ADF pipelines in factory')
                  : 'Select a pipeline'
              }
              disabled={adf.loading || (adf.pipelines?.length ?? 0) === 0}
              onOptionSelect={(_, d) => setState((p) => ({ ...p, targetPipelineName: d.optionValue || '' }))}
            >
              {(adf.pipelines || []).map((p) => (
                <Option key={p.name} value={p.name} text={p.name}>
                  <div style={{ display: 'flex', flexDirection: 'column' }}>
                    <Body1>{p.name}</Body1>
                    {p.properties?.description && (
                      <Caption1 style={{ color: tokens.colorNeutralForeground3 }}>{p.properties.description}</Caption1>
                    )}
                  </div>
                </Option>
              ))}
            </Dropdown>
          </Field>
          {adf.error && (
            <MessageBar intent="warning">
              <MessageBarBody>
                <MessageBarTitle>ADF pipelines not reachable</MessageBarTitle>
                {adf.error}
                <br />
                <Caption1>
                  Ensure the ADF factory is provisioned and the Console UAMI has Data Factory Contributor on it.
                </Caption1>
              </MessageBarBody>
            </MessageBar>
          )}
          <div className={s.field}>
            <Label>Enrichments</Label>
            <div className={s.enrichGroup}>
              <Checkbox
                checked={state.enrichH3}
                onChange={(_, d) => setState((p) => ({ ...p, enrichH3: !!d.checked }))}
                label={<span>Add H3 cell id at resolution 7 (<code>enrichH3: Bool</code>)</span>}
              />
              <Checkbox
                checked={state.reverseGeocode && mapsEnabled}
                disabled={!mapsEnabled}
                onChange={(_, d) => setState((p) => ({ ...p, reverseGeocode: !!d.checked }))}
                label={<span>Reverse-geocode (<code>reverseGeocode: Bool</code>)</span>}
              />
            </div>
          </div>
          {!mapsEnabled && (
            <MessageBar intent="warning">
              <MessageBarBody>
                <MessageBarTitle>Reverse-geocode requires Azure Maps</MessageBarTitle>
                Azure Maps is not provisioned in this deployment (and is unavailable in GCC-High / IL5). Provision
                <code>Microsoft.Maps/accounts</code> and configure Azure Maps in the Loom admin console (Platform
                settings → Azure Maps) to enable this flag. H3 and buffer enrichments work without it.
              </MessageBarBody>
            </MessageBar>
          )}
          <Field label="Buffer (meters; 0 = no buffer)" hint="ADF parameter bufferMeters: Int">
            <Input type="number" min={0} value={String(state.bufferMeters)} onChange={(_: unknown, d: any) => setState((p) => ({ ...p, bufferMeters: Number(d.value || '0') }))} />
          </Field>
          {adf.error && /Missing env var|not configured/i.test(adf.error) && (
            <MessageBar intent="warning">
              <MessageBarBody>
                <MessageBarTitle>ADF not configured</MessageBarTitle>
                Set <code>LOOM_ADF_NAME</code>, <code>LOOM_DLZ_RG</code>, and <code>LOOM_SUBSCRIPTION_ID</code> on the
                Console Container App and grant the UAMI Data Factory Contributor.
              </MessageBarBody>
            </MessageBar>
          )}
          <MessageBar intent="info">
            <MessageBarBody>
              At <strong>Trigger run</strong>, the geo-enrichment flags are posted to ADF as pipeline parameters
              (<code>enrichH3</code>, <code>reverseGeocode</code>, <code>bufferMeters</code>) on a real{' '}
              <code>createRun</code> against the selected pipeline. The target pipeline must declare these
              parameter names (use the <code>loom-geo-enrich</code> starter pipeline, which pre-declares them).
              The flags also persist to Cosmos via PATCH /api/cosmos-items/geo-pipeline/{`{id}`}.
            </MessageBarBody>
          </MessageBar>
          {triggerMsg && (
            <MessageBar intent={triggerMsg.intent}>
              <MessageBarBody>{triggerMsg.text}</MessageBarBody>
            </MessageBar>
          )}
          {lastRun && (
            <div className={s.enrichGroup}>
              <div className={s.runHeader}>
                <Subtitle2>Last run</Subtitle2>
                <Badge appearance="tint" color="brand" size="small">{lastRun.pipelineName}</Badge>
                {lastRun.runId && <Badge appearance="outline" size="small">runId {lastRun.runId}</Badge>}
                <Caption1 style={{ color: tokens.colorNeutralForeground3, marginLeft: 'auto' }}>{new Date(lastRun.at).toLocaleTimeString()}</Caption1>
              </div>
              <table className={s.runTable}>
                <thead>
                  <tr>
                    <th className={s.runTh} style={{ width: '38%' }}>Parameter</th>
                    <th className={s.runTh} style={{ width: '30%' }}>Value</th>
                    <th className={s.runTh} style={{ width: '32%' }}>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {(['enrichH3', 'reverseGeocode', 'bufferMeters'] as const).map((k) => {
                    const passed = lastRun.parametersUsed.includes(k);
                    const value = k === 'enrichH3' ? String(state.enrichH3)
                      : k === 'reverseGeocode' ? String(state.reverseGeocode && mapsEnabled)
                      : String(state.bufferMeters);
                    return (
                      <tr key={k}>
                        <td className={s.runMono}>{k}</td>
                        <td className={s.runMono}>{passed ? String(lastRun.parameters[k] ?? value) : value}</td>
                        <td className={s.runTd}>
                          <Badge appearance="tint" size="small" color={passed ? 'success' : 'warning'}>
                            {passed ? 'passed to ADF' : 'not declared'}
                          </Badge>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              {lastRun.parametersSkipped.length > 0 && (
                <Caption1 style={{ color: tokens.colorNeutralForeground3 }}>
                  Skipped parameters are not declared on <code>{lastRun.pipelineName}</code> — add them to the pipeline
                  (or use the <code>loom-geo-enrich</code> starter) so the flags map.
                </Caption1>
              )}
            </div>
          )}
          {/* C19 — an unreadable item must never look like a fresh empty one, and
              Save stays blocked until it loads (save() refuses too). */}
          <ItemLoadErrorBar load={{ status: loadStatus, error, retry: reload }} subject={item.displayName || 'item'} />
          <GeoSaveBar saving={saving} dirty={dirty} savedAt={savedAt} error={error} onSave={save} canSave={loadCanSave} />
        </div>
      }
    />
  );
}
