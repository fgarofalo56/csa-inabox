#!/usr/bin/env node
/**
 * GUARDRAIL: service-tokens  (merge-blocker, zero tolerance)
 * ------------------------------------------------------------------------
 * RULE
 *   Only apps/fiab-console/lib/auth/service-token.ts gets a token with an
 *   identity of Loom for Fabric, Power BI, OneLake, Power Platform, Dataverse,
 *   Copilot Studio or Analysis Services. That module checks first whether the
 *   call may use Loom's identity.
 *
 * WHAT IT READS
 *   Every `<credential>.getToken(<scope>)` in lib and app, tests left out. The
 *   scope is followed through constants, templates and helper functions, in the
 *   same file and across files, until its text is known.
 *
 *     - The text names one of these services: fails.
 *     - The text is a storage scope and the file names a OneLake host: fails.
 *       OneLake uses the audience of Azure Storage.
 *     - The text cannot be found, because the scope is a parameter or comes from
 *       settings: the file must be in VARIABLE_SCOPES with a reason, and must not
 *       name one of these services in its code.
 *
 *     - The text has an application id that is not in KNOWN_AUDIENCES: fails.
 *     - `getToken` is used without a direct call (.call, .bind, held in a
 *       variable, taken out of the credential with braces): fails. A helper of the
 *       caller in `deps` or `opts` is not a credential.
 *
 *   It does not see:
 *     - a credential that is handed to an Azure SDK client, or an MSAL client;
 *     - a token request written by hand;
 *     - a service name put together with `+` or from parts;
 *     - a value from settings: with `process.env.X || 'default'`, only the default;
 *     - a parameter with the name of a constant, which is read as that constant;
 *     - a storage scope whose OneLake host is in another file.
 *
 * HOW TO SATISFY IT
 *   Call the function of service-token.ts for the service.
 *
 *   node scripts/ci/check-service-tokens.mjs            check the tree
 *   node scripts/ci/check-service-tokens.mjs --selftest planted calls
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stripCommentsAndStrings } from './_gate-consumption.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CONSOLE_ROOT = path.join(REPO_ROOT, 'apps', 'fiab-console');
const DOOR = 'lib/auth/service-token.ts';

/** An audience of one of the services, or a helper named after one. */
const SERVICE = /powerbi|fabric\.microsoft|asazure|powerplatform|powerapps|flow\.microsoft|appsplatform|dynamics\.(?:com|cn)|\bcrm\d*\.|microsoftdynamics|onelake|\b(?:aas|pbi|getPbi|powerbi|xmla|fabric|bap|flow|dataverse|copilotStudio)\w*scope\b/i;
/** Services that are requested with their application id. */
const KNOWN_AUDIENCES = { '2ff814a6-3304-4ab8-85cb-cd0e6f879c1d': 'Azure Databricks' };
const APP_ID = /\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi;
const STORAGE = /storage\.azure|core\.(?:windows|usgovcloudapi|chinacloudapi)\.\w+/i;
const ONELAKE_HOST = /onelake\.\w|onelake(?:Dfs|Blob)?(?:Host|Base|Url|Suffix)\b/i;

/** Files whose scope is only known at run time, and where it comes from. */
export const VARIABLE_SCOPES = {
  'lib/activation/destinations.ts': 'helper for the Event Grid and Service Bus scopes of the same file',
  'lib/admin/secret-health.ts': 'helper for Microsoft Graph and Key Vault',
  'lib/azure/alert-dispatch.ts': 'helper for Azure Resource Manager',
  'lib/azure/budgets-client.ts': 'helper for Azure Resource Manager',
  'lib/azure/databricks-run-identity.ts': 'the Azure Databricks scope from its two clients',
  'lib/azure/spark-identity.ts': 'a credential that hands the scope of its caller to another credential; the caller has the scope',
  'lib/azure/monitor-arm.ts': 'helper for Azure Resource Manager and Log Analytics',
  'lib/azure/trigger-param-resolver.ts': 'helper for Key Vault and App Configuration',
  'lib/azure/workspace-credential-factory.ts': 'a credential that hands the scope of its caller to another credential; the caller has the scope',
  'lib/brain/run/azure/arg-graph-source.ts': 'the Azure Resource Manager scope from its options',
  'lib/brain/run/azure/arm-probe.ts': 'the Azure Resource Manager scope from its options',
  'lib/brain/run/azure/scan-credential.ts': 'a credential that hands the scope of its caller to another credential',
  'lib/brain/run/cli.ts': 'helper for the Azure Resource Manager scope of a job',
  'lib/components/editor/cluster-runtime.ts': 'a snippet that the notebook editor offers, not a call',
  'lib/dbt/dbt-runner.ts': 'the audience of the dbt runner app, a deployment setting',
  'lib/migrate/migrate-client.ts': 'the audience of the migration app, a deployment setting',
  'lib/transform/transform-runner-client.ts': 'the audience of the transform runner app, a deployment setting',
  'app/api/items/[type]/[id]/lineage/route.ts': 'helper for Purview',
};

