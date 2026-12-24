/**
 * The Data Landing Zone resource groups the Console can see, from Azure
 * Resource Graph. One query shared by the landing-zone overview and the
 * capacity inventory, so the two pages cannot disagree about which zones exist.
 *
 * Resource Graph is RBAC-trimmed: a group this identity cannot read is absent,
 * not an error.
 */
import { armBase } from '@/lib/azure/cloud-endpoints';
import { armCountedRawFetch } from '@/lib/util/arm-counted-raw-fetch';
import type { DlzRgRow } from '@/lib/setup/landing-zones-model';

export const DLZ_RESOURCE_GROUP_QUERY =
  "ResourceContainers | where type == 'microsoft.resources/subscriptions/resourcegroups' " +
  "| where name startswith 'rg-csa-loom-dlz-' " +
  '| project name, subscriptionId, location | order by name asc';

const MAX_PAGES = 20;

/** Resource Graph answered with a non-2xx status. */
export class ResourceGraphHttpError extends Error {}

/** Every page of the query. Throws rather than returning a partial list. */
export async function queryDlzResourceGroups(token: string): Promise<DlzRgRow[]> {
  const rows: DlzRgRow[] = [];
  let skipToken: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await armCountedRawFetch(
      `${armBase()}/providers/Microsoft.ResourceGraph/resources?api-version=2022-10-01`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          query: DLZ_RESOURCE_GROUP_QUERY,
          ...(skipToken ? { options: { $skipToken: skipToken } } : {}),
        }),
        cache: 'no-store',
      },
    );
    if (!res.ok) {
      const t = await res.text().catch(() => '');
      throw new ResourceGraphHttpError(`Resource Graph ${res.status}: ${t.slice(0, 200)}`);
    }
    const j: any = await res.json();
    if (!Array.isArray(j?.data)) throw new Error('Resource Graph returned no data array');
    for (const r of j.data) rows.push({ name: r.name, subscriptionId: r.subscriptionId, location: r.location });
    skipToken = j.$skipToken || undefined;
    if (!skipToken) return rows;
  }
  throw new Error(`Resource Graph still had more results after ${MAX_PAGES} pages`);
}
