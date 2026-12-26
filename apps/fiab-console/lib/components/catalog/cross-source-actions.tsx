'use client';

import { clientFetch } from '@/lib/client-fetch';
import { refusalText } from '@/lib/util/admin-refusal';
import { AdlsPathPicker, parseAdlsLocation } from '@/lib/components/storage/adls-path-picker';
/**
 * CrossSourceActions — buttons that fan an asset out to the other two
 * catalog stores. Surfaced on the asset detail page.
 *
 * Per source:
 *   unity-catalog → "Register in Purview"      POST /api/catalog/register
 *                   "Apply glossary term"      POST /api/catalog/glossary
 *   onelake       → "Register in Purview"      POST /api/catalog/register
 *                   "Promote shortcut to ..."  POST /api/catalog/shortcut
 *   purview       → "Apply glossary term"      POST /api/catalog/glossary
 *
 * Every action posts to a real BFF route (no client-side mock). Errors are
 * surfaced inline via MessageBar.
 *
 * GOVERNANCE DOMAIN — WHY IT IS A PICKER (`loom_no_freeform_config`).
 * The domain this registration lands in is a Purview Unified Catalog business
 * domain, and the field used to ask for its raw GUID (placeholder
 * `11111111-2222-…`). A user cannot know that GUID, and they should not have to:
 * `/api/governance-domains` already lists the published business domains, and
 * falls back to the Loom-local domain list when Purview UC is not configured —
 * so the picker works with no Purview at all (`no-fabric-dependency.md` shape:
 * the Azure-native path is the default, not a gate). That route resolves the
 * Purview endpoint through `purviewBaseSync`, which is cloud-aware
 * (`.purview.azure.us` in Azure Government), so this control behaves the same in
 * a sovereign boundary (`cloud-parity.md`).
 *
 * DECLARED GAP — the guard counts ZERO violations in this file, and that is
 * not the same as "no free-text infrastructure ask remains". The "Promote ADLS
 * path to OneLake shortcut" section below still asks for an **ADLS Gen2
 * location** and an **ADLS subpath** as free text.
 *
 * Those two were never counted — not before this change and not after. The
 * reason is a classifier blind spot, measured rather than guessed: the
 * `storage-loc` NAME pattern requires the literal token "storage", so
 * `<Field label="Storage location">` FLAGS while `<Field label="ADLS Gen2
 * location">` does not. A label that names the SERVICE instead of the generic
 * noun slips past it. Filed as #3594; when that pattern is extended these two
 * sites become visible and must then be fixed or explicitly accepted.
 *
 * They cannot be recorded as an ACCEPTED exception today: `ACCEPTED` is keyed
 * to the CLASSIFIED population and `applyAccepted()` rejects an entry whose
 * file has zero classified sites. Hence prose — which is weaker than a counted
 * acceptance, and is said here rather than left to be inferred from a clean
 * count. They are PATH-class and want an ADLS browser, a later wave's work.
 */
import { useState } from 'react';
import {
  Button, Input, MessageBar, MessageBarBody, MessageBarTitle, Spinner,
  Body1, makeStyles, tokens, Field, Textarea,
} from '@fluentui/react-components';
import { Open16Regular } from '@fluentui/react-icons';
import { Section } from '@/lib/components/ui/section';
import { LoomObjectPicker, type LoomObjectLoad } from '@/lib/components/pickers/loom-object-picker';

/**
 * Live governance-domain list. A non-ok envelope is an ERROR, not an empty
 * list — the picker must not tell the user "there are no domains" when what
 * actually happened is that the call failed (`deploy-integrity.md` R7).
 */
async function loadGovernanceDomains(): Promise<LoomObjectLoad> {
  const r = await clientFetch('/api/governance-domains');
  const j = await r.json().catch(() => ({}));
  if (!j?.ok) {
    return { options: [], error: j?.error || `Could not list governance domains (HTTP ${r.status}).` };
  }
  return {
    options: (j.domains || []).map((d: any) => ({
      id: String(d.id),
      name: String(d.name || d.id),
      caption: d.description ? String(d.description).slice(0, 80) : undefined,
    })),
    hint: j.purviewHint,
  };
}

interface Props {
  source: 'purview' | 'unity-catalog' | 'onelake';
  id: string;
  host?: string;
  workspaceId?: string;
  detail?: any;
}

