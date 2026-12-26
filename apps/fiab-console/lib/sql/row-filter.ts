/**
 * The row filter of a role: a small part of DAX, translated to a SQL predicate.
 *
 * The SQL runs with Loom's own identity. So the filter is parsed into a tree of
 * the kinds in `Node`, and the SQL is written from that tree only: a column is
 * always a quoted column, a text always a quoted text, and the only functions
 * are those in `FUNCTIONS`. What does not parse is refused, with its position.
 *
 * No Azure imports: the editors use `rowFilterProblem` in the browser.
 */

/** Part of a filter for a message, in quotes and cut to a readable length. */
export const quotePart = (part: string): string => JSON.stringify(part.length > 60 ? `${part.slice(0, 60)}...` : part);

/** A row filter that Loom does not translate, at `token`. Callers answer 400. */
export class RowFilterError extends Error {
  readonly status = 400;
  constructor(readonly token: string, readonly position: number, reason?: string) {
    super(
      `The row filter ${reason ?? (token
        ? `contains ${quotePart(token)} at position ${position}, which Loom cannot use there`
        : `ends too early, at position ${position}`)}. ` +
        'Use [Column], "text", numbers, USERPRINCIPALNAME(), the comparisons = <> < > <= >=, and AND, OR, NOT and IN { }.',
    );
    this.name = 'RowFilterError';
  }
}

export interface PredDialect {
  identityExpr: string;
  column: (rawCol: string) => string;
  str: (inner: string) => string;
  and: string;
  or: string;
  not: string;
  ne: string;
  trueLit: string;
  falseLit: string;
}

/** Every function a filter can call. None takes an argument. */
const FUNCTIONS: Readonly<Record<string, 'user' | 'true' | 'false'>> = {
  USERPRINCIPALNAME: 'user', USERNAME: 'user', USEROBJECTID: 'user', CUSTOMDATA: 'user', TRUE: 'true', FALSE: 'false',
};
const MAX_LENGTH = 50_000;
const MAX_DEPTH = 50;

type Node =
  | { kind: 'or' | 'and' | 'list'; parts: Node[] }
  | { kind: 'not' | 'group'; part: Node }
  | { kind: 'compare'; op: string; left: Node; right: Node }
  | { kind: 'in'; left: Node; list: Node }
  | { kind: 'column' | 'text' | 'number'; value: string }
  | { kind: 'user' | 'true' | 'false' };

type TokenKind = 'column' | 'text' | 'number' | 'op' | 'word' | 'other' | 'end';
interface Token { kind: TokenKind; text: string; at: number }