/** `getToken` other than in a direct call: by index, taken out with braces, or held without its brackets. */
const NOT_CALLED = new RegExp([
  /(?<!\bTokenCredential)\[\s*['"`]getToken['"`]\s*\]/,
  /\{[^{}()]*\bgetToken\b[^{}()]*\}\s*(?::[^=;(){}]*)?(?:=(?![=>])|\)\s*(?::[^=;{}]*)?=>)/,
  /(?<!\b(?:deps|opts))\.\s*getToken\b(?!\s*(?:\?\.\s*)?\()/,
  /\bgetBearerTokenProvider\b/,
].map((r) => r.source).join('|'), 'g');

const KEYWORDS = new Set(['const', 'let', 'return', 'function', 'if', 'else', 'true', 'false', 'null', 'undefined', 'typeof', 'new', 'await', 'process', 'env', 'string', 'as', 'export', 'switch', 'case', 'default', 'break', 'throw']);

/** End of the bracketed text that starts at `open`; `code` has no comments. Text in quotes is skipped. */
function closeOf(code, open) {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    const c = code[i];
    if (c === "'" || c === '"' || c === '`') {
      for (i++; i < code.length && code[i] !== c; i++) if (code[i] === '\\') i++;
    } else if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c) && --depth === 0) return i;
  }
  return code.length;
}

/** The first argument in the brackets at `open`. */
function firstArgument(code, open) {
  const end = closeOf(code, open);
  let depth = 0;
  for (let i = open + 1; i < end; i++) {
    const c = code[i];
    if (c === "'" || c === '"' || c === '`') {
      for (i++; i < end && code[i] !== c; i++) if (code[i] === '\\') i++;
    } else if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) depth--;
    else if (c === ',' && depth === 0) return code.slice(open + 1, i);
  }
  return code.slice(open + 1, end);
}

/** The text of the declaration of `name` in `code`: a function with its body, or a constant with its value. */
function declarationOf(code, name) {
  const fn = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(code);
  if (fn) {
    const afterArgs = closeOf(code, fn.index + fn[0].length - 1);
    const body = code.indexOf('{', afterArgs);
    return body < 0 ? null : code.slice(body, closeOf(code, body) + 1);
  }
  const value = new RegExp(`\\b(?:const|let|var)\\s+${name}\\b[^=;]*=(?!=)`).exec(code);
  if (!value) return null;
  const from = value.index + value[0].length;
  for (let i = from; i < code.length; i++) {
    const c = code[i];
    if (c === "'" || c === '"' || c === '`') {
      for (i++; i < code.length && code[i] !== c; i++) if (code[i] === '\\') i++;
    } else if ('([{'.includes(c)) i = closeOf(code, i);
    else if (c === ';') return code.slice(from, i);
  }
  return code.slice(from);
}

const literalsOf = (text) => [...text.matchAll(/'([^'\n]*)'|"([^"\n]*)"|`([^`]*)`/g)].map((m) => m[1] ?? m[2] ?? m[3]);
const namesOf = (text) => {
  const templates = [...text.matchAll(/\$\{([^}]*)\}/g)].map((m) => m[1]).join(' ');
  const code = text.replace(/'[^'\n]*'|"[^"\n]*"|`[^`]*`/g, ' ');
  return [...new Set(`${code} ${templates}`.match(/(?<![.\w$])[A-Za-z_$][\w$]*/g) ?? [])].filter((n) => !KEYWORDS.has(n));
};

/** Everything the scope can be made of: names of helpers and all literal text behind them. */
function textOf(expr, code, exported, seen = new Set()) {
  // `https://${host}/.default` says nothing about the host.
  let known = literalsOf(expr).some((l) => /[a-z]{3}|\b[0-9a-f]{8}-/i.test(l.replace(/\$\{[^}]*\}/g, '').replace(/https:|\/\.default/g, '')));
  const parts = [...literalsOf(expr)];
  for (const name of namesOf(expr)) {
    parts.push(name);
    if (seen.has(name) || seen.size > 60) continue;
    seen.add(name);
    const here = declarationOf(code, name);
    const there = here === null ? exported.get(name) : null;
    const text = here ?? there?.text;
    if (text === undefined || text === null) continue;
    const inner = textOf(text, here === null ? there.code : code, exported, seen);
    known ||= inner.known;
    parts.push(...inner.parts);
  }
  return { known, parts };
}

