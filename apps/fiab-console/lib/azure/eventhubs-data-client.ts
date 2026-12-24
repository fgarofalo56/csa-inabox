/**
 * Azure Event Hubs — DATA-plane client (Data Explorer: Send + Peek/View events).
 *
 * This is the data plane that complements the ARM control plane in
 * eventhubs-client.ts. It talks to the Event Hubs runtime endpoint
 *   https://<namespace>.<serviceBusSuffix>/<eventHub>/messages
 * NOT to the ARM control plane. The two are deliberately separate clients.
 *
 * ── Auth ───────────────────────────────────────────────────────────────────
 * The deployment namespace sets `disableLocalAuth: true`, so SAS keys are
 * disabled. We authenticate with Microsoft Entra (AAD) using the SAME
 * credential chain as the ARM client — ChainedTokenCredential(
 * ManagedIdentityCredential(LOOM_UAMI_CLIENT_ID), DefaultAzureCredential) —
 * but against the Event Hubs data-plane resource scope
 * `https://eventhubs.azure.net/.default` (NOT the ARM scope). The Console UAMI
 * holds "Azure Event Hubs Data Owner" on the namespace, which grants both
 * send (Data Sender) and receive (Data Receiver). If that role is missing the
 * real 401/403 from the service is surfaced verbatim (honest, never faked).
 *
 * ── Send (REAL, dependency-free) ────────────────────────────────────────────
 * Event Hubs exposes an HTTPS data-plane REST API for PUBLISHING events
 * (no extra dependency — just fetch over 443):
 *   - Single event : POST …/<hub>/messages
 *                     Content-Type: application/atom+xml;type=entry;charset=utf-8
 *                     body = the raw event payload
 *                     BrokerProperties header carries PartitionKey
 *                     UserProperties header carries custom app properties
 *   - Batch        : POST …/<hub>/messages
 *                     Content-Type: application/vnd.microsoft.servicebus.json
 *                     body = [{ "Body": "...", "UserProperties": {...} }, …]
 *   - To a partition (by key) : BrokerProperties: { "PartitionKey": "<key>" }
 * Grounded in Learn:
 *   https://learn.microsoft.com/rest/api/eventhub/send-event
 *   https://learn.microsoft.com/rest/api/eventhub/send-batch-events
 *   https://learn.microsoft.com/rest/api/eventhub/event-hubs-runtime-rest
 *   https://learn.microsoft.com/rest/api/eventhub/get-azure-active-directory-token
 *
 * ── Peek / View (HONEST GATE) ───────────────────────────────────────────────
 * Event Hubs has NO HTTPS REST receive path. Receiving/peeking events is an
 * AMQP-1.0 (or Kafka) operation that requires the @azure/event-hubs SDK, which
 * is NOT a dependency of this app (and must not be added per the build rules).
 * Rather than fake events, peekEvents() throws a typed
 * EventHubsReceiveUnavailableError describing exactly what to provision to
 * enable it (add @azure/event-hubs + LOOM_EVENTHUB_RECEIVE_ENABLED). The BFF
 * surfaces this as an honest MessageBar; the full View UI still renders. This
 * is the documented "honest infra/dependency-gate" allowed by no-vaporware.md.
 *
 * No mocks. Send hits the real runtime endpoint. Peek tells the truth.
 */

import { admitServiceEndpoint, endpointHost, EndpointRefusedError } from './endpoint-host-policy';
import { fetchWithTimeout } from '@/lib/azure/fetch-with-timeout';
import {
  DefaultAzureCredential,
  ManagedIdentityCredential,
  ChainedTokenCredential,
} from '@azure/identity';
import { AcaManagedIdentityCredential } from '@/lib/azure/aca-managed-identity';
import { eventhubsConfigGate } from './eventhubs-client';
import { serviceBusSuffix } from './cloud-endpoints';

/**
 * Event Hubs DATA-plane token scope. Distinct from the ARM scope used by the
 * control-plane client. Per Learn the AAD resource is `https://eventhubs.azure.net`.
 */
export const EVENTHUBS_DATA_SCOPE = 'https://eventhubs.azure.net/.default';

/** Media type for single-event sends (atom entry, per the runtime REST docs). */
export const SINGLE_SEND_CONTENT_TYPE = 'application/atom+xml;type=entry;charset=utf-8';
/** Media type for batch sends (servicebus JSON envelope). */
export const BATCH_SEND_CONTENT_TYPE = 'application/vnd.microsoft.servicebus.json';

