'use client';

/**
 * "Dedicated Event Hub" — the eventstream's opt-in to a hub of its own (#5614,
 * `.claude/rules/shared-by-default.md`). Off by default: an eventstream binds
 * to the shared workspace hub with its own consumer groups and needs nothing
 * from the user. This is an option on a working item, never a gate.
 *
 * Follows the Checkbox + Caption1 cost-hint pattern of the workspace-create
 * wizard's "dedicated resource group" option. The cost note is the gate
 * registry's (`AZURE_SERVICES_DEDICATED_OPT_INS` entry `opt-in-dedicated-event-hub`), so the bill shown here and the
 * registry cannot drift. The choice is written by
 * `POST /api/items/eventstream/[id]/dedicated-hub` into the server-owned
 * receipt; this component never writes item state itself.
 */
import { useCallback, useEffect, useState } from 'react';
import {
  Caption1,
  Checkbox,
  Field,
  MessageBar,
  MessageBarBody,
  Spinner,
  makeStyles,
  tokens,
} from '@fluentui/react-components';
import { clientFetch } from '@/lib/client-fetch';
import { dedicatedOptInCostNote } from '@/lib/gates/registry/azure-services';

/** The registry entry (AZURE_SERVICES_DEDICATED_OPT_INS) whose cost note this toggle shows. */
export const DEDICATED_EVENT_HUB_OPT_IN_ID = 'opt-in-dedicated-event-hub';

const useStyles = makeStyles({
  root: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalS, minWidth: 0 },
  hint: { color: tokens.colorNeutralForeground3 },
  row: { display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalS, flexWrap: 'wrap', minWidth: 0 },
});

interface HubStatus {
  dedicated: boolean;
  mode: 'shared' | 'dedicated' | 'legacy';
  hub: string;
  bound: boolean;
}

/** The one-line placement summary under the checkbox. Exported for tests. */
export function placementSummary(s: HubStatus): string {
  if (s.mode === 'shared') return `Shared workspace Event Hub '${s.hub}', with this eventstream's own consumer groups.`;
  if (s.mode === 'legacy') return `This eventstream's own Event Hub '${s.hub}' (created before shared hubs; kept as is).`;
  return s.bound ? `This eventstream's own Event Hub '${s.hub}'.` : `Its own Event Hub '${s.hub}' is created when the eventstream is bound.`;
}

export function DedicatedHubToggle({ itemId }: { itemId: string }) {
  const styles = useStyles();
  const [status, setStatus] = useState<HubStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await clientFetch(`/api/items/eventstream/${itemId}/dedicated-hub`);
      const j = await r.json();
      if (!r.ok || !j?.ok) throw new Error(j?.error || `HTTP ${r.status}`);
      setStatus({ dedicated: !!j.dedicated, mode: j.mode, hub: j.hub, bound: !!j.bound });
    } catch (e: any) {
      setError(e?.message || String(e));
    }
  }, [itemId]);

  useEffect(() => { void load(); }, [load]);

  const onToggle = async (next: boolean) => {
    setBusy(true);
    setError(null);
    setWarning(null);
    try {
      const r = await clientFetch(`/api/items/eventstream/${itemId}/dedicated-hub`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ dedicated: next }),
      });
      const j = await r.json();
      if (!r.ok || !j?.ok) throw new Error(j?.error || `HTTP ${r.status}`);
      setStatus({ dedicated: !!j.dedicated, mode: j.mode, hub: j.hub, bound: !!j.bound });
      if (j.warning) setWarning(j.warning);
    } catch (e: any) {
      setError(e?.message || String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Field className={styles.root}>
      <div className={styles.row}>
        <Checkbox
          checked={!!status?.dedicated}
          disabled={!status || busy}
          onChange={(_e, d) => void onToggle(!!d.checked)}
          label="Dedicated Event Hub"
        />
        {busy && <Spinner size="tiny" />}
      </div>
      <Caption1 className={styles.hint}>{dedicatedOptInCostNote(DEDICATED_EVENT_HUB_OPT_IN_ID)}</Caption1>
      {status && <Caption1 className={styles.hint}>{placementSummary(status)}</Caption1>}
      {warning && (
        <MessageBar intent="warning"><MessageBarBody>{warning}</MessageBarBody></MessageBar>
      )}
      {error && (
        <MessageBar intent="error"><MessageBarBody>{error}</MessageBarBody></MessageBar>
      )}
    </Field>
  );
}

export default DedicatedHubToggle;