const KINDS: readonly TokenKind[] = ['column', 'text', 'number', 'op', 'word', 'other'];
// Sticky, one group per kind. A text ends at a single ": two of them are one " in the text.
const TOKEN =
  /\s*(?:((?:'(?:[^']|'')*'|[A-Za-z_][A-Za-z0-9_]*)?\[[^[\]]*\])|("(?:[^"\p{Cc}]|"")*")|(-?\d+(?:\.\d+)?)|(<=|>=|<>|!=|==|&&|\|\||[(){}<>=,])|([A-Za-z_][A-Za-z0-9_]*)|(\S))/uy;

function tokens(s: string): Token[] {
  const out: Token[] = [];
  const re = new RegExp(TOKEN.source, TOKEN.flags);
  let m: RegExpExecArray | null;
  while ((m = re.exec(s)) !== null) {
    const i = m.findIndex((g, n) => n > 0 && g !== undefined);
    const kind = KINDS[i - 1];
    out.push({ kind, text: m[i], at: re.lastIndex - m[i].length + 1 });
    if (kind === 'other') break; // never part of a filter, so the parser stops here at the latest
  }
  return [...out, { kind: 'end', text: '', at: s.trimEnd().length + 1 }];
}

const COMPARE = new Set(['=', '==', '<>', '!=', '<', '>', '<=', '>=']);

/** or: and (OR and)* · and: not (AND not)* · not: NOT not | test · test: value [compare value | IN list] */
class Parser {
  private i = 0;
  private depth = 0;
  constructor(private readonly t: Token[]) {}

  parse(): Node {
    const tree = this.or();
    if (this.peek().kind !== 'end') this.refuse();
    return tree;
  }

  private peek(): Token { return this.t[this.i]; }
  private refuse(at = this.peek()): never { throw new RowFilterError(at.text, at.at); }

  /** Take the next token if it is one of these words or operators. */
  private take(...texts: string[]): boolean {
    const { kind, text } = this.peek();
    if ((kind !== 'op' && kind !== 'word') || !texts.includes(text.toUpperCase())) return false;
    this.i++;
    return true;
  }
  private need(text: string): void { if (!this.take(text)) this.refuse(); }

  private deeper(read: () => Node): Node {
    if (++this.depth > MAX_DEPTH) {
      throw new RowFilterError(this.peek().text, this.peek().at, `is nested more than ${MAX_DEPTH} levels deep, at position ${this.peek().at}`);
    }
    const node = read();
    this.depth--;
    return node;
  }

  /** One or more conditions joined by `joins`; a text, a number or the user alone is not a condition. */
  private joined(kind: 'or' | 'and', read: () => Node, joins: string[]): Node {
    const parts = [read()];
    while (this.take(...joins)) parts.push(read());
    return parts.length === 1 ? parts[0] : { kind, parts };
  }
  private or(): Node { return this.joined('or', () => this.and(), ['OR', '||']); }
  private and(): Node { return this.joined('and', () => this.not(), ['AND', '&&']); }
  private not(): Node {
    return this.take('NOT') ? { kind: 'not', part: this.deeper(() => this.not()) } : this.test();
  }

  private test(): Node {
    const first = this.peek();
    const left = this.value();
    const op = this.peek();
    if (op.kind === 'op' && COMPARE.has(op.text)) {
      this.i++;
      return { kind: 'compare', op: op.text, left, right: this.value() };
    }
    if (this.take('IN')) return { kind: 'in', left, list: this.list() };
    if (left.kind === 'text' || left.kind === 'number' || left.kind === 'user') {
      this.refuse(this.peek().kind === 'end' ? first : this.peek());
    }
    return left;
  }

  private list(): Node {
    const close = this.take('{') ? '}' : (this.need('('), ')');
    const parts = [this.value()];
    while (this.take(',')) parts.push(this.value());
    this.need(close);
    return { kind: 'list', parts };
  }

  private value(): Node {
    const { kind, text } = this.peek();
    if (kind === 'column') {
      const value = text.slice(text.lastIndexOf('[') + 1, -1).trim();
      if (!value) this.refuse();
      this.i++;
      return { kind, value };
    }
    if (kind === 'text' || kind === 'number') {
      this.i++;
      return { kind, value: kind === 'text' ? text.slice(1, -1).replace(/""/g, '"') : text };
    }
    if (kind === 'word') {
      const name = text.toUpperCase();
      const fn = Object.hasOwn(FUNCTIONS, name) ? FUNCTIONS[name] : undefined;
      if (!fn) this.refuse();
      this.i++;
      // TRUE and FALSE are also words without brackets.
      if (this.take('(')) this.need(')');
      else if (fn === 'user') this.refuse();
      return { kind: fn };
    }
    this.need('(');
    const part = this.deeper(() => this.or());
    this.need(')');
    return { kind: 'group', part };
  }
}

function write(n: Node, d: PredDialect): string {
  const sql = (x: Node) => write(x, d);
  switch (n.kind) {
    case 'or': return n.parts.map(sql).join(d.or);
    case 'and': return n.parts.map(sql).join(d.and);
    case 'not': return `${d.not.trimStart()}${sql(n.part)}`;
    case 'group': return `(${sql(n.part)})`;
    case 'compare': {
      const op = n.op === '<>' || n.op === '!=' ? d.ne : ` ${n.op === '==' ? '=' : n.op} `;
      return `${sql(n.left)}${op}${sql(n.right)}`;
    }
    case 'in': return `${sql(n.left)} IN ${sql(n.list)}`;
    case 'list': return `(${n.parts.map(sql).join(', ')})`;
    case 'column': return d.column(n.value);
    case 'text': return d.str(n.value);
    case 'number': return n.value;
    case 'user': return d.identityExpr;
    case 'true': return d.trueLit;
    case 'false': return d.falseLit;
  }
}

/** The columns in the order of the filter, each once: SQL does not tell names apart by case. */
function columnsOf(all: Token[]): string[] {
  const columns = new Map<string, string>();
  for (const { kind, text } of all) {
    if (kind !== 'column') continue;
    const name = text.slice(text.lastIndexOf('[') + 1, -1).trim();
    if (!columns.has(name.toLowerCase())) columns.set(name.toLowerCase(), name);
  }
  return [...columns.values()];
}

/**
 * Translate a DAX boolean filter into the dialect's predicate text. Supports
 * [Column] / 'Table'[Column], "literal", numbers, USERPRINCIPALNAME()/USERNAME()
 * → identity, TRUE/FALSE, =, ==, <>, !=, <, >, <=, >=, AND/&&, OR/||, NOT,
 * IN { … } and parentheses. An empty filter lets no row through.
 * Throws `RowFilterError` at the first part that does not fit.
 */
export function translateDax(dax: string, d: PredDialect): { sql: string; columns: string[]; warnings: string[] } {
  const s = String(dax || '');
  if (!s.trim()) return { sql: d.falseLit, columns: [], warnings: [] };
  if (s.length > MAX_LENGTH) throw new RowFilterError(s.slice(0, 40), 1, `is longer than ${MAX_LENGTH} characters`);
  const all = tokens(s);
  const tree = new Parser(all).parse();
  return { sql: write(tree, d), columns: columnsOf(all), warnings: [] };
}

const CHECK_ONLY: PredDialect = {
  identityExpr: '', column: () => '', str: () => '', and: '', or: '', not: '', ne: '', trueLit: '', falseLit: '',
};

/** Why Loom refuses this row filter, or null when it can translate it. */
export function rowFilterProblem(dax: string): string | null {
  try {
    translateDax(dax, CHECK_ONLY);
    return null;
  } catch (e) {
    if (e instanceof RowFilterError) return e.message;
    throw e;
  }
}
