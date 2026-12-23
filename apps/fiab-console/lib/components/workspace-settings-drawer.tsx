'use client';

import { clientFetch } from '@/lib/client-fetch';
/**
 * WorkspaceSettingsDrawer — Fabric workspace Settings affordance.
 *
 * Ships all sections backed by real REST (per no-vaporware):
 *   - General     → PATCH /api/workspaces/[id] (name, description, capacity, domain)
 *   - Permissions → ManageAccessPane (workspace RBAC via Cosmos + real Azure RBAC)
 *   - Networking  → NetworkingPane (private endpoint management)
 *   - Git         → GitIntegrationPane (ADO / GitHub source control)
 *   - OneLake     → ADLS Gen2 binding + lifecycle rules
 *   - Encryption  → CmkPane (customer-managed key)
 *   - Spark       → SparkComputePane (attached Spark pools)
 *   - Sensitivity → WorkspaceSensitivitySection (MIP label taxonomy from Graph;
 *                   labels are applied per-item, not per workspace)
 *   - Portability → WorkspacePortabilitySection (EXP1 .loomws export /
 *                   import-with-collision-strategy / clone)
 *   - Danger zone → DELETE /api/workspaces/[id]
 */

import { useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Drawer, DrawerHeader, DrawerHeaderTitle, DrawerBody,
  Tab, TabList,
  Button, Tooltip, Field, Input, Textarea, Dropdown, Option,
  MessageBar, MessageBarBody, MessageBarActions, MessageBarTitle, Spinner, Divider, Subtitle2, Caption1, Text,
  Dialog, DialogTrigger, DialogSurface, DialogBody, DialogTitle,
  DialogContent, DialogActions,
  Badge, Checkbox, RadioGroup, Radio,
  makeStyles, tokens,
} from '@fluentui/react-components';
import {
  Settings24Regular, Dismiss24Regular, Delete24Regular,
  Copy16Regular,
} from '@fluentui/react-icons';
import { updateWorkspace, deleteWorkspace, listItems, type Workspace, type WorkspaceItem, type TeardownOutcome } from '@/lib/api/workspaces';
import { ManageAccessPane } from '@/lib/panes/manage-access-pane';
import { NetworkingPane } from '@/lib/panes/networking';
import { GitIntegrationPane } from '@/lib/panes/git-integration';
import { SparkComputePane } from '@/lib/panes/spark-compute';
import { LifecycleRulesPanel } from '@/lib/components/onelake/lifecycle-rules';
import { AdminOnlyNotice, useTenantAdminGate } from '@/lib/components/shared/admin-only-notice';
import { WORKSPACE_STORAGE_ADMIN_ONLY } from '@/lib/util/admin-only-copy';
import { CmkPane } from '@/lib/panes/cmk';
import { PowerBiTree } from '@/lib/components/powerbi/powerbi-tree';
import { useBiBackend } from '@/lib/components/platform-config';
import { WorkspaceImageEditor } from '@/lib/components/workspace-image-editor';
import { WorkspacePortabilitySection } from '@/lib/components/workspace-portability';

interface Props {
  workspace: Workspace;
  /** Controlled open state. When provided, the drawer is driven by the parent
   * (e.g. opened from a table row click) instead of its own trigger button. */
  open?: boolean;
  /** Controlled open-change handler. Required for controlled mode. */
  onOpenChange?: (open: boolean) => void;
  /** Hide the built-in gear trigger button (used when the parent opens the
   * drawer some other way, e.g. row click). Default false. */
  hideTrigger?: boolean;
}

const useStyles = makeStyles({
  trigger: { flexShrink: 0 },
  body: { display: 'flex', flexDirection: 'column', gap: tokens.spacingHorizontalM },
  section: { display: 'flex', flexDirection: 'column', gap: tokens.spacingHorizontalM },
  row: { display: 'flex', gap: tokens.spacingHorizontalS, alignItems: 'center' },
  honest: {
    fontSize: tokens.fontSizeBase200,
    color: tokens.colorNeutralForeground3,
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: tokens.spacingHorizontalXS,
    lineHeight: tokens.lineHeightBase200,
  },
});

type TabId = 'general' | 'image' | 'permissions' | 'networking' | 'git' | 'onelake' | 'encryption' | 'spark' | 'powerbi' | 'sensitivity' | 'portability' | 'danger';

// ---------------------------------------------------------------------------
// Orphaned-resource disclosure (rel-T101)
//
// Deleting a workspace/item only removes Loom catalog records — the Azure
// resources items provisioned are NOT deleted. These helpers name what stays
// behind, sourced from real item state (never fabricated), so the delete
// confirm can show an honest orphaned-resource receipt.
// ---------------------------------------------------------------------------

// High-signal state keys an item editor persists when it provisions a real
// Azure backend. Only a non-empty string value is surfaced — no guessing.
const BACKING_STATE_KEYS = [
  'resourceId', 'armId', 'endpoint', 'clusterUri', 'clusterUrl', 'kustoUri',
  'sqlPoolName', 'dedicatedPoolName', 'sqlEndpoint', 'kqlDatabase', 'database',
  'eventhubNamespace', 'namespace', 'containerName', 'container', 'storageAccount',
  'accountName', 'abfssPath', 'path', 'url',
] as const;

/** Best-effort backing-resource reference for an item, from its real state. */
export function backingResourceHint(item: WorkspaceItem): string | null {
  const st = (item.state ?? {}) as Record<string, unknown>;
  for (const k of BACKING_STATE_KEYS) {
    const v = st[k];
    if (typeof v === 'string' && v.trim()) {
      const val = v.trim();
      return `${k}=${val.length > 80 ? `${val.slice(0, 77)}…` : val}`;
    }
  }
  return null;
}

