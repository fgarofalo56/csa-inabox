'use client';
/** The form that creates the data asset of a dataset item, or adds a version to it. */
import { useState, type ReactNode } from 'react';
import {
  Button, Dropdown, Input, MessageBar, MessageBarBody, MessageBarTitle, Option, Subtitle2, makeStyles, tokens,
} from '@fluentui/react-components';
import { FolderOpen20Regular } from '@fluentui/react-icons';
import { clientFetch } from '@/lib/client-fetch';
import { refusalText } from '@/lib/util/admin-refusal';

const useStyles = makeStyles({
  card: {
    display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: tokens.spacingVerticalS,
    padding: tokens.spacingVerticalL, borderRadius: tokens.borderRadiusLarge, boxShadow: tokens.shadow4,
    backgroundColor: tokens.colorNeutralBackground1, minWidth: 0,
  },
  row: {
    display: 'grid', gridTemplateColumns: 'max-content minmax(0, 1fr)', alignItems: 'center', width: '100%',
    columnGap: tokens.spacingHorizontalM, rowGap: tokens.spacingVerticalS,
  },
  uri: { display: 'flex', flexWrap: 'wrap', gap: tokens.spacingHorizontalS, minWidth: 0 },
  uriInput: { flex: 1, minWidth: 0 },
});

/** The version after the highest numbered one. */
export function nextVersion(versions: readonly { version?: unknown }[]): string {
  return String(Math.max(0, ...versions.map((v) => Number(v.version)).filter(Number.isInteger)) + 1);
}

export function DatasetAssetForm({ existing, versions = [], project, initialName = '', onDone, picker }: {
  /** The asset to add a version to; without it the form creates a new one. */
  existing?: { name: string; dataType?: string };
  versions?: readonly { version?: unknown }[];
  project?: string;
  initialName?: string;
  onDone: () => void;
  /** The dialog that picks the address of the data. */
  picker: (p: { open: boolean; onClose: () => void; onPick: (uri: string, dataType: string) => void }) => ReactNode;
}) {
  const s = useStyles();
  const [name, setName] = useState(initialName);
  const [dataType, setDataType] = useState(existing?.dataType || 'uri_folder');
  const [dataUri, setDataUri] = useState('');
  const [version, setVersion] = useState(nextVersion(versions));
  const [description, setDescription] = useState('');
  const [picking, setPicking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ intent: 'success' | 'error'; text: string } | null>(null);

  const submit = async () => {
    setBusy(true); setMsg(null);
    try {
      const r = await clientFetch('/api/items/dataset', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: existing?.name ?? name, dataType, dataUri, version, description, project: project || undefined }),
      });
      const j = await r.json();
      if (!j.ok) { setMsg({ intent: 'error', text: refusalText(j, r.status) }); return; }
      setMsg({ intent: 'success', text: existing ? `Version ${version} was added.` : 'Created' });
      setDataUri('');
      onDone();
    } catch (e: any) {
      setMsg({ intent: 'error', text: e?.message || String(e) });
    } finally { setBusy(false); }
  };

  return (
    <div className={s.card}>
      <Subtitle2>{existing ? 'New version' : 'New asset'}</Subtitle2>
      <div className={s.row}>
        {!existing && <><span>Name</span><Input value={name} aria-label="Data asset name" onChange={(_, d) => setName(d.value)} /></>}
        <span>Type</span>
        {existing ? <span>{dataType} (every version of an asset has the same type)</span> : (
          <Dropdown value={dataType} selectedOptions={[dataType]} aria-label="Data asset type"
            onOptionSelect={(_, d) => d.optionValue && setDataType(d.optionValue)}>
            <Option value="uri_file">uri_file</Option>
            <Option value="uri_folder">uri_folder</Option>
            <Option value="mltable">mltable</Option>
          </Dropdown>
        )}
        <span>URI</span>
        {/* Picked, never typed: a lake path or a path in a registered datastore. */}
        <div className={s.uri}>
          <Input readOnly value={dataUri} aria-label="Data asset URI" className={s.uriInput}
            placeholder="Pick a lake path or datastore path with Browse…" />
          <Button icon={<FolderOpen20Regular />} onClick={() => setPicking(true)}>Browse…</Button>
          {dataUri && <Button appearance="subtle" onClick={() => setDataUri('')}>Clear</Button>}
        </div>
        <span>Version</span><Input value={version} aria-label="Version" onChange={(_, d) => setVersion(d.value)} />
        <span>Description</span><Input value={description} aria-label="Description" onChange={(_, d) => setDescription(d.value)} />
      </div>
      <Button appearance="primary" onClick={submit} disabled={busy || !dataUri || !version.trim() || (!existing && !name)}>
        {existing ? 'Add version' : 'Create asset'}
      </Button>
      {msg && <MessageBar intent={msg.intent}><MessageBarBody>{msg.text}</MessageBarBody></MessageBar>}
      {picker({
        open: picking,
        onClose: () => setPicking(false),
        onPick: (uri, picked) => { setDataUri(uri); if (!existing) setDataType(picked); setPicking(false); },
      })}
    </div>
  );
}

/** Shown above the form when the asset that the item recorded no longer exists. */
export function MissingAssetNotice({ name }: { name: string }) {
  return (
    <MessageBar intent="warning" layout="multiline">
      <MessageBarBody>
        <MessageBarTitle>The data asset "{name}" no longer exists</MessageBarTitle>
        Create it again below, or create one with another name. This item then shows the new asset.
      </MessageBarBody>
    </MessageBar>
  );
}
