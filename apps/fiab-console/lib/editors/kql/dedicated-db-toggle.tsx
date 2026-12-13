'use client';

/**
 * "Dedicated KQL database" - the kql-database / eventhouse opt-in to a database
 * of the item's own (#5614, `.claude/rules/shared-by-default.md`). Off by
 * default: a KQL item's tables live in the WORKSPACE's shared database under the
 * item's own prefix + folder and need nothing from the user. This is an option
 * on a working item, never a gate.
 *
 * Also carries the disclosure the operator asked for: items in one workspace
 * share ONE database, so siblings can see each other's tables - the workspace is
 * the access boundary. It is a Caption, not a banner (ux-baseline G6: a freshly
 * created item opens clean).
 *
 * The cost note is the gate registry's (`AZURE_SERVICES_DEDICATED_OPT_INS` entry
 * `opt-in-dedicated-kql-database`). The choice is written by
 * `POST /api/items/{kql-database,eventhouse}/[id]/dedicated-db` into the
 * server-owned receipt; this component never writes item state itself.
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

/** The registry entry whose cost note this toggle shows. */
export const DEDICATED_KQL_OPT_IN_ID = 'opt-in-dedicated-kql-database';

const useStyles = makeStyles({
  root: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalXS, minWidth: 0 },
  hint: { color: tokens.colorNeutralForeground3 },
  row: { display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalS, flexWrap: 'wrap', minWidth: 0 },
});

export interface KqlPlacementStatus {
  dedicated: boolean;
  mode: 'shared' | 'dedicated' | 'legacy' | 'unresolved';
  database: string | null;
  bound: boolean;
}

/** The one-line placement summary under the checkbox. Exported for tests. */
export function kqlPlacementSummary(s: KqlPlacementStatus): string {
  const db = s.database ?? 'the workspace database';
  if (s.mode === 'shared') {
    return `Shared workspace database '${db}': every KQL item in this workspace keeps its tables there, in a folder of its own. `
      + 'Items in the same workspace can see each other\'s tables; the workspace is the access boundary.';
  }
  if (s.mode === 'legacy') return `This item's own database '${db}' (created before shared databases; kept as is).`;
  if (s.mode === 'dedicated') {
    return s.bound ? `This item's own database '${db}'.` : `Its own database '${db}' is created when the item is bound.`;
  }
  return 'This item\'s database is decided when it is bound to a workspace.';
}

export function DedicatedKqlDatabaseToggle({ family, itemId }: { family: 'kql-database' | 'eventhouse'; itemId: string }) {
  const styles = useStyles();
  const [status, setStatus] = useState<KqlPlacementStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const url = `/api/items/${family}/${itemId}/dedicated-db`;

  const apply = (j: any) => setStatus({ dedicated: !!j.dedicated, mode: j.mode, database: j.database ?? null, bound: !!j.bound });

  const load = useCallback(async () => {
    if (!itemId || itemId === 'new') return;
    try {
      const r = await clientFetch(url);
      const j = await r.json();
      // A failed READ is not an error state of the item: the toggle simply is not shown (first-open stays clean).
      if (r.ok && j?.ok) apply(j);
    } catch { /* leave the toggle out */ }
  }, [itemId, url]);

  useEffect(() => { void load(); }, [load]);

  const onToggle = async (next: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const r = await clientFetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ dedicated: next }),
      });
      const j = await r.json();
      if (!r.ok || !j?.ok) throw new Error(j?.error || `HTTP ${r.status}`);
      apply(j);
    } catch (e: any) {
      setError(e?.message || String(e));
    } finally {
      setBusy(false);
    }
  };

  if (!status) return null;
  return (
    <Field className={styles.root}>
      <div className={styles.row}>
        <Checkbox
          checked={status.dedicated}
          disabled={busy}
          onChange={(_e, d) => void onToggle(!!d.checked)}
          label="Dedicated KQL database"
        />
        {busy && <Spinner size="tiny" />}
      </div>
      <Caption1 className={styles.hint}>{kqlPlacementSummary(status)}</Caption1>
      <Caption1 className={styles.hint}>{dedicatedOptInCostNote(DEDICATED_KQL_OPT_IN_ID)}</Caption1>
      {error && (
        <MessageBar intent="warning"><MessageBarBody>{error}</MessageBarBody></MessageBar>
      )}
    </Field>
  );
}

export default DedicatedKqlDatabaseToggle;