/** Plain-text orphaned-resource receipt for clipboard / audit. */
export function buildOrphanReceipt(workspaceName: string, items: WorkspaceItem[]): string {
  const lines = [
    `Orphaned-resource receipt — workspace "${workspaceName}"`,
    `Generated ${new Date().toISOString()}`,
    `Deleting the workspace removes ${items.length} Loom catalog item(s). Provisioned Azure`,
    `resources below are RETAINED and must be removed separately in the Azure portal:`,
    '',
  ];
  for (const it of items) {
    const hint = backingResourceHint(it);
    lines.push(`- ${it.displayName} (${it.itemType})${hint ? ` — retained: ${hint}` : ' — catalog entry only'}`);
  }
  return lines.join('\n');
}

export function WorkspaceSettingsDrawer({ workspace, open: openProp, onOpenChange, hideTrigger }: Props) {
  const styles = useStyles();
  const router = useRouter();
  const qc = useQueryClient();
  const [internalOpen, setInternalOpen] = useState(false);
  const open = openProp ?? internalOpen;
  const setOpen = (v: boolean) => { onOpenChange ? onOpenChange(v) : setInternalOpen(v); };
  const [tab, setTab] = useState<TabId>('general');

  return (
    <>
      {!hideTrigger && (
        <Tooltip content="Workspace settings" relationship="label">
          <Button className={styles.trigger} appearance="subtle"
            icon={<Settings24Regular />} onClick={() => setOpen(true)}
            aria-label="Workspace settings" />
        </Tooltip>
      )}
      <Drawer open={open} onOpenChange={(_, d) => setOpen(d.open)} position="end" size="medium">
        <DrawerHeader>
          <DrawerHeaderTitle action={
            <Button appearance="subtle" icon={<Dismiss24Regular />}
              onClick={() => setOpen(false)} aria-label="Close" />
          }>
            Workspace settings
          </DrawerHeaderTitle>
        </DrawerHeader>
        <DrawerBody>
          <TabList selectedValue={tab} onTabSelect={(_, d) => setTab(d.value as TabId)} vertical>
            <Tab value="general">General</Tab>
            <Tab value="image">Image</Tab>
            <Tab value="permissions">Permissions</Tab>
            <Tab value="networking">Networking</Tab>
            <Tab value="git">Git integration</Tab>
            <Tab value="onelake">OneLake</Tab>
            <Tab value="encryption">Encryption</Tab>
            <Tab value="spark">Spark compute</Tab>
            <Tab value="powerbi">Power BI</Tab>
            <Tab value="sensitivity">Sensitivity</Tab>
            <Tab value="portability">Portability</Tab>
            <Tab value="danger">Danger zone</Tab>
          </TabList>
          <div style={{ marginTop: tokens.spacingVerticalL }}>
            {tab === 'general' && <GeneralSection workspace={workspace} onSaved={() => qc.invalidateQueries({ queryKey: ['workspace', workspace.id] })} />}
            {tab === 'image' && <ImageSection workspace={workspace} onSaved={() => { qc.invalidateQueries({ queryKey: ['workspace', workspace.id] }); qc.invalidateQueries({ queryKey: ['workspaces'] }); }} />}
            {tab === 'permissions' && <ManageAccessPane workspaceId={workspace.id} embeddedMode />}
            {tab === 'networking' && <NetworkingPane workspaceId={workspace.id} />}
            {tab === 'git' && <GitIntegrationPane workspaceId={workspace.id} embeddedMode />}
            {tab === 'onelake' && <OneLakeSection workspace={workspace} />}
            {tab === 'encryption' && <CmkPane workspaceId={workspace.id} />}
            {tab === 'spark' && <SparkComputePane workspaceId={workspace.id} />}
            {tab === 'powerbi' && <PowerBiMappingSection workspace={workspace} />}
            {tab === 'sensitivity' && <WorkspaceSensitivitySection workspaceId={workspace.id} />}
            {tab === 'portability' && <WorkspacePortabilitySection workspace={workspace} />}
            {tab === 'danger' && <DangerSection workspace={workspace} onDeleted={() => { setOpen(false); router.push('/workspaces'); }} />}
          </div>
        </DrawerBody>
      </Drawer>
    </>
  );
}

function GeneralSection({ workspace, onSaved }: { workspace: Workspace; onSaved: () => void }) {
  const styles = useStyles();
  const [name, setName] = useState(workspace.name);
  const [description, setDescription] = useState(workspace.description ?? '');
  const [capacity, setCapacity] = useState(workspace.capacity ?? '');
  const [domain, setDomain] = useState(workspace.domain ?? '');

  const mut = useMutation({
    mutationFn: () => updateWorkspace(workspace.id, {
      name: name.trim(),
      description: description.trim() || undefined,
      capacity: capacity.trim() || undefined,
      domain: domain.trim() || undefined,
    }),
    onSuccess: () => {
      onSaved();
      window.dispatchEvent(new CustomEvent('loom:item-saved', { detail: { label: 'workspace' } }));
    },
  });

  return (
    <div className={styles.section}>
      <Field label="Name" required>
        <Input value={name} onChange={(_, d) => setName(d.value)} />
      </Field>
      <Field label="Description">
        <Textarea value={description} onChange={(_, d) => setDescription(d.value)} rows={3} resize="vertical" />
      </Field>
      <Field label="Capacity">
        <Input value={capacity} onChange={(_, d) => setCapacity(d.value)} placeholder="shared / F2 / F64…" />
      </Field>
      <Field label="Domain">
        <Input value={domain} onChange={(_, d) => setDomain(d.value)} placeholder="e.g. finance, marketing" />
      </Field>
      {mut.error && (
        <MessageBar intent="error"><MessageBarBody>{(mut.error as Error).message}</MessageBarBody></MessageBar>
      )}
      {mut.isSuccess && !mut.isPending && (
        <MessageBar intent="success"><MessageBarBody>Saved.</MessageBarBody></MessageBar>
      )}
      <div className={styles.row}>
        <Button appearance="primary" onClick={() => mut.mutate()}
          disabled={!name.trim() || mut.isPending}>
          {mut.isPending ? 'Saving…' : 'Save'}
        </Button>
      </div>
    </div>
  );
}

