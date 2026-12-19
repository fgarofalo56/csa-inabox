'use client';

import { clientFetch } from '@/lib/client-fetch';
/**
 * CopilotAgentsConfig — admin tenant-wide "Copilot & Agents" config card.
 *
 * Mounted at the top of /admin/tenant-settings. Lets a tenant admin pick:
 *   • the DEFAULT Foundry model-hosting account (real ARM list of
 *     Microsoft.CognitiveServices accounts, kind AIServices/OpenAI) —
 *     /api/foundry/accounts (also returned by GET /api/admin/copilot-config)
 *   • the Copilot chat-model deployment, help-agent model, embedding model
 *     (real account-scoped deployments — /api/foundry/model-deployments?account=)
 *   • an optional Foundry project endpoint + GUID for the Agent Service
 *   • optional AI Search grounding service + index (real index list —
 *     /api/ai-search/indexes)
 *
 * Persists via PUT /api/admin/copilot-config (Cosmos copilot-config container).
 * The Copilot + help-agent backends read this config (falling back to env
 * vars). Honest Fluent gate when no Foundry account resolves.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Button, Combobox, Dropdown, Option, Field, Input, Spinner, Badge, Switch,
  MessageBar, MessageBarActions, MessageBarBody, MessageBarTitle,
  Caption1, Body1, makeStyles, tokens,
} from '@fluentui/react-components';
import { Save24Regular, ArrowClockwise20Regular, Sparkle20Regular, Sparkle24Regular, PlugConnected20Regular, Open16Regular } from '@fluentui/react-icons';
import Link from 'next/link';
import { Section } from '@/lib/components/ui/section';
import { TeachingBanner } from '@/lib/components/shared/teaching-toast';
import {
  RECOMMENDED_CHAT_MODELS, RECOMMENDED_EMBED_MODELS, looksLikeEmbedding,
  type TenantCopilotConfig,
} from '@/lib/types/copilot-config';
import {
  MODEL_TIERS, TASK_CLASSES, TIER_LABELS, TASK_CLASS_LABELS,
  DEFAULT_TASK_TIER_MAP, type ModelTier, type TaskClass,
} from '@/lib/foundry/model-tier-router';

interface AccountRow { name: string; rg: string; sub?: string; location?: string; kind?: string; endpoint?: string }
interface DeploymentRow { name: string; modelName?: string; modelVersion?: string; provisioningState?: string }
interface IndexRow { name: string }
/** One Foundry project on the selected account (GET /api/foundry/projects). */
interface ProjectRow { name: string; displayName?: string; endpoint?: string; projectId?: string }
interface FabricWsRow { id: string; name: string }
/** Deployment-level env-var fallbacks the chat backends already honor (so the
 *  surface can show Copilot "linked + working day-one" before any save). */
interface EnvDefaults {
  aoaiEndpoint?: string;
  copilotChatDeployment?: string;
  foundryProjectEndpoint?: string;
  foundryProjectId?: string;
}

const useStyles = makeStyles({
  grid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))',
    gap: tokens.spacingHorizontalL,
    rowGap: tokens.spacingVerticalL,
  },
  full: { gridColumn: '1 / -1' },
  bar: { display: 'flex', gap: tokens.spacingHorizontalM, alignItems: 'center', flexWrap: 'wrap' },
  spacer: { flex: 1 },
  hint: { color: tokens.colorNeutralForeground3, fontSize: '12px' },
  mcpLink: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: tokens.spacingHorizontalXXS,
    color: tokens.colorBrandForeground1,
    textDecoration: 'none',
    fontWeight: tokens.fontWeightSemibold,
    ':hover': { textDecoration: 'underline' },
  },
});

const NONE = '__none__';

