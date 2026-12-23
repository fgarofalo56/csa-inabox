'use client';

/**
 * Says when an item has no permission for the SQL target it names, and gives a
 * tenant admin the button that grants it. Renders nothing while the target is
 * allowed, unset or not yet checked.
 *
 * Omit `database` for actions on the server itself (firewall, Entra admin).
 */
import { useCallback, useEffect, useState } from 'react';
import {
  Button, MessageBar, MessageBarActions, MessageBarBody, MessageBarTitle, Spinner,
} from '@fluentui/react-components';
import { clientFetch } from '@/lib/client-fetch';

interface Status { allowed: boolean; canConnect: boolean; message?: string }

export function SqlConnectNotice({
  itemType, itemId, server, database, family, onConnected,
}: {
  itemType: string;
  itemId: string;
  server?: string;
  database?: string;
  /** Set for a PostgreSQL server, which is connected as a whole. */
  family?: 'postgres';
  onConnected?: () => void;
}) {
  const [status, setStatus] = useState<Status | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const url = `/api/items/${encodeURIComponent(itemType)}/${encodeURIComponent(itemId)}/sql-connection`;

  useEffect(() => {
    setStatus(null);
    setError(null);
    if (!server || !itemId || itemId === 'new') return undefined;
    let cancelled = false;
    const q = new URLSearchParams({ server, ...(database ? { database } : {}), ...(family ? { family } : {}) });
    (async () => {
      try {
        const j = await (await clientFetch(`${url}?${q.toString()}`)).json();
        if (!cancelled && j?.ok && typeof j.allowed === 'boolean') setStatus(j);
      } catch { /* the action itself reports its refusal */ }
    })();
    return () => { cancelled = true; };
  }, [url, itemId, server, database, family]);

  const connect = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await clientFetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ server, database, family }),
      });
      const j = await r.json();
      if (j?.ok) {
        setStatus(null);
        onConnected?.();
      } else {
        setError(j?.reason || j?.error || `HTTP ${r.status}`);
      }
    } catch (e: any) {
      setError(e?.message || String(e));
    } finally {
      setBusy(false);
    }
  }, [url, server, database, family, onConnected]);

  if (!status || status.allowed) return null;
  const target = database && !family ? `${server} / ${database}` : server;
  return (
    <MessageBar intent={error ? 'error' : 'warning'} layout="multiline">
      <MessageBarBody>
        <MessageBarTitle>{database && !family ? 'Database not connected' : 'Server not connected'}</MessageBarTitle>
        {error ?? status.message}
        {!error && !status.canConnect && ` Ask a tenant admin to connect ${target}.`}
      </MessageBarBody>
      {status.canConnect && (
        <MessageBarActions>
          <Button size="small" onClick={connect} disabled={busy} icon={busy ? <Spinner size="tiny" /> : undefined}>
            Connect {target}
          </Button>
        </MessageBarActions>
      )}
    </MessageBar>
  );
}
