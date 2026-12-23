'use client';

/**
 * Read-only presentation for Cosmos settings forms the server will not apply.
 * The reason comes from the BFF, which makes the same decision on write.
 */

import type { ReactNode } from 'react';
import { MessageBar, MessageBarBody, MessageBarTitle, makeStyles, tokens } from '@fluentui/react-components';

const useStyles = makeStyles({
  region: {
    display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalS, minWidth: 0,
    marginTop: 0, marginBottom: 0, marginLeft: 0, marginRight: 0,
    paddingTop: 0, paddingBottom: 0, paddingLeft: 0, paddingRight: 0,
    borderTopStyle: 'none', borderBottomStyle: 'none', borderLeftStyle: 'none', borderRightStyle: 'none',
  },
});

export function ReadOnlyNotice({ reason }: { reason?: string | null }) {
  if (!reason) return null;
  return (
    <MessageBar intent="info" layout="multiline">
      <MessageBarBody>
        <MessageBarTitle>Read-only</MessageBarTitle>
        {reason}
      </MessageBarBody>
    </MessageBar>
  );
}

/** A native fieldset, so every control inside is disabled, nested editors included. */
export function ReadOnlyRegion({ readOnly, children }: { readOnly: boolean; children: ReactNode }) {
  const s = useStyles();
  return <fieldset className={s.region} disabled={readOnly}>{children}</fieldset>;
}
