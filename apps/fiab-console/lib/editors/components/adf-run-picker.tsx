'use client';
/**
 * AdfRunPicker — pick an ADF pipeline run for the unified SQL editor's run
 * receipt (#3626). Fed by GET /api/items/azure-sql-database/[id]/adf-runs, which
 * is item-bound and lists only the runs of pipelines this database's Get-data
 * minted. Never a typed GUID.
 */
import { useCallback, useEffect, useState } from 'react';
import { Button, Dropdown, Field, Input, MessageBar, MessageBarBody, Option, tokens } from '@fluentui/react-components';
import { clientFetch } from '@/lib/client-fetch';

type ReceiptRun = { runId: string; pipelineName: string; status: string | null; runStart: string | null };

export interface AdfRunPickerProps {
  /** The item id; the route resolves the bound server + database from it. */
  itemId: string;
  /** Loading only starts once a server and database are bound, and `active` is true. */
  ready: boolean;
  active: boolean;
  value: string;
  onChange: (runId: string) => void;
}

const label = (r: ReceiptRun) => `${r.pipelineName} · ${r.status || 'unknown'}`;

export function AdfRunPicker({ itemId, ready, active, value, onChange }: AdfRunPickerProps) {
  const [runs, setRuns] = useState<ReceiptRun[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [truncated, setTruncated] = useState(false);
  const load = useCallback(async () => {
    if (!itemId || !ready) return;
    setBusy(true); setErr(null);
    let j: any;
    try {
      const r = await clientFetch(`/api/items/azure-sql-database/${encodeURIComponent(itemId)}/adf-runs`);
      j = await r.json().catch(() => ({ ok: false, error: `Pipeline runs request failed (HTTP ${r.status}).` }));
    } catch (e: any) {
      j = { ok: false, error: e?.message || String(e) };
    }
    setBusy(false);
    if (!j.ok) { setRuns([]); setTruncated(false); setErr(j.error || 'Could not load pipeline runs'); return; }
    setRuns(Array.isArray(j.runs) ? j.runs : []);
    setTruncated(j.truncated === true);
  }, [itemId, ready]);
  useEffect(() => { if (active) void load(); }, [active, load]);
  const picked = runs.find((x) => x.runId === value);

  return (
    <>
      {err && <MessageBar intent="warning"><MessageBarBody>{err}</MessageBarBody></MessageBar>}
      <Field label="ADF pipeline run"
        hint={busy ? 'Loading runs…'
          : runs.length === 0 && !err ? 'No runs yet for pipelines created from this database. Run one in ADF Studio, then refresh.' : undefined}>
        <div style={{ display: 'flex', gap: tokens.spacingHorizontalS, alignItems: 'center', minWidth: 0 }}>
          <Dropdown style={{ flex: 1, minWidth: 0 }} placeholder={busy ? 'Loading…' : 'Select a pipeline run'}
            value={picked ? label(picked) : ''} selectedOptions={value ? [value] : []}
            onOptionSelect={(_, d) => onChange(d.optionValue || '')}>
            {runs.map((r) => (
              <Option key={r.runId} value={r.runId} text={label(r)}>
                {label(r)}{r.runStart ? ` · ${new Date(r.runStart).toLocaleString()}` : ''}
              </Option>
            ))}
          </Dropdown>
          <Button size="small" appearance="subtle" disabled={busy} onClick={() => void load()}>Refresh</Button>
        </div>
      </Field>
      {!busy && truncated && !err && (
        <MessageBar intent="warning"><MessageBarBody>
          Only the newest pipelines and runs are listed. If yours is missing, enter its run id below.
        </MessageBarBody></MessageBar>
      )}
      {/* Fallback so a user is never stuck when ADF cannot be listed (ux-baseline G2). */}
      {!busy && (err || runs.length === 0 || truncated) && (
        <Field label="Enter run id manually" hint="Only needed when the list above is unavailable, empty or incomplete.">
          <Input value={value} onChange={(_, d) => onChange(d.value.trim())} />
        </Field>
      )}
    </>
  );
}
