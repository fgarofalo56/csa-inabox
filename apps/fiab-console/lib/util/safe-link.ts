/**
 * A link target from text that someone else wrote (a saved report, a model's answer),
 * safe to put in a double-quoted HTML attribute. Anything but http, https, mailto and a
 * path or anchor on this site becomes '#': `javascript:` would run in the reader's session.
 */
export function safeHref(raw: string): string {
  const url = raw.replace(/&amp;/g, '&').replace(/&quot;/g, '"').trim();
  // Browsers ignore control characters and spaces inside a scheme ("java\tscript:").
  const bare = url.replace(/[\u0000-\u0020\u007f-\u009f]/g, '');
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(bare)?.[1]?.toLowerCase();
  if (scheme && !['http', 'https', 'mailto'].includes(scheme)) return '#';
  return url
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