const uamiClientId = process.env.LOOM_UAMI_CLIENT_ID || process.env.AZURE_CLIENT_ID;
const credential: ChainedTokenCredential | DefaultAzureCredential = uamiClientId
  ? new ChainedTokenCredential(
      new AcaManagedIdentityCredential(),
      new ManagedIdentityCredential({ clientId: uamiClientId }),
      new DefaultAzureCredential(),
    )
  : new DefaultAzureCredential();

/** Generic data-plane error (carries the HTTP status + raw service body). */
export class EventHubsDataError extends Error {
  status: number;
  body: unknown;
  constructor(status: number, body: unknown, message?: string) {
    super(message || `Event Hubs data-plane call failed (${status})`);
    this.name = 'EventHubsDataError';
    this.status = status;
    this.body = body;
  }
}

/**
 * Thrown by peekEvents(): receiving events needs the AMQP data plane
 * (@azure/event-hubs), which is not bundled. Honest dependency-gate — names
 * exactly what to add / set. Never returns fake events.
 */
export class EventHubsReceiveUnavailableError extends Error {
  readonly code = 'receive_unavailable';
  /** npm dependency that would enable receive. */
  readonly dependency = '@azure/event-hubs';
  /** env flag the operator sets once the dependency is bundled. */
  readonly envVar = 'LOOM_EVENTHUB_RECEIVE_ENABLED';
  readonly hint: string;
  constructor() {
    super(
      'Viewing (peeking) events requires the AMQP data plane. Event Hubs has no ' +
        'HTTPS REST receive path; receiving events needs the @azure/event-hubs SDK ' +
        '(AMQP-over-WebSocket), which is not bundled in this deployment. Sending ' +
        'events works today over the REST data plane. To enable View events, add ' +
        'the @azure/event-hubs dependency and set LOOM_EVENTHUB_RECEIVE_ENABLED=1.',
    );
    this.name = 'EventHubsReceiveUnavailableError';
    this.hint =
      'Add @azure/event-hubs to apps/fiab-console and set LOOM_EVENTHUB_RECEIVE_ENABLED=1 ' +
      'so the BFF can open an EventHubConsumerClient over AMQP and peek a bounded batch.';
  }
}

/** Resolved data-plane target derived from env (no SAS — Entra only). */
export interface EventHubsDataConfig {
  /** Fully-qualified namespace, e.g. `loom-evhns` + the cloud Service Bus suffix. */
  fullyQualifiedNamespace: string;
}

/**
 * Build the fully-qualified namespace from LOOM_EVENTHUB_NAMESPACE. Accepts
 * either a bare namespace name (`loom-evhns`) or an already-qualified host
 * and an optional sovereign-cloud suffix override via LOOM_EVENTHUB_DATA_SUFFIX
 * (defaults to the cloud-correct suffix from cloud-endpoints.serviceBusSuffix()).
 */
export function readEventHubsDataConfig(namespace?: string): EventHubsDataConfig {
  // #5614 - an item recorded on a SPILL namespace passes that namespace; no
  // argument = the configured main namespace (today's behaviour).
  const raw = ((namespace && namespace.trim()) || process.env.LOOM_EVENTHUB_NAMESPACE || '').trim();
  if (!raw) throw new EventHubsDataError(503, undefined, 'Event Hubs namespace not configured');
  const suffix = (process.env.LOOM_EVENTHUB_DATA_SUFFIX || serviceBusSuffix()).replace(/^\.+|\.+$/g, '');
  const fqdn = raw.includes('.') ? raw.replace(/\/+$/, '') : `${raw}.${suffix}`;
  // An item's recorded namespace: a namespace host of this cloud and nothing else.
  if (namespace?.trim() && raw !== (process.env.LOOM_EVENTHUB_NAMESPACE || '').trim()) {
    const host = endpointHost(fqdn);
    if (!host || host !== fqdn.toLowerCase() || !host.endsWith(`.${suffix.toLowerCase()}`)) {
      throw new EventHubsDataError(400, undefined, `The recorded namespace is not an Event Hubs namespace in this cloud (*.${suffix}), so Loom does not sign in to it.`);
    }
  }
  return { fullyQualifiedNamespace: fqdn };
}