// ------------------------------ Workspace image ------------------------------
// Power BI / Fabric workspace-image parity. Delegates to the shared
// WorkspaceImageEditor (upload a file OR pick a preset), the same control the
// admin settings pane renders. On save we notify the item-saved bus + let the
// parent invalidate the workspace query so the header avatar refreshes.

function ImageSection({ workspace, onSaved }: { workspace: Workspace; onSaved: () => void }) {
  const styles = useStyles();
  return (
    <div className={styles.section}>
      <WorkspaceImageEditor
        workspace={workspace}
        onSaved={() => {
          onSaved();
          window.dispatchEvent(new CustomEvent('loom:item-saved', { detail: { label: 'workspace image' } }));
        }}
      />
    </div>
  );
}

// ------------------------------ Power BI mapping ------------------------------
// WS-PBIMAP — bind this Loom workspace to an EXISTING Power BI / Fabric
// workspace so PBI integrations (report publish, embed, semantic-model refresh)
// target the right PBI workspace under user-passthrough (OBO) auth (built
// separately). Real REST both ways: GET/PUT /api/workspaces/[id]/powerbi-mapping.
// When the Console UAMI can reach Power BI we offer a live workspace picker
// (/api/powerbi/workspaces); otherwise a guided opt-in state with a Fix-it
// (#4816) — the workspace id is never typed, and the display name comes from the pick.

interface PbiWorkspaceOption { id: string; name: string }
interface PbiMappingDoc { pbiWorkspaceId: string; pbiWorkspaceName?: string; mappedBy?: string; mappedAt?: string; consoleAccess?: boolean }

