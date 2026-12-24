'use client';

/**
 * Says when an item has no record for a database on another Azure Data Explorer
 * cluster, and gives a tenant admin the button that connects it. Renders nothing
 * for Loom's own cluster, a connected database, or an unsaved item.
 */
import { useCallback, useEffect, useState } from 'react';
import {
  Button, MessageBar, MessageBarActions, MessageBarBody, MessageBarTitle, Spinner,
} from '@fluentui/react-components';
import { clientFetch } from '@/lib/client-fetch';

export function AdxConnectNotice({
  itemType, itemId, cluster, database, ask, onConnected,
}: {
  itemType: string;
  itemId?: string;
  cluster?: string;
  database?: string;
  /** What someone else asks a tenant admin to do, e.g. `open this rule and connect it`. */
  ask: string;
  onConnected?: () => void;
}) {
  const [canConnect, setCanConnect] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const url = `/api/items/${encodeURIComponent(itemType)}/${encodeURIComponent(itemId || '')}/adx-connection`;

  useEffect(() => {
    setCanConnect(null);
    setError(null);
    if (!cluster || !database || !itemId || itemId === 'new') return undefined;
    let cancelled = false;
    // The names may still be being typed.
    const timer = setTimeout(async () => {
      try {
        const j = await (await clientFetch(`${url}?${new URLSearchParams({ cluster, database })}`)).json();
        if (!cancelled && j?.ok && j.allowed === false) setCanConnect(!!j.canConnect);
      } catch { /* the query itself reports its refusal */ }
    }, 400);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [url, itemId, cluster, database]);

  const connect = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await clientFetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cluster, database }),
      });
      const j = await r.json();
      if (j?.ok) {
        setCanConnect(null);
        onConnected?.();
      } else {
        setError(j?.reason || j?.error || `HTTP ${r.status}`);
      }
    } catch (e: any) {
      setError(e?.message || String(e));
    } finally {
      setBusy(false);
    }
  }, [url, cluster, database, onConnected]);

  if (canConnect === null) return null;
  return (
    <MessageBar intent={error ? 'error' : 'warning'} layout="multiline">
      <MessageBarBody>
        <MessageBarTitle>Database not connected</MessageBarTitle>
        {error ?? (
          `${database} is on another cluster (${cluster}), which Loom signs in to with its own identity. `
          + (canConnect
            ? 'Connect it to let this item use it.'
            : `Ask a tenant admin to ${ask}.`)
        )}
      </MessageBarBody>
      {canConnect && (
        <MessageBarActions>
          <Button size="small" onClick={connect} disabled={busy} icon={busy ? <Spinner size="tiny" /> : undefined}>
            Connect {database}
          </Button>
        </MessageBarActions>
      )}
    </MessageBar>
  );
}