const useStyles = makeStyles({
  // each action group stacks its fields with consistent vertical rhythm
  group: {
    display: 'flex',
    flexDirection: 'column',
    gap: tokens.spacingVerticalM,
  },
  // capped-width controls so nothing stretches full-bleed
  control: {
    maxWidth: '480px',
    width: '100%',
  },
  buttonRow: {
    display: 'flex',
    gap: tokens.spacingHorizontalM,
    flexWrap: 'wrap',
    marginTop: tokens.spacingVerticalS,
  },
  hint: {
    color: tokens.colorNeutralForeground3,
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    maxWidth: '640px',
  },
  resultLink: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: tokens.spacingHorizontalXS,
    marginTop: tokens.spacingVerticalS,
    fontSize: tokens.fontSizeBase200,
    color: tokens.colorBrandForeground1,
    textDecorationLine: 'none',
    ':hover': { textDecorationLine: 'underline' },
  },
});

interface ActionResult {
  ok: boolean;
  message: string;
  link?: string;
  raw?: unknown;
}

export function CrossSourceActions({ source, id, host, workspaceId, detail }: Props) {
  const s = useStyles();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ActionResult | null>(null);
  const [domain, setDomain] = useState('');
  const [termName, setTermName] = useState('');
  const [termDesc, setTermDesc] = useState('');
  const [shortcutName, setShortcutName] = useState('');
  const [shortcutTarget, setShortcutTarget] = useState('');

  async function registerInPurview() {
    setBusy(true); setResult(null);
    try {
      const body: Record<string, unknown> = {};
      if (source === 'unity-catalog') {
        body.source = 'unity-catalog'; body.host = host; body.fullName = id;
      } else if (source === 'onelake') {
        body.source = 'onelake'; body.workspaceId = workspaceId; body.itemId = id;
      } else { return; }
      if (domain) body.domain = domain;
      const r = await clientFetch('/api/catalog/register', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      const j = await r.json();
      if (j.ok) {
        setResult({
          ok: true,
          message: `Registered as Purview ${j.typeName} with guid ${j.guid?.slice(0, 12) ?? '?'}…`,
          link: j.purviewDeepLink,
          raw: j,
        });
      } else {
        setResult({ ok: false, message: refusalText(j, r.status), raw: j });
      }
    } catch (e: any) {
      setResult({ ok: false, message: e?.message || String(e) });
    } finally { setBusy(false); }
  }

  async function applyTerm() {
    if (!termName.trim()) { setResult({ ok: false, message: 'Term name required' }); return; }
    setBusy(true); setResult(null);
    try {
      const body: Record<string, unknown> = { term: { name: termName, longDescription: termDesc } };
      // For Purview source we know the entity guid; for UC/OneLake the user
      // must first register so we don't have a guid here unless `detail` has
      // a guidEntityMap with this id.
      if (source === 'purview') {
        body.applyTo = { source: 'purview', entityGuid: id };
      }
      const r = await clientFetch('/api/catalog/glossary', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      const j = await r.json();
      if (j.ok) {
        setResult({
          ok: true,
          message: j.applied
            ? `Created term "${j.term?.name}" and applied to this asset.`
            : `Created term "${j.term?.name}". To apply, register the asset in Purview first.`,
          raw: j,
        });
      } else {
        setResult({ ok: false, message: refusalText(j, r.status), raw: j });
      }
    } catch (e: any) {
      setResult({ ok: false, message: e?.message || String(e) });
    } finally { setBusy(false); }
  }

  async function promoteShortcut() {
    if (!shortcutName.trim()) { setResult({ ok: false, message: 'Shortcut name required' }); return; }
    const target = parseAdlsLocation(shortcutTarget);
    if (!target) { setResult({ ok: false, message: 'Choose the ADLS Gen2 folder the shortcut points to' }); return; }
    if (!workspaceId) { setResult({ ok: false, message: 'workspaceId required (open from OneLake source)' }); return; }
    setBusy(true); setResult(null);
    try {
      const body = {
        workspaceId, itemId: id, name: shortcutName,
        path: 'Files',
        target: {
          adlsGen2: { location: `https://${target.host}`, subpath: `/${target.container}/${target.path}` },
        },
        registerInPurview: true,
        domain: domain || undefined,
      };
      const r = await clientFetch('/api/catalog/shortcut', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      const j = await r.json();
      if (j.ok) {
        setResult({
          ok: true,
          message: `Created shortcut "${j.shortcut?.name}"${j.purview?.guid ? ' and registered in Purview' : ''}.`,
          link: j.purview?.deepLink,
          raw: j,
        });
      } else {
        setResult({ ok: false, message: refusalText(j, r.status), raw: j });
      }
    } catch (e: any) {
      setResult({ ok: false, message: e?.message || String(e) });
    } finally { setBusy(false); }
  }

  return (
    <>
      {(source === 'unity-catalog' || source === 'onelake') && (
        <Section title="Register in Purview">
          <div className={s.group}>
            <Body1 className={s.hint}>
              Creates / merges an Atlas entity in Purview Unified Catalog using a deterministic qualifiedName.
              Subsequent registrations are idempotent (Atlas dedupes by qualifiedName).
            </Body1>
            <div className={s.control} data-testid="domain-picker">
              <LoomObjectPicker
                label="Governance domain"
                hint="Optional. The Purview Unified Catalog business domain this registration is filed under."
                value={domain}
                onChange={setDomain}
                load={loadGovernanceDomains}
                loadKey="governance-domains"
                placeholder="No domain (register at the account root)"
                emptyTitle="No governance domains yet"
                emptyBody="Registration still works without one — the asset is filed at the account root. Create a published business domain in Purview Unified Catalog (or a Loom domain in Admin → Domains), then refresh."
                unresolvedCaption="Saved domain — not in the domains you can see right now (unpublished, removed, or the list could not be read). Kept as-is until you change it."
              />
            </div>
            <div className={s.buttonRow}>
              <Button appearance="primary" onClick={registerInPurview} disabled={busy} data-testid="action-register">
                {busy ? <Spinner size="tiny" /> : 'Register in Purview'}
              </Button>
            </div>
          </div>
        </Section>
      )}

      <Section title="Glossary term">
        <div className={s.group}>
          <Body1 className={s.hint}>
            Creates a glossary term in Purview. {source !== 'purview' ? 'Register the asset first to enable auto-apply.' : 'Applies it to this asset.'}
          </Body1>
          <Field label="Term name" required>
            <Input className={s.control} value={termName} onChange={(_, d) => setTermName(d.value)} placeholder="PII" />
          </Field>
          <Field label="Long description">
            <Textarea className={s.control} value={termDesc} onChange={(_, d) => setTermDesc(d.value)} placeholder="Personally identifiable information" rows={2} />
          </Field>
          <div className={s.buttonRow}>
            <Button appearance="secondary" onClick={applyTerm} disabled={busy} data-testid="action-glossary">
              {busy ? <Spinner size="tiny" /> : (source === 'purview' ? 'Create + apply' : 'Create term')}
            </Button>
          </div>
        </div>
      </Section>

      {source === 'onelake' && (
        <Section title="Promote ADLS path to OneLake shortcut">
          <div className={s.group}>
            <Body1 className={s.hint}>
              Creates a zero-copy shortcut from ADLS Gen2 into this Lakehouse. The shortcut is auto-registered in Purview.
            </Body1>
            <Field label="Shortcut name" required>
              <Input className={s.control} value={shortcutName} onChange={(_, d) => setShortcutName(d.value)} placeholder="bronze-customers" />
            </Field>
            <AdlsPathPicker label="ADLS Gen2 folder" mode="folder" value={shortcutTarget} onChange={(loc) => setShortcutTarget(loc?.uri ?? '')} />
            <div className={s.buttonRow}>
              <Button appearance="primary" onClick={promoteShortcut} disabled={busy} data-testid="action-shortcut">
                {busy ? <Spinner size="tiny" /> : 'Create shortcut'}
              </Button>
            </div>
          </div>
        </Section>
      )}

      {result && (
        <MessageBar intent={result.ok ? 'success' : 'error'}>
          <MessageBarBody>
            <MessageBarTitle>{result.ok ? 'Done' : 'Action failed'}</MessageBarTitle>
            <Body1>{result.message}</Body1>
            {result.link && (
              <a className={s.resultLink} href={result.link} target="_blank" rel="noreferrer">
                Open in Purview <Open16Regular />
              </a>
            )}
          </MessageBarBody>
        </MessageBar>
      )}
    </>
  );
}
