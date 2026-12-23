/**
 * Says in the answer itself that a source was skipped, so it does not depend on
 * the model repeating it.
 */
export function withSourceNotices<A extends { answer: string; tools?: { notice?: string }[] }>(result: A): A {
  const missing = [...new Set((result.tools || []).map((t) => t.notice).filter((n): n is string => !!n))]
    .filter((n) => !result.answer.includes(n));
  return missing.length ? { ...result, answer: [result.answer, ...missing].filter(Boolean).join('\n\n') } : result;
}
