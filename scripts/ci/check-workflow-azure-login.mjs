#!/usr/bin/env node
/**
 * GUARDRAIL: workflow-azure-login  (merge-blocker)
 * ---------------------------------------------------------------------------
 * Workflows sign in to Azure with a GitHub OIDC token that is bound to a
 * protected GitHub environment. A stored client secret can be read by a
 * workflow on any branch; a token bound to an environment is issued only to a
 * run that the environment admits. This guard keeps it that way.
 *
 * THE RULES. A "login job" is a job with an azure/login step, a run step that
 * calls scripts/ci/az-login-retry.sh, or a run step with
 * `az login --service-principal` / `--federated-token`.
 *
 *   client-secret   no reference to a deploy client secret (AZURE_CLIENT_SECRET,
 *                   AZURE_<CLOUD>_CLIENT_SECRET, AZURE_CREDENTIALS), and none
 *                   declared as a reusable-workflow secret
 *   creds           no `creds:` on azure/login
 *   password        no `az login` with a password, in a workflow or in a shell
 *                   script under scripts/ci and scripts/csa-loom
 *   environment     a login job names a GitHub environment
 *   id-token        a login job has `id-token: write`, and so does every job that
 *                   calls a reusable workflow containing a login job
 *   pin             azure/login is pinned to one full commit SHA, the same one
 *                   everywhere
 *   untrusted-input no ${{ inputs.* }}, ${{ github.event.* }} or branch name is
 *                   pasted into a script of a login job; pass it through `env:`
 *   refresh         the last sign-in of a job is followed by
 *                   azure-signin-refresh.sh, or `az` stops being able to get new
 *                   tokens about five minutes into the job
 *                   (az-login-retry.sh starts it itself)
 *
 * WHAT A GREEN RUN DOES NOT SAY. It reads files only. It does not know whether
 * the environments exist (check-workflow-environments-exist.mjs does), whether
 * they are protected, or whether the federated credentials exist in Entra. See
 * docs/fiab/runbooks/ci-oidc-setup.md.
 *
 * It parses the YAML with _workflow-yaml.mjs, which throws on what it cannot
 * read; an unreadable file is a finding, never a skip.
 *
 * USAGE  node scripts/ci/check-workflow-azure-login.mjs [--list]
 * Exit   0 clean / 1 findings, or fewer login jobs than MIN_LOGIN_JOBS
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readLogicalLines } from './_logical-lines.mjs';
import { mapKeys, parseWorkflow, scalarValue } from './_workflow-yaml.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
/** A tree with fewer login jobs than this means the reader went blind. */
export const MIN_LOGIN_JOBS = 150;

/**
 * Reasoned exceptions: `file` + `rule` + the exact number of findings covered.
 * An exception that no longer matches that number is itself a finding.
 */
export const EXCEPTIONS = [
  {
    file: '.github/workflows/gov-provision-dbx-sql-invnet.yml',
    rule: 'client-secret',
    count: 1,
    reason:
      'apps/loom-dbx-init/init.sh signs in inside the VNet and needs two tokens (Azure Resource Manager and Databricks). '
      + 'Move its ARM calls to the runner, pass the job a Databricks token, then delete this row.',
  },
];

