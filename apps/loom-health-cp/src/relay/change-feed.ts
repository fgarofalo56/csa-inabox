// FHIR change feed (AHDS shape, ADR-007): seq-paged read of the outbox. Rows only, no payload.
import { OutboxEventSchema, type OutboxEvent, type OutboxReader } from './types.js';

export const CHANGE_FEED_MAX_PAGE = 200;

export interface ChangeFeedPage {
  events: OutboxEvent[];
  /** Pass back as `after` for the next page. Equals the request's `after` when the page is empty. */
  nextSeq: number;
  hasMore: boolean;
}

/** `after` is a seq (exclusive). Reads limit+1 rows so `hasMore` is measured, not guessed. */
export async function readChangeFeed(reader: OutboxReader, tenant: string, after: number, limit: number): Promise<ChangeFeedPage> {
  if (!Number.isInteger(after) || after < 0) throw new RangeError('after must be a non-negative integer seq');
  const size = Math.min(Math.max(1, Math.trunc(limit)), CHANGE_FEED_MAX_PAGE);
  const raw = await reader.readAfter(tenant, after, size + 1);
  const events = raw.map((r) => OutboxEventSchema.parse(r)).filter((e) => e.tenant === tenant && e.kind === 'fhir');
  const page = events.slice(0, size);
  return { events: page, nextSeq: page.length ? page[page.length - 1]!.seq : after, hasMore: raw.length > size };
}
