// PHI redaction rules (LHDS W2-5). Pure data + regexes; no I/O.
//
// DESIGN. Two kinds of rule:
//   - ALLOW-LIST rules (query strings, metric labels): everything is redacted/dropped
//     unless it is on a short list of known-safe names with a constrained value shape.
//     An unknown future search parameter therefore fails CLOSED.
//   - PATTERN rules (JSON keys, HAPI error messages, SSN/e-mail/DICOM shapes): known
//     PHI-bearing shapes. These can only catch what they were written for - see README.
export const REDACTED = '[REDACTED]';
export const REDACTED_MESSAGE = '[REDACTED-MESSAGE]';

// Search/format parameters that are safe to log, each with the value shape it may carry.
// A value outside the shape is redacted even for an allowed key, so `_count=<name>` cannot
// smuggle a value through.
export const QUERY_ALLOW = new Map([
  ['_count', /^\d{1,5}$/],
  ['_offset', /^\d{1,9}$/],
  ['_getpagesoffset', /^\d{1,9}$/],
  ['_total', /^(none|estimate|accurate)$/],
  ['_summary', /^(true|false|count|data|text)$/],
  ['_pretty', /^(true|false)$/],
  ['_format', /^(json|xml|ttl|application\/fhir\+json|application\/fhir\+xml)$/],
  ['_sort', /^-?[A-Za-z_][A-Za-z0-9_.:-]{0,63}$/],
  ['_elements', /^[A-Za-z0-9_.,]{1,128}$/],
  ['_include', /^[A-Za-z0-9_.:*-]{1,96}$/],
  ['_revinclude', /^[A-Za-z0-9_.:*-]{1,96}$/],
]);

// Where a query string can sit inside a log line. Group 1 = the introducer, group 2 = an
// optional opening quote, group 3 = the query text (up to whitespace, a quote, or a closing
// bracket/brace).
//   Params[?_count=5&family=X]           HAPI access log
//   url.query=family=X&_count=5          OTel span / metric exemplar attribute (quoted or not)
//   https://host/fhir/Patient?family=X   url.full, referers, redirects
// The `[REDACTED]` alternative lets a second pass read its own output (idempotence): without
// it the closing `]` of a token would end the segment early.
export const QUERY_SEGMENT = /(url\.query=|\?)("?)((?:\[REDACTED\]|[^\s"\]}])*)/g;

// Keys whose value is PHI whenever they appear as a JSON key (e.g. a resource fragment echoed
// into a log line). Case-insensitive, whole quoted key only.
export const PHI_JSON_KEYS = [
  'family', 'given', 'prefix', 'suffix', 'text', 'birthDate', 'deceasedDateTime', 'value',
  'line', 'city', 'district', 'state', 'postalCode', 'country', 'display', 'name',
  'patientName', 'patientID', 'patientBirthDate', 'telecom', 'ssn', 'mrn', 'email', 'phone',
];
export const JSON_KEY_RULE = new RegExp(
  // An array or string with no closing mark is taken to the end of the line: it is redacted whole, and the
  // scan never restarts inside it.
  `("(?:${PHI_JSON_KEYS.join('|')})"\\s*:\\s*)(\\[[^\\]]*(?:\\]|$)|"(?:[^"\\\\]|\\\\[\\s\\S])*(?:"|\\\\?$)|[^,}\\s]+)`,
  'gi',
);

// HAPI, Hibernate and PostgreSQL echo request content in error text. Each rule keeps what an operator
// needs (exception class, HAPI-NNNN code, SQL verb and table) and drops the REST of the line: there is no
// list of phrases, so a new message wording is redacted too.
// Group 1 = prefix through the exception class, group 2 = the optional HAPI code.
export const REST_FAILURE_RULE = /(Failure during REST processing:\s*\S+:)\s*(?:(HAPI-\d+:)\s*)?[\s\S]*$/;
// Any package-qualified exception or error class followed by a message, wherever it sits on the line
// ("Exception thrown by interceptor ...: x.y.UnprocessableEntityException: HAPI-0330: <value>", stack
// heads, "Caused by:"). Scanned by maximal name runs, so the cost is linear and no name is too long to match.
const NAME_RUN = /[A-Za-z0-9_$.]+/g;
const CODE_AFTER = /\s*(?:(HAPI-\d+:))?/y;
const isExceptionName = (run) => {
  if (!run.endsWith('Exception') && !run.endsWith('Error')) return false;
  const dot = run.lastIndexOf('.');
  return dot > 0 && run[dot - 1] !== '.' && /^[A-Z]/.test(run.slice(dot + 1, dot + 2));
};
/** Keep the line up to "x.y.SomeException:" and its HAPI code; replace everything after with `marker`. */
export function redactExceptionMessage(line, marker) {
  for (const m of line.matchAll(NAME_RUN)) {
    const colon = m.index + m[0].length;
    if (line[colon] !== ':' || !isExceptionName(m[0])) continue;
    CODE_AFTER.lastIndex = colon + 1;
    const code = CODE_AFTER.exec(line)[1];
    return `${line.slice(0, colon + 1)}${code ? ` ${code}` : ''} ${marker}`;
  }
  return line;
}
// A HAPI code with a message and no exception class in front of it.
export const HAPI_ECHO_RULE = /(HAPI-\d+:)\s*[\s\S]*$/;
// Hibernate logs a failed batch with every bound value, the resource JSON included.
export const SQL_BATCH_RULE = /(Batch entry \d+(?: (?:insert into|update|delete from) [A-Za-z0-9_.]+)?)[\s\S]*$/;
// PostgreSQL error text ("Detail: Key (fhir_id)=(<id>) already exists", "ERROR: invalid input ... <value>").
export const DB_ERROR_RULE = /(\b(?:Detail|Hint|Where): |(?:jdbc\.error|SqlExceptionHelper)\s*: ERROR: )[\s\S]*$/;
export const REDACTED_SQL = '[REDACTED-SQL]';

