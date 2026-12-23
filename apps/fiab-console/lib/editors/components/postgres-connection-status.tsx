'use client';

/**
 * The editor's side of an item's connection: when a selection is bound, and what
 * the PostgreSQL connect control shows.
 */
import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import { Button, Caption1, MessageBar, MessageBarBody, MessageBarTitle } from '@fluentui/react-components';
import { PlugConnected20Regular } from '@fluentui/react-icons';
import { clientFetch } from '@/lib/client-fetch';
import { bindItemConnection } from '../sql-bind-connection';

interface Status {
  connection?: { family?: string; server?: string; database?: string };
  connectedBy?: { setBy: string; at: string } | null;
  recorded?: boolean;
  canConnectExisting?: boolean;
}

export interface ConnectionBinding {
  refusal: string;
  status: Status | null;
  /** False for a PostgreSQL server the item is not connected to yet. */
  mayBind: boolean;
  connect: () => Promise<void>;
}

export function useConnectionBinding({ id, family, server, database, boundKeyRef, postJson, onPreselect }: {
  id: string;
  family: string;
  server: string;
  database: string;
  boundKeyRef: MutableRefObject<string>;
  postJson: (url: string, init: RequestInit) => Promise<any>;
  /** A tenant admin's stored connection that has no record yet. */
  onPreselect: (server: string, database: string) => void;
}): ConnectionBinding {
  const [refusal, setRefusal] = useState('');
  const [status, setStatus] = useState<Status | null>(null);
  const [connected, setConnected] = useState('');
  const [version, setVersion] = useState(0);
  const preselect = useRef(onPreselect);
  preselect.current = onPreselect;
  const preselected = useRef(false);

  useEffect(() => {
    if (!id || id === 'new') return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await clientFetch(`/api/items/azure-sql-database/${encodeURIComponent(id)}/connect`);
        const j = await res.json();
        if (cancelled || !j?.ok) return;
        setStatus(j);
        const stored = j.connection?.family === 'postgres' ? j.connection.server : '';
        setConnected(j.recorded ? stored : '');
        if (stored && !j.recorded && j.canConnectExisting && !preselected.current) {
          preselected.current = true;
          preselect.current(stored, j.connection.database || '');
        }
      } catch { /* informational; the connect action reports its own errors */ }
    })();
    return () => { cancelled = true; };
  }, [id, version]);

  // A PostgreSQL server is connected by the Connect button; picking it in a list
  // is not enough. Once connected, a change of database is saved as before.
  const mayBind = family !== 'postgres' || (!!server && server === connected);

  // GHSA-v8r7-c2p5-mjf2 — PERSIST the selection as soon as it changes, not only
  // when a query runs: the scale / restore / share panels derive their target
  // from the item's bound connection. `boundKeyRef` keeps it to one POST per
  // distinct selection.
  useEffect(() => {
    setRefusal('');
    if (!server || !id || id === 'new' || !mayBind) return;
    let cancelled = false;
    void (async () => {
      const b = await bindItemConnection({
        id, family, server, database, cachedKey: boundKeyRef.current, postJson,
      });
      if (cancelled) return;
      if (b.ok) boundKeyRef.current = b.key;
      else setRefusal(b.error);
    })();
    return () => { cancelled = true; };
  }, [id, family, server, database, mayBind, boundKeyRef, postJson]);

  const connect = useCallback(async () => {
    setRefusal('');
    const b = await bindItemConnection({ id, family, server, database, cachedKey: '', postJson });
    if (!b.ok) { setRefusal(b.error); return; }
    boundKeyRef.current = b.key;
    setConnected(server);
    setVersion((v) => v + 1);
  }, [id, family, server, database, boundKeyRef, postJson]);

  return { refusal, status, mayBind, connect };
}

export function PostgresConnectionStatus({ id, server, binding }: {
  id: string; server: string; binding: ConnectionBinding;
}) {
  const { refusal, status, mayBind, connect } = binding;
  const stored = status?.connection?.server || '';
  const by = status?.connectedBy;
  return (
    <>
      {status?.canConnectExisting && !status.recorded && stored && (
        <Caption1>This item names <strong>{stored}</strong>. Connect it to run queries on it.</Caption1>
      )}
      {server && id !== 'new' && !mayBind && (
        <>
          <Button size="small" appearance="primary" icon={<PlugConnected20Regular />} onClick={connect}>
            Connect {server}
          </Button>
          <Caption1>Editors of this item will be able to query {server}.</Caption1>
        </>
      )}
      {refusal && (
        <MessageBar intent="info" layout="multiline">
          <MessageBarBody>
            <MessageBarTitle>Not connected</MessageBarTitle>
            {refusal}
          </MessageBarBody>
        </MessageBar>
      )}
      {by && (
        <Caption1>
          {stored} was connected by {by.setBy} on {new Date(by.at).toLocaleDateString()}.
        </Caption1>
      )}
    </>
  );
}