const DEPLOY_SECRET = /\bAZURE_(?:[A-Z0-9]+_)*(?:CLIENT_SECRET|CREDENTIALS)\b/;
const SECRET_REF = /secrets\s*(?:\.\s*|\[\s*['"])(AZURE_(?:[A-Z0-9]+_)*(?:CLIENT_SECRET|CREDENTIALS))\b/gi;
const UNTRUSTED = /\$\{\{[^}]*(?:\binputs\s*[.[]|\bgithub\s*\.\s*(?:event\s*[.[]|head_ref\b|ref_name\b))[^}]*\}\}/g;
const REFRESH = /\b(?:azure-signin-refresh|az-login-retry)\.sh\b/;
const RETRY_LOGIN = /\baz-login-retry\.sh\b/;

const isScalar = (n) => n !== null && typeof n === 'object' && 'v' in n && 'line' in n;

/** Every scalar below a node, with its line. */
export function scalars(node, out = []) {
  if (isScalar(node)) out.push(node);
  else if (Array.isArray(node)) for (const n of node) scalars(n, out);
  else if (node && typeof node === 'object') for (const k of Object.keys(node)) scalars(node[k], out);
  return out;
}

/** The shell commands of a script: comments dropped, `\` continuations joined. */
export function commands(script) {
  return readLogicalLines(String(script))
    .map((l) => l.text)
    .filter((l) => !/^\s*#/.test(l));
}
const azLogins = (script) => commands(script).filter((l) => /\baz\s+login\b/.test(l));
/** True for an `az login` that passes a password or client secret. */
export const isPasswordLogin = (line) => /\baz\s+login\b.*\s(?:-p|--password)(?:[\s="'$]|$)/.test(line);

const usesOf = (step) => scalarValue(step?.uses) ?? '';
const runOf = (step) => scalarValue(step?.run) ?? '';
const isAzureLogin = (step) => /^azure\/login@/i.test(usesOf(step));
const runsLogin = (step) =>
  commands(runOf(step)).some((l) => RETRY_LOGIN.test(l))
  || azLogins(runOf(step)).some((l) => /--service-principal|--federated-token/.test(l));
/** Does this step sign in to Azure as the deploy identity? */
export const isLoginStep = (step) => isAzureLogin(step) || runsLogin(step);

/** `id-token: write` in a permissions node; undefined when there is no node. */
function grantsIdToken(permissions) {
  if (permissions === undefined) return undefined;
  if (isScalar(permissions)) {
    const s = permissions.v.trim();
    return s === 'write-all' || /(?:^|[{,\s])['"]?id-token['"]?\s*:\s*['"]?write\b/.test(s);
  }
  return scalarValue(permissions['id-token']) === 'write';
}
const jobGrantsIdToken = (doc, job) => grantsIdToken(job.permissions) ?? grantsIdToken(doc.permissions) ?? false;

const lineOf = (node, fallback = 1) => scalars(node)[0]?.line ?? fallback;

/** `Map<file, parsed document>` plus the findings for files that cannot be read. */
function parseAll(files) {
  const docs = new Map();
  const findings = [];
  for (const [file, text] of Object.entries(files)) {
    try {
      docs.set(file, parseWorkflow(text));
    } catch (e) {
      findings.push({ file, line: 1, rule: 'unreadable', message: `could not be parsed: ${e.message}` });
    }
  }
  return { docs, findings };
}

const jobsOf = (doc) => mapKeys(doc.jobs).map((id) => [id, doc.jobs[id]]);
const stepsOf = (job) => (Array.isArray(job?.steps) ? job.steps : []);

/** Files (repo-relative) whose jobs, or the workflows they call, sign in to Azure. */
function loginFiles(docs) {
  const hit = new Set();
  let grew = true;
  while (grew) {
    grew = false;
    for (const [file, doc] of docs) {
      if (hit.has(file)) continue;
      const signsIn = jobsOf(doc).some(([, job]) => stepsOf(job).some(isLoginStep) || hit.has(calledFile(job)));
      if (signsIn) { hit.add(file); grew = true; }
    }
  }
  return hit;
}
function calledFile(job) {
  const m = /^\.\/(\.github\/workflows\/[^@\s]+)$/.exec(scalarValue(job?.uses) ?? '');
  return m ? m[1] : undefined;
}

/** Rules that hold for any list of steps, in a login job or not. */
function stepFindings(file, steps, pins) {
  const out = [];
  const add = (line, rule, message) => out.push({ file, line, rule, message });
  for (const step of steps) {
    if (isAzureLogin(step)) {
      const line = step.uses.line;
      const ref = usesOf(step).split('@')[1];
      if (step.with?.creds !== undefined) add(lineOf(step.with.creds, line), 'creds', 'azure/login takes `creds:`; use client-id, tenant-id and subscription-id with OIDC');
      if (!/^[0-9a-f]{40}$/.test(ref)) add(line, 'pin', `azure/login@${ref} is not pinned to a full commit SHA`);
      else pins.push({ file, line, ref });
    }
    for (const l of azLogins(runOf(step))) {
      if (isPasswordLogin(l)) add(lineOf(step.run), 'password', '`az login` is given a password; use scripts/ci/az-login-retry.sh, which signs in with OIDC');
    }
  }
  return out;
}

/**
 * Check a set of workflow files.
 * @param {Record<string,string>} files repo-relative path -> text
 * @returns {{findings: {file,line,rule,message}[], loginJobs: {file,job}[]}}
 */
export function checkWorkflows(files) {
  const { docs, findings } = parseAll(files);
  const loginJobs = [];
  const pins = [];
  const signsIn = loginFiles(docs);

  for (const [file, doc] of docs) {
    const add = (line, rule, message) => findings.push({ file, line, rule, message });
    for (const s of scalars(doc)) {
      for (const m of s.v.matchAll(SECRET_REF)) {
        add(s.line + s.v.slice(0, m.index).split('\n').length - 1, 'client-secret', `reads the deploy client secret ${m[1]}`);
      }
      // A bare name can feed `secrets[matrix.x]`.
      if (new RegExp(`^${DEPLOY_SECRET.source}$`).test(s.v)) add(s.line, 'client-secret', `names the deploy client secret ${s.v}`);
    }
    const declared = doc.on?.workflow_call?.secrets;
    for (const name of mapKeys(declared)) {
      if (DEPLOY_SECRET.test(name)) add(lineOf(declared[name]), 'client-secret', `declares the deploy client secret ${name} as a reusable-workflow secret`);
    }
    // A composite action has steps and no jobs; its caller supplies the job.
    findings.push(...stepFindings(file, stepsOf(doc.runs), pins));

    for (const [id, job] of jobsOf(doc)) {
      const at = lineOf(job);
      const called = calledFile(job);
      if (called && signsIn.has(called) && !jobGrantsIdToken(doc, job)) {
        add(at, 'id-token', `job ${id} calls ${called}, which signs in to Azure, without granting \`id-token: write\`; GitHub refuses such a run at startup`);
      }
      const steps = stepsOf(job);
      findings.push(...stepFindings(file, steps, pins));
      if (!steps.some(isLoginStep)) continue;
      loginJobs.push({ file, job: id });

      const env = isScalar(job.environment) ? job.environment.v : scalarValue(job.environment?.name);
      if (!env) add(at, 'environment', `job ${id} signs in to Azure without a GitHub \`environment:\``);
      if (!jobGrantsIdToken(doc, job)) add(at, 'id-token', `job ${id} signs in to Azure without \`permissions: id-token: write\``);
      const last = steps.findLastIndex(isLoginStep);
      if (!steps.slice(last).some((s) => commands(runOf(s)).some((l) => REFRESH.test(l)))) {
        add(lineOf(steps[last]), 'refresh', `job ${id} does not run scripts/ci/azure-signin-refresh.sh after its last Azure sign-in`);
      }
      for (const step of steps) {
        for (const body of [step.run, step.with?.script, step.with?.inlineScript].filter(isScalar)) {
          for (const m of body.v.matchAll(UNTRUSTED)) {
            add(body.line + body.v.slice(0, m.index).split('\n').length - 1, 'untrusted-input', `job ${id} pastes ${m[0]} into a script; pass it through \`env:\` and quote it`);
          }
        }
      }
    }
  }

  const distinct = [...new Set(pins.map((p) => p.ref))];
  if (distinct.length > 1) {
    const counts = distinct.map((ref) => [ref, pins.filter((p) => p.ref === ref)]).sort((a, b) => b[1].length - a[1].length);
    for (const [ref, sites] of counts.slice(1)) {
      for (const p of sites) findings.push({ file: p.file, line: p.line, rule: 'pin', message: `azure/login is pinned to ${ref}, the rest of the tree to ${counts[0][0]}` });
    }
  }
  return { findings, loginJobs };
}

/** `az login` with a password in shell scripts. @param {Record<string,string>} files */
export function checkScripts(files) {
  const findings = [];
  for (const [file, text] of Object.entries(files)) {
    for (const l of azLogins(text)) {
      if (isPasswordLogin(l)) findings.push({ file, line: text.split('\n').findIndex((x) => /^[^#]*\baz\s+login\b/.test(x)) + 1, rule: 'password', message: '`az login` is given a password' });
    }
  }
  return findings;
}

/** Take the reasoned exceptions out; report one whose count is no longer exact. */
export function applyExceptions(findings, exceptions = EXCEPTIONS) {
  const left = [...findings];
  for (const e of exceptions) {
    const hits = left.filter((f) => f.file === e.file && f.rule === e.rule);
    if (hits.length === e.count) for (const h of hits) left.splice(left.indexOf(h), 1);
    else left.push({ file: e.file, line: 1, rule: 'exception', message: `the exception for ${e.rule} covers ${e.count} finding(s) and ${hits.length} exist; update or delete its row` });
  }
  return left;
}

/** Read the workflows, composite actions and shell scripts of a tree. */
export function readTree(root = REPO_ROOT) {
  const read = (dir, want) =>
    Object.fromEntries(
      (existsSync(join(root, dir)) ? readdirSync(join(root, dir), { recursive: true }) : [])
        .map((f) => `${dir}/${String(f).replace(/\\/g, '/')}`)
        .filter((f) => want.test(f) && !f.includes('/__tests__/'))
        .sort()
        .map((f) => [f, readFileSync(join(root, f), 'utf8')]),
    );
  return {
    workflows: { ...read('.github/workflows', /\.ya?ml$/), ...read('.github/actions', /\/action\.ya?ml$/) },
    scripts: { ...read('scripts/ci', /\.sh$/), ...read('scripts/csa-loom', /\.sh$/) },
  };
}

function main() {
  const { workflows, scripts } = readTree();
  const { findings, loginJobs } = checkWorkflows(workflows);
  const left = applyExceptions([...findings, ...checkScripts(scripts)]);
  if (process.argv.includes('--list')) for (const j of loginJobs) console.log(`${j.file} ${j.job}`);
  for (const f of left) console.log(`::error file=${f.file},line=${f.line}::[${f.rule}] ${f.message}`);
  for (const e of EXCEPTIONS) console.log(`exception: ${e.file} [${e.rule}] ${e.reason}`);
  console.log(`workflow-azure-login: ${Object.keys(workflows).length} file(s), ${loginJobs.length} login job(s), ${left.length} finding(s).`);
  if (loginJobs.length < MIN_LOGIN_JOBS) {
    console.log(`::error::only ${loginJobs.length} Azure login jobs were recognised, fewer than ${MIN_LOGIN_JOBS}. The reader is blind, or the floor needs lowering on purpose.`);
    process.exit(1);
  }
  process.exit(left.length ? 1 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