/** {@link readEventHubsDataConfig}, with an item's recorded namespace confirmed before a token is requested. */
async function admittedConfig(namespace?: string): Promise<EventHubsDataConfig> {
  const cfg = readEventHubsDataConfig(namespace);
  const main = process.env.LOOM_EVENTHUB_NAMESPACE?.trim();
  if (namespace?.trim() && (!main || cfg.fullyQualifiedNamespace !== readEventHubsDataConfig().fullyQualifiedNamespace)) {
    try {
      await admitServiceEndpoint('eventhubs', cfg.fullyQualifiedNamespace);
    } catch (e) {
      if (e instanceof EndpointRefusedError) throw new EventHubsDataError(e.status, { code: e.code }, e.message);
      throw e;
    }
  }
  return cfg;
}

function dataEndpoint(cfg: EventHubsDataConfig): string {
  return `https://${cfg.fullyQualifiedNamespace}`;
}

async function bearer(): Promise<string> {
  const t = await credential.getToken(EVENTHUBS_DATA_SCOPE);
  if (!t?.token) throw new EventHubsDataError(401, undefined, 'Failed to acquire Event Hubs data-plane token');
  return t.token;
}

/** One event to publish. `body` is the payload; properties become UserProperties. */
export interface SendEvent {
  /** Event payload. Strings are sent verbatim; objects are JSON-serialized. */
  body: string | Record<string, unknown> | unknown[];
  /** Optional custom application properties (UserProperties). */
  properties?: Record<string, string | number | boolean>;
}

export interface SendOptions {
  /** Partition key — events sharing a key land on the same partition, in order. */
  partitionKey?: string;
  /** #5614 - the namespace the hub lives in (an item's recorded spill namespace); default = configured main. */
  namespace?: string;
}

export interface SendResult {
  ok: true;
  /** Number of events accepted by the service. */
  sent: number;
  /** HTTP status returned by the runtime endpoint (201 on success). */
  status: number;
  /** Whether the batch envelope was used (true) or a single send (false). */
  batched: boolean;
}

function bodyToString(b: SendEvent['body']): string {
  return typeof b === 'string' ? b : JSON.stringify(b);
}

/**
 * Publish one or more events to `eventHub` via the real HTTPS data-plane REST.
 *
 *  - 1 event, no properties → single send (atom entry), raw body.
 *  - N events, or ANY event with properties → batch send (servicebus JSON)
 *    with per-event Body/UserProperties (#5614: properties ride in the body).
 *
 * The connection is request-scoped: fetch opens it, the service replies 201,
 * and the request completes — no long-lived AMQP link (serverless-safe).
 */
export async function sendEvents(
  eventHub: string,
  events: SendEvent[],
  opts: SendOptions = {},
): Promise<SendResult> {
  const hub = (eventHub || '').trim();
  if (!hub) throw new EventHubsDataError(400, undefined, 'eventHub is required');
  if (!Array.isArray(events) || events.length === 0) {
    throw new EventHubsDataError(400, undefined, 'at least one event is required');
  }
  const cfg = await admittedConfig(opts.namespace);
  const token = await bearer();
  const url = `${dataEndpoint(cfg)}/${encodeURIComponent(hub)}/messages`;
  const partitionKey = opts.partitionKey?.trim() || undefined;

  // #5614 - ANY event carrying properties goes in the batch envelope, even a
  // single one. On the REST single send, custom properties are individual HTTP
  // headers; a `UserProperties: <json>` header is not one of them, so the
  // service dropped `loomItemId` and the item-scoped query never matched it.
  // The batch body carries `UserProperties` per event, which the service reads.
  const batched = events.length > 1
    || events.some((e) => !!e.properties && Object.keys(e.properties).length > 0);
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
  };
  if (partitionKey) {
    // PartitionKey rides on the BrokerProperties header (single + batch).
    headers['BrokerProperties'] = JSON.stringify({ PartitionKey: partitionKey });
  }

  let payload: string;
  if (batched) {
    headers['content-type'] = BATCH_SEND_CONTENT_TYPE;
    // Each element: { Body, UserProperties? }. UserProperties cannot be sent in
    // headers for batch sends — they go in the per-event JSON envelope.
    payload = JSON.stringify(
      events.map((e) => {
        const item: Record<string, unknown> = { Body: bodyToString(e.body) };
        if (e.properties && Object.keys(e.properties).length > 0) {
          item.UserProperties = e.properties;
        }
        return item;
      }),
    );
  } else {
    // A single event with NO properties: the plain single send (raw body).
    headers['content-type'] = SINGLE_SEND_CONTENT_TYPE;
    payload = bodyToString(events[0].body);
  }

  const res = await fetchWithTimeout(url, { method: 'POST', headers, body: payload });
  if (!res.ok) {
    // Surface the real service error (401/403 when the Data role is missing).
    const text = await res.text().catch(() => '');
    throw new EventHubsDataError(res.status, text, `sendEvents failed ${res.status}${text ? `: ${text.slice(0, 300)}` : ''}`);
  }
  return { ok: true, sent: events.length, status: res.status, batched };
}

