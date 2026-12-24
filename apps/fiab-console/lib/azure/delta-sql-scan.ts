/**
 * What a T-SQL text for Synapse Serverless reads as Delta, for the file check in
 * `delta-log-check.ts`: the `OPENROWSET(..., FORMAT = 'DELTA')` locations, with
 * their external `DATA_SOURCE` when they name one, and the tables, views and
 * procedures the text names, whose own definitions are then scanned the same way.
 *
 * It lists too much rather than too little: the text inside every string is
 * scanned as SQL too. A batch that only defines a view, function or procedure
 * reads nothing yet, so its relative locations and the names in it are left for
 * the time it is used.
 *
 * A statement that cannot be followed is reported in `refusals`: dynamic SQL
 * that is not one plain literal, a Delta location that is not written in the
 * statement, a setting that changes how the text is read, or a text that
 * `lib/sql/tsql-lexer.ts` cannot read.
 */
import { lexTsql } from '@/lib/sql/tsql-lexer';

interface SqlPart {
  kind: 'word' | 'name' | 'string' | 'number' | 'mark';
  /** Upper case for a word, as written otherwise. */
  value: string;
  raw: string;
  /** A string written N'...'. */
  national?: boolean;
}

const KINDS = { word: 'word', variable: 'word', 'quoted-ident': 'name', string: 'string', number: 'number', punct: 'mark' } as const;

/** Words, quoted names, strings, numbers and punctuation, or why the text cannot be read. */
function partsOf(sql: string): SqlPart[] | string {
  const lexed = lexTsql(sql, { letters: true, escapes: true });
  if (!lexed.ok) return `The text at character ${lexed.pos + 1} could not be read: ${lexed.reason}.`;
  return lexed.tokens.map((t) => {
    const kind = KINDS[t.kind];
    return {
      kind,
      // Only ASCII letters, as in a keyword.
      value: kind === 'word' ? t.value.replace(/[a-z]+/g, (x) => x.toUpperCase()) : t.value,
      raw: t.value,
      ...(kind === 'string' && !t.text.startsWith("'") ? { national: true } : {}),
    };
  });
}

const isMark = (p: SqlPart | undefined, value: string) => p?.kind === 'mark' && p.value === value;

/** `DELTA`, or a value with other letters, which the server may compare as equal to it. */
export const maybeDelta = (format: string | undefined) => format !== undefined && (format.trim().toUpperCase() === 'DELTA' || /[^\x20-\x7e]/.test(format));

export interface DeltaRead {
  location: string;
  /** The external data source the location is relative to. */
  source?: string;
}

/** Names the statement reads or runs: `[schema.]name`, or `database.[schema].name`. */
export interface NamedObject {
  database?: string;
  name: string;
  /** False when the catalog need not have it: a CTE, a built-in function, or text that is not run. */
  mustExist: boolean;
}

export interface SqlScan {
  reads: DeltaRead[];
  objects: NamedObject[];
  /** Databases a `USE` names. */
  databases: string[];
  /** Views, functions, procedures, external tables and data sources the batch creates or changes. */
  creates: string[];
  /** Why the statement cannot be followed. */
  refusals: string[];
  /** The text could not be split into words. */
  unreadable?: boolean;
  /** One of the refusals is about a location. */
  locationRefused?: boolean;
}

const REFUSED = {
  dynamic: 'EXEC and sp_executesql take one plain text literal here. Write the SQL in one literal, without a variable or +.',
  location: "OPENROWSET with FORMAT = 'DELTA' needs its folder, DATA_SOURCE and FORMAT as text in single quotes.",
  quotes: 'QUOTED_IDENTIFIER and ANSI_DEFAULTS stay ON here.',
  nested: 'Dynamic SQL is nested too deep.',
  linked: 'A name has at most three parts here: database.schema.name.',
  national: "Write N before the quote: BULK N'...'. Text that EXEC or sp_executesql runs needs its own N too.",
  option: 'Write the options of OPENROWSET without quotes or brackets.',
  external: 'The LOCATION of an external data source or table takes ASCII characters here, because the server may change others.',
  throws: 'A batch cannot start with THROW here. Put a statement and ; before it.',
  label: 'A label (name:) is not followed here.',
  start: 'Each statement starts with a T-SQL statement word here. Write EXEC before the name of a procedure.',
  table: 'FROM, JOIN and APPLY need the name of a table, a function or a query in parentheses here.',
  narrow: "Text that EXEC runs needs N before the quote when it has letters outside ASCII: EXEC(N'...').",
};