export function PowerBiMappingSection({ workspace }: { workspace: Workspace }) {
  const styles = useStyles();
  // #2968 — `pbiConfigured` only says "the Console has a credential that COULD
  // reach Power BI"; it is NOT the Power BI opt-in. Listing groups on that alone
  // put a Fabric-family call on the DEFAULT path (no-fabric-dependency.md).
  // The mapping itself stays editable without the opt-in — it is a Loom Cosmos
  // record, not a Power BI call.
  const { powerBiEnabled: pbiOptIn } = useBiBackend();
  const [current, setCurrent] = useState<PbiMappingDoc | null | 'loading'>('loading');
  const [pbiConfigured, setPbiConfigured] = useState<boolean>(false);
  const [pbiId, setPbiId] = useState('');
  const [pbiName, setPbiName] = useState('');
  const [list, setList] = useState<PbiWorkspaceOption[] | null>(null);
  const [listHint, setListHint] = useState<string | null>(null);
  const [listLoading, setListLoading] = useState(false);
  const [listTick, setListTick] = useState(0);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    clientFetch(`/api/workspaces/${workspace.id}/powerbi-mapping`)
      .then((r) => r.json())
      .then((d: any) => {
        if (d?.ok) {
          setCurrent(d.mapping ?? null);
          setPbiConfigured(!!d.pbiConfigured);
          if (d.mapping) { setPbiId(d.mapping.pbiWorkspaceId || ''); setPbiName(d.mapping.pbiWorkspaceName || ''); }
          if (d.pbiConfigured && pbiOptIn) {
            setListLoading(true);
            clientFetch('/api/powerbi/workspaces')
              .then((r) => r.json())
              .then((w: any) => {
                if (w?.ok && Array.isArray(w.workspaces)) {
                  setList(w.workspaces.map((x: any) => ({ id: x.id, name: x.name })));
                } else {
                  setList(null);
                  setListHint(w?.hint || w?.error || null);
                }
              })
              .catch((e) => { setList(null); setListHint(String(e?.message || e)); })
              .finally(() => setListLoading(false));
          }
        } else {
          setCurrent(null);
        }
      })
      .catch((e) => { setCurrent(null); setError(String(e?.message || e)); });
  }, [workspace.id, pbiOptIn, listTick]);

  const save = async (clear = false) => {
    setSaving(true); setError(null); setSaved(false);
    try {
      const r = await clientFetch(`/api/workspaces/${workspace.id}/powerbi-mapping`, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(clear
          ? { pbiWorkspaceId: '' }
          : { pbiWorkspaceId: pbiId.trim(), pbiWorkspaceName: pbiName.trim() || undefined }),
      });
      const j = await r.json();
      if (!r.ok || !j?.ok) { setError(j?.error || `HTTP ${r.status}`); return; }
      setCurrent(j.mapping ?? null);
      if (clear) { setPbiId(''); setPbiName(''); }
      setSaved(true);
      window.dispatchEvent(new CustomEvent('loom:item-saved', { detail: { label: 'Power BI mapping' } }));
      window.setTimeout(() => setSaved(false), 2500);
    } catch (e: any) {
      setError(e?.message || 'Failed to save mapping');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className={styles.section}>
      <MessageBar intent="info">
        <MessageBarBody>
          Bind this workspace to an existing <strong>Power BI / Fabric workspace</strong>. Power BI
          integrations (report publish, embed, semantic-model refresh) will target the mapped workspace
          using <strong>user-passthrough (OBO) auth</strong>, which is being wired up separately. The
          Azure-native workspace works with no mapping — this is opt-in.
        </MessageBarBody>
      </MessageBar>

      {current === 'loading' && <Spinner size="tiny" label="Loading mapping…" />}

      {current !== 'loading' && current && (
        <MessageBar intent="success">
          <MessageBarBody>
            Mapped to <strong>{current.pbiWorkspaceName || current.pbiWorkspaceId}</strong>
            {current.pbiWorkspaceName ? <> (<code>{current.pbiWorkspaceId}</code>)</> : null}
            {current.mappedBy ? <> · set by {current.mappedBy}</> : null}
            {current.mappedAt ? <> · {new Date(current.mappedAt).toLocaleString()}</> : null}
            {current.consoleAccess ? null : <>. A tenant admin has to save this mapping before Loom&apos;s own identity uses the workspace.</>}
          </MessageBarBody>
        </MessageBar>
      )}

      {/* #4816 — the workspace is PICKED, never typed. States: reading the list,
          a live picker, an honest list failure (Retry), and the opt-in-off /
          not-configured state, which is guided (Fix-it), never a GUID box. */}
      {pbiConfigured && pbiOptIn && listLoading && <Spinner size="tiny" label="Reading Power BI workspaces…" />}

      {pbiConfigured && pbiOptIn && !listLoading && Array.isArray(list) && (
        <Field label="Power BI workspace" hint={list.length === 0 ? 'The Console identity can see no Power BI workspaces.' : undefined}>
          <Dropdown
            aria-label="Power BI workspace"
            placeholder={list.length === 0 ? 'No Power BI workspaces visible' : 'Select a Power BI workspace…'}
            disabled={list.length === 0 && !pbiId}
            value={pbiName || (list.find((w) => w.id === pbiId)?.name ?? (pbiId ? `${pbiId} (not listed)` : ''))}
            selectedOptions={pbiId ? [pbiId] : []}
            onOptionSelect={(_, d) => {
              const w = list.find((x) => x.id === d.optionValue);
              setPbiId(d.optionValue || '');
              setPbiName(w?.name || '');
            }}
          >
            {/* A saved mapping the live list no longer carries stays selectable, not silently dropped. */}
            {pbiId && !list.some((w) => w.id === pbiId) && (
              <Option key={pbiId} value={pbiId} text={pbiName || pbiId}>{`${pbiName || pbiId} (saved, not listed)`}</Option>
            )}
            {list.map((w) => <Option key={w.id} value={w.id} text={w.name}>{w.name}</Option>)}
          </Dropdown>
        </Field>
      )}

      {pbiConfigured && pbiOptIn && !listLoading && list === null && (
        <MessageBar intent="warning">
          <MessageBarBody>
            <MessageBarTitle>Could not list Power BI workspaces</MessageBarTitle>
            {listHint || 'Power BI did not return a workspace list.'}
          </MessageBarBody>
          <MessageBarActions>
            <Button size="small" onClick={() => setListTick((t) => t + 1)}>Retry</Button>
          </MessageBarActions>
        </MessageBar>
      )}

      {(!pbiConfigured || !pbiOptIn) && (
        <MessageBar intent="info">
          <MessageBarBody>
            <MessageBarTitle>Power BI is opt-in</MessageBarTitle>
            {!pbiConfigured
              ? 'Power BI is not configured for this deployment, so there is no workspace list to pick from. '
              : 'The Power BI backend is not enabled, so no workspace list is read. '}
            Reports and semantic models run on the Azure-native layer with no mapping; turn the Power BI
            backend on to bind this workspace to one.
          </MessageBarBody>
          <MessageBarActions>
            <Button
              size="small"
              onClick={() => { try { window.location.assign('/admin/env-config#power-bi-backend'); } catch { /* navigation blocked */ } }}
            >
              Open Power BI settings
            </Button>
          </MessageBarActions>
        </MessageBar>
      )}

      {error && <MessageBar intent="error"><MessageBarBody>{error}</MessageBarBody></MessageBar>}
      {saved && <MessageBar intent="success"><MessageBarBody>Saved.</MessageBarBody></MessageBar>}

      <div className={styles.row}>
        <Button appearance="primary" onClick={() => save(false)}
          disabled={saving || !pbiId.trim()}>
          {saving ? 'Saving…' : 'Save mapping'}
        </Button>
        {current !== 'loading' && current && (
          <Button appearance="subtle" onClick={() => save(true)} disabled={saving}>
            Remove mapping
          </Button>
        )}
      </div>

      {/* Manage the mapped Power BI workspace's content in-place — the same
          typed navigator (real Power BI REST: list / refresh / delete / open /
          deploy pipelines) the Semantic Model editor uses, bound here to the
          saved mapping so a user manages the mapped items right inside Loom
          (mirrors how a bound Synapse workspace surfaces its items). */}
      {current !== 'loading' && current && pbiConfigured && (
        <>
          <Divider />
          <Subtitle2>Mapped Power BI content</Subtitle2>
          <Caption1 style={{ color: tokens.colorNeutralForeground3 }}>
            Semantic models, reports, dashboards, dataflows and deployment pipelines in the mapped
            workspace. Every action calls real Power BI REST.
          </Caption1>
          <div style={{
            height: 360,
            border: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
            borderRadius: tokens.borderRadiusMedium,
            overflow: 'hidden',
          }}>
            <PowerBiTree
              enabled={pbiOptIn}
              workspaceId={current.pbiWorkspaceId}
              onOpenReport={(r) => { if (r.webUrl) { try { window.open(r.webUrl, '_blank', 'noreferrer'); } catch { /* popup blocked */ } } }}
              onOpenDashboard={(d) => { if (d.webUrl) { try { window.open(d.webUrl, '_blank', 'noreferrer'); } catch { /* popup blocked */ } } }}
            />
          </div>
        </>
      )}
    </div>
  );
}

