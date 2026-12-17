/**
 * SPARK RUN MARKER (#5691) - lets an automated test run find, and cancel, ONLY the
 * Spark work it started.
 *
 * MEASURED 2026-12-14: the nightly full-suite UAT started up to 75 Synapse Spark
 * applications on `loombatch` and nothing cancelled them, so the pool drained the
 * queue for ~4 hours after the suite ended.
 *
 * The suite sends `x-loom-uat-run: <tag>` (a random per-run tag it generated). A
 * route wrapped in `runWithUatRunTag` makes every Livy session/batch NAME created
 * during that request end in `-uat-<tag>`. At the end of the run the suite asks
 * `/api/admin/spark/uat-cleanup` to cancel exactly the sessions/batches whose name
 * carries its tag. Nothing else is touched: a person's session never has the
 * suffix, so "everything on the pool" is never the selector.
 *
 * Since #5804 the clean-up selects by the run's ledger (`spark-run-ledger`), not by this
 * suffix; the suffix is only the match key for an id-less ledger intent.
 *
 * Honest limits: only Spark work created inside a wrapped request is stamped
 * (`withSession` routes and the notebook run route). Sessions the warm pool created
 * ahead of time are pool-owned (the pool's own reaper/idle timeout handle them) and
 * carry no tag.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export const UAT_RUN_HEADER = 'x-loom-uat-run';

/** A tag the suite generated: lowercase alphanumerics, 8-32 chars. Anything else is ignored. */
const TAG_RE = /^[a-z0-9]{8,32}$/;

const store = new AsyncLocalStorage<string>();

export function parseUatRunTag(value: string | null | undefined): string | null {
  const v = (value ?? '').trim();
  return TAG_RE.test(v) ? v : null;
}

/** Run `fn` with the tag in scope; a missing/invalid tag runs `fn` unchanged. */
export function runWithUatRunTag<T>(tag: string | null, fn: () => T): T {
  return tag ? store.run(tag, fn) : fn();
}

/** The run tag of the request in scope, or null for untagged (normal user) traffic. */
export function currentUatRunTag(): string | null {
  return store.getStore() ?? null;
}

/** Append the run suffix to a Livy session/batch name when a tagged request is in scope. */
export function stampSparkName(name: string): string {
  const tag = store.getStore();
  return tag ? `${name}-uat-${tag}` : name;
}

/** True only for a name stamped with exactly this tag (suffix match, never substring of another tag). */
export function sparkNameBelongsToRun(name: string | null | undefined, tag: string): boolean {
  return !!name && TAG_RE.test(tag) && name.endsWith(`-uat-${tag}`);
}
