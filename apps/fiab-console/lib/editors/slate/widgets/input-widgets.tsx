'use client';

/**
 * Slate input + action widgets (#4360): Text Input, Numeric Input, Date-Time,
 * Dropdown, Button, Tabs, Toast. Every input writes its bound `SlateVariable`
 * through `onSetVar` (the builder's `setRuntimeScalar`, which re-runs every
 * query that references the variable); Button fires the widget's `onClick`
 * interactions through `onButtonClick`. Nothing here holds data of its own.
 */

import { useEffect, useState } from 'react';
import { Button, Caption1, Dropdown, Input, MessageBar, MessageBarBody, Option, Tab, TabList, makeStyles, tokens } from '@fluentui/react-components';
import type { SlateRuntime, SlateVariable, SlateWidgetDef, SlateWidgetKind } from '../slate-app-builder';
import { interpolate } from '../slate-interpolation';

export const INPUT_KINDS: readonly SlateWidgetKind[] = ['textInput', 'numberInput', 'dateTime', 'dropdown', 'button', 'tabs', 'toast'];
export const isInputKind = (k: SlateWidgetKind): boolean => INPUT_KINDS.includes(k);

/** Split a newline / comma separated option list; trims, drops blanks and duplicates. */
export function parseOptions(raw?: string): string[] {
  const out: string[] = [];
  for (const part of (raw || '').split(/[\n,]/)) {
    const t = part.trim();
    if (t && !out.includes(t)) out.push(t);
  }
  return out;
}

/**
 * Dropdown choices. When the widget is bound to a query the choices are the
 * distinct values of the chosen column (first column by default) of the live
 * result; otherwise the author's static list.
 */
export function dropdownChoices(widget: SlateWidgetDef, columns?: string[], rows?: unknown[][]): string[] {
  if ((widget.queryId || widget.query) && columns && rows) {
    const want = widget.fields?.optionsField;
    const ci = want ? columns.indexOf(want) : 0;
    if (ci < 0) return [];
    const out: string[] = [];
    for (const r of rows) {
      const v = r[ci];
      if (v === null || v === undefined) continue;
      const s = String(v);
      if (!out.includes(s)) out.push(s);
      if (out.length >= 200) break;
    }
    return out;
  }
  return parseOptions(widget.options);
}

/** Toast visibility: a bound variable that is non-empty and not a falsy literal. */
export function toastVisible(value: string): boolean {
  const v = value.trim().toLowerCase();
  return v !== '' && v !== 'false' && v !== '0';
}

const useStyles = makeStyles({
  wrap: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalXS, minWidth: 0 },
  hint: { color: tokens.colorNeutralForeground3, overflowWrap: 'anywhere' },
});

export interface InputWidgetProps {
  widget: SlateWidgetDef;
  variables: SlateVariable[];
  runtime: SlateRuntime;
  /** True in Preview; in Design the controls render but are disabled. */
  interactive: boolean;
  /** Result of the dropdown's bound query, when it has one. */
  columns?: string[];
  rows?: unknown[][];
  optionsError?: string;
  onSetVar: (varId: string, value: string) => void;
  onButtonClick: () => void;
}

function TextLikeInput({ widget, value, type, interactive, onCommit }: {
  widget: SlateWidgetDef; value: string; type: 'text' | 'number' | 'datetime-local'; interactive: boolean; onCommit: (v: string) => void;
}) {
  // Commit on blur / Enter so a keystroke does not fire a backend query.
  const [draft, setDraft] = useState(value);
  useEffect(() => { setDraft(value); }, [value]);
  return (
    <Input type={type} value={draft} disabled={!interactive} aria-label={widget.title}
      onChange={(_, d) => setDraft(d.value)}
      onBlur={() => { if (draft !== value) onCommit(draft); }}
      onKeyDown={(e) => { if (e.key === 'Enter' && draft !== value) onCommit(draft); }} />
  );
}

export function InputWidget(p: InputWidgetProps) {
  const s = useStyles();
  const { widget, variables, runtime, interactive } = p;
  const bound = variables.find((v) => v.id === widget.variableId);
  const current = bound ? (runtime[bound.id] ?? bound.defaultValue ?? '') : '';
  const write = (v: string) => { if (bound) p.onSetVar(bound.id, v); };

  if (widget.kind === 'button') {
    return (
      <div className={s.wrap}>
        <Button appearance="primary" disabled={!interactive}
          onClick={(e) => { e.stopPropagation(); p.onButtonClick(); }}>
          {widget.buttonLabel || widget.title}
        </Button>
        {!interactive && <Caption1 className={s.hint}>Fires its On click interactions in Preview.</Caption1>}
      </div>
    );
  }

  if (widget.kind === 'toast') {
    if (!bound) return <Caption1 className={s.hint}>Pick the variable that shows this toast in the inspector.</Caption1>;
    if (!toastVisible(current)) return <Caption1 className={s.hint}>Hidden. Shows when variable {bound.name} is set to a non-empty, non-false value.</Caption1>;
    const msg = interpolate(widget.toastMessage || '', variables, runtime);
    return <MessageBar intent={widget.toastIntent || 'info'}><MessageBarBody>{msg || '(empty toast message)'}</MessageBarBody></MessageBar>;
  }

  if (!bound) {
    return <Caption1 className={s.hint}>Bind a variable in the inspector. The control writes its value to that variable.</Caption1>;
  }

  if (widget.kind === 'textInput') return <TextLikeInput widget={widget} value={current} type="text" interactive={interactive} onCommit={write} />;
  if (widget.kind === 'numberInput') return <TextLikeInput widget={widget} value={current} type="number" interactive={interactive} onCommit={write} />;
  if (widget.kind === 'dateTime') return <TextLikeInput widget={widget} value={current} type="datetime-local" interactive={interactive} onCommit={write} />;

  if (widget.kind === 'tabs') {
    const labels = parseOptions(widget.options);
    if (labels.length === 0) return <Caption1 className={s.hint}>Add tab labels in the inspector.</Caption1>;
    const active = labels.includes(current) ? current : labels[0];
    return (
      <TabList selectedValue={active} onTabSelect={(_, d) => { if (interactive) write(String(d.value)); }} aria-label={widget.title}>
        {labels.map((l) => <Tab key={l} value={l} disabled={!interactive}>{l}</Tab>)}
      </TabList>
    );
  }

  // dropdown
  const choices = dropdownChoices(widget, p.columns, p.rows);
  return (
    <div className={s.wrap}>
      <Dropdown value={current} selectedOptions={current ? [current] : []} disabled={!interactive} aria-label={widget.title}
        placeholder="Select a value"
        onOptionSelect={(_, d) => write(d.optionValue ?? '')}>
        {choices.map((c) => <Option key={c} value={c}>{c}</Option>)}
      </Dropdown>
      {p.optionsError && <Caption1 className={s.hint}>Options query failed: {p.optionsError}</Caption1>}
      {!p.optionsError && choices.length === 0 && <Caption1 className={s.hint}>{(widget.queryId || widget.query) ? 'The options query returned no values.' : 'Add options in the inspector, or bind a query.'}</Caption1>}
    </div>
  );
}
