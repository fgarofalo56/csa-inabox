// ADR-007 outbox event shape and the ports the relay talks through (LHDS W2-4). The shape is FROZEN
// (CONTRACT-FREEZE-W2 section 2): a column change is an ADR-007 amendment, not an edit here.
import { z } from 'zod';

/** One outbox row as relayed. `.strict()` is the "no payload" guarantee: an extra field is a parse error, not a pass-through. */
export const OutboxEventSchema = z.strictObject({
  seq: z.number().int().positive(),
  tenant: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
  kind: z.enum(['fhir', 'dicom']),
  resourceType: z.string().min(1),
  id: z.string().min(1),
  versionId: z.string(),
  op: z.enum(['create', 'update', 'delete']),
  occurredAt: z.string().datetime({ offset: true }),
  hash: z.string().regex(/^[0-9a-f]{64}$/),
});
export type OutboxEvent = z.infer<typeof OutboxEventSchema>;

/** Reads a tenant's outbox table (production adapter: a PostgreSQL client against the tenant database). */
export interface OutboxReader {
  /** Rows with seq > afterSeq, ascending, at most `limit`. Throws when the read failed; never returns [] for a failed read. */
  readAfter(tenant: string, afterSeq: number, limit: number): Promise<unknown[]>;
  /** Rows not yet relayed, ascending. Same failure rule. */
  readUnrelayed(tenant: string, limit: number): Promise<unknown[]>;
  markRelayed(tenant: string, seqs: number[]): Promise<void>;
}

/** Publishes to the tenant's Event Hub, `seq` as the idempotency key (production adapter: @azure/event-hubs). Throws on failure. */
export interface EventSink {
  send(tenant: string, events: OutboxEvent[]): Promise<void>;
}
