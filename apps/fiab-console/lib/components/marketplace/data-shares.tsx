'use client';

import { clientFetch } from '@/lib/client-fetch';
import { refusalText } from '@/lib/util/admin-refusal';
/**
 * DataShares — the "Data shares" surface of the unified Loom Marketplace.
 *
 * Bidirectional Databricks Delta Sharing, all real UC REST (no-vaporware):
 *
 *   Shared with me (inbound / subscribe)
 *     GET  /api/marketplace/sharing/providers?withShares=true
 *     GET  /api/marketplace/sharing/providers/[name]            (provider + shares)
 *     POST /api/marketplace/sharing/providers/[name]  {action:'mount', share_name, catalog_name}
 *     POST /api/marketplace/sharing/providers          (add provider from activation profile)
 *
 *   Shared by me (outbound / publish)
 *     GET/POST   /api/marketplace/sharing/shares
 *     GET/PATCH/DELETE /api/marketplace/sharing/shares/[name]   (objects + recipient grants)
 *     GET/POST   /api/marketplace/sharing/recipients
 *     GET/DELETE /api/marketplace/sharing/recipients/[name]
 *
 * Honest gate: when no Databricks workspace / Unity Catalog metastore is bound
 * (or Delta Sharing is disabled), the BFF returns 501 {gated:true} and a Fluent
 * MessageBar names the exact remediation — the full surface still renders.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Subtitle2, Body1, Caption1, Badge, Button, Spinner, Divider, Card, CardHeader,
  Input, Textarea, Field, Select, Combobox, Option, Tag, Tooltip, Tab, TabList, Switch, Checkbox,
  Table, TableHeader, TableRow, TableHeaderCell, TableBody, TableCell,
  MessageBar, MessageBarBody, MessageBarTitle,
  Dialog, DialogTrigger, DialogSurface, DialogTitle, DialogBody, DialogContent, DialogActions,
  Menu, MenuTrigger, MenuPopover, MenuList, MenuItem, MenuButton,
  makeStyles, tokens,
} from '@fluentui/react-components';
import {
  ArrowSync20Regular, Add20Regular, Delete20Regular, Share20Regular,
  CloudArrowDown20Regular, Copy20Regular, Database20Regular,
  CloudArrowDown24Regular, Share24Regular, Person24Regular,
  DatabaseSearch20Regular, DatabaseSearch24Regular,
  Code20Regular, DocumentText20Regular, PlugDisconnected20Regular,
} from '@fluentui/react-icons';
import { TileGrid } from '@/lib/components/ui/tile-grid';
import { EmptyState } from '@/lib/components/empty-state';
import { TeachingBanner } from '@/lib/components/shared/teaching-toast';
import { ShareExplorerDialog } from '@/lib/components/marketplace/share-explorer';
import {
  LakehouseTablePicker, RecipientPrincipalPicker,
  type PickedDeltaTable, type SelectedPrincipal,
} from '@/lib/components/marketplace/share-publish-pickers';
import { LOOM_ACCENT } from '@/lib/components/shared/accent-tokens';

const useStyles = makeStyles({
  pad: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalL, minHeight: 0, flex: 1 },
  tabs: { borderBottom: `1px solid ${tokens.colorNeutralStroke2}` },
  row: { display: 'flex', gap: tokens.spacingHorizontalM, alignItems: 'center', flexWrap: 'wrap' },
  hint: { color: tokens.colorNeutralForeground3 },
  card: {
    padding: tokens.spacingHorizontalL,
    display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalS,
    borderRadius: tokens.borderRadiusLarge,
    boxShadow: tokens.shadow4,
    border: `1px solid ${tokens.colorNeutralStroke2}`,
    transition: 'box-shadow 0.15s, transform 0.15s',
    ':hover': { boxShadow: tokens.shadow16, transform: 'translateY(-2px)' },
  },
  cardActions: { display: 'flex', gap: tokens.spacingHorizontalS, marginTop: tokens.spacingVerticalS, flexWrap: 'wrap', alignItems: 'center' },
  formGrid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: tokens.spacingHorizontalL },
  stack: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalM, minWidth: 0 },
  field: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalXS, minWidth: '200px' },
  mono: {
    fontFamily: 'Consolas, monospace', fontSize: tokens.fontSizeBase200, whiteSpace: 'pre-wrap', wordBreak: 'break-all',
    backgroundColor: tokens.colorNeutralBackground2, padding: tokens.spacingHorizontalM,
    borderRadius: tokens.borderRadiusMedium, maxHeight: '160px', overflow: 'auto',
  },
});

interface Gate { error: string; hint?: string; missing?: string }
interface ShareObj { name: string; data_object_type?: string; shared_as?: string }
interface Share { name: string; comment?: string; owner?: string; objects?: ShareObj[] }
interface Recipient { name: string; authentication_type?: string; comment?: string; tokens?: Array<{ activation_url?: string }>; disabled?: boolean }
interface Provider { name: string; comment?: string; data_provider_global_metastore_id?: string; shares?: Share[] }
interface MountedCatalog { name: string; provider_name?: string; share_name?: string; comment?: string; catalog_type?: string }

async function jget(url: string) {
  const r = await fetch(url);
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}

export function DataShares() {
  const s = useStyles();
  const [tab, setTab] = useState('inbound');
  const [host, setHost] = useState<string | null>(null);
  const [gate, setGate] = useState<Gate | null>(null);

  // inbound
  const [providers, setProviders] = useState<Provider[] | null>(null);
  // outbound
  const [shares, setShares] = useState<Share[] | null>(null);
  const [recipients, setRecipients] = useState<Recipient[] | null>(null);

  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  // Which sharing backend answered (LU-9). 'loom' = the Azure-native OSS Delta
  // Sharing server, where a recipient is Entra principals and a shared table is
  // an ADLS Delta path; 'databricks' = Unity Catalog Delta Sharing. The two need
  // genuinely different inputs, so the publishing dialogs branch on it rather
  // than showing fields that cannot work.
  const [backend, setBackend] = useState<'loom' | 'databricks'>('databricks');

  // Explore/Query dialog — opened from a successful mount OR the mounted-catalogs
  // list, scoped to a single subscribed catalog. Lifted here so both entry points
  // share one dialog instance. provider/share coordinates travel along so the
  // explorer can offer "Create lakehouse shortcut" (delta-sharing://share/…)
  // reusing the provider credential stored at add time (loom-dsp-<provider>).
  const [explore, setExplore] = useState<{ open: boolean; catalog: string | null; provider?: string; share?: string }>({ open: false, catalog: null });
  const openExplore = useCallback((catalog: string, provider?: string, share?: string) => setExplore({ open: true, catalog, provider, share }), []);

  const handleGate = (status: number, j: any): boolean => {
    if (status === 501 && j?.gated) { setGate({ error: j.error, hint: j.hint, missing: j.missing }); return true; }
    return false;
  };

  const loadInbound = useCallback(async () => {
    setErr(null);
    const { status, j } = await jget('/api/marketplace/sharing/providers?withShares=true');
    if (handleGate(status, j)) { setProviders([]); return; }
    setGate(null);
    if (!j.ok) { setErr(j.error || `HTTP ${status}`); setProviders([]); return; }
    setHost(j.host || null);
    setProviders(j.providers || []);
  }, []);

  const loadOutbound = useCallback(async () => {
    setErr(null);
    const [sh, rc] = await Promise.all([
      jget('/api/marketplace/sharing/shares'),
      jget('/api/marketplace/sharing/recipients'),
    ]);
    if (handleGate(sh.status, sh.j)) { setShares([]); setRecipients([]); return; }
    setGate(null);
    if (!sh.j.ok) { setErr(sh.j.error || `HTTP ${sh.status}`); setShares([]); }
    else { setHost(sh.j.host || null); setShares(sh.j.shares || []); setBackend(sh.j.backend === 'loom' ? 'loom' : 'databricks'); }
    if (rc.j.ok) setRecipients(rc.j.recipients || []); else setRecipients([]);
  }, []);

  useEffect(() => {
    if (tab === 'inbound' && providers === null) void loadInbound();
    if (tab === 'outbound' && shares === null) void loadOutbound();
  }, [tab, providers, shares, loadInbound, loadOutbound]);

  const refresh = () => { if (tab === 'inbound') void loadInbound(); else void loadOutbound(); };

  return (
    <div className={s.pad}>
      <div className={s.row}>
        <Share20Regular />
        <Subtitle2>Data shares — Delta Sharing</Subtitle2>
        <Button appearance="subtle" icon={<ArrowSync20Regular />} onClick={refresh}>Refresh</Button>
        {host && <Caption1 className={s.hint}>Metastore workspace: {host}</Caption1>}
      </div>
      <TeachingBanner
        surfaceKey="marketplace-data-shares"
        title="Share data without copying it"
        message="Live, no-copy data exchange via Databricks Unity Catalog Delta Sharing. Subscribe to shares others publish (including Databricks Marketplace listings), or publish your own tables to recipients inside or outside your tenant — the recipient reads the latest data directly, no pipeline required."
        icon={Share20Regular}
        learnMoreHref="https://learn.microsoft.com/azure/databricks/delta-sharing/"
      />
      <Caption1 className={s.hint}>
        Live, no-copy data exchange via Databricks Unity Catalog Delta Sharing. Subscribe to shares others publish
        (including Databricks Marketplace listings), or publish your own tables to recipients inside or outside your tenant.
      </Caption1>

      <TeachingBanner
        surfaceKey="marketplace-data-shares"
        icon={Share24Regular}
        accent={LOOM_ACCENT.teal}
        title="No-copy sharing with Delta Sharing"
        message="Shares are live pointers, not copies — recipients read your current Delta tables in place, with no duplication and no egress until they query. Mount an inbound provider under Shared with me, or publish your own tables to internal or external recipients under Shared by me."
      />

      <TabList selectedValue={tab} onTabSelect={(_, d) => setTab(String(d.value))} className={s.tabs}>
        <Tab value="inbound" icon={<CloudArrowDown20Regular />}>Shared with me</Tab>
        <Tab value="outbound" icon={<Share20Regular />}>Shared by me</Tab>
      </TabList>

      {gate && (
        <MessageBar intent="warning">
          <MessageBarBody>
            <MessageBarTitle>Delta Sharing not available</MessageBarTitle>
            {gate.error}{' '}
            {gate.hint}{gate.missing ? ` (set ${gate.missing} on loom-console).` : ''}
          </MessageBarBody>
        </MessageBar>
      )}
      {err && <MessageBar intent="error"><MessageBarBody>{err}</MessageBarBody></MessageBar>}

      {tab === 'inbound' && !gate && (
        <InboundPanel
          providers={providers} host={host} styles={s} onChange={loadInbound}
          busy={busy} setBusy={setBusy} onExplore={openExplore}
        />
      )}
      {tab === 'outbound' && !gate && (
        <OutboundPanel
          shares={shares} recipients={recipients} host={host} styles={s} backend={backend}
          onChange={loadOutbound} busy={busy} setBusy={setBusy}
        />
      )}

      <ShareExplorerDialog
        open={explore.open}
        setOpen={(o) => setExplore((prev) => ({ ...prev, open: o }))}
        catalog={explore.catalog}
        host={host}
        providerName={explore.provider}
        shareName={explore.share}
      />
    </div>
  );
}

/* ----------------------------- INBOUND ----------------------------- */