/** The location literals of `( BULK 'a',` or `( BULK ( 'a', 'b' ),`, or null when it is written another way. */
function bulkLiterals(args: SqlPart[]): SqlPart[] | null {
  if (args[1]?.kind !== 'word' || args[1].value !== 'BULK') return null;
  const list = isMark(args[2], '(');
  const out: SqlPart[] = [];
  let i = list ? 3 : 2;
  for (;;) {
    if (args[i]?.kind !== 'string') return null;
    out.push(args[i]);
    i += 1;
    if (!list) break;
    if (isMark(args[i], ')')) { i += 1; break; }
    if (!isMark(args[i], ',')) return null;
    i += 1;
  }
  return isMark(args[i], ',') ? out : null;
}

/** May the server change the text of this literal? One without N is converted to the code page of the database. */
const mayChange = (p: SqlPart, narrow: boolean) => /[^\x00-\x7f]/.test(p.value) && (narrow || !p.national);

function addReads(parts: SqlPart[], out: SqlScan, definition: boolean, narrow: boolean): void {
  const refuse = (why: string) => { out.refusals.push(why); out.locationRefused = true; };
  for (let i = 0; i < parts.length; i += 1) {
    if (parts[i].kind !== 'word' || parts[i].value !== 'OPENROWSET') continue;
    const args: SqlPart[] = [];
    let open = 0;
    for (let j = i + 1; j < parts.length; j += 1) {
      if (isMark(parts[j], '(')) open += 1;
      if (isMark(parts[j], ')')) open -= 1;
      if (open <= 0) break;
      args.push(parts[j]);
    }
    if (!args.length || args.some((a, k) => a.kind === 'word' && a.value === 'FORMAT' && !isMark(args[k + 1], '='))) {
      refuse(REFUSED.location);
      continue;
    }
    if (args.some((a, k) => a.kind === 'name' && isMark(args[k + 1], '='))) {
      refuse(REFUSED.option);
      continue;
    }
    /** The values given for an option. */
    const values = (name: string) => args.flatMap((a, k) => (a.kind === 'word' && a.value === name && isMark(args[k + 1], '=') ? [args[k + 2]] : []));
    const formats = values('FORMAT');
    const sources = values('DATA_SOURCE');
    const literal = (p: SqlPart | undefined) => p?.kind === 'string';
    if (!formats.some((f) => !literal(f) || maybeDelta(f.value))) continue;
    const locations = bulkLiterals(args);
    if (!locations || ![...formats, ...sources].every(literal)) {
      refuse(REFUSED.location);
      continue;
    }
    if ([...locations, ...sources].some((p) => mayChange(p!, narrow))) {
      refuse(REFUSED.national);
      continue;
    }
    if (sources.length && definition) continue;
    for (const { value: location } of locations) {
      if (!sources.length) out.reads.push({ location });
      else sources.forEach((s) => out.reads.push({ location, source: s.raw }));
    }
  }
}

/** Reserved words that start a statement. */
const STARTS = new Set(('SELECT WITH CREATE ALTER DROP IF ELSE EXEC EXECUTE DECLARE SET USE BEGIN END PRINT INSERT UPDATE DELETE MERGE GRANT DENY '
  + 'REVOKE TRUNCATE COMMIT ROLLBACK SAVE WHILE BREAK CONTINUE GOTO RETURN RAISERROR OPEN CLOSE FETCH DEALLOCATE DBCC WAITFOR KILL BULK BACKUP '
  + 'RESTORE RECONFIGURE CHECKPOINT REVERT').split(' '));
/** Words that can follow FROM, JOIN, `(` or EXEC and are not a name. */
const NOT_A_TABLE = new Set(['SELECT', 'WITH', 'VALUES', 'OPENROWSET', 'EXTERNAL']);
/** Words after which a comma no longer separates the tables of a FROM clause. */
const ENDS_FROM = new Set(('SELECT WHERE GROUP ORDER HAVING UNION EXCEPT INTERSECT OPTION SET VALUES CREATE ALTER DROP DECLARE USE BEGIN PRINT INSERT UPDATE '
  + 'DELETE GRANT DENY REVOKE TRUNCATE RETURN WHILE').split(' '));
/** Reserved words that a table name cannot have after a dot without brackets. */
const NOT_IN_A_NAME = new Set([...STARTS, ...NOT_A_TABLE, ...ENDS_FROM, ...'AS ON JOIN INNER LEFT RIGHT FULL CROSS OUTER FROM FOR PIVOT UNPIVOT TABLESAMPLE'.split(' ')]);
/** Functions of the engine that a FROM clause can name; the catalog of a database does not list them. */
const BUILT_IN = new Set(['OPENJSON', 'STRING_SPLIT', 'GENERATE_SERIES']);
/** System procedures that run no text they are given. Any other procedure is looked up in the catalog. */
const SAFE_PROCS = new Set(('sp_set_session_context sp_set_data_processed_limit sp_addrolemember sp_droprolemember sp_help sp_helptext '
  + 'sp_columns sp_tables sp_databases sp_who').split(' '));