/** Flatten teardown receipts into per-status counts for a summary line. */
function summarizeTeardown(outcomes: TeardownOutcome[]): { deleted: number; not_found: number; skipped: number; error: number } {
  const acc = { deleted: 0, not_found: 0, skipped: 0, error: 0 };
  for (const o of outcomes) for (const r of o.resources) acc[r.result] += 1;
  return acc;
}

function DangerSection({ workspace, onDeleted }: { workspace: Workspace; onDeleted: () => void }) {
  const styles = useStyles();
  const [confirmName, setConfirmName] = useState('');
  const [copied, setCopied] = useState(false);
  // "keep" = catalog-only (default, safe). "delete" = cascade — also destroy the
  // underlying Azure data/services each item provisioned (irreversible).
  const [dataChoice, setDataChoice] = useState<'keep' | 'delete'>('keep');
  const [teardown, setTeardown] = useState<TeardownOutcome[] | null>(null);

  // Deleting a workspace removes the Loom catalog records (the workspace + its
  // item entries). By DEFAULT any Azure resources those items PROVISIONED (ADLS
  // containers, Synapse SQL pools, ADX databases, Event Hubs, etc.) are RETAINED.
  // We load the item list so the confirm can name exactly what would be destroyed
  // if the user chooses "Delete everything" (the cascade), instead of guessing.
  const itemsQ = useQuery<WorkspaceItem[]>({
    queryKey: ['items', workspace.id, 'danger'],
    queryFn: () => listItems(workspace.id),
  });
  const items = itemsQ.data ?? [];
  const backed = useMemo(
    () => items.map((it) => ({ item: it, hint: backingResourceHint(it) })),
    [items],
  );
  const cascade = dataChoice === 'delete';

  const mut = useMutation({
    mutationFn: () => deleteWorkspace(workspace.id, { cascade }),
    onSuccess: (res) => {
      // On a cascade, surface the per-resource teardown receipt in-place (the
      // user asked to destroy real Azure resources — show them what happened)
      // before leaving the drawer. Keep-mode navigates away immediately.
      if (cascade && res?.teardown && res.teardown.length > 0) {
        setTeardown(res.teardown);
      } else {
        onDeleted();
      }
    },
  });

  const copyReceipt = () => {
    void navigator.clipboard?.writeText(buildOrphanReceipt(workspace.name, items));
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2500);
  };

  // Post-cascade receipt view — the delete succeeded; show what was torn down.
  if (teardown) {
    const sum = summarizeTeardown(teardown);
    const rows = teardown.flatMap((o) =>
      o.resources.map((r) => ({ key: `${o.itemId}:${r.kind}:${r.ref}`, item: o.displayName, ...r })),
    );
    return (
      <div className={styles.section}>
        <MessageBar intent={sum.error > 0 ? 'warning' : 'success'}>
          <MessageBarBody>
            Workspace deleted. Azure teardown: <strong>{sum.deleted} deleted</strong>
            {sum.not_found > 0 ? `, ${sum.not_found} already gone` : ''}
            {sum.skipped > 0 ? `, ${sum.skipped} retained` : ''}
            {sum.error > 0 ? `, ${sum.error} failed` : ''}. Failed or retained resources may still
            exist in your subscription — review below.
          </MessageBarBody>
        </MessageBar>
        <div style={{ maxHeight: 260, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalXXS }}>
          {rows.map((r) => (
            <div key={r.key} className={styles.row} style={{ justifyContent: 'space-between' }}>
              <Text size={200} style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                {r.item} <Caption1 style={{ color: tokens.colorNeutralForeground3 }}>({r.kind}: {r.ref})</Caption1>
                {r.error ? <Caption1 style={{ color: tokens.colorNeutralForeground3 }}> — {r.error}</Caption1> : null}
              </Text>
              <Badge
                appearance="tint"
                size="small"
                color={
                  r.result === 'deleted' ? 'success'
                    : r.result === 'error' ? 'danger'
                      : r.result === 'skipped' ? 'warning'
                        : 'informative'
                }
              >
                {r.result === 'not_found' ? 'already gone' : r.result}
              </Badge>
            </div>
          ))}
        </div>
        <div className={styles.row}>
          <Button appearance="primary" onClick={onDeleted}>Done</Button>
        </div>
      </div>
    );
  }

  return (
    <div className={styles.section}>
      <MessageBar intent="warning">
        <MessageBarBody>
          Deleting this workspace removes the workspace and all of its item entries from the Loom
          catalog. Comments, shares, and lineage under it are removed too. Audit records are retained
          for compliance. This can&apos;t be undone.
        </MessageBarBody>
      </MessageBar>

      <Subtitle2>Underlying Azure data &amp; services</Subtitle2>
      <Caption1 style={{ color: tokens.colorNeutralForeground3 }}>
        Choose what happens to the Azure resources this workspace&apos;s items provisioned.
      </Caption1>
      <RadioGroup value={dataChoice} onChange={(_, d) => setDataChoice(d.value as 'keep' | 'delete')}>
        <Radio value="keep" label="Keep underlying data & services (de-catalog only)" />
        <Radio value="delete" label="Delete everything — also destroy the Azure resources (irreversible)" />
      </RadioGroup>

      {dataChoice === 'keep' ? (
        <MessageBar intent="info">
          <MessageBarBody style={{ overflowWrap: 'anywhere', wordBreak: 'break-word', minWidth: 0 }}>
            <strong>Provisioned Azure resources are NOT deleted.</strong> Any storage containers,
            Synapse SQL pools, ADX databases, Event Hubs, and other Azure resources these items created
            remain in your subscription and continue to incur cost. Remove them separately in the Azure
            portal to avoid orphaned resources.
          </MessageBarBody>
        </MessageBar>
      ) : (
        <MessageBar intent="error">
          <MessageBarBody style={{ overflowWrap: 'anywhere', wordBreak: 'break-word', minWidth: 0 }}>
            <strong>This will permanently DELETE the Azure resources below.</strong> ADLS lakehouse
            trees, Synapse pipelines / dedicated pools, ADX databases, Event Hubs + Stream Analytics
            jobs, Azure Monitor alert rules, Databricks jobs/clusters/notebooks/models, and more will
            be torn down. Data is unrecoverable. Fabric / Power BI-backed items (opt-in) are left in
            their own workspace. Each resource is removed best-effort — you&apos;ll get a per-resource
            receipt.
          </MessageBarBody>
        </MessageBar>
      )}

      {itemsQ.isLoading && <Spinner size="tiny" label="Loading items…" />}
      {itemsQ.error && (
        <MessageBar intent="warning">
          <MessageBarBody>Could not enumerate items: {(itemsQ.error as Error).message}</MessageBarBody>
        </MessageBar>
      )}
      {!itemsQ.isLoading && items.length > 0 && (
        <div className={styles.section}>
          <Subtitle2>
            {items.length} item{items.length === 1 ? '' : 's'} will be {cascade ? 'destroyed' : 'de-cataloged'}
          </Subtitle2>
          <Caption1 style={{ color: tokens.colorNeutralForeground3 }}>
            {cascade
              ? 'Items with a resource reference will have their Azure backing deleted.'
              : 'Items marked with a resource reference provisioned Azure backing that will be retained.'}
          </Caption1>
          <div style={{ maxHeight: 180, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalXXS }}>
            {backed.slice(0, 100).map(({ item, hint }) => (
              <div key={item.id} className={styles.row} style={{ justifyContent: 'space-between' }}>
                <Text size={200}>{item.displayName} <Caption1 style={{ color: tokens.colorNeutralForeground3 }}>({item.itemType})</Caption1></Text>
                {hint ? (
                  <Badge appearance="tint" color={cascade ? 'danger' : 'warning'} size="small">
                    {cascade ? 'delete' : 'retained'}: {hint}
                  </Badge>
                ) : (
                  <Badge appearance="outline" color="subtle" size="small">catalog entry</Badge>
                )}
              </div>
            ))}
            {items.length > 100 && <Caption1>…and {items.length - 100} more.</Caption1>}
          </div>
          <div className={styles.row}>
            <Button appearance="secondary" size="small" icon={<Copy16Regular />} onClick={copyReceipt}>
              {copied ? 'Copied' : 'Copy orphaned-resource receipt'}
            </Button>
          </div>
        </div>
      )}

      <Field label={`Type "${workspace.name}" to confirm`}>
        <Input value={confirmName} onChange={(_, d) => setConfirmName(d.value)} />
      </Field>
      {mut.error && (
        <MessageBar intent="error"><MessageBarBody>{(mut.error as Error).message}</MessageBarBody></MessageBar>
      )}
      <Dialog>
        <DialogTrigger disableButtonEnhancement>
          <Button appearance="primary" icon={<Delete24Regular />}
            disabled={confirmName !== workspace.name || mut.isPending}>
            {cascade ? 'Delete workspace & Azure resources' : 'Delete workspace'}
          </Button>
        </DialogTrigger>
        <DialogSurface>
          <DialogBody>
            <DialogTitle>Delete {workspace.name}?</DialogTitle>
            <DialogContent>
              {cascade ? (
                <>
                  Removes the workspace and its {items.length} item{items.length === 1 ? '' : 's'} from
                  the Loom catalog AND permanently deletes their provisioned Azure resources (see the
                  list above). Data is unrecoverable. This can&apos;t be undone.
                </>
              ) : (
                <>
                  Removes the workspace and its {items.length} item{items.length === 1 ? '' : 's'} from
                  the Loom catalog. Provisioned Azure resources are retained (see the list above) and
                  are not deleted. This can&apos;t be undone.
                </>
              )}
            </DialogContent>
            <DialogActions>
              <DialogTrigger disableButtonEnhancement>
                <Button appearance="secondary">Cancel</Button>
              </DialogTrigger>
              <Button appearance="primary" onClick={() => mut.mutate()} disabled={mut.isPending}>
                {mut.isPending ? (cascade ? 'Deleting…' : 'Deleting…') : 'Delete'}
              </Button>
            </DialogActions>
          </DialogBody>
        </DialogSurface>
      </Dialog>
    </div>
  );
}

