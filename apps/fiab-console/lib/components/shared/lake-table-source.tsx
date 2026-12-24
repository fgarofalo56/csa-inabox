'use client';

/**
 * Picks one table of a lakehouse the signed-in user can open. SQL Lab uses it
 * where the user does not write the SQL: Loom reads the table with
 * `POST /api/duckdb/query { source }`.
 *
 * Lakehouses come from `/api/items/by-type`, tables from `/api/lakehouse/tables`.
 */
import { useQuery } from '@tanstack/react-query';
import {
  Caption1, Dropdown, Field, MessageBar, MessageBarBody, Option, Spinner, makeStyles, tokens,
} from '@fluentui/react-components';
import { clientFetch } from '@/lib/client-fetch';

export interface LakeTableSource {
  container: string;
  path: string;
  format: 'delta' | 'iceberg' | 'parquet';
  /** The table's name, for labels. */
  name: string;
}

interface Lakehouse { id: string; displayName: string; workspaceId: string }
interface LakeTable { name: string; adlsPath: string; format: string }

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

/** The scan source of a table, or null for a folder that is neither Delta, Iceberg nor Parquet. */
export function sourceOf(t: LakeTable): LakeTableSource | null {
  const slash = t.adlsPath.indexOf('/');
  if (slash <= 0 || (t.format !== 'delta' && t.format !== 'iceberg' && t.format !== 'parquet')) return null;
  const folder = t.adlsPath.slice(slash + 1);
  return {
    container: t.adlsPath.slice(0, slash),
    path: t.format === 'parquet' ? `${folder}/*.parquet` : folder,
    format: t.format,
    name: t.name,
  };
}

export function LakeTableSourcePicker({ lakehouse, onLakehouse, value, onChange }: {
  lakehouse: Lakehouse | null;
  onLakehouse: (l: Lakehouse | null) => void;
  value: LakeTableSource | null;
  onChange: (s: LakeTableSource | null) => void;
}) {
  const s = useStyles();
  const lakehousesQ = useQuery({
    queryKey: ['lake-table-source', 'lakehouses'],
    queryFn: async () => (await getJson('/api/items/by-type?types=lakehouse')).items as Lakehouse[],
    staleTime: 60_000,
  });
  const tablesQ = useQuery({
    queryKey: ['lake-table-source', 'tables', lakehouse?.id],
    enabled: !!lakehouse,
    queryFn: async () => {
      const qs = new URLSearchParams({ lakehouseId: lakehouse!.id, workspaceId: lakehouse!.workspaceId });
      const json = await getJson(`/api/lakehouse/tables?${qs}`);
      return { tables: (json.tables || []) as LakeTable[], gate: json.gate as string | undefined };
    },
    staleTime: 30_000,
  });
  const sources = (tablesQ.data?.tables ?? []).map(sourceOf).filter((x): x is LakeTableSource => !!x);
  const failed = lakehousesQ.error || tablesQ.error;

  return (
    <div className={s.root}>
      <Caption1>
        Choose a table and run to read its rows. Where the DuckDB tier is deployed, Local analysis runs any SQL on those
        rows. A tenant admin can also write free SQL here.
      </Caption1>
      <div className={s.row}>
        <Field label="Lakehouse" className={s.field}>
          <Dropdown
            className={s.dropdown}
            placeholder={lakehousesQ.isLoading ? 'Loading…' : 'Choose a lakehouse'}
            disabled={lakehousesQ.isLoading}
            value={lakehouse?.displayName ?? ''}
            selectedOptions={lakehouse ? [lakehouse.id] : []}
            onOptionSelect={(_, d) => {
              onLakehouse(lakehousesQ.data?.find((l) => l.id === d.optionValue) ?? null);
              onChange(null);
            }}
          >
            {(lakehousesQ.data ?? []).map((l) => <Option key={l.id} value={l.id} text={l.displayName}>{l.displayName}</Option>)}
          </Dropdown>
        </Field>
        <Field label="Table" className={s.field}>
          <Dropdown
            className={s.dropdown}
            placeholder={lakehouse ? 'Choose a table' : 'Choose a lakehouse first'}
            disabled={!lakehouse || tablesQ.isLoading}
            value={value?.name ?? ''}
            selectedOptions={value ? [value.path] : []}
            onOptionSelect={(_, d) => onChange(sources.find((x) => x.path === d.optionValue) ?? null)}
          >
            {sources.map((x) => <Option key={x.path} value={x.path} text={x.name}>{x.name}</Option>)}
          </Dropdown>
        </Field>
      </div>
      {tablesQ.isFetching && <Spinner size="tiny" label="Loading tables…" labelPosition="after" />}
      {lakehousesQ.data?.length === 0 && <Caption1>You have no lakehouse to read yet.</Caption1>}
      {tablesQ.data && sources.length === 0 && (
        <Caption1>{tablesQ.data.gate || 'This lakehouse has no Delta, Iceberg or Parquet table yet.'}</Caption1>
      )}
      {failed && (
        <MessageBar intent="error" layout="multiline">
          <MessageBarBody>Could not load the list: {(failed as Error).message}</MessageBarBody>
        </MessageBar>
      )}
    </div>
  );
}
