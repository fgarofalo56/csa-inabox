'use client';

/**
 * Why index-my-data did not finish, in the server's words, with Rebuild when the
 * server says this user may.
 */
import { Button, MessageBar, MessageBarActions, MessageBarBody, MessageBarTitle } from '@fluentui/react-components';

export interface RunError { message: string; code?: string; canRebuild?: boolean }

const TITLES: Record<string, string> = {
  index_exists: 'This item already has an index',
  index_lookup_failed: 'Nothing was written',
  first_run_failed: 'Pipeline created, first run failed',
};

export function RunErrorBar({ error, busy, onRebuild }: { error: RunError; busy: boolean; onRebuild: () => void }) {
  return (
    <MessageBar intent={error.code === 'index_exists' ? 'warning' : 'error'} layout="multiline">
      <MessageBarBody>
        <MessageBarTitle>{TITLES[error.code ?? ''] ?? 'Creation failed'}</MessageBarTitle>
        {error.message}
        {error.canRebuild && ' The index is kept, so documents indexed earlier from outside the chosen folder stay in it.'}
      </MessageBarBody>
      {error.canRebuild && (
        <MessageBarActions>
          <Button size="small" disabled={busy} onClick={onRebuild}>Rebuild</Button>
        </MessageBarActions>
      )}
    </MessageBar>
  );
}
