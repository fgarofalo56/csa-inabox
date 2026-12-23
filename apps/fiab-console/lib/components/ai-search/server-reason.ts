/** On an admin-only refusal, show the server's reason in place of the bare `error`. */
export function withServerReason<T = any>(body: T): T {
  const b = body as any;
  return (b?.code === 'admin_only' && b.reason ? { ...b, error: b.reason } : body) as T;
}
