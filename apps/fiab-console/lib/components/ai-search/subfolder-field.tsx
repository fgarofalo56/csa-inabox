'use client';

/**
 * Picks an optional folder under a source's lake root by browsing it, and hands
 * back the path relative to that root ('' means the whole root).
 */
import { useState } from 'react';
import { Button, Caption1, Field, tokens } from '@fluentui/react-components';
import { FolderSearch20Regular } from '@fluentui/react-icons';
import { AdlsBrowseDialog, parseAdlsLocation, type AdlsLocation } from '@/lib/components/storage/adls-path-picker';
import { trimSlashes } from '@/lib/util/trim';

export function SubfolderField({ rootUri, value, onChange }: {
  rootUri: string; value: string; onChange: (subPath: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [outside, setOutside] = useState(false);

  const pick = (loc: AdlsLocation) => {
    setOpen(false);
    const root = parseAdlsLocation(rootUri);
    const base = trimSlashes(root?.path || '');
    const path = trimSlashes(loc.path);
    const under = !!root && loc.account === root.account && loc.container === root.container
      && (!base || path === base || path.startsWith(`${base}/`));
    setOutside(!under);
    if (under) onChange(trimSlashes(path.slice(base.length)));
  };

  return (
    <Field
      label="Subfolder (optional)"
      hint="Restrict indexing to a folder under the lakehouse root."
      validationState={outside ? 'warning' : 'none'}
      validationMessage={outside ? 'Choose a folder under the lakehouse root.' : undefined}
    >
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: tokens.spacingHorizontalS, minWidth: 0 }}>
        <Caption1>{value || 'Whole root'}</Caption1>
        <Button size="small" icon={<FolderSearch20Regular />} onClick={() => setOpen(true)}>Browse</Button>
        {value && <Button size="small" appearance="subtle" onClick={() => { setOutside(false); onChange(''); }}>Clear</Button>}
        <AdlsBrowseDialog open={open} mode="folder" initialUri={rootUri} onClose={() => setOpen(false)} onPick={pick} />
      </div>
    </Field>
  );
}
