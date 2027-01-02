/**
 * A link target that arrived in a response, used only when it is a path inside
 * this app: one leading `/`, not `//host` or `/\host`, and no control
 * characters (a browser drops a tab or newline, which can turn `/\t/host` into
 * `//host`). The path must also not turn into `//host` once dot segments are
 * resolved (`/.//host`). Anything else gives `fallback`.
 */
export function inAppHref(href: unknown, fallback: string): string {
  // eslint-disable-next-line no-control-regex
  if (typeof href !== 'string' || !/^\/(?![/\\])[^\u0000-\u001f]*$/.test(href)) return fallback;
  return new URL(href, 'https://app.invalid').pathname.startsWith('//') ? fallback : href;
}

export const GATE_REGISTRY_HREF = '/admin/gates?gate=svc-loom-migrate';