function InboundPanel({
  providers, host, styles, onChange, busy, setBusy, onExplore,
}: {
  providers: Provider[] | null;
  host: string | null;
  styles: ReturnType<typeof useStyles>;
  onChange: () => void;
  busy: boolean;
  setBusy: (b: boolean) => void;
  onExplore: (catalog: string, provider?: string, share?: string) => void;
}) {
  const [addOpen, setAddOpen] = useState(false);
  const [removeErr, setRemoveErr] = useState<string | null>(null);

  return (
    <>
      <div className={styles.row}>
        <Subtitle2>Providers sharing data with me</Subtitle2>
        <Button appearance="primary" icon={<Add20Regular />} onClick={() => setAddOpen(true)}>
          Add provider (activation file)
        </Button>
      </div>
      <Caption1 className={styles.hint}>
        A provider is an organization (or Databricks Marketplace listing) sharing live data with you. Mount one of its
        shares to get a read-only catalog — no data is copied.
      </Caption1>

      {providers === null && <Spinner size="tiny" />}
      {providers && providers.length === 0 && (
        <EmptyState
          icon={<CloudArrowDown24Regular />}
          title="No inbound providers yet"
          body="A provider is an organization (or Databricks Marketplace listing) sharing live data with you. Add one from a recipient activation file to mount its shares as read-only catalogs — no data is copied."
          primaryAction={{ label: 'Add provider', onClick: () => setAddOpen(true) }}
        />
      )}
      <TileGrid minTileWidth={280}>
        {(providers || []).map((p) => (
          <Card key={p.name} className={styles.card}>
            <CardHeader
              header={<Body1><b>{p.name}</b></Body1>}
              description={<Caption1 className={styles.hint}>{p.comment || (p.data_provider_global_metastore_id ? 'Databricks-to-Databricks' : 'Open Delta Sharing')}</Caption1>}
            />
            <div className={styles.row}>
              {(p.shares || []).length === 0
                ? <Caption1 className={styles.hint}>No shares exposed to you.</Caption1>
                : (p.shares || []).map((sh) => (
                    <MountShareButton key={sh.name} provider={p.name} share={sh.name} onDone={onChange} busy={busy} setBusy={setBusy} onExplore={onExplore} />
                  ))}
            </div>
            <div className={styles.cardActions}>
              <Button size="small" appearance="subtle" icon={<Delete20Regular />}
                onClick={async () => {
                  setBusy(true); setRemoveErr(null);
                  try {
                    // Surface the REAL outcome — this used to swallow the response,
                    // so a failed delete (e.g. dependent mounted catalogs) looked
                    // like "nothing happens" (operator report 2026-07-17).
                    const r = await clientFetch(`/api/marketplace/sharing/providers/${encodeURIComponent(p.name)}`, { method: 'DELETE' });
                    const j = await r.json().catch(() => null);
                    if (!r.ok || (j && j.ok === false)) {
                      const msg = refusalText(j, r.status);
                      setRemoveErr(
                        /dependent|catalog|in use/i.test(msg)
                          ? `Couldn't remove "${p.name}": ${msg} — unmount its subscribed catalogs below (Use / manage → Unmount) first, then retry.`
                          : `Couldn't remove "${p.name}": ${msg}`,
                      );
                      return;
                    }
                  } catch (e: any) {
                    setRemoveErr(`Couldn't remove "${p.name}": ${String(e?.message || e)}`);
                    return;
                  } finally {
                    setBusy(false);
                  }
                  onChange();
                }}>Remove</Button>
            </div>
          </Card>
        ))}
      </TileGrid>
      {removeErr && (
        <MessageBar intent="error" layout="multiline">
          <MessageBarBody><MessageBarTitle>Remove failed</MessageBarTitle>{removeErr}</MessageBarBody>
        </MessageBar>
      )}

      <Divider />

      <MountedCatalogs styles={styles} onExplore={onExplore} reloadKey={providers} />

      <AddProviderDialog open={addOpen} setOpen={setAddOpen} onDone={onChange} />
    </>
  );
}

