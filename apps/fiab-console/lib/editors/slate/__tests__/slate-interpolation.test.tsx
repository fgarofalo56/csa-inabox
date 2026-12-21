/**
 * #4374: text widgets must substitute {{variable}} (they used to show the
 * literal token while the inspector hint promised a live value), and a value
 * containing markup must stay text.
 *
 * Each assertion names the input that breaks it:
 *  - 'Region: eastus' fails if WidgetView stops calling interpolate on the text
 *    path (the literal '{{region}}' would render instead).
 *  - the <img onerror> case fails if the value is ever injected as HTML
 *    (querySelector('img') would find a node).
 *  - the runtime-override case fails if the text path reads only the default.
 */
import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { WidgetView, type SlateVariable, type SlateWidgetDef } from '../slate-app-builder';
import { interpolate, resolveVarValue, varRefs } from '../slate-interpolation';

const region: SlateVariable = { id: 'v1', name: 'region', type: 'string', defaultValue: 'eastus' };
const text = (t: string): SlateWidgetDef => ({ id: 'w1', kind: 'text', title: 'T', text: t });

function renderText(widget: SlateWidgetDef, variables: SlateVariable[], runtime: Record<string, string> = {}) {
  return render(
    <FluentProvider theme={webLightTheme}>
      <WidgetView widget={widget} height={160} variables={variables} runtime={runtime} />
    </FluentProvider>,
  );
}

describe('text widget interpolation (#4374)', () => {
  it('renders the variable default, not the literal token', () => {
    const { container } = renderText(text('Region: {{region}}'), [region]);
    expect(container.textContent).toContain('Region: eastus');
    expect(container.textContent).not.toContain('{{region}}');
  });

  it('prefers the live runtime value over the default', () => {
    const { container } = renderText(text('Region: {{region}}'), [region], { v1: 'westus3' });
    expect(container.textContent).toContain('Region: westus3');
    expect(container.textContent).not.toContain('eastus');
  });

  it('renders a value containing markup as text, never as an element', () => {
    const evil = '<img src=x onerror=alert(1)>';
    const { container } = renderText(text('Region: {{region}}'), [region], { v1: evil });
    expect(container.querySelector('img')).toBeNull();
    // positive pair: the markup is still visible, as characters
    expect(container.textContent).toContain(evil);
  });

  it('substitutes inside headings and list items too', () => {
    const { container } = renderText(text('# Hi {{region}}\n- one {{region}}'), [region]);
    expect(container.textContent).toContain('Hi eastus');
    expect(container.textContent).toContain('one eastus');
  });

  it('shows an empty string for a variable that is not defined', () => {
    const { container } = renderText(text('x{{nope}}y'), [region]);
    expect(container.textContent).toContain('xy');
  });
});

describe('interpolation helpers', () => {
  it('resolveVarValue distinguishes a runtime empty string from "unset"', () => {
    // runtime '' must win over the default: an input the user cleared is empty, not eastus.
    expect(resolveVarValue('region', [region], { v1: '' })).toBe('');
    expect(resolveVarValue('region', [region], {})).toBe('eastus');
  });

  it('interpolate leaves text without tokens untouched and handles several tokens', () => {
    const a: SlateVariable = { id: 'a', name: 'a', type: 'string', defaultValue: '1' };
    const b: SlateVariable = { id: 'b', name: 'b', type: 'string', defaultValue: '2' };
    expect(interpolate('plain', [a, b], {})).toBe('plain');
    expect(interpolate('{{a}}-{{b}}-{{a}}', [a, b], { b: '9' })).toBe('1-9-1');
  });

  it('varRefs returns each name once, in first-seen order', () => {
    expect(varRefs('{{b}} {{a}} {{b}}')).toEqual(['b', 'a']);
    expect(varRefs(undefined)).toEqual([]);
  });
});
