'use client';

/**
 * Pick one of the caller's own saved Snowflake connections. The Assess and Copy
 * in tabs render the same control over the same state, so one choice covers both.
 */
import { useEffect, useState } from 'react';
import { Button, Caption1, Dropdown, Field, MessageBar, MessageBarBody, Option, Spinner } from '@fluentui/react-components';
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

/** Data Factory signs in to Snowflake with a password or a key pair. */
const USABLE: Record<'assess' | 'copy', (conn: SavedConnection) => boolean> = {
  assess: (c) => !assessSignInProblem(c),
  copy: (c) => c.authMethod === 'sql-password' || c.authMethod === 'key-pair',
};

export function SnowflakeConnectionField({ value, onSelect, use = 'assess' }: {
  value: SavedConnection | null;
  onSelect: (conn: SavedConnection | null) => void;
  /** What the connection is picked for; it decides which ones are usable. */
  use?: 'assess' | 'copy';
}) {
  const styles = useStyles();
  const { connections, error, reload } = useConnections(['snowflake']);
  const [builderOpen, setBuilderOpen] = useState(false);
  const [createdId, setCreatedId] = useState<string | null>(null);

  const usable = USABLE[use];

  // Select a just-created connection, or the only one there is if it can be used.
  useEffect(() => {
    if (!connections) return;
    const created = createdId ? connections.find((c) => c.id === createdId) : undefined;
    if (created) { setCreatedId(null); onSelect(created); return; }
    if (!value && connections.length === 1 && usable(connections[0])) onSelect(connections[0]);
  }, [connections, createdId, value, onSelect, usable]);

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
              {connections.map((c) => (
                <Option key={c.id} value={c.id} text={c.name}>
                  {usable(c) ? c.name : `${c.name} (cannot ${use}: sign-in method)`}
                </Option>
              ))}
            </Dropdown>
          </Field>
          <Button appearance="secondary" icon={<Add16Regular />} onClick={() => setBuilderOpen(true)}>
            New connection
          </Button>
          {connections.length > 0 && !connections.some(usable) && (
            <Caption1 className={styles.tileLabel}>
              {use === 'assess'
                ? 'None of your Snowflake connections signs in with a key pair. Create one to assess.'
                : 'None of your Snowflake connections signs in with a password or a key pair. Create one to copy.'}
            </Caption1>
          )}
        </div>
      )}
      {builderOpen && (
        <ConnectionBuilder
          open
          lockType="snowflake"
          // The reader behind Assess signs in with a key pair only.
          preferredAuthMethod={use === 'assess' ? 'key-pair' : undefined}
          onClose={() => setBuilderOpen(false)}
          onCreated={(c) => { setBuilderOpen(false); setCreatedId(c.id); void reload(); }}
        />
      )}
    </>
  );
}