export function CopilotAgentsConfig() {
  const s = useStyles();
  const [config, setConfig] = useState<TenantCopilotConfig>({});
  const [original, setOriginal] = useState<TenantCopilotConfig>({});
  const [accounts, setAccounts] = useState<AccountRow[]>([]);
  const [accountsError, setAccountsError] = useState<{ error: string; hint?: string } | null>(null);
  const [envDefaults, setEnvDefaults] = useState<EnvDefaults>({});
  const [deployments, setDeployments] = useState<DeploymentRow[]>([]);
  const [deploymentsError, setDeploymentsError] = useState<string | null>(null);
  const [indexes, setIndexes] = useState<IndexRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingDeployments, setLoadingDeployments] = useState(false);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  // #4444 — Foundry project picker (null = still reading) + endpoint override + Fabric picker.
  const [projects, setProjects] = useState<ProjectRow[] | null>(null);
  const [projectsError, setProjectsError] = useState<{ error: string; hint?: string } | null>(null);
  const [projectsTick, setProjectsTick] = useState(0);
  const [overrideEndpoint, setOverrideEndpoint] = useState(false);
  const [fabricWs, setFabricWs] = useState<FabricWsRow[] | null>(null);
  const [fabricWsError, setFabricWsError] = useState<{ error: string; hint?: string } | null>(null);
  const [fabricTick, setFabricTick] = useState(0);

  const set = useCallback((patch: Partial<TenantCopilotConfig>) => {
    setConfig((c) => ({ ...c, ...patch }));
  }, []);

  // AIF-12 tier-router setters (merge into the nested modelTiers / task map).
  const setTier = useCallback((tier: ModelTier, v: string | undefined) => {
    setConfig((c) => {
      const tiers = { ...(c.modelTiers || {}), [tier]: v || undefined };
      return { ...c, modelTiers: tiers };
    });
  }, []);
  const setTaskTier = useCallback((tc: TaskClass, tier: ModelTier) => {
    setConfig((c) => ({ ...c, modelTierTaskMap: { ...(c.modelTierTaskMap || {}), [tc]: tier } }));
  }, []);

  const load = useCallback(async () => {
    setLoading(true); setLoadError(null);
    try {
      const r = await fetch('/api/admin/copilot-config');
      if (r.status === 401 || r.status === 403) { setLoadError('Sign-in required'); return; }
      const j = await r.json();
      if (!j.ok) { setLoadError(j.error || `HTTP ${r.status}`); return; }
      const saved = (j.config || {}) as TenantCopilotConfig;
      const env = (j.envDefaults || {}) as EnvDefaults;
      setOriginal({ ...saved });
      setAccounts(Array.isArray(j.accounts) ? j.accounts : []);
      setAccountsError(j.accountsError || null);
      setEnvDefaults(env);
      // Seed unset fields from the deployment env defaults the chat backends
      // already use, so the surface shows Copilot "linked + working day-one"
      // rather than blank. These seeded values are NOT marked dirty until the
      // admin edits them (original stays the saved doc), but Save will persist
      // them as the explicit tenant choice if the admin clicks it.
      const seeded: TenantCopilotConfig = { ...saved };
      if (!seeded.foundryAccount && j.defaultAccount) seeded.foundryAccount = j.defaultAccount;
      if (!seeded.aoaiEndpoint && env.aoaiEndpoint) seeded.aoaiEndpoint = env.aoaiEndpoint;
      if (!seeded.copilotChatDeployment && env.copilotChatDeployment) seeded.copilotChatDeployment = env.copilotChatDeployment;
      if (!seeded.foundryProjectEndpoint && env.foundryProjectEndpoint) seeded.foundryProjectEndpoint = env.foundryProjectEndpoint;
      if (!seeded.foundryProjectId && env.foundryProjectId) seeded.foundryProjectId = env.foundryProjectId;
      setConfig(seeded);
    } catch (e: any) {
      setLoadError(e?.message || String(e));
    } finally { setLoading(false); }
  }, []);

  useEffect(() => { void load(); }, [load]);

  // When the selected account changes, fetch its real model deployments.
  const account = config.foundryAccount;
  const accountRg = useMemo(
    () => accounts.find((a) => a.name === account)?.rg || config.foundryAccountRg,
    [accounts, account, config.foundryAccountRg],
  );
  const accountSub = useMemo(
    () => accounts.find((a) => a.name === account)?.sub || config.foundryAccountSub,
    [accounts, account, config.foundryAccountSub],
  );
  useEffect(() => {
    if (!account) { setDeployments([]); return; }
    let cancelled = false;
    setLoadingDeployments(true); setDeploymentsError(null);
    const params = new URLSearchParams({ account });
    if (accountRg) params.set('rg', accountRg);
    if (accountSub) params.set('sub', accountSub);
    clientFetch(`/api/foundry/model-deployments?${params.toString()}`)
      .then(async (r) => {
        const j = await r.json().catch(() => ({}));
        if (cancelled) return;
        if (!r.ok || !j.ok) {
          setDeployments([]);
          setDeploymentsError(j.hint || j.error || `Could not list deployments (HTTP ${r.status})`);
          return;
        }
        setDeployments(Array.isArray(j.deployments) ? j.deployments : []);
        // Persist the resolved AOAI endpoint so the chat backend needs no ARM call.
        if (j.account?.endpoint) set({ aoaiEndpoint: j.account.endpoint, foundryAccountRg: accountRg, foundryAccountSub: accountSub });
      })
      .catch((e) => { if (!cancelled) { setDeployments([]); setDeploymentsError(String(e)); } })
      .finally(() => { if (!cancelled) setLoadingDeployments(false); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [account, accountRg, accountSub]);

  // #4444 — list the Foundry projects on the selected account so the Agent
  // Service endpoint + project GUID are PICKED, not typed.
  useEffect(() => {
    if (!account) { setProjects(null); setProjectsError(null); return; }
    let cancelled = false;
    setProjects(null); setProjectsError(null);
    const params = new URLSearchParams({ account });
    if (accountRg) params.set('rg', accountRg);
    if (accountSub) params.set('sub', accountSub);
    clientFetch(`/api/foundry/projects?${params.toString()}`)
      .then(async (r) => {
        const j = await r.json().catch(() => ({}));
        if (cancelled) return;
        if (!r.ok || !j.ok) {
          setProjects([]);
          setProjectsError({ error: j.error || `Could not list Foundry projects (HTTP ${r.status})`, hint: j.hint });
          return;
        }
        setProjects(Array.isArray(j.data?.projects) ? j.data.projects : []);
      })
      .catch((e) => { if (!cancelled) { setProjects([]); setProjectsError({ error: String(e?.message || e) }); } });
    return () => { cancelled = true; };
  }, [account, accountRg, accountSub, projectsTick]);

  // #4444 — Fabric is the OPT-IN backend (no-fabric-dependency.md): only read the
  // workspace list once the admin turns the Fabric path on, and never gate on it.
  const fabricOn = !!config.fabricCopilotBackend;
  useEffect(() => {
    if (!fabricOn) { setFabricWs(null); setFabricWsError(null); return; }
    let cancelled = false;
    setFabricWs(null); setFabricWsError(null);
    clientFetch('/api/fabric/workspaces')
      .then(async (r) => {
        const j = await r.json().catch(() => ({}));
        if (cancelled) return;
        if (j?.ok && Array.isArray(j.workspaces)) {
          setFabricWs(j.workspaces.map((w: any) => ({ id: String(w.id), name: String(w.name || w.id) })));
        } else {
          setFabricWs([]);
          setFabricWsError({ error: j?.error || `HTTP ${r.status}`, hint: j?.hint });
        }
      })
      .catch((e) => { if (!cancelled) { setFabricWs([]); setFabricWsError({ error: String(e?.message || e) }); } });
    return () => { cancelled = true; };
  }, [fabricOn, fabricTick]);

  // Load AI Search indexes when a grounding service is named.
  const groundingService = config.groundingSearchService;
  useEffect(() => {
    if (!groundingService) { setIndexes([]); return; }
    let cancelled = false;
    const params = new URLSearchParams({ service: groundingService });
    clientFetch(`/api/ai-search/indexes?${params.toString()}`)
      .then(async (r) => {
        const j = await r.json().catch(() => ({}));
        if (cancelled) return;
        const rows = Array.isArray(j.indexes) ? j.indexes : (Array.isArray(j.value) ? j.value : []);
        setIndexes(rows.map((x: any) => ({ name: x.name })).filter((x: IndexRow) => x.name));
      })
      .catch(() => { if (!cancelled) setIndexes([]); });
    return () => { cancelled = true; };
  }, [groundingService]);

  const chatDeployments = deployments.filter((d) => !looksLikeEmbedding(d.modelName, d.name));
  const embedDeployments = deployments.filter((d) => looksLikeEmbedding(d.modelName, d.name));

  const dirty = useMemo(
    () => JSON.stringify(config) !== JSON.stringify(original),
    [config, original],
  );

  // Copilot is "linked + working" when an AOAI endpoint AND a chat deployment
  // resolve — from the admin's saved/seeded config OR the deployment env vars
  // the backend falls back to. Surfaced as a day-one success banner so the
  // surface never looks blank/unconfigured on a fresh deploy.
  const effectiveEndpoint = config.aoaiEndpoint || envDefaults.aoaiEndpoint;
  const effectiveChat = config.copilotChatDeployment || envDefaults.copilotChatDeployment;
  const linked = !!(effectiveEndpoint && effectiveChat);
  const linkedFromEnv =
    !original.aoaiEndpoint && !original.copilotChatDeployment &&
    !!(envDefaults.aoaiEndpoint && envDefaults.copilotChatDeployment);

  const save = useCallback(async () => {
    if (saving) return;
    setSaving(true); setSaveError(null); setStatus(null);
    try {
      const r = await fetch('/api/admin/copilot-config', {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ config }),
      });
      const j = await r.json();
      if (!j.ok) { setSaveError(j.error || `HTTP ${r.status}`); return; }
      setOriginal({ ...j.config });
      setConfig({ ...j.config });
      setStatus(`Saved at ${new Date().toLocaleTimeString()}`);
    } catch (e: any) {
      setSaveError(e?.message || String(e));
    } finally { setSaving(false); }
  }, [config, saving]);

  function deploymentDropdown(
    label: string, value: string | undefined, rows: DeploymentRow[],
    onPick: (v: string | undefined) => void, recommend: string[], help: string,
  ) {
    return (
      <Field label={label} hint={help}>
        <Dropdown
          placeholder={account ? 'Select a deployment…' : 'Select a Foundry account first'}
          value={value || ''}
          selectedOptions={value ? [value] : []}
          disabled={!account || loadingDeployments}
          onOptionSelect={(_, d) => onPick(d.optionValue === NONE ? undefined : d.optionValue)}
        >
          <Option value={NONE} text="(none)">(none)</Option>
          {rows.map((d) => {
            const recommended = recommend.some((m) => (d.modelName || d.name).toLowerCase().includes(m));
            return (
              <Option key={d.name} value={d.name} text={d.name}>
                {d.name}{d.modelName ? ` · ${d.modelName}` : ''}{recommended ? '  ★ recommended' : ''}
              </Option>
            );
          })}
        </Dropdown>
      </Field>
    );
  }

  if (loading) {
    return (
      <Section title="Copilot & Agents">
        <Spinner label="Loading Copilot & Agents config…" />
      </Section>
    );
  }

  return (
    <>
    <Section title="Copilot & Agents">
      <TeachingBanner
        surfaceKey="admin-copilot-agents-config"
        title="Wire Copilot to your models"
        message="Pick the default Azure AI Foundry account and per-tier model deployments the Loom Copilot, Help agent, and workspace data agents use. Every list is a live ARM lookup; these settings override the deployment env vars. Copilot works day-one from env defaults — save to pin explicit tenant choices."
        icon={Sparkle24Regular}
        accent="var(--loom-accent-violet)"
        learnMoreHref="https://learn.microsoft.com/azure/ai-foundry/what-is-azure-ai-foundry"
      />
      <Body1 className={s.hint}>
        Pick the default Azure AI Foundry account and model deployments the Loom
        Copilot, Help agent, and workspace data agents use. These settings are
        read by the chat backends and override the deployment&apos;s env vars.
      </Body1>

      {loadError && (
        <MessageBar intent="error">
          <MessageBarBody><MessageBarTitle>Could not load config</MessageBarTitle>{loadError}</MessageBarBody>
        </MessageBar>
      )}

      {linked && (
        <MessageBar intent="success" icon={<Sparkle20Regular />}>
          <MessageBarBody>
            <MessageBarTitle>Copilot is linked and working</MessageBarTitle>
            Chat model <code style={{ overflowWrap: 'anywhere', wordBreak: 'break-word' }}>{effectiveChat}</code> on <code style={{ overflowWrap: 'anywhere', wordBreak: 'break-word' }}>{(effectiveEndpoint || '').replace(/^https:\/\//, '')}</code>.
            {linkedFromEnv
              ? ' Inherited from this deployment’s AI Foundry env defaults (LOOM_AOAI_ENDPOINT / LOOM_AOAI_DEPLOYMENT). Save to pin these as the explicit tenant choice, or pick different deployments below.'
              : ' From the saved tenant configuration below.'}
          </MessageBarBody>
        </MessageBar>
      )}

      {accountsError && (
        <MessageBar intent="warning">
          <MessageBarBody>
            <MessageBarTitle>No Azure AI Foundry account resolved</MessageBarTitle>
            {accountsError.hint || accountsError.error}
            <div style={{ marginTop: tokens.spacingVerticalXS, fontSize: '12px' }}>
              Provision an AIServices account via{' '}
              <code>platform/fiab/bicep/modules/admin-plane/ai-foundry.bicep</code> and grant the
              Console UAMI <code>Cognitive Services Contributor</code>. You can still type a
              deployment name below; it will be validated when the backend runs.
            </div>
          </MessageBarBody>
        </MessageBar>
      )}

      {!loading && !accountsError && accounts.length === 0 && (
        <MessageBar intent="warning">
          <MessageBarBody>
            <MessageBarTitle>No Foundry accounts returned</MessageBarTitle>
            ARM answered successfully but listed no Microsoft.CognitiveServices account
            (kind AIServices / OpenAI) in any subscription the Console identity can read.
            <div style={{ marginTop: tokens.spacingVerticalXS, fontSize: '12px' }}>
              If you know an account exists, the Console managed identity most likely lacks
              read access to it — grant it <code>Cognitive Services Contributor</code> on the
              subscription or resource group holding the account. Otherwise provision one via{' '}
              <code>platform/fiab/bicep/modules/admin-plane/ai-foundry.bicep</code>. The model
              pickers below stay empty until an account resolves.
            </div>
          </MessageBarBody>
        </MessageBar>
      )}

      <div className={s.grid}>
        <Field label="Default Foundry account" hint="Microsoft.CognitiveServices account (kind AIServices / OpenAI) that hosts model deployments.">
          <Dropdown
            placeholder="Select a Foundry account…"
            value={account || ''}
            selectedOptions={account ? [account] : []}
            onOptionSelect={(_, d) => {
              const next = accounts.find((a) => a.name === d.optionValue);
              set({
                foundryAccount: d.optionValue,
                foundryAccountRg: next?.rg,
                foundryAccountSub: next?.sub,
                aoaiEndpoint: next?.endpoint,
                copilotChatDeployment: undefined,
                helpAgentDeployment: undefined,
                routerDeployment: undefined,
                embeddingDeployment: undefined,
              });
            }}
          >
            {accounts.map((a) => (
              <Option key={`${a.sub ?? ''}/${a.rg}/${a.name}`} value={a.name} text={a.name}>
                {a.name}{a.location ? ` · ${a.location}` : ''}{a.kind ? ` · ${a.kind}` : ''}
              </Option>
            ))}
          </Dropdown>
        </Field>

        <Field
          label="AOAI endpoint"
          hint={overrideEndpoint
            ? 'Overriding the account endpoint. Pick a known endpoint or type a custom domain.'
            : 'Derived from the selected account. Use Override only for a custom domain.'}
        >
          {overrideEndpoint ? (
            <div style={{ display: 'flex', gap: tokens.spacingHorizontalS, alignItems: 'center', minWidth: 0 }}>
              <Combobox
                freeform
                aria-label="AOAI endpoint override"
                style={{ flex: 1, minWidth: 0 }}
                value={config.aoaiEndpoint || ''}
                selectedOptions={config.aoaiEndpoint ? [config.aoaiEndpoint] : []}
                placeholder="Pick or type an endpoint"
                onOptionSelect={(_, d) => set({ aoaiEndpoint: d.optionValue || undefined })}
                onChange={(e) => set({ aoaiEndpoint: (e.target as HTMLInputElement).value || undefined })}
              >
                {Array.from(new Set([
                  accounts.find((a) => a.name === account)?.endpoint,
                  envDefaults.aoaiEndpoint,
                ].filter((x): x is string => !!x))).map((ep) => (
                  <Option key={ep} value={ep} text={ep}>{ep}</Option>
                ))}
              </Combobox>
              <Button
                size="small"
                appearance="subtle"
                onClick={() => {
                  setOverrideEndpoint(false);
                  set({ aoaiEndpoint: accounts.find((a) => a.name === account)?.endpoint || envDefaults.aoaiEndpoint });
                }}
              >
                Use derived
              </Button>
            </div>
          ) : (
            <div style={{ display: 'flex', gap: tokens.spacingHorizontalS, alignItems: 'center', minWidth: 0 }}>
              <Input
                readOnly
                aria-label="AOAI endpoint (derived)"
                style={{ flex: 1, minWidth: 0 }}
                value={config.aoaiEndpoint || ''}
                placeholder={account ? 'Resolving from the account…' : 'Select a Foundry account'}
              />
              <Button size="small" appearance="subtle" onClick={() => setOverrideEndpoint(true)}>Override</Button>
            </div>
          )}
        </Field>

        {deploymentDropdown(
          'Copilot chat model', config.copilotChatDeployment, chatDeployments,
          (v) => set({ copilotChatDeployment: v }), RECOMMENDED_CHAT_MODELS,
          'Cross-item Copilot reasoning model. Recommend a current gpt-4o / gpt-4.1 / gpt-5-mini class model.',
        )}

        {deploymentDropdown(
          'Help agent model', config.helpAgentDeployment, chatDeployments,
          (v) => set({ helpAgentDeployment: v }), RECOMMENDED_CHAT_MODELS,
          'Docs-grounded Help Copilot model. Falls back to the Copilot chat model when unset.',
        )}

        {deploymentDropdown(
          'Intent router model (optional)', config.routerDeployment, chatDeployments,
          (v) => set({ routerDeployment: v }), RECOMMENDED_CHAT_MODELS,
          'One cheap classifier call per unified-Copilot turn picks the docs/help vs build/data agent. Falls back to the Copilot chat model when unset.',
        )}

        {deploymentDropdown(
          'Embedding model', config.embeddingDeployment, embedDeployments,
          (v) => set({ embeddingDeployment: v }), RECOMMENDED_EMBED_MODELS,
          'Used for RAG grounding. Recommend text-embedding-3-large / -small (or ada-002 for legacy parity).',
        )}

        {/* ── AIF-12: Loom-native model tier router (default-ON) ───────────── */}
        <Field
          className={s.full}
          label="Model tier router"
          hint={
            'ON (default): the Copilot buckets each turn by complexity and rides a cheaper "Mini" deployment ' +
            'for lightweight requests, a "Strong" deployment for reasoning-heavy ones, and the Copilot chat ' +
            'model for everything else. Leave the tier deployments below empty to keep every turn on the ' +
            'Copilot chat model (a safe no-op). The chosen tier is shown in each answer’s transparency bar.'
          }
        >
          <Switch
            checked={config.modelTierRoutingEnabled !== false}
            label={config.modelTierRoutingEnabled === false ? 'Off (single deployment)' : 'On (route by task complexity)'}
            onChange={(_, d) => set({ modelTierRoutingEnabled: d.checked ? undefined : false })}
          />
        </Field>

        {config.modelTierRoutingEnabled !== false && (
          <>
            {deploymentDropdown(
              'Mini tier deployment', config.modelTiers?.mini, chatDeployments,
              (v) => setTier('mini', v), ['mini', 'gpt-4o-mini', 'gpt-5-mini'],
              'Cheapest model — lightweight lookups / classification / greetings. Empty ⇒ rides the Copilot chat model.',
            )}
            {deploymentDropdown(
              'Standard tier deployment', config.modelTiers?.standard, chatDeployments,
              (v) => setTier('standard', v), RECOMMENDED_CHAT_MODELS,
              'General chat + build requests. Empty ⇒ falls back to the Copilot chat model above.',
            )}
            {deploymentDropdown(
              'Strong tier deployment', config.modelTiers?.strong, chatDeployments,
              (v) => setTier('strong', v), ['gpt-4.1', 'o3', 'o1', 'gpt-5'],
              'Strongest model — design / debug / multi-step / long-context. Empty ⇒ falls back to Standard.',
            )}

            {TASK_CLASSES.map((tc) => (
              <Field key={tc} label={`Route: ${TASK_CLASS_LABELS[tc]}`} hint="Which tier this task class maps to.">
                <Dropdown
                  value={TIER_LABELS[config.modelTierTaskMap?.[tc] ?? DEFAULT_TASK_TIER_MAP[tc]]}
                  selectedOptions={[config.modelTierTaskMap?.[tc] ?? DEFAULT_TASK_TIER_MAP[tc]]}
                  onOptionSelect={(_, d) => d.optionValue && setTaskTier(tc, d.optionValue as ModelTier)}
                >
                  {MODEL_TIERS.map((t) => (
                    <Option key={t} value={t} text={TIER_LABELS[t]}>{TIER_LABELS[t]}</Option>
                  ))}
                </Dropdown>
              </Field>
            ))}
          </>
        )}

        {(() => {
          // #4444 — the Agent Service endpoint is PICKED from the projects on the
          // selected account; the project GUID is DERIVED from that pick.
          const normEp = (v?: string) => (v || '').trim().replace(/\/+$/, '').toLowerCase();
          const current = config.foundryProjectEndpoint;
          const picked = (projects || []).find((p) => normEp(p.endpoint) === normEp(current));
          // A saved / env-seeded endpoint the live list does not carry stays visible and selected.
          const orphan = current && !picked ? current : undefined;
          const label = picked ? (picked.displayName || picked.name) : (orphan || '');
          return (
            <>
              <Field
                label="Foundry project (optional)"
                hint="Agent Service project for workspace data agents. Picked from the projects on the selected account."
              >
                <Dropdown
                  aria-label="Foundry project"
                  placeholder={!account ? 'Select a Foundry account first' : projects === null ? 'Loading projects…' : 'Select a project…'}
                  disabled={!account || projects === null}
                  value={label}
                  selectedOptions={current ? [current] : []}
                  onOptionSelect={(_, d) => {
                    if (!d.optionValue || d.optionValue === NONE) { set({ foundryProjectEndpoint: undefined, foundryProjectId: undefined }); return; }
                    const p = (projects || []).find((x) => x.endpoint === d.optionValue);
                    set({ foundryProjectEndpoint: d.optionValue, foundryProjectId: p ? p.projectId : config.foundryProjectId });
                  }}
                >
                  <Option value={NONE} text="(none)">(none)</Option>
                  {orphan && <Option key={orphan} value={orphan} text={orphan}>{orphan} (current)</Option>}
                  {(projects || []).filter((p) => p.endpoint).map((p) => (
                    <Option key={p.endpoint} value={p.endpoint as string} text={p.displayName || p.name}>
                      {p.displayName || p.name}
                    </Option>
                  ))}
                </Dropdown>
              </Field>

              <Field label="Foundry project GUID (derived)" hint="Workspace GUID of the selected project, for downstream Foundry / Copilot Studio connections. Set by the project pick; not typed.">
                <Input
                  readOnly
                  aria-label="Foundry project GUID (derived)"
                  value={config.foundryProjectId || ''}
                  placeholder={current ? 'Not reported by ARM for this project' : 'Derived from the selected project'}
                />
              </Field>
            </>
          );
        })()}

        {account && projectsError && (
          <MessageBar intent="warning" className={s.full}>
            <MessageBarBody>
              <MessageBarTitle>Foundry project list unavailable</MessageBarTitle>
              {projectsError.error}
              {projectsError.hint ? <div style={{ marginTop: tokens.spacingVerticalXS, fontSize: '12px' }}>{projectsError.hint}</div> : null}
            </MessageBarBody>
            <MessageBarActions>
              <Button size="small" onClick={() => setProjectsTick((t) => t + 1)}>Retry</Button>
            </MessageBarActions>
          </MessageBar>
        )}

        {account && !projectsError && projects !== null && projects.length === 0 && !config.foundryProjectEndpoint && (
          <MessageBar intent="info" className={s.full}>
            <MessageBarBody>
              <MessageBarTitle>No Foundry projects on “{account}”</MessageBarTitle>
              ARM listed this account successfully but it has no projects. The Foundry project is
              optional; workspace data agents use the platform default until one exists
              (<code>platform/fiab/bicep/modules/admin-plane/ai-foundry.bicep</code> deploys one).
            </MessageBarBody>
          </MessageBar>
        )}

        <Field label="Grounding AI Search service (optional)" hint="Microsoft.Search service name used for RAG grounding.">
          <Input
            value={config.groundingSearchService || ''}
            placeholder="my-search-service"
            onChange={(_, d) => set({ groundingSearchService: d.value || undefined })}
          />
        </Field>

        <Field label="Grounding index (optional)" hint={groundingService ? 'Pick an index in the named search service.' : 'Name a search service to list its indexes.'}>
          <Dropdown
            placeholder={groundingService ? 'Select an index…' : 'No grounding service set'}
            value={config.groundingSearchIndex || ''}
            selectedOptions={config.groundingSearchIndex ? [config.groundingSearchIndex] : []}
            disabled={!groundingService}
            onOptionSelect={(_, d) => set({ groundingSearchIndex: d.optionValue === NONE ? undefined : d.optionValue })}
          >
            <Option value={NONE} text="(none)">(none)</Option>
            {indexes.map((i) => <Option key={i.name} value={i.name} text={i.name}>{i.name}</Option>)}
          </Dropdown>
        </Field>

        {/* ── Fabric / Power BI Copilot opt-in (default OFF → Azure-native) ── */}
        <Field
          className={s.full}
          label="Fabric / Power BI Copilot (opt-in)"
          hint={
            'OFF (default): the cross-item Copilot runs 100% on Azure OpenAI — no Fabric workspace required, ' +
            'no Fabric/Power BI call. ON: the orchestrator validates the bound Fabric workspace via ' +
            'api.fabric.microsoft.com before each session and prefers Fabric-native tools; LLM inference still ' +
            'runs on Azure OpenAI (Fabric Copilot has no public invocation API). Requires F2+ capacity and ' +
            '"Service principals can use Fabric APIs" in the Fabric admin portal. Not available in GCC-High / IL5 / DoD.'
          }
        >
          <Switch
            checked={!!config.fabricCopilotBackend}
            label={config.fabricCopilotBackend ? 'Fabric path enabled' : 'Azure-native (default)'}
            onChange={(_, d) => set({ fabricCopilotBackend: d.checked || undefined })}
          />
        </Field>

        {config.fabricCopilotBackend && (
          <Field
            className={s.full}
            label="Fabric workspace id"
            hint="Workspace on F2+ capacity. The Console UAMI must be added as Member or Contributor. When none is picked, the orchestrator stays on the Azure-native path."
          >
            {fabricWs === null ? <Spinner size="tiny" label="Loading Fabric workspaces…" /> : (
              <Dropdown
                aria-label="Fabric workspace"
                placeholder={fabricWs.length ? 'Select a Fabric workspace' : 'No Fabric workspace bound'}
                value={
                  fabricWs.find((w) => w.id === config.fabricCopilotWorkspaceId)?.name
                  ?? (config.fabricCopilotWorkspaceId ? `${config.fabricCopilotWorkspaceId} (not listed)` : '')
                }
                selectedOptions={config.fabricCopilotWorkspaceId ? [config.fabricCopilotWorkspaceId] : []}
                onOptionSelect={(_, d) => set({ fabricCopilotWorkspaceId: !d.optionValue || d.optionValue === NONE ? undefined : d.optionValue })}
              >
                <Option value={NONE} text="(none — stay Azure-native)">(none — stay Azure-native)</Option>
                {config.fabricCopilotWorkspaceId && !fabricWs.some((w) => w.id === config.fabricCopilotWorkspaceId) && (
                  <Option value={config.fabricCopilotWorkspaceId} text={config.fabricCopilotWorkspaceId}>
                    {config.fabricCopilotWorkspaceId} (not listed)
                  </Option>
                )}
                {fabricWs.map((w) => <Option key={w.id} value={w.id} text={w.name}>{w.name}</Option>)}
              </Dropdown>
            )}
            {fabricWs !== null && fabricWs.length === 0 && (
              <MessageBar intent={fabricWsError ? 'warning' : 'info'} style={{ marginTop: tokens.spacingVerticalS }}>
                <MessageBarBody>
                  <MessageBarTitle>{fabricWsError ? 'Could not list Fabric workspaces' : 'No Fabric workspace bound'}</MessageBarTitle>
                  {fabricWsError
                    ? <>{fabricWsError.error}{fabricWsError.hint ? ` ${fabricWsError.hint}` : ''}</>
                    : 'No Fabric workspace is visible to the Console identity. Copilot keeps running on the Azure-native path; nothing is blocked.'}
                </MessageBarBody>
                <MessageBarActions>
                  <Button size="small" onClick={() => setFabricTick((t) => t + 1)}>Retry</Button>
                </MessageBarActions>
              </MessageBar>
            )}
          </Field>
        )}
      </div>

      {deploymentsError && (
        <MessageBar intent="warning">
          <MessageBarBody><MessageBarTitle>Deployment list unavailable</MessageBarTitle>{deploymentsError}</MessageBarBody>
        </MessageBar>
      )}

      {account && !loadingDeployments && !deploymentsError && deployments.length === 0 && (
        <MessageBar intent="warning">
          <MessageBarBody>
            <MessageBarTitle>No model deployments on “{account}”</MessageBarTitle>
            ARM listed this account successfully but it has no model deployments, so every
            model picker above offers only “(none)”.
            <div style={{ marginTop: tokens.spacingVerticalXS, fontSize: '12px' }}>
              Deploy a gpt-4o / gpt-4.1-class chat model to this account (Azure AI Foundry →
              Deployments), or pick a different account above.
            </div>
          </MessageBarBody>
        </MessageBar>
      )}

      {saveError && (
        <MessageBar intent="error">
          <MessageBarBody><MessageBarTitle>Save failed</MessageBarTitle>{saveError}</MessageBarBody>
        </MessageBar>
      )}
      {status && !saveError && (
        <MessageBar intent="success"><MessageBarBody>{status}</MessageBarBody></MessageBar>
      )}

      <div className={s.bar}>
        <Sparkle20Regular style={{ color: 'var(--loom-accent-purple)' }} />
        <Caption1 className={s.hint}>
          {loadingDeployments
            ? 'Loading model deployments…'
            : account
              ? `${deployments.length} deployment${deployments.length === 1 ? '' : 's'} on ${account}`
              : 'Select a Foundry account to list its model deployments.'}
        </Caption1>
        {dirty && <Badge appearance="filled" color="warning" size="small">unsaved changes</Badge>}
        <div className={s.spacer} />
        <Button icon={<ArrowClockwise20Regular />} onClick={() => void load()} disabled={saving}>Reload</Button>
        <Button appearance="primary" icon={<Save24Regular />} onClick={() => void save()} disabled={!dirty || saving}>
          {saving ? 'Saving…' : 'Save Copilot & Agents'}
        </Button>
      </div>
      <MessageBar intent="info" icon={<PlugConnected20Regular />}>
        <MessageBarBody>
          <MessageBarTitle>MCP Servers moved to their own page</MessageBarTitle>
          Browse + deploy the curated MCP server catalog, manage deployed servers, and connect
          external MCP endpoints on the dedicated{' '}
          <Link href="/admin/mcp-servers" className={s.mcpLink}>
            MCP Servers page <Open16Regular />
          </Link>.
        </MessageBarBody>
      </MessageBar>
    </Section>
    </>
  );
}