/** Names that `WITH a AS (...), b (x) AS (...)` gives. */
function cteNames(parts: SqlPart[]): Set<string> {
  const out = new Set<string>();
  parts.forEach((p, i) => {
    if (p.kind !== 'name' && p.kind !== 'word') return;
    const before = parts[i - 1];
    if (!(before?.kind === 'word' && before.value === 'WITH') && !isMark(before, ',')) return;
    let j = i + 1;
    if (isMark(parts[j], '(')) {
      while (j < parts.length && !isMark(parts[j], ')')) j += 1;
      j += 1;
    }
    if (parts[j]?.value === 'AS' && isMark(parts[j + 1], '(')) out.add(p.raw.toLowerCase());
  });
  return out;
}

/** What the batch creates or changes. `stored`: the first CREATE is the object itself. */
function addCreates(parts: SqlPart[], out: SqlScan, stored: boolean, narrow: boolean): void {
  parts.forEach((p, i) => {
    if (p.kind !== 'word' || (p.value !== 'CREATE' && p.value !== 'ALTER') || (stored && i === 0)) return;
    if (parts[i - 1]?.value === 'OR' && parts[i - 2]?.value === 'CREATE') return;
    const word = (k: number) => (parts[k]?.kind === 'word' ? parts[k].value : '');
    let j = i + 1;
    if (word(j) === 'OR' && word(j + 1) === 'ALTER') j += 2;
    if (word(j) === 'EXTERNAL') {
      // Up to the next statement.
      for (let k = j + 1; parts[k] && !isMark(parts[k], ';') && word(k) !== 'CREATE'; k += 1) {
        if (parts[k].value.toUpperCase() === 'LOCATION' && isMark(parts[k + 1], '=') && parts[k + 2]?.kind === 'string' && mayChange(parts[k + 2], narrow)) {
          out.refusals.push(REFUSED.external);
        }
      }
      j += 1;
    }
    if (word(j) === 'DATA' && word(j + 1) === 'SOURCE') j += 1;
    else if (!['VIEW', 'FUNCTION', 'PROC', 'PROCEDURE', 'TABLE', 'SYNONYM'].includes(word(j))) return;
    j += 1;
    while (isMark(parts[j + 1], '.')) {
      j += 2;
      while (isMark(parts[j], '.')) j += 1;
    }
    if (parts[j] && !parts[j].raw.startsWith('#')) out.creates.push(parts[j].raw);
  });
}