/**
 * MountedCatalogs — the subscribed shares that are now read-only Unity Catalog
 * catalogs on the bound workspace. This is the "use it" surface: each mounted
 * catalog gets an Explore / Query action that opens the in-Loom catalog explorer.
 */
function MountedCatalogs({
  styles, onExplore, reloadKey,
}: { styles: ReturnType<typeof useStyles>; onExplore: (catalog: string, provider?: string, share?: string) => void; reloadKey: unknown }) {
  const [catalogs, setCatalogs] = useState<MountedCatalog[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  // "Open in notebook" — which catalog the workspace-picker dialog is open for.
  const [nbCatalog, setNbCatalog] = useState<string | null>(null);

  const load = useCallback(async () => {
    setErr(null); setCatalogs(null);
    const { status, j } = await jget('/api/marketplace/sharing/catalogs');
    if (!j.ok) {
      // A gate here is non-fatal for this section — the providers list above
      // already carries the primary gate; just show a short note.
      setErr(j.error || `HTTP ${status}`); setCatalogs([]); return;
    }
    setCatalogs(j.catalogs || []);
  }, []);

  // Reload when the providers list changes (e.g. just after a successful mount).
  useEffect(() => { void load(); }, [load, reloadKey]);

  return (
    <>
      <div className={styles.row}>
        <DatabaseSearch20Regular />
        <Subtitle2>Subscribed shares — explore &amp; query</Subtitle2>
        <Button appearance="subtle" size="small" icon={<ArrowSync20Regular />} onClick={() => { void load(); }}>Refresh</Button>
      </div>
      <Caption1 className={styles.hint}>
        Each subscribed share is mounted as a read-only catalog. Open one to browse its schemas and tables, preview
        data, and run read-only SQL — live against the Databricks SQL warehouse, no copies.
      </Caption1>

      {catalogs === null && <Spinner size="tiny" />}
      {err && <Caption1 className={styles.hint}>{err}</Caption1>}
      {catalogs && catalogs.length === 0 && !err && (
        <EmptyState
          icon={<DatabaseSearch24Regular />}
          title="No subscribed shares yet"
          body="Subscribe to one of the provider shares above. Once mounted, it appears here as a read-only catalog you can explore and query directly inside Loom."
        />
      )}
      {catalogs && catalogs.length > 0 && (
        <TileGrid minTileWidth={280}>
          {catalogs.map((c) => (
            <Card key={c.name} className={styles.card}>
              <CardHeader
                image={<Database20Regular />}
                header={<Body1><b>{c.name}</b></Body1>}
                description={
                  <Caption1 className={styles.hint}>
                    {c.share_name ? `Share: ${c.provider_name ? `${c.provider_name}.` : ''}${c.share_name}` : (c.comment || 'Delta Sharing catalog')}
                  </Caption1>
                }
              />
              <div className={styles.cardActions}>
                <Button size="small" appearance="primary" icon={<DatabaseSearch20Regular />} onClick={() => onExplore(c.name, c.provider_name, c.share_name)}>
                  Explore &amp; query
                </Button>
                <Menu>
                  <MenuTrigger disableButtonEnhancement>
                    <MenuButton size="small" appearance="subtle">Use / manage</MenuButton>
                  </MenuTrigger>
                  <MenuPopover>
                    <MenuList>
                      <MenuItem icon={<Copy20Regular />} onClick={() => copyText(c.name)}>
                        Copy catalog name
                      </MenuItem>
                      <MenuItem icon={<Code20Regular />} onClick={() => setNbCatalog(c.name)}>
                        Open in notebook…
                      </MenuItem>
                      <MenuItem icon={<Code20Regular />} onClick={() => copyText(sparkReadSnippet(c.name))}>
                        Copy Spark read (notebook)
                      </MenuItem>
                      <MenuItem icon={<DocumentText20Regular />} onClick={() => copyText(sqlSnippet(c.name))}>
                        Copy SQL query
                      </MenuItem>
                      <MenuItem
                        icon={<PlugDisconnected20Regular />}
                        onClick={async () => {
                          if (!confirm(`Unmount "${c.name}"? This removes the local read-only mount only — the provider's source data is untouched and you can re-mount the share anytime.`)) return;
                          try {
                            const r = await clientFetch(`/api/marketplace/sharing/catalogs?name=${encodeURIComponent(c.name)}`, { method: 'DELETE' });
                            const j = await r.json().catch(() => null);
                            if (!r.ok || (j && j.ok === false)) { setErr(`Unmount "${c.name}" failed: ${refusalText(j, r.status)}`); return; }
                          } catch (e: any) {
                            setErr(`Unmount "${c.name}" failed: ${String(e?.message || e)}`); return;
                          }
                          void load();
                        }}
                      >
                        Unmount (unsubscribe)
                      </MenuItem>
                    </MenuList>
                  </MenuPopover>
                </Menu>
              </div>
            </Card>
          ))}
        </TileGrid>
      )}
      <OpenInNotebookDialog catalog={nbCatalog} onClose={() => setNbCatalog(null)} />
    </>
  );
}

/**
 * OpenInNotebookDialog — pick a workspace, create a real notebook item seeded
 * with explore + read cells for the mounted share catalog, then navigate to it.
 * This is the "use it in a notebook" bridge from Marketplace → workspace items.
 */
function OpenInNotebookDialog({ catalog, onClose }: { catalog: string | null; onClose: () => void }) {
  const [wsList, setWsList] = useState<{ id: string; displayName: string }[] | null>(null);
  const [wsId, setWsId] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    if (!catalog) return;
    setName(`Explore ${catalog}`); setErr(null); setWsList(null); setWsId('');
    clientFetch('/api/workspaces').then((r) => r.json()).then((d: any) => {
      const list = (Array.isArray(d) ? d : (d?.workspaces || [])).map((w: any) => ({ id: w.id, displayName: w.displayName || w.name || w.id }));
      setWsList(list);
      if (list.length) setWsId(list[0].id);
    }).catch((e) => { setErr(String(e?.message || e)); setWsList([]); });
  }, [catalog]);

  const create = useCallback(async () => {
    if (!catalog || !wsId) return;
    setBusy(true); setErr(null);
    try {
      const code = `# Explore the "${catalog}" Delta share (live, read-only — no data copied)\n`
        + `spark.sql("SHOW SCHEMAS IN \`${catalog}\`").show()\n\n`
        + `# List tables in a schema:\n`
        + `# spark.sql("SHOW TABLES IN \`${catalog}\`.<schema>").show()\n\n`
        + `# Read a shared table:\n`
        + `# df = spark.read.table("${catalog}.<schema>.<table>")\n`
        + `# display(df)\n`;
      const r = await clientFetch(`/api/items/notebook?workspaceId=${encodeURIComponent(wsId)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ displayName: name.trim() || `Explore ${catalog}`, definition: { code, lang: 'python' } }),
      });
      const j = await r.json().catch(() => null);
      if (!j?.ok || !j.notebook?.id) { setErr(j?.error || `HTTP ${r.status}`); return; }
      window.location.href = `/items/notebook/${j.notebook.id}`;
    } catch (e: any) {
      setErr(String(e?.message || e));
    } finally {
      setBusy(false);
    }
  }, [catalog, wsId, name]);

  return (
    <Dialog open={!!catalog} onOpenChange={(_, d) => { if (!d.open) onClose(); }}>
      <DialogSurface>
        <DialogBody>
          <DialogTitle>Open “{catalog}” in a notebook</DialogTitle>
          <DialogContent>
            <div style={{ display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalM }}>
              <Caption1>
                Creates a notebook seeded with cells that browse this share&apos;s schemas and read its tables —
                live against the mounted catalog, no data copied.
              </Caption1>
              {err && <MessageBar intent="error"><MessageBarBody>{err}</MessageBarBody></MessageBar>}
              <Field label="Workspace" required>
                {wsList === null ? <Spinner size="tiny" /> : (
                  <Select value={wsId} onChange={(_, d) => setWsId(d.value)}>
                    {wsList.map((w) => <option key={w.id} value={w.id}>{w.displayName}</option>)}
                  </Select>
                )}
              </Field>
              <Field label="Notebook name" required>
                <Input value={name} onChange={(_, d) => setName(d.value)} />
              </Field>
            </div>
          </DialogContent>
          <DialogActions>
            <Button appearance="secondary" onClick={onClose}>Cancel</Button>
            <Button appearance="primary" disabled={busy || !wsId || !name.trim()} icon={busy ? <Spinner size="tiny" /> : undefined} onClick={() => { void create(); }}>
              {busy ? 'Creating…' : 'Create notebook'}
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}

/** Copy text to the clipboard (best-effort; silent on older browsers). */
function copyText(text: string) {
  try { void navigator.clipboard?.writeText(text); } catch { /* noop */ }
}
/** A ready-to-paste PySpark cell reading a table from a mounted Delta-Share catalog. */
function sparkReadSnippet(catalog: string): string {
  return `# Read a table from the "${catalog}" Delta share (live, no copy).\n`
    + `# Replace <schema>.<table> with a table you saw in Explore & query.\n`
    + `df = spark.read.table("${catalog}.<schema>.<table>")\n`
    + `display(df)\n`;
}
/** A ready-to-paste SQL query against a mounted Delta-Share catalog. */
function sqlSnippet(catalog: string): string {
  return `-- Query a table from the "${catalog}" Delta share.\n`
    + `-- Replace <schema>.<table> with a table you saw in Explore & query.\n`
    + `SELECT * FROM \`${catalog}\`.<schema>.<table> LIMIT 100;`;
}

function MountShareButton({
  provider, share, onDone, busy, setBusy, onExplore,
}: { provider: string; share: string; onDone: () => void; busy: boolean; setBusy: (b: boolean) => void; onExplore: (catalog: string, provider?: string, share?: string) => void }) {
  const [open, setOpen] = useState(false);
  const [catalog, setCatalog] = useState(`${provider}_${share}`.replace(/[^a-zA-Z0-9_]/g, '_'));
  const [msg, setMsg] = useState<string | null>(null);
  // Set to the mounted catalog name on success so the success state can offer
  // the in-Loom "Explore / Query" action (the missing "use it" path).
  const [mounted, setMounted] = useState<string | null>(null);
  const reset = () => { setMsg(null); setMounted(null); };
  return (
    <Dialog open={open} onOpenChange={(_, d) => { setOpen(d.open); if (!d.open) reset(); }}>
      <DialogTrigger disableButtonEnhancement>
        <Button size="small" icon={<Database20Regular />}>Subscribe: {share}</Button>
      </DialogTrigger>
      <DialogSurface>
        <DialogBody>
          <DialogTitle>Subscribe to {provider}.{share}</DialogTitle>
          <DialogContent>
            {msg ? <MessageBar intent={mounted ? 'success' : 'error'}><MessageBarBody>{msg}</MessageBarBody></MessageBar> : (
              <Field label="New catalog name" hint="The share is mounted as a read-only Unity Catalog catalog.">
                <Input value={catalog} onChange={(_, d) => setCatalog(d.value)} />
              </Field>
            )}
          </DialogContent>
          <DialogActions>
            {!msg && (
              <Button appearance="primary" disabled={busy || !catalog} onClick={async () => {
                setBusy(true);
                const r = await clientFetch(`/api/marketplace/sharing/providers/${encodeURIComponent(provider)}`, {
                  method: 'POST', headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ action: 'mount', share_name: share, catalog_name: catalog }),
                });
                const j = await r.json();
                setBusy(false);
                if (j.ok) {
                  setMounted(catalog);
                  setMsg(`Mounted as read-only catalog "${catalog}". Explore and query it right here in Loom.`);
                  onDone();
                } else {
                  setMounted(null);
                  setMsg(refusalText(j, r.status));
                }
              }}>Subscribe</Button>
            )}
            {mounted && (
              <Button appearance="primary" icon={<DatabaseSearch20Regular />}
                onClick={() => { const c = mounted; setOpen(false); reset(); onExplore(c, provider, share); }}>
                Explore &amp; query
              </Button>
            )}
            <DialogTrigger disableButtonEnhancement><Button appearance="secondary" onClick={reset}>Close</Button></DialogTrigger>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}

function AddProviderDialog({ open, setOpen, onDone }: { open: boolean; setOpen: (b: boolean) => void; onDone: () => void }) {
  const s = useStyles();
  const [name, setName] = useState('');
  const [endpoint, setEndpoint] = useState('');
  const [bearerToken, setBearerToken] = useState('');
  const [version, setVersion] = useState('1');
  const [comment, setComment] = useState('');
  const [showPaste, setShowPaste] = useState(false);
  const [pasteText, setPasteText] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  // Convenience: a provider hands you a Delta Sharing activation FILE (JSON).
  // Rather than make the JSON the config surface (no-freeform-config), we parse
  // it into the structured fields so the form stays the source of truth.
  const autofillFromProfile = () => {
    setErr(null);
    try {
      const p = JSON.parse(pasteText);
      if (p.endpoint) setEndpoint(String(p.endpoint));
      if (p.bearerToken) setBearerToken(String(p.bearerToken));
      if (p.shareCredentialsVersion != null) setVersion(String(p.shareCredentialsVersion));
      setShowPaste(false);
      setPasteText('');
    } catch {
      setErr('That doesn’t look like a valid activation profile (expected JSON with endpoint + bearerToken).');
    }
  };

  return (
    <Dialog open={open} onOpenChange={(_, d) => setOpen(d.open)}>
      <DialogSurface>
        <DialogBody>
          <DialogTitle>Add an inbound provider</DialogTitle>
          <DialogContent>
            <Caption1 className={s.hint}>
              Enter the Delta Sharing connection a provider gave you (e.g. from a Databricks Marketplace listing or a
              third party using open Delta Sharing). Have the activation <em>file</em>? Use “Paste activation file” to fill it in.
            </Caption1>
            <Field label="Provider name" required style={{ marginTop: tokens.spacingVerticalS }}>
              <Input value={name} onChange={(_, d) => setName(d.value)} placeholder="acme-weather-data" />
            </Field>
            <Field label="Sharing endpoint URL" required style={{ marginTop: tokens.spacingVerticalS }}>
              <Input type="url" value={endpoint} onChange={(_, d) => setEndpoint(d.value)}
                placeholder="https://sharing.delta.io/delta-sharing/" />
            </Field>
            <Field label="Bearer token" required style={{ marginTop: tokens.spacingVerticalS }}>
              <Input type="password" value={bearerToken} onChange={(_, d) => setBearerToken(d.value)}
                placeholder="Token from the activation file" />
            </Field>
            <Field label="Credentials version" style={{ marginTop: tokens.spacingVerticalS }}>
              <Select value={version} onChange={(_, d) => setVersion(d.value)}>
                <option value="1">1</option>
              </Select>
            </Field>
            <Field label="Comment" style={{ marginTop: tokens.spacingVerticalS }}>
              <Input value={comment} onChange={(_, d) => setComment(d.value)} />
            </Field>
            <div style={{ marginTop: tokens.spacingVerticalS }}>
              <Button size="small" appearance="subtle" onClick={() => setShowPaste((v) => !v)}>
                {showPaste ? 'Hide activation file paste' : 'Paste activation file (JSON) to auto-fill…'}
              </Button>
            </div>
            {showPaste && (
              <Field label="Activation profile (JSON)" style={{ marginTop: tokens.spacingVerticalS }}>
                <Textarea value={pasteText} onChange={(_, d) => setPasteText(d.value)} rows={4}
                  placeholder='{"shareCredentialsVersion":1,"endpoint":"https://…","bearerToken":"…"}' />
                <div style={{ marginTop: tokens.spacingVerticalXS }}>
                  <Button size="small" appearance="secondary" disabled={!pasteText.trim()} onClick={autofillFromProfile}>
                    Auto-fill from file
                  </Button>
                </div>
              </Field>
            )}
            {err && <MessageBar intent="error"><MessageBarBody>{err}</MessageBarBody></MessageBar>}
          </DialogContent>
          <DialogActions>
            <Button appearance="primary" disabled={busy || !name || !endpoint || !bearerToken} onClick={async () => {
              setBusy(true); setErr(null);
              const profile = JSON.stringify({
                shareCredentialsVersion: Number(version) || 1,
                endpoint: endpoint.trim(),
                bearerToken: bearerToken.trim(),
              });
              const r = await clientFetch('/api/marketplace/sharing/providers', {
                method: 'POST', headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ name, recipient_profile_str: profile, comment }),
              });
              const j = await r.json(); setBusy(false);
              if (!j.ok) { setErr(refusalText(j, r.status)); return; }
              setOpen(false); setName(''); setEndpoint(''); setBearerToken(''); setVersion('1'); setComment(''); onDone();
            }}>{busy ? 'Adding…' : 'Add provider'}</Button>
            <DialogTrigger disableButtonEnhancement><Button appearance="secondary">Cancel</Button></DialogTrigger>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}

/* ----------------------------- OUTBOUND ----------------------------- */

function OutboundPanel({
  shares, recipients, host, styles, backend, onChange, busy, setBusy,
}: {
  shares: Share[] | null;
  recipients: Recipient[] | null;
  host: string | null;
  styles: ReturnType<typeof useStyles>;
  backend: 'loom' | 'databricks';
  onChange: () => void;
  busy: boolean;
  setBusy: (b: boolean) => void;
}) {
  const [shareOpen, setShareOpen] = useState(false);
  const [recipOpen, setRecipOpen] = useState(false);

  return (
    <>
      <div className={styles.row}>
        <Subtitle2>Shares I publish</Subtitle2>
        <Button appearance="primary" icon={<Add20Regular />} onClick={() => setShareOpen(true)}>New share</Button>
      </div>
      {shares === null && <Spinner size="tiny" />}
      {shares && shares.length === 0 && (
        <EmptyState
          icon={<Share24Regular />}
          title="No shares published yet"
          body="A share is a read-only collection of tables you expose to recipients inside or outside your tenant via Delta Sharing. Create one, add tables, then grant a recipient."
          primaryAction={{ label: 'New share', onClick: () => setShareOpen(true) }}
        />
      )}
      <TileGrid minTileWidth={280}>
        {(shares || []).map((sh) => (
          <ShareCard key={sh.name} share={sh} recipients={recipients || []} host={host} styles={styles}
            backend={backend} onChange={onChange} busy={busy} setBusy={setBusy} />
        ))}
      </TileGrid>

      <Divider />

      <div className={styles.row}>
        <Subtitle2>Recipients</Subtitle2>
        <Button appearance="primary" icon={<Add20Regular />} onClick={() => setRecipOpen(true)}>New recipient</Button>
      </div>
      <Caption1 className={styles.hint}>
        A recipient is who you share with. TOKEN = open Delta Sharing (any client, via an activation link). DATABRICKS =
        another Unity Catalog metastore (by its sharing identifier).
      </Caption1>
      {recipients === null && <Spinner size="tiny" />}
      {recipients && recipients.length === 0 && (
        <EmptyState
          icon={<Person24Regular />}
          title="No recipients yet"
          body="A recipient is who you share with — TOKEN for open Delta Sharing (any client, via an activation link) or DATABRICKS for another Unity Catalog metastore."
          primaryAction={{ label: 'New recipient', onClick: () => setRecipOpen(true) }}
        />
      )}
      {recipients && recipients.length > 0 && (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHeaderCell>Name</TableHeaderCell>
              <TableHeaderCell>Auth</TableHeaderCell>
              <TableHeaderCell>Activation</TableHeaderCell>
              {backend === 'loom' && <TableHeaderCell>Access</TableHeaderCell>}
              <TableHeaderCell>Actions</TableHeaderCell>
            </TableRow>
          </TableHeader>
          <TableBody>
            {recipients.map((r) => (
              <TableRow key={r.name}>
                <TableCell>{r.name}</TableCell>
                <TableCell><Badge appearance="outline">{r.authentication_type}</Badge></TableCell>
                <TableCell>
                  {r.tokens?.[0]?.activation_url
                    ? <Tooltip content={r.tokens[0].activation_url!} relationship="label">
                        <Button size="small" icon={<Copy20Regular />}
                          onClick={() => navigator.clipboard?.writeText(r.tokens![0].activation_url!)}>Copy link</Button>
                      </Tooltip>
                    : <Caption1 className={styles.hint}>—</Caption1>}
                </TableCell>
                {backend === 'loom' && (
                  <TableCell>
                    {/* Suspend keeps the record, the grants, and the audit history
                        while stopping every protocol call on the next request —
                        DELETE loses the grant list an investigation needs. */}
                    <Tooltip
                      relationship="description"
                      content={r.disabled
                        ? 'Suspended: this recipient is refused at authentication. Its grants are preserved.'
                        : 'Active. Turn off to suspend all access immediately without deleting the recipient.'}
                    >
                      <Switch
                        checked={!r.disabled}
                        disabled={busy}
                        label={r.disabled ? 'Suspended' : 'Active'}
                        aria-label={`Access for ${r.name}`}
                        onChange={async (_, d) => {
                          setBusy(true);
                          await clientFetch(`/api/marketplace/sharing/recipients/${encodeURIComponent(r.name)}`, {
                            method: 'PATCH',
                            headers: { 'content-type': 'application/json' },
                            body: JSON.stringify({ disabled: !d.checked }),
                          });
                          setBusy(false); onChange();
                        }}
                      />
                    </Tooltip>
                  </TableCell>
                )}
                <TableCell>
                  <Button size="small" appearance="subtle" icon={<Delete20Regular />} aria-label="Delete recipient"
                    onClick={async () => {
                      setBusy(true);
                      await clientFetch(`/api/marketplace/sharing/recipients/${encodeURIComponent(r.name)}`, { method: 'DELETE' });
                      setBusy(false); onChange();
                    }} />
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}

      <NewShareDialog open={shareOpen} setOpen={setShareOpen} onDone={onChange} />
      <NewRecipientDialog open={recipOpen} setOpen={setRecipOpen} backend={backend} onDone={onChange} />
    </>
  );
}

function ShareCard({
  share, recipients, host, styles, backend, onChange, busy, setBusy,
}: {
  share: Share; recipients: Recipient[]; host: string | null;
  styles: ReturnType<typeof useStyles>; backend: 'loom' | 'databricks';
  onChange: () => void; busy: boolean; setBusy: (b: boolean) => void;
}) {
  const [addObjOpen, setAddObjOpen] = useState(false);
  const [grant, setGrant] = useState('');
  return (
    <Card className={styles.card}>
      <CardHeader header={<Body1><b>{share.name}</b></Body1>}
        description={<Caption1 className={styles.hint}>{share.comment || `${(share.objects || []).length} object(s)`}</Caption1>} />
      <div className={styles.row}>
        {(share.objects || []).length === 0
          ? <Caption1 className={styles.hint}>No tables added yet.</Caption1>
          : (share.objects || []).map((o) => <Tag key={o.name} size="small">{o.shared_as || o.name}</Tag>)}
      </div>
      <div className={styles.cardActions}>
        <Button size="small" icon={<Add20Regular />} onClick={() => setAddObjOpen(true)}>Add table</Button>
        <div className={styles.row}>
          <Select value={grant} onChange={(_, d) => setGrant(d.value)} aria-label="Recipient to grant">
            <option value="">Grant recipient…</option>
            {recipients.map((r) => <option key={r.name} value={r.name}>{r.name}</option>)}
          </Select>
          <Button size="small" disabled={!grant || busy} onClick={async () => {
            setBusy(true);
            await clientFetch(`/api/marketplace/sharing/shares/${encodeURIComponent(share.name)}`, {
              method: 'PATCH', headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ grant: [grant] }),
            });
            setBusy(false); setGrant(''); onChange();
          }}>Grant</Button>
        </div>
        <Button size="small" appearance="subtle" icon={<Delete20Regular />} aria-label="Delete share"
          onClick={async () => {
            setBusy(true);
            await clientFetch(`/api/marketplace/sharing/shares/${encodeURIComponent(share.name)}`, { method: 'DELETE' });
            setBusy(false); onChange();
          }} />
      </div>
      <AddObjectDialog open={addObjOpen} setOpen={setAddObjOpen} shareName={share.name} host={host}
        backend={backend} existingObjects={share.objects || []} onDone={onChange} />
    </Card>
  );
}

/** Cascading Catalog → Schema → Table picker over /api/catalog/browse (UC). */
function AddObjectDialog({
  open, setOpen, shareName, host, backend, existingObjects, onDone,
}: {
  open: boolean; setOpen: (b: boolean) => void; shareName: string; host: string | null;
  backend: 'loom' | 'databricks'; existingObjects?: ShareObj[]; onDone: () => void;
}) {
  const s = useStyles();
  // LU-9 Loom backend: a share entry is a schema + table name + the ADLS Gen2
  // Delta root the sharing server reads. All three used to be raw <Input>s
  // (issue #2618 — a loom_no_freeform_config violation, and a parity regression
  // against the Databricks cascade below). Now the Delta root is PICKED, via
  // Workspace → Lakehouse → Delta table, and the two recipient-facing names are
  // derived from that pick.
  const [loomTable, setLoomTable] = useState('');
  const [loomSchema, setLoomSchema] = useState('');
  const [picked, setPicked] = useState<PickedDeltaTable | null>(null);
  // Change Data Feed. The protocol's `changes` endpoint only works for a table
  // the server was told to share history for, so this has to reach the manifest.
  const [loomHistory, setLoomHistory] = useState(false);
  const [catalogs, setCatalogs] = useState<string[]>([]);
  const [schemas, setSchemas] = useState<string[]>([]);
  const [tables, setTables] = useState<Array<{ full: string; name: string }>>([]);
  const [cat, setCat] = useState(''); const [sch, setSch] = useState(''); const [tbl, setTbl] = useState('');
  const [sharedAs, setSharedAs] = useState('');
  const [busy, setBusy] = useState(false); const [err, setErr] = useState<string | null>(null);

  // Schemas ALREADY used by this share — a real enumeration (the share's own
  // published objects are `schema.table`), so the second table you publish
  // reuses the first one's schema by picking it. The Combobox stays freeform
  // because a share's schema list is whatever the publisher creates: it is a
  // namespace this operator invents, not an identifier Loom can enumerate.
  const shareSchemas = useMemo(() => Array.from(new Set(
    (existingObjects || [])
      .map((o) => String(o.shared_as || o.name || '').split('.')[0].trim())
      .filter(Boolean),
  )).sort(), [existingObjects]);

  // Picking a Delta table derives both recipient-facing names, so the common
  // path needs zero typing: schema defaults to the lakehouse it came from
  // (reusing an existing share schema when the names match), table to the
  // source table's own name.
  const onPick = useCallback((t: PickedDeltaTable | null) => {
    setPicked(t);
    if (!t) return;
    setLoomTable((prev) => prev || t.name);
    setLoomSchema((prev) => prev || t.lakehouseName || 'shared');
  }, []);

  const browse = useCallback(async (path: string[]) => {
    if (!host) return [];
    const { j } = await jget(`/api/catalog/browse?source=unity-catalog&path=${encodeURIComponent([host, ...path].join('|'))}`);
    return j.ok ? (j.nodes || []) : [];
  }, [host]);

  // The cascade below browses a Unity Catalog metastore. On the Loom backend
  // `host` is the sharing SERVER's FQDN and no metastore exists, so firing these
  // would issue /api/catalog/browse?source=unity-catalog&path=<sharing-fqdn> on
  // every dialog open — a call to the wrong backend that can only fail.
  const ucBrowse = backend !== 'loom';
  useEffect(() => { if (ucBrowse && open && host) void browse([]).then((n) => setCatalogs(n.map((x: any) => x.id))); }, [ucBrowse, open, host, browse]);
  useEffect(() => { setSch(''); setTbl(''); setSchemas([]); setTables([]); if (ucBrowse && cat) void browse([cat]).then((n) => setSchemas(n.map((x: any) => x.id))); }, [ucBrowse, cat, browse]);
  useEffect(() => { setTbl(''); setTables([]); if (ucBrowse && cat && sch) void browse([cat, sch]).then((n) => setTables(n.filter((x: any) => x.kind === 'table').map((x: any) => ({ full: x.meta?.full_name || `${cat}.${sch}.${x.id}`, name: x.id })))); }, [ucBrowse, cat, sch, browse]);

  return (
    <Dialog open={open} onOpenChange={(_, d) => setOpen(d.open)}>
      <DialogSurface>
        <DialogBody>
          <DialogTitle>Add a table to {shareName}</DialogTitle>
          <DialogContent>
            {backend === 'loom' ? (
              <div className={s.stack}>
                <LakehouseTablePicker open={open} selected={picked} onSelect={onPick} />
                <div className={s.formGrid}>
                  <Field
                    label="Schema (as the recipient sees it)" required className={s.field}
                    hint="The middle level of share.schema.table. Defaults to the lakehouse; pick a schema this share already uses, or type a new one."
                  >
                    <Combobox
                      freeform
                      placeholder="gold"
                      value={loomSchema}
                      selectedOptions={loomSchema ? [loomSchema] : []}
                      onOptionSelect={(_e, d) => setLoomSchema(d.optionValue || '')}
                      onChange={(e) => setLoomSchema(e.target.value)}
                    >
                      {shareSchemas.map((x) => <Option key={x} value={x}>{x}</Option>)}
                    </Combobox>
                  </Field>
                  <Field
                    label="Table (as the recipient sees it)" required className={s.field}
                    hint="Defaults to the source table's own name. Change it to publish under an alias."
                  >
                    <Input value={loomTable} onChange={(_, d) => setLoomTable(d.value)}
                      placeholder={picked?.name || 'revenue'} />
                  </Field>
                  <Field
                    label="Share history (CDF)" className={s.field}
                    hint="Publishes the Delta change data feed as well as the current snapshot, so the recipient's client can call /changes. Without it, a CDF read fails at the server."
                  >
                    <Checkbox
                      checked={loomHistory}
                      onChange={(_, d) => setLoomHistory(!!d.checked)}
                      label="Recipients may read table history"
                    />
                  </Field>
                </div>
              </div>
            ) : (
            <div className={s.formGrid}>
              <Field label="Catalog" required className={s.field}>
                <Select value={cat} onChange={(_, d) => setCat(d.value)}>
                  <option value="">Select…</option>{catalogs.map((c) => <option key={c} value={c}>{c}</option>)}
                </Select>
              </Field>
              <Field label="Schema" required className={s.field}>
                <Select value={sch} onChange={(_, d) => setSch(d.value)} disabled={!cat}>
                  <option value="">Select…</option>{schemas.map((c) => <option key={c} value={c}>{c}</option>)}
                </Select>
              </Field>
              <Field label="Table" required className={s.field}>
                <Select value={tbl} onChange={(_, d) => setTbl(d.value)} disabled={!sch}>
                  <option value="">Select…</option>{tables.map((t) => <option key={t.full} value={t.full}>{t.name}</option>)}
                </Select>
              </Field>
              <Field label="Shared as (alias)" className={s.field} hint="Optional name the recipient sees.">
                <Input value={sharedAs} onChange={(_, d) => setSharedAs(d.value)} placeholder={tbl.split('.').pop() || ''} />
              </Field>
            </div>
            )}
            {backend === 'loom' && (
              <MessageBar intent="info" layout="multiline" style={{ marginTop: tokens.spacingVerticalS }}>
                <MessageBarBody>
                  Recipients see this table after the sharing server&apos;s manifest is re-applied — it
                  reads its share list at boot. Grants and revocations take effect immediately.
                </MessageBarBody>
              </MessageBar>
            )}
            {err && <MessageBar intent="error"><MessageBarBody>{err}</MessageBarBody></MessageBar>}
          </DialogContent>
          <DialogActions>
            <Button
              appearance="primary"
              disabled={busy || (backend === 'loom' ? !(loomSchema.trim() && loomTable.trim() && picked) : !tbl)}
              onClick={async () => {
                setBusy(true); setErr(null);
                const addObjects = backend === 'loom'
                  ? [{
                    schema: loomSchema.trim(), name: loomTable.trim(),
                    location: picked!.location, historyShared: loomHistory,
                  }]
                  : [{ name: tbl, data_object_type: 'TABLE', ...(sharedAs ? { shared_as: sharedAs } : {}) }];
                const r = await clientFetch(`/api/marketplace/sharing/shares/${encodeURIComponent(shareName)}`, {
                  method: 'PATCH', headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ addObjects }),
                });
                const j = await r.json(); setBusy(false);
                if (!j.ok) { setErr([j.error, j.hint].filter(Boolean).join(' — ') || 'Failed'); return; }
                setOpen(false); setCat(''); setSch(''); setTbl(''); setSharedAs('');
                setLoomSchema(''); setLoomTable(''); setPicked(null); setLoomHistory(false); onDone();
              }}
            >{busy ? 'Adding…' : 'Add table'}</Button>
            <DialogTrigger disableButtonEnhancement><Button appearance="secondary">Cancel</Button></DialogTrigger>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}

function NewShareDialog({ open, setOpen, onDone }: { open: boolean; setOpen: (b: boolean) => void; onDone: () => void }) {
  const [name, setName] = useState(''); const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false); const [err, setErr] = useState<string | null>(null);
  return (
    <Dialog open={open} onOpenChange={(_, d) => setOpen(d.open)}>
      <DialogSurface>
        <DialogBody>
          <DialogTitle>New share</DialogTitle>
          <DialogContent>
            <Field label="Share name" required><Input value={name} onChange={(_, d) => setName(d.value)} placeholder="sales_2026" /></Field>
            <Field label="Comment" style={{ marginTop: tokens.spacingVerticalS }}><Input value={comment} onChange={(_, d) => setComment(d.value)} /></Field>
            {err && <MessageBar intent="error"><MessageBarBody>{err}</MessageBarBody></MessageBar>}
          </DialogContent>
          <DialogActions>
            <Button appearance="primary" disabled={busy || !name} onClick={async () => {
              setBusy(true); setErr(null);
              const r = await clientFetch('/api/marketplace/sharing/shares', {
                method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, comment }),
              });
              const j = await r.json(); setBusy(false);
              if (!j.ok) { setErr([j.error, j.hint].filter(Boolean).join(' — ') || 'Failed'); return; }
              setOpen(false); setName(''); setComment(''); onDone();
            }}>{busy ? 'Creating…' : 'Create'}</Button>
            <DialogTrigger disableButtonEnhancement><Button appearance="secondary">Cancel</Button></DialogTrigger>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}

