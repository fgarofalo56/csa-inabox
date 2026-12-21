/**
 * Pool attempt source (W7-2): reads `loom-attempt` traces from the gateway's own Log Analytics through the
 * resource-centric query (`/v1{apimResourceId}/query`), which needs Monitoring Reader on the APIM instance and
 * works whichever workspace the diagnostic setting routes to.
 *
 * A failed query is reported as a failure with the reason, NEVER as an empty result: an empty result is `noData`
 * to the health view, and a 403 that reads as "no traffic" is exactly the false green this plane must not show.
 */
import { uamiArmCredential } from '@/lib/azure/arm-credential';
import { armCountedFetch } from '@/lib/azure/arm-counted-fetch';
import { getLogAnalyticsHost, logAnalyticsTokenScope } from '@/lib/azure/cloud-endpoints';
import { attemptsQuery, parseAttemptRows, type ParsedAttempts } from '../telemetry/attempts';

export type AttemptRead =
  | { ok: true; parsed: ParsedAttempts }
  | { ok: false; status: number; code: 'forbidden' | 'no_table' | 'query_failed' | 'token_failed'; reason: string };

export interface AttemptSourcePorts {
  token(): Promise<string>;
  post(url: string, token: string, body: unknown): Promise<{ status: number; body: unknown }>;
  host(): string;
}

export function hostAttemptPorts(): AttemptSourcePorts {
  return {
    host: getLogAnalyticsHost,
    async token() {
      const t = await uamiArmCredential().getToken(logAnalyticsTokenScope());
      if (!t?.token) throw new Error('Failed to acquire a Log Analytics token for the Console identity');
      return t.token;
    },
    async post(url, token, body) {
      const res = await armCountedFetch(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json', prefer: 'wait=60' },
        body: JSON.stringify(body),
        cache: 'no-store',
      });
      let json: unknown = null;
      try { json = await res.json(); } catch { json = null; }
      return { status: res.status, body: json };
    },
  };
}

const messageOf = (b: unknown): string => {
  const e = (b as { error?: { message?: unknown; code?: unknown } } | null)?.error;
  return typeof e?.message === 'string' ? e.message.slice(0, 300) : '';
};

export async function readAttempts(
  ports: AttemptSourcePorts,
  gatewayResourceId: string,
  apiIds: string[],
  hours: number,
): Promise<AttemptRead> {
  let token: string;
  try { token = await ports.token(); } catch (e) {
    return { ok: false, status: 502, code: 'token_failed', reason: `Could not acquire a Log Analytics token: ${e instanceof Error ? e.message.slice(0, 200) : 'request failed'}` };
  }
  const url = `${ports.host()}/v1${gatewayResourceId}/query`;
  let res: { status: number; body: unknown };
  try {
    res = await ports.post(url, token, { query: attemptsQuery({ apiIds, hours }), timespan: `PT${hours}H` });
  } catch (e) {
    return { ok: false, status: 502, code: 'query_failed', reason: `The Log Analytics query did not complete: ${e instanceof Error ? e.message.slice(0, 200) : 'request failed'}` };
  }
  if (res.status === 401 || res.status === 403) {
    return {
      ok: false, status: res.status, code: 'forbidden',
      reason: 'The Console identity cannot read this gateway\'s logs. Grant it the Monitoring Reader role on the API Management instance, then reopen this page.',
    };
  }
  if (res.status === 400 && /ApiManagementGatewayLogs|TraceRecords|Failed to resolve table/i.test(messageOf(res.body))) {
    return {
      ok: false, status: 409, code: 'no_table',
      reason: 'The gateway is not sending GatewayLogs to Log Analytics, so there is no trace table to read. Enable the GatewayLogs diagnostic setting on the API Management instance.',
    };
  }
  if (res.status !== 200) {
    return { ok: false, status: 502, code: 'query_failed', reason: `Log Analytics answered HTTP ${res.status}${messageOf(res.body) ? `: ${messageOf(res.body)}` : ''}.` };
  }
  const table = ((res.body as { tables?: Array<{ columns?: Array<{ name: string }>; rows?: unknown[][] }> } | null)?.tables ?? [])[0];
  if (!table) return { ok: true, parsed: { records: [], skipped: 0, truncated: false } };
  return { ok: true, parsed: parseAttemptRows((table.columns ?? []).map((c) => c.name), table.rows ?? []) };
}
