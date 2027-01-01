/**
 * snowflake-connection — bind a Loom Snowflake connection to Azure Data Factory
 * at the moment it is created (`auto-bind-by-default.md` §1).
 *
 * Two linked services are ensured: the `SnowflakeV2` source (built by
 * `snowflake-adf`, credential as a Key Vault reference where a vault exists) and
 * the ADLS Gen2 Bronze sink the mirror copy writes through
 * (`mirror-adf-shared`). Neither is a new implementation; this only calls the
 * two owners earlier than the first mirror run would.
 *
 * NEVER THROWS. The connection is already saved when this runs, and a mirror run
 * re-upserts both linked services, so a failure here is reported as `pending`
 * and repaired later.
 *
 * SECRETS: a raw error message is never returned or logged from here. When no
 * Key Vault linked service can be bound the credential travels inline in the ARM
 * request body, and an ARM error may echo that body. Only the HTTP status and
 * the ARM error code survive (see {@link describeBindFailure}).
 */
import { adfConfigGate } from '@/lib/azure/adf-client';
import { resolveSnowflakeLinkedService, type SnowflakeBinding } from '@/lib/azure/snowflake-adf';
import { ensureMirrorAdlsLinkedService } from '@/lib/azure/mirror-adf-shared';
import { logSafe } from '@/lib/util/log-safe';

/** Longest a connection create waits for Data Factory. */
export const SNOWFLAKE_BIND_TIMEOUT_MS = 20_000;

const OVERRIDE_ENV = 'LOOM_MIRROR_SNOWFLAKE_LINKED_SERVICE';

export interface SinkBinding {
  status: 'bound' | 'pending';
  linkedServiceName?: string;
  reason?: string;
}

/** The `binding` field of the create response. Carries no secret material. */
export interface SnowflakeConnectionBinding {
  status: 'bound' | 'pending';
  /** Present when `status` is `bound`. */
  linkedServiceName?: string;
  /** `override` = the operator-pinned linked service; Loom wrote nothing. */
  source?: 'auto-bound' | 'override';
  /** How the credential reached ADF. */
  credential?: SnowflakeBinding['credential'];
  /** Why the binding is pending, or what an override means. */
  reason?: string;
  /** The ADLS Bronze sink. Absent when nothing was attempted. */
  sink?: SinkBinding;
}

/**
 * A failure reduced to what is safe to repeat: the HTTP status and the ARM error
 * code, never the message body.
 */
export function describeBindFailure(e: unknown): string {
  const status = (e as { status?: unknown } | null)?.status;
  if (typeof status !== 'number') return 'the call failed without an HTTP status';
  const message = e instanceof Error ? e.message : '';
  const code = /"code"\s*:\s*"([A-Za-z][A-Za-z0-9_.]{0,60})"/.exec(message)?.[1];
  return `the call failed with HTTP ${status}${code ? ` (${code})` : ''}`;
}

/** Resolve `work`, or `onTimeout` after `ms`. `work` must not reject. */
async function within<T>(work: Promise<T>, ms: number, onTimeout: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((resolve) => { timer = setTimeout(() => resolve(onTimeout), ms); });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function bindSource(
  ownerOid: string,
  connectionId: string,
): Promise<Omit<SnowflakeConnectionBinding, 'sink'>> {
  try {
    const resolved = await resolveSnowflakeLinkedService(ownerOid, connectionId);
    if ('gate' in resolved) return { status: 'pending', reason: resolved.gate.message };
    return {
      status: 'bound',
      source: 'auto-bound',
      linkedServiceName: resolved.binding.linkedServiceName,
      credential: resolved.binding.credential,
    };
  } catch (e) {
    const detail = describeBindFailure(e);
    console.warn('[snowflake-connection] source binding failed:', logSafe(`${connectionId}: ${detail}`));
    return {
      status: 'pending',
      reason: `The Snowflake linked service was not created: ${detail}. The next mirror run on this connection tries again.`,
    };
  }
}

async function bindSink(): Promise<SinkBinding> {
  try {
    const sink = await ensureMirrorAdlsLinkedService();
    if ('gate' in sink) return { status: 'pending', reason: sink.gate.message };
    return { status: 'bound', linkedServiceName: sink.linkedServiceName };
  } catch (e) {
    const detail = describeBindFailure(e);
    console.warn('[snowflake-connection] sink binding failed:', logSafe(detail));
    return {
      status: 'pending',
      reason: `The ADLS sink linked service was not created: ${detail}. The next mirror run tries again.`,
    };
  }
}

/**
 * Bind a just-saved Snowflake connection. `ownerOid` is the partition the
 * connection is stored under (the caller's `oid`), so only the caller's own
 * connection can resolve.
 */
export async function bindSnowflakeConnection(
  ownerOid: string,
  connectionId: string,
  opts?: { timeoutMs?: number },
): Promise<SnowflakeConnectionBinding> {
  const gate = adfConfigGate();
  if (gate) {
    return {
      status: 'pending',
      reason:
        `Azure Data Factory is not configured in this deployment (${gate.missing}), so no linked service was ` +
        'created. The connection is saved.',
    };
  }

  const pinned = (process.env[OVERRIDE_ENV] || '').trim();
  if (pinned) {
    return {
      status: 'bound',
      source: 'override',
      linkedServiceName: pinned,
      reason:
        `${OVERRIDE_ENV} pins Snowflake to this linked service. Loom did not create, change or check any ` +
        'linked service for this connection.',
    };
  }

  const ms = opts?.timeoutMs ?? SNOWFLAKE_BIND_TIMEOUT_MS;
  const late =
    `Data Factory did not answer within ${ms / 1000} seconds, so the outcome is not known. ` +
    'The next mirror run on this connection creates or repairs the linked service.';
  // Side by side, so the two waits share one budget.
  const [source, sink] = await Promise.all([
    within(bindSource(ownerOid, connectionId), ms, { status: 'pending' as const, reason: late }),
    within(bindSink(), ms, { status: 'pending' as const, reason: late }),
  ]);
  return { ...source, sink };
}
