'use client';

/**
 * Picks one table of an external catalog the signed-in user was granted on the
 * Federated SQL (Trino) engine. SQL Lab uses it where the user does not write the
 * SQL: Loom reads the table with `POST /api/sql/trino { table }`.
 *
 * Catalogs and their tables come from `GET /api/sql/trino`.
 */
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import {
  Caption1, Dropdown, Field, MessageBar, MessageBarBody, Option, Spinner, makeStyles, tokens,
} from '@fluentui/react-components';
import { clientFetch } from '@/lib/client-fetch';

export interface TrinoTable { catalog: string; schema: string; table: string }

const useStyles = makeStyles({
  root: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalS, minWidth: 0 },
  row: { display: 'flex', flexWrap: 'wrap', gap: tokens.spacingHorizontalM, minWidth: 0 },
  field: { flex: '1 1 220px', minWidth: 0 },
  dropdown: { minWidth: 0 },
});

async function getJson(url: string): Promise<any> {
  const res = await clientFetch(url, { cache: 'no-store' });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json?.ok !== true) throw new Error(json?.error || `HTTP ${res.status}`);
  return json;
}

const label = (t: TrinoTable) => `${t.schema}.${t.table}`;

export function TrinoTablePicker({ value, onChange }: { value: TrinoTable | null; onChange: (t: TrinoTable | null) => void }) {
  const s = useStyles();
  const [catalog, setCatalog] = useState(value?.catalog ?? '');
  const catalogsQ = useQuery({
    queryKey: ['trino-table-picker', 'catalogs'],
    queryFn: async () => (await getJson('/api/sql/trino')).catalogs as string[],
    staleTime: 60_000,
  });
  const tablesQ = useQuery({
    queryKey: ['trino-table-picker', 'tables', catalog],
    enabled: !!catalog,
    queryFn: async () => ((await getJson(`/api/sql/trino?catalog=${encodeURIComponent(catalog)}`)).tables as Omit<TrinoTable, 'catalog'>[])
      .map((t) => ({ ...t, catalog })),
    staleTime: 30_000,
  });
  const tables = tablesQ.data ?? [];
  const failed = catalogsQ.error || tablesQ.error;

  return (
    <div className={s.root}>
      <Caption1>
        Choose a table of an external source and run to read its rows. For a table of a lakehouse, use the DuckDB engine.
        A tenant admin can also write free SQL here.
      </Caption1>
      <div className={s.row}>
        <Field label="Catalog" className={s.field}>
          <Dropdown
            className={s.dropdown}
            placeholder={catalogsQ.isLoading ? 'Loading…' : 'Choose a catalog'}
            disabled={!catalogsQ.data?.length}
            value={catalog}
            selectedOptions={catalog ? [catalog] : []}
            onOptionSelect={(_, d) => { setCatalog(d.optionValue ?? ''); onChange(null); }}
          >
            {(catalogsQ.data ?? []).map((c) => <Option key={c} value={c} text={c}>{c}</Option>)}
          </Dropdown>
        </Field>
        <Field label="Table" className={s.field}>
          <Dropdown
            className={s.dropdown}
            placeholder={catalog ? 'Choose a table' : 'Choose a catalog first'}
            disabled={!tables.length}
            value={value ? label(value) : ''}
            selectedOptions={value ? [label(value)] : []}
            onOptionSelect={(_, d) => onChange(tables.find((t) => label(t) === d.optionValue) ?? null)}
          >
            {tables.map((t) => <Option key={label(t)} value={label(t)} text={label(t)}>{label(t)}</Option>)}
          </Dropdown>
        </Field>
      </div>
      {tablesQ.isFetching && <Spinner size="tiny" label="Loading tables…" labelPosition="after" />}
      {catalogsQ.data?.length === 0 && (
        <Caption1>You have no external catalog to read yet. A tenant admin grants one in LOOM_TRINO_CATALOG_POLICY.</Caption1>
      )}
      {tablesQ.data?.length === 0 && <Caption1>This catalog has no tables.</Caption1>}
      {failed && (
        <MessageBar intent="error" layout="multiline">
          <MessageBarBody>Could not load the list: {(failed as Error).message}</MessageBarBody>
        </MessageBar>
      )}
    </div>
  );
}
