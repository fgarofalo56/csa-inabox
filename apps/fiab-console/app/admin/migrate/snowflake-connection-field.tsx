'use client';

/**
 * Pick one of the caller's own saved Snowflake connections. The Assess and Copy
 * in tabs render the same control over the same state, so one choice covers both.
 */
import { useEffect, useState } from 'react';
import { Button, Dropdown, Field, MessageBar, MessageBarBody, Option, Spinner } from '@fluentui/react-components';
import { Add16Regular, PlugConnected20Regular } from '@fluentui/react-icons';
import { EmptyState } from '@/lib/components/empty-state';
import { ConnectionBuilder } from '@/lib/components/connections/connection-builder';
import { useConnections, type SavedConnection } from '@/lib/components/connections/use-connections';
import { useStyles } from './styles';

/**
 * Why Assess cannot read with this connection, or null. The reader uses
 * Snowflake's SQL REST API, and the Console signs in to it with a key pair only.
 */
export function assessSignInProblem(conn: SavedConnection): string | null {
  if (conn.authMethod === 'key-pair') return null;
  const how = conn.authMethod === 'sql-password' ? 'a password' : `the "${conn.authMethod}" method`;
  return (
    `Connection "${conn.name}" signs in with ${how}. Assess cannot use it. ` +
    'Pick or create a Snowflake connection that signs in with a key pair.'
  );
}

export function SnowflakeConnectionField({ value, onSelect }: {
  value: SavedConnection | null;
  onSelect: (conn: SavedConnection | null) => void;
}) {
  const styles = useStyles();
  const { connections, error, reload } = useConnections(['snowflake']);
  const [builderOpen, setBuilderOpen] = useState(false);
  const [createdId, setCreatedId] = useState<string | null>(null);

  // Select a just-created connection, or the only one there is.
  useEffect(() => {
    if (!connections) return;
    const created = createdId ? connections.find((c) => c.id === createdId) : undefined;
    if (created) { setCreatedId(null); onSelect(created); return; }
    if (!value && connections.length === 1) onSelect(connections[0]);
  }, [connections, createdId, value, onSelect]);

  if (connections === null) return <Spinner size="tiny" label="Loading connections…" />;

  return (
    <>
      {error && (
        <MessageBar intent="warning" layout="multiline">
          <MessageBarBody>Your connections could not be listed: {error}</MessageBarBody>
        </MessageBar>
      )}
      {!error && connections.length === 0 ? (
        <EmptyState
          icon={<PlugConnected20Regular />}
          title="No Snowflake connection yet"
          body="Loom reads Snowflake through a saved connection. Create one that signs in with a key pair. The private key is kept in Key Vault."
          primaryAction={{ label: 'Create a Snowflake connection', onClick: () => setBuilderOpen(true) }}
        />
      ) : (
        <div className={styles.toolbar}>
          <Field label="Snowflake connection" className={styles.sourceType}>
            <Dropdown
              aria-label="Snowflake connection"
              placeholder="Pick a saved connection"
              value={value?.name || ''}
              selectedOptions={value ? [value.id] : []}
              onOptionSelect={(_, d) => onSelect(connections.find((c) => c.id === d.optionValue) || null)}
            >
              {connections.map((c) => <Option key={c.id} value={c.id} text={c.name}>{c.name}</Option>)}
            </Dropdown>
          </Field>
          <Button appearance="secondary" icon={<Add16Regular />} onClick={() => setBuilderOpen(true)}>
            New connection
          </Button>
        </div>
      )}
      {builderOpen && (
        <ConnectionBuilder
          open
          lockType="snowflake"
          onClose={() => setBuilderOpen(false)}
          onCreated={(c) => { setBuilderOpen(false); setCreatedId(c.id); void reload(); }}
        />
      )}
    </>
  );
}