/**
 * WorkspaceSensitivitySection — MIP sensitivity-label guidance for a workspace.
 *
 * Sensitivity labels are applied per-item (lakehouse, warehouse, report, etc.)
 * via the item editor's Sensitivity flyout, which calls the real
 * GET/PUT /api/items/[type]/[id]/sensitivity-label endpoints backed by
 * Microsoft Graph Information Protection. There is no workspace-level label
 * endpoint — the workspace object does not carry a sensitivity label in either
 * the Cosmos schema or the Purview Data Map.
 *
 * This section shows the current label counts from the MIP taxonomy
 * (GET /api/admin/security/mip/labels) and directs users to the surfaces
 * where labels are actually managed. No fake controls.
 */
function WorkspaceSensitivitySection({ workspaceId }: { workspaceId: string }) {
  const styles = useStyles();
  const [labels, setLabels] = useState<{ id: string; displayName?: string; name?: string; color?: string; sensitivity?: number; isActive?: boolean; tooltip?: string }[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [mipConfigured, setMipConfigured] = useState<boolean | null>(null);

  useEffect(() => {
    setLoading(true);
    clientFetch('/api/admin/security/mip/labels')
      .then((r) => r.json())
      .then((d: any) => {
        if (d?.ok && Array.isArray(d.labels)) {
          setLabels(d.labels.filter((l: any) => l.isActive !== false));
          setMipConfigured(true);
        } else if (d?.code === 'mip_not_configured' || d?.code === 'mip_admin_not_configured') {
          setMipConfigured(false);
          setLabels([]);
        } else {
          setError(d?.error || `HTTP error loading labels`);
          setMipConfigured(true);
          setLabels([]);
        }
      })
      .catch((e: any) => { setError(e?.message || String(e)); setLabels([]); })
      .finally(() => setLoading(false));
  }, [workspaceId]);

  return (
    <div className={styles.section}>
      {loading && <Spinner size="tiny" label="Loading sensitivity labels…" />}

      {!loading && mipConfigured === false && (
        <MessageBar intent="warning">
          <MessageBarBody>
            <strong>Microsoft Purview Information Protection is not configured</strong> for this
            deployment. Set <code>LOOM_MIP_ENABLED=true</code> and grant the Console UAMI the{' '}
            <code>InformationProtectionPolicy.Read.All</code> Graph application permission to enable
            the MIP sensitivity label taxonomy. Labels can then be applied per-item in each item's
            editor.
          </MessageBarBody>
        </MessageBar>
      )}

      {!loading && mipConfigured === true && !error && (
        <MessageBar intent="info">
          <MessageBarBody>
            <strong>Sensitivity labels are applied per item, not per workspace.</strong> Open any
            item (lakehouse, warehouse, report, etc.) and use the{' '}
            <strong>Sensitivity</strong> action in the item editor to apply a Microsoft Purview
            Information Protection label. The label is recorded in the Loom catalog and, when
            Purview is configured, tagged on the Purview Data Map asset.
            {Array.isArray(labels) && labels.length > 0 && (
              <> {labels.length} label{labels.length !== 1 ? 's' : ''} are active in this tenant.</>
            )}
          </MessageBarBody>
        </MessageBar>
      )}

      {!loading && error && (
        <MessageBar intent="error">
          <MessageBarBody>Could not load sensitivity labels: {error}</MessageBarBody>
        </MessageBar>
      )}

      {!loading && Array.isArray(labels) && labels.length > 0 && (
        <>
          <Subtitle2>Active sensitivity labels ({labels.length})</Subtitle2>
          <div style={{ display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalXS }}>
            {labels
              .sort((a, b) => (a.sensitivity ?? 0) - (b.sensitivity ?? 0))
              .map((l) => (
                <div key={l.id} className={styles.row}>
                  {l.color && (
                    <span style={{
                      display: 'inline-block',
                      width: 10,
                      height: 10,
                      borderRadius: tokens.borderRadiusCircular,
                      background: l.color,
                      flexShrink: 0,
                    }} />
                  )}
                  <span style={{ fontWeight: 600 }}>{l.displayName || l.name || l.id}</span>
                  {l.tooltip && (
                    <span style={{ color: tokens.colorNeutralForeground3, fontSize: tokens.fontSizeBase200 }}>
                      — {l.tooltip}
                    </span>
                  )}
                </div>
              ))}
          </div>
          <MessageBar intent="info">
            <MessageBarBody>
              To manage the label taxonomy (create, edit, publish labels), go to{' '}
              <strong>Admin → Security → Sensitivity labels</strong>.
            </MessageBarBody>
          </MessageBar>
        </>
      )}
    </div>
  );
}

function DeferredSection({ title, body }: { title: string; body: string }) {
  return (
    <MessageBar intent="info">
      <MessageBarBody>
        <strong>{title}</strong> — {body}
      </MessageBarBody>
    </MessageBar>
  );
}

// ------------------------------ Permissions ------------------------------
// The Permissions tab now embeds ManageAccessPane (F5) — Azure-native
// workspace RBAC backed by Cosmos `workspace-roles` + real Azure RBAC role
// assignments, with Entra principal (user/group) search. The legacy UPN-only
// PermissionsSection was replaced; see lib/panes/manage-access-pane.tsx.

// ------------------------------ Git ------------------------------
// The Git tab embeds GitIntegrationPane (F12): source control over real Azure
// DevOps + GitHub REST, PAT/SPN secret stored in Key Vault, never Cosmos. The
// legacy in-drawer GitSection (and its SourceControlPanel) were unmounted and
// carried the last raw-PAT password box in this file; they are deleted (#4816).
// See lib/panes/git-integration.tsx + app/api/admin/workspaces/[id]/git/**.

// ------------------------------ OneLake ------------------------------

interface StorageAccountOption { id: string; name: string; isHns: boolean; location?: string; }

export function StorageBindingSection({ workspace }: { workspace: Workspace }) {
  const styles = useStyles();
  const [accounts, setAccounts] = useState<StorageAccountOption[] | null | 'loading'>('loading');
  const [accountsError, setAccountsError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string>(workspace.storageAccountId ?? '');
  const [reload, setReload] = useState(0);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // #4619 — setting, changing or clearing the binding is tenant-admin only on
  // PATCH, so a non-admin sees it read-only and never sends the field. The
  // binding is picker-only: there is no free-text ARM-id fallback. `allowed`
  // enables the controls; `refused` shows the notice only once the admin probe
  // has answered, so an admin never sees it flash.
  const { allowed: canBind, refused: bindRefused } = useTenantAdminGate();
  const nextBinding = selected.trim();
  const bindingChanged = nextBinding !== (workspace.storageAccountId ?? '').trim();

  useEffect(() => {
    setAccounts('loading'); setAccountsError(null);
    clientFetch('/api/storage/accounts').then((r) => r.json())
      .then((d: any) => {
        if (d?.ok && Array.isArray(d.accounts)) {
          setAccounts(d.accounts.map((a: any) => ({ id: a.id, name: a.name, isHns: a.isHns, location: a.location })));
        } else {
          setAccounts(null);
          // The route's `hint` offers a manual entry this section no longer
          // has, so only its `error` detail is shown.
          setAccountsError(d?.error || null);
        }
      })
      .catch((e) => { setAccounts(null); setAccountsError(String(e?.message || e)); });
  }, [reload]);

  const currentName = useMemo(() => (selected ? selected.split('/').pop() : undefined), [selected]);

  const save = async () => {
    if (!canBind || !bindingChanged) return;
    setSaving(true); setError(null); setSaved(false);
    try {
      // An empty value is sent as '' so an admin's "Not bound" clears it.
      await updateWorkspace(workspace.id, { storageAccountId: nextBinding });
      setSaved(true);
      window.dispatchEvent(new CustomEvent('loom:item-saved', { detail: { label: 'workspace' } }));
    } catch (e: any) {
      setError(e?.message || 'Failed to save binding');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className={styles.section}>
      <Subtitle2>Storage account binding</Subtitle2>
      <MessageBar intent="info">
        <MessageBarBody>
          Bind this workspace to a specific ADLS Gen2 storage account. Lifecycle
          management rules (below) are written to the bound account. When unbound,
          the deployment-default DLZ account is used.
        </MessageBarBody>
      </MessageBar>
      {accounts === 'loading' && <Spinner size="tiny" label="Listing storage accounts…" />}
      {Array.isArray(accounts) && (
        <Field label="Storage account">
          <Dropdown
            disabled={!canBind}
            value={currentName ? `${currentName}` : 'Not bound (deployment default)'}
            selectedOptions={[selected]}
            onOptionSelect={(_, d) => { if (!canBind) return; setSelected(d.optionValue || ''); }}>
            <Option value="">Not bound (deployment default)</Option>
            {accounts.map((a) => (
              <Option key={a.id} value={a.id} text={a.name}>
                {a.name} ({a.isHns ? 'ADLS Gen2' : 'Blob'}){a.location ? ` — ${a.location}` : ''}
              </Option>
            ))}
          </Dropdown>
        </Field>
      )}
      {Array.isArray(accounts) && accounts.length === 0 && (
        <MessageBar intent="info" data-testid="storage-accounts-empty">
          <MessageBarBody>
            No storage accounts are visible to the console in this subscription, so the
            workspace uses the deployment-default account. Accounts the console identity
            can read appear here to bind.
          </MessageBarBody>
          <MessageBarActions>
            <Button size="small" onClick={() => setReload((n) => n + 1)}>Retry</Button>
          </MessageBarActions>
        </MessageBar>
      )}
      {accounts === null && (
        <MessageBar intent="warning" data-testid="storage-accounts-unavailable">
          <MessageBarBody>
            Storage accounts could not be listed{accountsError ? <> ({accountsError})</> : null}, so the
            binding cannot be changed here and the workspace keeps its current binding. Listing
            needs the Reader role on the subscription for the console identity
            (<code>Microsoft.Storage/storageAccounts/read</code>).
          </MessageBarBody>
          <MessageBarActions>
            <Button size="small" onClick={() => setReload((n) => n + 1)}>Retry</Button>
          </MessageBarActions>
        </MessageBar>
      )}
      {bindRefused && (
        <AdminOnlyNotice {...WORKSPACE_STORAGE_ADMIN_ONLY} />
      )}
      {error && <MessageBar intent="error"><MessageBarBody>{error}</MessageBarBody></MessageBar>}
      {saved && <MessageBar intent="success"><MessageBarBody>Binding saved.</MessageBarBody></MessageBar>}
      <div className={styles.row}>
        <Button appearance="primary" onClick={save} disabled={saving || !canBind || !bindingChanged}>
          {saving ? 'Saving…' : 'Save binding'}
        </Button>
      </div>
    </div>
  );
}

function OneLakeSection({ workspace }: { workspace: Workspace }) {
  const styles = useStyles();
  const url = (workspace as any).oneLake as string | null | undefined;
  // Fall back to a GET when the prop isn't hydrated.
  const [resolved, setResolved] = useState<string | null | undefined>(url);
  useEffect(() => {
    if (resolved !== undefined) return;
    clientFetch(`/api/workspaces/${workspace.id}`).then(r => r.json())
      .then((d: any) => setResolved(d?.oneLake ?? null))
      .catch(() => setResolved(null));
  }, [workspace.id, resolved]);

  return (
    <div className={styles.section}>
      <StorageBindingSection workspace={workspace} />

      <Divider />
      <Subtitle2>OneLake URL</Subtitle2>
      {resolved === undefined ? (
        <Spinner size="tiny" label="Loading…" />
      ) : !resolved ? (
        <MessageBar intent="warning">
          <MessageBarBody>
            OneLake base URL not configured for this deployment. Set
            <code style={{ padding: '0 4px' }}>LOOM_ONELAKE_BASE</code> on the
            loom-console container app (e.g.
            <code style={{ padding: '0 4px' }}>abfss://onelake@&lt;account&gt;.dfs.core.windows.net</code>)
            to surface the per-workspace URL.
          </MessageBarBody>
        </MessageBar>
      ) : (
        <>
          <MessageBar intent="success">
            <MessageBarBody>
              This workspace's OneLake URL is derived from
              <code style={{ padding: '0 4px' }}>LOOM_ONELAKE_BASE + workspace name</code>.
              Items in the workspace store their data under this prefix.
            </MessageBarBody>
          </MessageBar>
          <Field label="OneLake URL">
            <Input value={resolved} readOnly />
          </Field>
          <div className={styles.row}>
            <Button icon={<Copy16Regular />}
              onClick={() => navigator.clipboard?.writeText(resolved)}>
              Copy
            </Button>
          </div>
        </>
      )}

      <Divider />
      <Subtitle2>Lifecycle management rules</Subtitle2>
      <LifecycleRulesPanel workspaceId={workspace.id} />
    </div>
  );
}