/** `files`: path to source. Returns one line for each problem, and the files with a scope that is not known. */
export function findProblems(files, variable = VARIABLE_SCOPES) {
  const code = new Map([...files].map(([f, src]) => [f, stripCommentsAndStrings(src, { keepStrings: true })]));
  const exported = new Map();
  for (const text of code.values()) {
    for (const m of text.matchAll(/\bexport\s+(?:async\s+)?(?:function|const|let)\s+([\w$]+)/g)) {
      const declared = declarationOf(text, m[1]);
      if (declared !== null && !exported.has(m[1])) exported.set(m[1], { text: declared, code: text });
    }
  }
  const problems = [];
  const unknown = new Set();
  let calls = 0;
  for (const [file, text] of code) {
    if (file === DOOR) continue;
    const bare = stripCommentsAndStrings(files.get(file));
    const at = (i) => `${file}:${text.slice(0, i).split('\n').length}`;
    for (const m of text.matchAll(NOT_CALLED)) {
      if (!/\S/.test(bare.slice(m.index, m.index + m[0].length))) continue; // inside a text
      problems.push(`${at(m.index)}: call the credential's getToken directly, so that this check can read its scope`);
    }
    for (const m of text.matchAll(/\.\s*getToken\s*\??\.?\s*\(/g)) {
      const arg = firstArgument(text, m.index + m[0].length - 1).trim();
      if (!arg) continue; // a wrapper without a scope; its own body has the credential's call
      calls++;
      const { known, parts } = textOf(arg, text, exported);
      const all = parts.join(' ');
      if (SERVICE.test(all)) problems.push(`${at(m.index)}: getToken(${arg}) is for a service whose tokens come only from ${DOOR}`);
      else if ((all.match(APP_ID) ?? []).some((id) => !Object.hasOwn(KNOWN_AUDIENCES, id.toLowerCase()))) problems.push(`${at(m.index)}: getToken(${arg}) names its service with an application id; use the address of the service, or add the id to KNOWN_AUDIENCES`);
      else if (STORAGE.test(all) && ONELAKE_HOST.test(text)) problems.push(`${at(m.index)}: getToken(${arg}) in a file that calls OneLake; use fabricToken of ${DOOR}`);
      else if (!known) {
        unknown.add(file);
        if (!variable[file]) problems.push(`${at(m.index)}: the scope of getToken(${arg}) cannot be read; use a constant or helper, or add the file to VARIABLE_SCOPES with a reason`);
        else if (SERVICE.test(text)) problems.push(`${at(m.index)}: the scope of getToken(${arg}) is only known at run time, and this file names a service whose tokens come only from ${DOOR}`);
      }
    }
  }
  for (const file of Object.keys(variable)) {
    if (!unknown.has(file)) problems.push(`${file}: in VARIABLE_SCOPES, but has no scope that needs it; remove the entry`);
  }
  return { problems, calls };
}

function readTree() {
  const files = new Map();
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!['node_modules', '__tests__', '__mocks__', 'copilot-corpus', '.next'].includes(e.name)) walk(full);
      } else if (/\.tsx?$/.test(e.name) && !/\.(?:test|spec|d)\.tsx?$/.test(e.name)) {
        files.set(path.relative(CONSOLE_ROOT, full).split(path.sep).join('/'), fs.readFileSync(full, 'utf8'));
      }
    }
  };
  for (const d of ['lib', 'app']) walk(path.join(CONSOLE_ROOT, d));
  return files;
}

