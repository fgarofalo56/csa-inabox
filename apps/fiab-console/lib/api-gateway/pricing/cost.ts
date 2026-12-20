/**
 * Cost at read time (W4-4): nothing is stored; a cost is computed from tokens and the price in force.
 * Cached input tokens are charged at the input rate. Provisioned capacity is a whole-day charge split
 * across cost centers by token share; the part nobody used is reported as idle, separately.
 */
import type { PriceRow } from './types';

export interface TokenUsage { inputTokens: number; cachedInputTokens?: number; outputTokens: number }

export type CostResult = { ok: true; usd: number } | { ok: false; reason: 'no-output-price' | 'not-token-price' };

export function tokenCost(price: PriceRow, u: TokenUsage): CostResult {
  if (price.billing !== 'token' || price.inputPer1M === undefined) return { ok: false, reason: 'not-token-price' };
  const input = ((u.inputTokens + (u.cachedInputTokens ?? 0)) / 1_000_000) * price.inputPer1M;
  if (u.outputTokens > 0 && (price.outputPer1M === null || price.outputPer1M === undefined)) return { ok: false, reason: 'no-output-price' };
  const output = (u.outputTokens / 1_000_000) * (price.outputPer1M ?? 0);
  return { ok: true, usd: input + output };
}

/** Whole UTC days from `from` (inclusive) to `to` (exclusive); a partial trailing day is not charged. */
export function wholeDays(from: Date, to: Date): number {
  return Math.max(0, Math.floor((to.getTime() - from.getTime()) / 86_400_000));
}

export function provisionedCost(price: PriceRow, ptus: number, days: number): number | undefined {
  if (price.billing !== 'ptu' || price.ptuPerHour === undefined) return undefined;
  return ptus * price.ptuPerHour * 24 * days;
}

/** Split a provisioned charge by token share. With no tokens at all, everything is idle. */
export function splitByTokenShare(totalUsd: number, tokensByKey: Record<string, number>): { byKey: Record<string, number>; idleUsd: number } {
  const sum = Object.values(tokensByKey).reduce((a, b) => a + b, 0);
  if (sum <= 0) return { byKey: {}, idleUsd: totalUsd };
  const byKey: Record<string, number> = {};
  for (const [k, t] of Object.entries(tokensByKey)) byKey[k] = (totalUsd * t) / sum;
  return { byKey, idleUsd: 0 };
}