/** A single received/peeked event, shaped for the View grid. */
export interface ReceivedEvent {
  /** Per-partition byte offset of the event. */
  offset?: string;
  /** Monotonic per-partition sequence number. */
  sequenceNumber?: number;
  /** Service-side enqueue timestamp (ISO 8601). */
  enqueuedTime?: string;
  /** Partition this event was read from. */
  partitionId?: string;
  /** Partition key it was published with, if any. */
  partitionKey?: string;
  /** Decoded event payload. */
  body: unknown;
  /** Custom application properties. */
  properties?: Record<string, unknown>;
}

export interface PeekOptions {
  /** Partition id to read from (e.g. "0"). Required for a direct receiver. */
  partition?: string;
  /** Upper bound on events to return. */
  maxEvents?: number;
  /**
   * Read events ENQUEUED within the last N milliseconds (capped at 7 days).
   * Overrides fromLatest — the receiver opens at the enqueued-time position, so
   * already-sent events inside the window are returned (a tail-open receiver
   * only sees events that arrive while it is listening).
   */
  sinceMs?: number;
  /** Start at the latest position (true) vs the earliest retained (false). */
  fromLatest?: boolean;
  /** Consumer group to read under (defaults to $Default). */
  consumerGroup?: string;
  /** Max time (ms) to wait for the bounded batch before returning. */
  maxWaitMs?: number;
  /** #5614 - the namespace the hub lives in (an item's recorded spill namespace); default = configured main. */
  namespace?: string;
}

export interface PeekResult {
  ok: true;
  partition?: string;
  events: ReceivedEvent[];
}

