/**
 * Reasoning-model 400 repairs for the MAF tier's chat-completions call. Mirrors
 * `sendWithReasoningFallbacks` in the Console's `lib/azure/aoai-model-contract.ts`
 * (this package cannot import the Console), so both tiers repair the same two
 * rejections identically — detected from the response BODY, never a model list:
 *
 *   1. "only the default temperature" → resend without `temperature`;
 *   2. "Function tools with reasoning_effort are not supported for this model in
 *      /v1/chat/completions … set reasoning_effort to 'none'" (#5547) → resend
 *      with `reasoning_effort: 'none'`, logged.
 *
 * Each repair is applied at most once (at most three sends). No imports, so it
 * is unit-testable without the Azure SDK (`test/reasoning-fallback.test.ts`).
 */

/** True for the "this model only supports the default temperature" 400 body. */
export function isUnsupportedSamplingParam(body: string): boolean {
  return (
    /unsupported_value|does not support|Only the default \(1\) value is supported/i.test(body) &&
    /temperature|top_p/i.test(body)
  );
}

/** True for the reasoning-model "function tools with reasoning_effort" 400 body. */
export function isToolsReasoningEffortUnsupported(body: string): boolean {
  return (
    /reasoning_effort/i.test(body) &&
    /function tools|tools/i.test(body) &&
    /not supported|unsupported/i.test(body)
  );
}

export interface AttemptShape {
  withTemperature: boolean;
  reasoningEffort?: string;
}

/** Build the request body for one attempt; `base` is never mutated. */
export function attemptBody(base: Record<string, unknown>, shape: AttemptShape): Record<string, unknown> {
  return {
    ...base,
    ...(shape.withTemperature ? { temperature: 0.2 } : {}),
    ...(shape.reasoningEffort !== undefined ? { reasoning_effort: shape.reasoningEffort } : {}),
  };
}

export async function sendWithReasoningFallbacks(
  send: (shape: AttemptShape) => Promise<Response>,
  on400: (body: string) => Error,
  log: (msg: string) => void = console.warn,
): Promise<Response> {
  const shape: AttemptShape = { withTemperature: true };
  let res = await send({ ...shape });
  while (res.status === 400) {
    const t = await res.text();
    if (shape.withTemperature && isUnsupportedSamplingParam(t)) {
      shape.withTemperature = false;
    } else if (shape.reasoningEffort === undefined && isToolsReasoningEffortUnsupported(t)) {
      shape.reasoningEffort = 'none';
      log(
        "[copilot-maf] AOAI rejected function tools with the model's default reasoning_effort (400); " +
          "retrying ONCE with reasoning_effort:'none' (#5547).",
      );
    } else {
      throw on400(t);
    }
    res = await send({ ...shape });
  }
  return res;
}