/** Each case: the planted file, other files, and whether it must fail. */
const CASES = [
  ['literal', "const t = await credential.getToken('https://api.fabric.microsoft.com/.default');", true],
  ['constant', "const S = 'https://analysis.windows.net/powerbi/api/.default';\nawait cred.getToken(S);", true],
  ['constant from settings', "const S = process.env.X || 'https://api.powerplatform.com/.default';\nawait cred.getToken(S);", true],
  ['template', "const host = 'org1.crm.dynamics.com';\nawait cred.getToken(`https://${host}/.default`);", true],
  ['cloud helper', 'await uamiArmCredential().getToken(aasScope(server), { abortSignal });', true],
  ['helper with a plain name', 'await cred.getToken(modelAudience());', true],
  ['local variable', 'async function f() { const scope = modelAudience(); return cred.getToken(scope); }', true],
  ['line break and comment', "await cred\n  .getToken(/* x */ 'https://service.flow.microsoft.com//.default');", true],
  ['index access', "await cred['getToken'](x);", true],
  ['call', "await cred.getToken.call(cred, 'https://api.powerbi.com/.default');", true],
  ['bind', 'const get = cred.getToken.bind(cred);', true],
  ['held in a variable', 'const get = cred.getToken;\nawait get(x);', true],
  ['taken out with braces', 'const { getToken } = uami;', true],
  ['taken out with braces and a new name', 'const {\n  getToken: get,\n} = uami();', true],
  ['taken out of a parameter', 'const f = async ({ getToken }: TokenCredential) => getToken(x);', true],
  ['application id', "await cred.getToken('00000009-0000-0000-c000-000000000000/.default');", true],
  ['application id in a constant', "const PBI = '00000009-0000-0000-c000-000000000000';\nawait cred.getToken(`${PBI}/.default`);", true],
  ['application id of Databricks', "await cred.getToken('2ff814a6-3304-4ab8-85cb-cd0e6f879c1d/.default');", false],
  ['helper of the caller', 'const get = deps.getToken ?? other;', false],
  ['only a text names getToken', "const m = 'credential.getToken returned nothing';", false],
  ['OneLake with a storage scope', "const HOST = 'onelake.dfs.fabric.microsoft.com';\nawait cred.getToken('https://storage.azure.com/.default');", true],
  ['parameter in a template', 'const f = (aud: string) => cred.getToken(`https://${aud}/.default`);', true],
  ['parameter', 'const f = (scope: string) => cred.getToken(scope);', true],
  ['ARM', 'await cred.getToken(armScope());', false],
  ['ADLS', "await cred.getToken('https://storage.azure.com/.default');", false],
  ['only a comment names the service', "// not https://api.fabric.microsoft.com\nawait cred.getToken('https://vault.azure.net/.default');", false],
];
const HELPERS = `
export function armScope(): string { return \`\${armBase()}/.default\`; }
export function armBase(): string { return process.env.A || 'https://management.azure.com'; }
export function aasScope(s?: string): string { return s ? \`https://*.\${suffix()}/.default\` : ''; }
export const modelAudience = () => \`https://*.\${suffix()}/.default\`;
export function suffix(): string { return gov() ? 'asazure.usgovcloudapi.net' : 'asazure.windows.net'; }
`;

export function selftest() {
  const wrong = [];
  for (const [name, src, fails] of CASES) {
    const { problems } = findProblems(new Map([['lib/helpers.ts', HELPERS], ['lib/planted.ts', src]]), {});
    if ((problems.length > 0) !== fails) wrong.push(`${name}: expected ${fails ? 'a problem' : 'none'}, got ${JSON.stringify(problems)}`);
  }
  const listed = { 'lib/planted.ts': 'test' };
  const param = 'const f = (scope: string) => cred.getToken(scope);';
  const run = (src) => findProblems(new Map([['lib/planted.ts', src]]), listed).problems.length;
  if (run(param) !== 0) wrong.push('listed file with a variable scope: expected none');
  if (run(`${param}\nf('https://api.powerbi.com/.default');`) !== 1) wrong.push('listed file that names a service: expected a problem');
  if (run('const x = 1;') !== 1) wrong.push('entry that nothing needs: expected a problem');
  return wrong;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // The planted calls run every time: a check that no longer sees them must not pass.
  const wrong = selftest();
  if (wrong.length) {
    console.error(`service-tokens SELF-TEST failed:\n  ${wrong.join('\n  ')}`);
    process.exit(2);
  }
  if (process.argv.includes('--selftest')) {
    console.log(`service-tokens self-test: ${CASES.length + 3} planted cases OK`);
    process.exit(0);
  }
  const { problems, calls } = findProblems(readTree());
  if (calls < 50) problems.push(`only ${calls} getToken calls found; the scan does not see the console's code`);
  if (problems.length) {
    console.error(`service-tokens: ${problems.length} problem(s)\n  ${problems.join('\n  ')}`);
    process.exit(1);
  }
  console.log(`service-tokens: OK (${calls} getToken calls read)`);
}