// The STREAM uses these: after a redacted message, a line that is none of these is the rest of a
// multi-line message (a value can carry a newline) and is withheld.
export const RECORD_START = /^(?:\d{4}-\d\d-\d\d[T ]\d\d:\d\d|\[otel\.javaagent )/;
export const STACK_LINE =
  /^\s+at [\w$.\/<>-]+\([^()]*\)|^\s+\.\.\. \d+ (?:more|common frames omitted)\s*$|^\s*(?:Caused by|Suppressed): |^(?:[a-z][A-Za-z0-9_]*\.)+[A-Z][A-Za-z0-9_$]*(?:Exception|Error)\b|^\s*(?:Detail|Hint|Where): /;

// E-mail addresses, found outward from each '@' so the cost is linear and no part is too long to match.
const LOCAL_CHAR = /[A-Za-z0-9._%+-]/;
const DOMAIN_RUN = /[A-Za-z0-9.-]*/y;
const isLetter = (c) => c !== undefined && /[A-Za-z]/.test(c);
export function redactEmails(s) {
  let out = '';
  let done = 0;
  for (let at = s.indexOf('@'); at >= 0; at = s.indexOf('@', at + 1)) {
    let start = at;
    while (start > done && LOCAL_CHAR.test(s[start - 1])) start -= 1;
    if (start === at) continue;
    DOMAIN_RUN.lastIndex = at + 1;
    const domain = DOMAIN_RUN.exec(s)[0];
    // The last '.' that has something before it and two letters after it ends the address.
    let dot = domain.length - 3;
    while (dot > 0 && !(domain[dot] === '.' && isLetter(domain[dot + 1]) && isLetter(domain[dot + 2]))) dot -= 1;
    if (dot <= 0) continue;
    let end = dot + 1;
    while (isLetter(domain[end])) end += 1;
    out += `${s.slice(done, start)}[REDACTED-EMAIL]`;
    done = at + 1 + end;
  }
  return out + s.slice(done);
}

// Value-shaped identifiers.
export const SHAPE_RULES = [
  [/\b\d{3}-\d{2}-\d{4}\b/g, '[REDACTED-SSN]'],
  [/\bMRN[ :=#-]*[A-Za-z0-9-]{3,}/gi, '[REDACTED-MRN]'],
  [/\bDOB[ :=]+\S+/gi, '[REDACTED-DOB]'],
  // DICOM: tag form "(0010,0010) PN [DOE^JOHN]" and keyword form PatientName=... / PatientID=...
  [/\(0010,00(?:10|20|30|40)\)[^\n]*/g, '[REDACTED-DICOM-TAG]'],
  [/\b(PatientName|PatientID|PatientBirthDate)\s*[=:]\s*\S+/gi, '$1=[REDACTED]'],
];

// Attribute / label handling for structured telemetry.
// Keys whose mere presence means "body or header payload": dropped, never scrubbed.
export const DROP_KEY =
  /(^|[._-])(body|payload|content|parameters?|header|headers|cookie|authorization)([._-]|$)/i;
// Metric labels: deny by default. Only these survive (bounded cardinality, non-PHI).
export const METRIC_LABEL_ALLOW = new Set([
  'http.request.method', 'http.response.status_code', 'http.route', 'url.scheme',
  'network.protocol.name', 'network.protocol.version', 'server.address', 'server.port',
  'error.type', 'service.name', 'fhir.operation', 'fhir.resource_type', 'db.system',
  'db.operation', 'db.operation.name', 'status', 'result', 'outcome',
]);