/** Whether the AMQP receive path is enabled (dependency bundled + opted in). */
export function eventHubReceiveEnabled(): boolean {
  const v = (process.env.LOOM_EVENTHUB_RECEIVE_ENABLED || '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

/**
 * Peek (view) a bounded batch of recent events from `eventHub`.
 *
 * Event Hubs has no HTTPS REST receive — receiving is an AMQP-1.0 operation via
 * the @azure/event-hubs SDK. That SDK is declared in package.json and gated
 * behind LOOM_EVENTHUB_RECEIVE_ENABLED so the heavy AMQP transport is only
 * loaded when the operator opts in. When the flag is OFF this throws the honest
 * {@link EventHubsReceiveUnavailableError}. When ON, a real EventHubConsumerClient
 * opens against the Entra-authenticated namespace, reads a BOUNDED batch from
 * one partition with a short maxWaitTime, then closes — request-scoped, no
 * long-lived link. It NEVER returns fabricated events.
 *
 * Auth: the same credential chain as send (ManagedIdentity → Default), against
 * the namespace's fully-qualified host. The Console UAMI's "Azure Event Hubs
 * Data Receiver" (covered by Data Owner) is required; a missing role surfaces
 * the real AMQP authorization error.
 *
 * The @azure/event-hubs import is dynamic with a runtime-computed specifier so
 * the build (tsc/next) does not hard-require the package to be installed in
 * environments that never enable receive; when the flag is on, the package must
 * be present (it is in package.json) or a clear dependency error is surfaced.
 */
export async function peekEvents(
  eventHub: string,
  opts: PeekOptions = {},
): Promise<PeekResult> {
  const hub = (eventHub || '').trim();
  if (!hub) throw new EventHubsDataError(400, undefined, 'eventHub is required');
  // Validate the namespace is configured so a misconfig reads as a config gate
  // (503) rather than the dependency gate.
  const cfg = await admittedConfig(opts.namespace);

  // Honest dependency-gate: receive not opted in for this deployment.
  if (!eventHubReceiveEnabled()) throw new EventHubsReceiveUnavailableError();

  // Runtime specifier keeps `tsc --noEmit` from resolving the (optional) AMQP
  // SDK at build time; it is loaded only on the opted-in receive path.
  const pkg = ['@azure', 'event-hubs'].join('/');
  let ehMod: any;
  try {
    ehMod = await import(/* webpackIgnore: true */ /* @vite-ignore */ pkg);
  } catch {
    // Flag was on but the dependency isn't actually bundled — tell the truth.
    throw new EventHubsReceiveUnavailableError();
  }
  const EventHubConsumerClient = ehMod.EventHubConsumerClient;
  const earliestEventPosition = ehMod.earliestEventPosition;
  const latestEventPosition = ehMod.latestEventPosition;

  const consumerGroup = (opts.consumerGroup || '$Default').trim() || '$Default';
  const maxEvents = Math.max(1, Math.min(opts.maxEvents ?? 20, 200));
  const maxWaitMs = Math.max(500, Math.min(opts.maxWaitMs ?? 3000, 15000));
  // sinceMs (enqueued-time window) wins; else fromLatest defaults true (tail).
  const sinceMs =
    typeof opts.sinceMs === 'number' && opts.sinceMs > 0
      ? Math.min(opts.sinceMs, 7 * 24 * 3600 * 1000)
      : undefined;
  const startPosition = sinceMs
    ? { enqueuedOn: new Date(Date.now() - sinceMs) }
    : opts.fromLatest === false
      ? earliestEventPosition
      : latestEventPosition;

  const client = new EventHubConsumerClient(
    consumerGroup,
    cfg.fullyQualifiedNamespace,
    hub,
    credential,
  );
  try {
    // Resolve which partitions to read. Events without a partition key are
    // round-robined across ALL partitions, so an unspecified partition peeks
    // every partition in parallel (a single-partition peek misses most events).
    const requested = (opts.partition || '').trim();
    const partitionIds: string[] = requested ? [requested] : await client.getPartitionIds();
    const peekPartition = (partitionId: string): Promise<ReceivedEvent[]> =>
      new Promise((resolve, reject) => {
        const acc: ReceivedEvent[] = [];
        let settled = false;
        const finish = (err?: unknown) => {
          if (settled) return;
          settled = true;
          try { sub.close(); } catch { /* best-effort */ }
          clearTimeout(timer);
          if (err) reject(err); else resolve(acc);
        };
        const timer = setTimeout(() => finish(), maxWaitMs);
        const sub = client.subscribe(
          partitionId,
          {
            processEvents: async (events: any[]) => {
              for (const e of events) {
                acc.push({
                  offset: e.offset != null ? String(e.offset) : undefined,
                  sequenceNumber: typeof e.sequenceNumber === 'number' ? e.sequenceNumber : undefined,
                  enqueuedTime: e.enqueuedTimeUtc ? new Date(e.enqueuedTimeUtc).toISOString() : undefined,
                  partitionId,
                  partitionKey: e.partitionKey ?? undefined,
                  body: e.body,
                  properties: e.properties ?? undefined,
                });
                if (acc.length >= maxEvents) { finish(); return; }
              }
            },
            processError: async (err: unknown) => { finish(err); },
          },
          { startPosition, maxBatchSize: maxEvents, maxWaitTimeInSeconds: Math.ceil(maxWaitMs / 1000) },
        );
      });
    const perPartition = await Promise.all(partitionIds.map((pid) => peekPartition(pid)));
    const received = perPartition
      .flat()
      .sort((a, b) => (b.enqueuedTime || '').localeCompare(a.enqueuedTime || ''))
      .slice(0, maxEvents);
    return { ok: true, partition: partitionIds.join(','), events: received };
  } catch (e: any) {
    // Surface a real AMQP authorization / connectivity error honestly.
    throw new EventHubsDataError(e?.code === 'UnauthorizedError' ? 403 : 502, e?.message || String(e), `peekEvents failed: ${e?.message || String(e)}`);
  } finally {
    try { await client.close(); } catch { /* best-effort */ }
  }
}

/** Re-export the shared config gate so the BFF route can 503 consistently. */
export { eventhubsConfigGate };
