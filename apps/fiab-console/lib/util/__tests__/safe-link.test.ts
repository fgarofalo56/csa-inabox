/** Text written by someone else must not become script in the reader's session. */
import { describe, it, expect } from 'vitest';
import { safeHref } from '../safe-link';
import { renderMarkdown } from '@/lib/notebook/render-markdown';

describe('safeHref', () => {
  it.each(['https://a.example/x?a=1&b=2', 'http://a.example', 'mailto:a@b.example', '/items/1', '#top', 'docs/x:y'])('keeps %s', (u) => {
    expect(safeHref(u)).toBe(u.replace(/&/g, '&amp;'));
  });
  it.each(['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'java\tscript:alert(1)', ' \u0001javascript:alert(1)', 'data:text/html,x', 'vbscript:x', 'blob:x'])(
    'refuses %j', (u) => { expect(safeHref(u)).toBe('#'); });
  it('cannot leave the attribute', () => {
    const out = safeHref('https://a.example/"onmouseover="x');
    expect(out).toContain('a.example');
    expect(out).not.toContain('"');
  });
});

it('notebook markdown applies it to links and images', () => {
  const html = renderMarkdown('[a](javascript:x) ![b](javascript:y) [ok](https://a.example/z)');
  expect(html).toContain('href="https://a.example/z"');
  expect(html).not.toMatch(/javascript:/i);
});