function NewRecipientDialog({ open, setOpen, backend, onDone }: {
  open: boolean; setOpen: (b: boolean) => void; backend: 'loom' | 'databricks'; onDone: () => void;
}) {
  // LU-9 Loom backend: a recipient IS a set of Entra principals. There is no
  // activation URL to surface and no long-lived bearer profile to mail — that
  // file would be both the identity and the credential, unrevocable per
  // recipient and unattributable per call.
  //
  // These used to be hand-typed GUIDs in a comma-separated <Input> (issue
  // #2618). They are now picked from real Microsoft Graph search via the shared
  // IdentityPicker — the same people-picker the access-governance surfaces use.
  const [principals, setPrincipals] = useState<SelectedPrincipal[]>([]);
  const s = useStyles();
  const [name, setName] = useState(''); const [auth, setAuth] = useState('TOKEN');
  const [gmid, setGmid] = useState(''); const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false); const [err, setErr] = useState<string | null>(null);
  const [activation, setActivation] = useState<string | null>(null);
  return (
    <Dialog open={open} onOpenChange={(_, d) => { setOpen(d.open); if (!d.open) { setActivation(null); } }}>
      <DialogSurface>
        <DialogBody>
          <DialogTitle>New recipient</DialogTitle>
          <DialogContent>
            {activation ? (
              <>
                <MessageBar intent="success"><MessageBarBody>Recipient created. Send this activation link to the recipient — it is shown once.</MessageBarBody></MessageBar>
                <div className={s.mono} style={{ marginTop: tokens.spacingVerticalS }}>{activation}</div>
                <Button size="small" icon={<Copy20Regular />} style={{ marginTop: tokens.spacingVerticalS }}
                  onClick={() => navigator.clipboard?.writeText(activation)}>Copy activation link</Button>
              </>
            ) : (
              <>
                <Field label="Recipient name" required><Input value={name} onChange={(_, d) => setName(d.value)} placeholder="partner-acme" /></Field>
                {backend === 'loom' ? (
                  <>
                    <Field
                      label="Recipient principals" required style={{ marginTop: tokens.spacingVerticalS }}
                      hint="The guest/B2B users and service principals that ARE this recipient. They present an Entra token — Loom mints no long-lived bearer profile."
                    >
                      <RecipientPrincipalPicker selected={principals} onChange={setPrincipals} />
                    </Field>
                    <MessageBar intent="info" layout="multiline" style={{ marginTop: tokens.spacingVerticalS }}>
                      <MessageBarBody>
                        Created with no shares. Grant it a share from the share card — creation never
                        implies access.
                      </MessageBarBody>
                    </MessageBar>
                  </>
                ) : (
                <Field label="Authentication" style={{ marginTop: tokens.spacingVerticalS }}>
                  <Select value={auth} onChange={(_, d) => setAuth(d.value)}>
                    <option value="TOKEN">TOKEN — open Delta Sharing (any client)</option>
                    <option value="DATABRICKS">DATABRICKS — another Unity Catalog metastore</option>
                  </Select>
                </Field>
                )}
                {backend !== 'loom' && auth === 'DATABRICKS' && (
                  <Field label="Consumer sharing identifier" required style={{ marginTop: tokens.spacingVerticalS }}
                    hint="The recipient metastore's global sharing id (cloud:region:uuid).">
                    <Input value={gmid} onChange={(_, d) => setGmid(d.value)} placeholder="azure:eastus2:…" />
                  </Field>
                )}
                <Field label="Comment" style={{ marginTop: tokens.spacingVerticalS }}><Input value={comment} onChange={(_, d) => setComment(d.value)} /></Field>
                {err && <MessageBar intent="error"><MessageBarBody>{err}</MessageBarBody></MessageBar>}
              </>
            )}
          </DialogContent>
          <DialogActions>
            {!activation && (
              <Button
                appearance="primary"
                disabled={busy || !name || (backend === 'loom' ? !principals.length : auth === 'DATABRICKS' && !gmid)}
                onClick={async () => {
                  setBusy(true); setErr(null);
                  const body = backend === 'loom'
                    ? { name, comment, principalIds: principals.map((p) => p.principalId) }
                    : { name, authentication_type: auth, comment, ...(auth === 'DATABRICKS' ? { data_recipient_global_metastore_id: gmid } : {}) };
                  const r = await clientFetch('/api/marketplace/sharing/recipients', {
                    method: 'POST', headers: { 'content-type': 'application/json' },
                    body: JSON.stringify(body),
                  });
                  const j = await r.json(); setBusy(false);
                  if (!j.ok) { setErr([j.error, j.hint].filter(Boolean).join(' — ') || 'Failed'); return; }
                  onDone();
                  const url = j.recipient?.tokens?.[0]?.activation_url;
                  if (url) setActivation(url); else { setOpen(false); setName(''); setPrincipals([]); }
                }}
              >{busy ? 'Creating…' : 'Create'}</Button>
            )}
            <DialogTrigger disableButtonEnhancement>
              <Button appearance="secondary" onClick={() => { setName(''); setComment(''); setGmid(''); setPrincipals([]); }}>Close</Button>
            </DialogTrigger>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
