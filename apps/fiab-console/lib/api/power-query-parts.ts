/**
 * Which Power Query (M) scripts Loom may run in the Data Factory for a caller
 * without the Scale role.
 *
 * A script runs with the identity of the factory. So it may only use functions
 * that compute on values it already has: a list of the libraries of M that open
 * nothing. A function outside the list, such as one that opens a database, a file
 * or an address, needs the Scale role.
 */
import { UnclearDefinition } from '@/lib/api/definition-values';

const LIBRARIES: ReadonlySet<string> = new Set([
  'Any', 'Binary', 'BinaryEncoding', 'BinaryFormat', 'BinaryOccurrence', 'Byte', 'ByteOrder', 'Character', 'Combiner', 'Comparer', 'Compression', 'Csv',
  'Currency', 'Date', 'DateTime', 'DateTimeZone', 'Day', 'Decimal', 'Double', 'Duration', 'Error', 'ExtraValues', 'Function', 'GroupKind', 'Guid', 'Int16', 'Int32',
  'Int64', 'Int8', 'JoinAlgorithm', 'JoinKind', 'JoinSide', 'Json', 'Lines', 'List', 'Logical', 'MissingField', 'None', 'Null', 'Number', 'Occurrence', 'Order',
  'Percentage', 'Precision', 'QuoteStyle', 'RankKind', 'Record', 'RelativePosition', 'Replacer', 'RoundingMode', 'Single', 'Splitter', 'Table', 'Text', 'TextEncoding',
  'Time', 'Type', 'Week', 'Xml',
]);
/** What a name after `#` may be. `#shared` and `#sections` hand out every function by a text. */
const HASH_WORDS: ReadonlySet<string> = new Set(['table', 'date', 'datetime', 'datetimezone', 'duration', 'time', 'binary', 'nan', 'infinity']);

const needsScale = (what: string) => new UnclearDefinition(`The Power Query script uses ${what}, which needs the Scale role.`);

/** The script without comments and texts. Throws on what it cannot read. A name in `#"..."` stays, without its quotes. */
function namesOnly(script: string): string {
  let code = '';
  for (let i = 0; i < script.length; i += 1) {
    const two = script.slice(i, i + 2);
    if (two === '//' || two === '/*') {
      const rest = script.slice(i);
      const length = two === '//' ? rest.search(/[\r\n\u0085\u2028\u2029]/) : rest.indexOf('*/', 2) + 2;
      if (two === '/*' && length < 2) throw new UnclearDefinition('The Power Query script has a comment without an end, so Loom cannot check it.');
      code += ' ';
      i = length < 0 ? script.length : i + length - 1;
      continue;
    }
    const name = two === '#"';
    if (!name && script[i] !== '"') { code += script[i]; continue; }
    let value = '';
    for (i += name ? 2 : 1; ; i += 1) {
      if (i >= script.length) throw new UnclearDefinition('The Power Query script has a text without an end, so Loom cannot check it.');
      if (script[i] === '"') {
        if (script[i + 1] !== '"') break;
        i += 1;
      }
      value += script[i];
    }
    if (!name) { code += ' "" '; continue; }
    if (value.includes('#(')) throw needsScale('a name with an escaped character');
    // A step can have any name. Only one with the form of a function can be a function.
    code += /^[\w.]+$/.test(value) ? ` ${value} ` : ' _step_ ';
  }
  return code;
}

/** Throws `UnclearDefinition` unless the script only computes on values it already has. */
export function checkPowerQuery(script: string): void {
  const code = namesOnly(script);
  for (const [, word] of code.matchAll(/#\s*(\w*)/g)) {
    if (!HASH_WORDS.has(word)) throw needsScale(`"#${word}"`);
  }
  for (const [name] of code.matchAll(/[\p{L}_][\p{L}\p{N}_.]*/gu)) {
    const dot = name.indexOf('.');
    if (dot > 0 && !LIBRARIES.has(name.slice(0, dot))) throw needsScale(`"${name}"`);
  }
}
