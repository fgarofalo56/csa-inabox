// Consumer-side gap detection (ADR-007): record the highest contiguous seq and alert when a gap persists
// longer than `graceMs` (60 s by default). A deleted outbox row leaves a hole that never fills.
export interface GapAlert {
  /** First missing seq. */
  missingFrom: number;
  /** Highest seq seen beyond the hole. */
  seenUpTo: number;
  /** How long the hole has been open, ms. */
  openForMs: number;
}

export class GapDetector {
  private contiguous: number;
  private readonly seen = new Set<number>();
  private holeSince: number | undefined;

  constructor(
    private readonly graceMs = 60_000,
    startAfterSeq = 0,
  ) {
    this.contiguous = startAfterSeq;
  }

  get highestContiguousSeq(): number {
    return this.contiguous;
  }

  /** Record seqs observed at time `atMs`. */
  observe(seqs: number[], atMs: number): void {
    for (const s of seqs) if (s > this.contiguous) this.seen.add(s);
    while (this.seen.has(this.contiguous + 1)) {
      this.seen.delete(this.contiguous + 1);
      this.contiguous += 1;
    }
    if (this.seen.size === 0) this.holeSince = undefined;
    else if (this.holeSince === undefined) this.holeSince = atMs;
  }

  /** The alert, or undefined when there is no hole or it is younger than the grace period. */
  check(atMs: number): GapAlert | undefined {
    if (this.holeSince === undefined || this.seen.size === 0) return undefined;
    const openForMs = atMs - this.holeSince;
    if (openForMs <= this.graceMs) return undefined;
    return { missingFrom: this.contiguous + 1, seenUpTo: Math.max(...this.seen), openForMs };
  }
}