/** Lists the names a text reads or runs, and returns the positions of the literals it runs as SQL. */
function addObjects(parts: SqlPart[], out: SqlScan, runs: boolean): Set<number> {
  const literals = new Set<number>();
  const ctes = cteNames(parts);
  /** For each open parenthesis: are we between FROM and the end of that clause? */
  const from: boolean[] = [false];
  /** For each open parenthesis: is it the one of TRIM(x FROM y)? */
  const trim: boolean[] = [false];
  /** Inside REVOKE ... FROM or FETCH ... FROM, which name a user or a cursor. */
  let notATable = false;
  /** The FROM just read is not one of a FROM clause. */
  let optional = false;
  let expect = false;
  /** The name expected next is one of a procedure. */
  let calls = false;
  if (runs) {
    parts.forEach((p, k) => {
      if ((k > 0 && !isMark(parts[k - 1], ';')) || isMark(p, ';') || isMark(p, '(')) return;
      // THROW is not reserved: at the start of a batch it is a name.
      if (p.kind === 'word' && (STARTS.has(p.value) || (p.value === 'THROW' && k > 1))) return;
      const label = isMark(parts[k + 1], ':') && !isMark(parts[k + 2], ':');
      out.refusals.push(p.kind === 'word' && p.value === 'THROW' ? REFUSED.throws : label ? REFUSED.label : REFUSED.start);
    });
  }
  let i = 0;
  while (i < parts.length) {
    const p = parts[i];
    if (expect && calls) {
      if (p.kind === 'word' && ['AS', 'ON', 'TO'].includes(p.value)) { expect = false; calls = false; continue; }
      // EXEC @result = name
      if (p.raw.startsWith('@') && isMark(parts[i + 1], '=')) i += 2;
      const q = parts[i];
      if (isMark(q, '(')) {
        if (parts[i + 1]?.kind === 'string' && isMark(parts[i + 2], ')')) literals.add(i + 1);
        else out.refusals.push(REFUSED.dynamic);
        expect = false; calls = false;
        continue;
      }
      if (q?.kind !== 'name' && (q?.kind !== 'word' || q.raw.startsWith('@'))) {
        // GRANT EXECUTE, SELECT ON ...
        if (!isMark(q, ',')) out.refusals.push(REFUSED.dynamic);
        expect = false; calls = false;
        continue;
      }
    }
    if (expect && isMark(p, '(')) { from.push(true); trim.push(false); i += 1; continue; }
    // FROM {oj a LEFT OUTER JOIN b ON ...}
    if (expect && isMark(p, '{') && parts[i + 1]?.value === 'OJ') { i += 2; continue; }
    if (expect && parts[i] && (parts[i].kind === 'name' || (parts[i].kind === 'word' && !NOT_A_TABLE.has(parts[i].value)))) {
      const first = parts[i];
      const dotted = [first.raw];
      i += 1;
      while (isMark(parts[i], '.')) {
        const next = parts[i + 1];
        if (isMark(next, '.')) { dotted.push(''); i += 1; continue; }
        if (next?.kind !== 'name' && (next?.kind !== 'word' || NOT_IN_A_NAME.has(next.value))) {
          if (runs) out.refusals.push(REFUSED.table);
          break;
        }
        dotted.push(next.raw);
        i += 2;
      }
      if (dotted.length > 3) out.refusals.push(REFUSED.linked);
      const schema = (dotted.at(-2) ?? '').toLowerCase();
      const name = dotted.at(-1)!;
      const object = (mustExist: boolean) => out.objects.push({ name, mustExist, ...(dotted.length > 2 && dotted.at(-3) ? { database: dotted.at(-3) } : {}) });
      if (calls) {
        const proc = name.toLowerCase();
        if (proc === 'sp_executesql') {
          if (['@STMT', '@STATEMENT'].includes(parts[i]?.value) && isMark(parts[i + 1], '=')) i += 2;
          const after = parts[i + 1];
          if (parts[i]?.kind === 'string' && (after === undefined || isMark(after, ',') || isMark(after, ';') || after.kind === 'word')) literals.add(i);
          else out.refusals.push(REFUSED.dynamic);
        } else if (!SAFE_PROCS.has(proc) || (schema && schema !== 'sys')) object(true);
      } else if (!/^[@#]/.test(first.raw)) {
        if (/^dm_exec_describe/i.test(name)) out.refusals.push(REFUSED.dynamic);
        if (schema !== 'sys' && schema !== 'information_schema') {
          const builtIn = dotted.length === 1 && first.kind === 'word' && BUILT_IN.has(first.value) && isMark(parts[i], '(');
          object(!optional && !builtIn && !(dotted.length === 1 && ctes.has(name.toLowerCase())));
        }
      }
      expect = false; calls = false; optional = false;
      continue;
    }
    // FROM 1, FROM 'x', FROM .t
    if (runs && expect && !calls && !optional && p.kind !== 'word') out.refusals.push(REFUSED.table);
    expect = false; calls = false; optional = false;
    if (isMark(p, '(')) { from.push(false); trim.push(parts[i - 1]?.value === 'TRIM'); }
    else if (isMark(p, ')')) { if (from.length > 1) { from.pop(); trim.pop(); } }
    else if (isMark(p, ';')) { from[from.length - 1] = false; notATable = false; }
    else if (isMark(p, ',')) { expect = from[from.length - 1]; optional = notATable; }
    else if (p.kind === 'word') {
      /** A later part of a name (`t.order`) ends no clause. */
      const later = isMark(parts[i - 1], '.');
      if (p.value === 'FROM') {
        // TRIM(x FROM y), a IS DISTINCT FROM b, REVOKE ... FROM user, CREATE USER x FROM LOGIN y
        const compares = parts[i - 1]?.value === 'DISTINCT' && /^(?:IS|NOT)$/.test(parts[i - 2]?.value ?? '');
        optional = compares || trim[trim.length - 1] || notATable || parts[i + 1]?.value === 'LOGIN';
        if (!compares) from[from.length - 1] = true;
        expect = true;
      } else if (p.value === 'JOIN' || p.value === 'APPLY' || p.value === 'USING') expect = true;
      else if (p.value === 'STATISTICS' && parts[i - 1]?.value === 'UPDATE') expect = true;
      else if (p.value === 'STATISTICS' && parts[i - 1]?.value === 'CREATE') {
        // CREATE STATISTICS s ON t (c)
        while (parts[i + 1] && parts[i].value !== 'ON') i += 1;
        expect = parts[i].value === 'ON';
      }
      else if (p.value === 'EXEC' || p.value === 'EXECUTE') { if (!later) from[from.length - 1] = false; expect = true; calls = true; }
      else if (later) { i += 1; continue; }
      else if (p.value === 'FOR' && /^(?:JSON|XML|BROWSE)$/.test(parts[i + 1]?.value ?? '')) from[from.length - 1] = false;
      else if (p.value === 'REVOKE' || p.value === 'FETCH') { notATable = true; from[from.length - 1] = false; }
      else if (p.value === 'USE' && parts[i + 1]) out.databases.push(parts[i + 1].raw);
      else if (p.value === 'QUOTED_IDENTIFIER' || p.value === 'ANSI_DEFAULTS') {
        // SET ANSI_NULLS, QUOTED_IDENTIFIER OFF
        let j = i + 1;
        while (parts[j] && parts[j].value !== 'ON' && parts[j].value !== 'OFF' && (parts[j].kind === 'word' || isMark(parts[j], ','))) j += 1;
        if (parts[j]?.value === 'OFF') out.refusals.push(REFUSED.quotes);
      } else if (ENDS_FROM.has(p.value)) {
        from[from.length - 1] = false;
        // REVOKE SELECT, INSERT ON ... keeps naming a user; a new statement does not.
        const before = parts[i - 1];
        if (!isMark(before, ',') && !['REVOKE', 'FOR'].includes(before?.value ?? '')) notATable = false;
      }
    }
    i += 1;
  }
  return literals;
}

/** Is the batch one CREATE or ALTER of a view, function or procedure? */
function isDefinition(parts: SqlPart[]): boolean {
  const words = parts.slice(0, 4).map((p) => (p.kind === 'word' ? p.value : ''));
  const at = words[0] === 'CREATE' && words[1] === 'OR' && words[2] === 'ALTER' ? 3 : words[0] === 'CREATE' || words[0] === 'ALTER' ? 1 : -1;
  return at > 0 && ['VIEW', 'FUNCTION', 'PROC', 'PROCEDURE'].includes(words[at]);
}

/**
 * Scan a text. `stored` is for the definition of an object that a statement
 * uses: what it names is read now.
 */
export function scanSql(sql: string, stored = false): SqlScan {
  const out: SqlScan = { reads: [], objects: [], databases: [], creates: [], refusals: [] };
  scanText(sql, stored, 0, true, false, out);
  return out;
}

/** Letters and digits that the server may replace, but not by a quote or another mark. */
const PLAIN_LETTERS = /^[\x00-\x7f\p{Ll}\p{Lu}\p{Lo}\p{M}\p{Nd}]*$/u;

/**
 * `runs`: the text is a batch. `narrow`: it was a literal without N, so the
 * server may have replaced letters outside ASCII before it reads the text.
 */
function scanText(sql: string, stored: boolean, depth: number, runs: boolean, narrow: boolean, out: SqlScan): void {
  const parts = partsOf(sql);
  if (typeof parts === 'string') {
    out.refusals.push(parts);
    out.unreadable = true;
    return;
  }
  const definition = !stored && isDefinition(parts);
  if (runs && narrow && !definition && (!PLAIN_LETTERS.test(sql) || parts.some((p) => p.kind === 'word' && /[^\x00-\x7f]/.test(p.value)))) out.refusals.push(REFUSED.narrow);
  addReads(parts, out, definition, narrow);
  if (runs) addCreates(parts, out, stored && depth === 0, narrow);
  const literals = definition ? new Set<number>() : addObjects(parts, out, runs);
  parts.forEach((p, i) => {
    if (p.kind !== 'string') return;
    if (depth >= 4) {
      if (literals.has(i)) out.refusals.push(REFUSED.nested);
      return;
    }
    if (literals.has(i)) {
      scanText(p.value, stored, depth + 1, true, narrow || !p.national, out);
      return;
    }
    // Text that is not run: what it names is checked when it is there, and it refuses nothing itself.
    const text: SqlScan = { reads: [], objects: [], databases: out.databases, creates: [], refusals: [] };
    scanText(p.value, stored, depth + 1, false, false, text);
    out.reads.push(...text.reads);
    out.objects.push(...text.objects.map((o) => ({ ...o, mustExist: false })));
  });
}

/** The absolute locations that a statement reads with `FORMAT = 'DELTA'`. */
export function deltaLocations(sql: string): string[] {
  return scanSql(sql).reads.filter((r) => r.source === undefined).map((r) => r.location);
}
