// W3-2 follow-up: the DICOM lifecycle policy must never render an EMPTY action object (ARM rejects it), and with
// cool and purge both 0 the whole policy is omitted. The tracked tenant.bicep is compiled with `az bicep build` and
// the ARM expressions ARM would evaluate (variables + the resource condition + the rule actions) are evaluated here
// with a small interpreter over the exact function subset the compiler emitted. Nothing is transcribed: the
// expressions are lifted from the compiled template; an unknown function throws instead of guessing.
//
// LHDS_TENANT_BICEP points at a sandbox copy for a mutation run; product code never reads it.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const dir = dirname(fileURLToPath(import.meta.url));
const source = process.env.LHDS_TENANT_BICEP ? resolve(process.env.LHDS_TENANT_BICEP) : resolve(dir, '../../../platform/fiab/bicep/modules/health/tenant.bicep');

function azCommand(): [string, string[]] {
  if (process.platform !== 'win32') return ['az', []];
  for (const p of (process.env.PATH ?? '').split(';')) {
    const cmd = resolve(p, 'az.cmd');
    const py = resolve(p, '..', 'python.exe');
    if (existsSync(cmd) && existsSync(py)) return [py, ['-IBm', 'azure.cli']];
  }
  throw new Error('az.cmd with a sibling ..\\python.exe was not found on PATH; install the Azure CLI');
}

interface Template {
  variables: Record<string, unknown>;
  parameters: Record<string, { defaultValue?: unknown }>;
  resources: Array<{ type: string; condition?: string; properties?: { policy?: { rules?: Array<{ name: string; definition: { actions: unknown } }> } } }> | Record<string, never>;
}

function compile(file: string): Template {
  const [bin, lead] = azCommand();
  const r = spawnSync(bin, [...lead, 'bicep', 'build', '--file', file, '--stdout'], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`az bicep build failed (exit ${String(r.status)}): ${(r.stderr || String(r.error ?? '')).slice(0, 300)}`);
  return JSON.parse(r.stdout) as Template;
}

const tpl = compile(source);
const resources = Array.isArray(tpl.resources) ? tpl.resources : Object.values(tpl.resources);
const policy = resources.find((r) => r.type === 'Microsoft.Storage/storageAccounts/managementPolicies');
if (!policy) throw new Error('no managementPolicies resource in the compiled tenant template');

type V = unknown;
/** Evaluate an ARM `[expr]` string for a given set of parameter values. */
function evalArm(expr: string, params: Record<string, V>): V {
  const src = expr.replace(/^\[/, '').replace(/\]$/, '');
  let i = 0;
  const ws = () => { while (src[i] === ' ') i++; };
  const parse = (): V => {
    ws();
    if (src[i] === "'") {
      const end = src.indexOf("'", i + 1);
      const s = src.slice(i + 1, end);
      i = end + 1;
      return s;
    }
    const num = /^-?\d+/.exec(src.slice(i));
    if (num) { i += num[0].length; return Number(num[0]); }
    const id = /^[A-Za-z]+/.exec(src.slice(i));
    if (!id) throw new Error(`cannot parse ARM expression at ${i}: ${src.slice(i, i + 30)}`);
    i += id[0].length;
    if (src[i] !== '(') throw new Error(`bare identifier ${id[0]}`);
    i++;
    const args: V[] = [];
    ws();
    while (src[i] !== ')') {
      args.push(parse());
      ws();
      if (src[i] === ',') { i++; ws(); }
    }
    i++;
    return call(id[0], args);
  };
  const call = (fn: string, a: V[]): V => {
    switch (fn) {
      case 'parameters': {
        const n = String(a[0]);
        return n in params ? params[n] : tpl.parameters[n]?.defaultValue;
      }
      case 'variables': {
        const v = tpl.variables[String(a[0])];
        return typeof v === 'string' && v.startsWith('[') ? evalArm(v, params) : v;
      }
      case 'if': return a[0] ? a[1] : a[2];
      case 'and': return a.every(Boolean);
      case 'not': return !a[0];
      case 'greater': return (a[0] as number) > (a[1] as number);
      case 'empty': return typeof a[0] === 'string' ? a[0] === '' : a[0] && typeof a[0] === 'object' ? Object.keys(a[0] as object).length === 0 : a[0] === undefined;
      case 'union': return Object.assign({}, ...(a as object[]));
      case 'createObject': {
        const o: Record<string, V> = {};
        for (let k = 0; k < a.length; k += 2) o[String(a[k])] = a[k + 1];
        return o;
      }
      default: throw new Error(`ARM function not supported by this test interpreter: ${fn}`);
    }
  };
  const out = parse();
  ws();
  if (i !== src.length) throw new Error(`trailing ARM expression text: ${src.slice(i)}`);
  return out;
}

function render(p: { cool: number; archive: number; purge: number }): { deployed: boolean; actions: Record<string, Record<string, unknown>> } {
  const params = { dicomCoolAfterDays: p.cool, dicomArchiveAfterDays: p.archive, dicomPurgeVersionsAfterDays: p.purge };
  const deployed = policy && typeof policy.condition === 'string' ? Boolean(evalArm(policy.condition, params)) : true;
  const actionsExpr = policy?.properties?.policy?.rules?.[0]?.definition.actions;
  const actions = (typeof actionsExpr === 'string' ? evalArm(actionsExpr, params) : actionsExpr) as Record<string, Record<string, unknown>>;
  return { deployed, actions };
}

describe('DICOM lifecycle render', () => {
  it('cool 0 and purge 0: the policy is omitted (condition false), not rendered with empty baseBlob/version', () => {
    // Breaks when the condition is removed: deployed is true and actions is {} (an empty-actions rule ARM rejects).
    const r = render({ cool: 0, archive: 0, purge: 0 });
    expect(r.deployed).toBe(false);
    expect(r.actions).toEqual({});
  });
  it('archive is ignored when cool is 0: cool 0 + archive 500 + purge 0 is still omitted', () => {
    expect(render({ cool: 0, archive: 500, purge: 0 }).deployed).toBe(false);
  });
  it('cool 0, purge 365: only the version action key exists (no empty baseBlob)', () => {
    const r = render({ cool: 0, archive: 0, purge: 365 });
    expect(r.deployed).toBe(true);
    expect(r.actions).toEqual({ version: { delete: { daysAfterCreationGreaterThan: 365 } } });
    expect('baseBlob' in r.actions).toBe(false);
  });
  it('cool 90, purge 0: only the baseBlob action key exists (no empty version)', () => {
    const r = render({ cool: 90, archive: 0, purge: 0 });
    expect(r.actions).toEqual({ baseBlob: { tierToCool: { daysAfterModificationGreaterThan: 90 } } });
    expect('version' in r.actions).toBe(false);
  });
  it('defaults (90 / 0 / 365): both keys, no archive tier (positive control for the omissions above)', () => {
    const r = render({ cool: 90, archive: 0, purge: 365 });
    expect(r.deployed).toBe(true);
    expect(r.actions).toEqual({ baseBlob: { tierToCool: { daysAfterModificationGreaterThan: 90 } }, version: { delete: { daysAfterCreationGreaterThan: 365 } } });
  });
  it('archive follows cool only when strictly greater: 180 after cool 90 is added, 30 after cool 90 is dropped', () => {
    expect(render({ cool: 90, archive: 180, purge: 0 }).actions.baseBlob).toEqual({ tierToCool: { daysAfterModificationGreaterThan: 90 }, tierToArchive: { daysAfterModificationGreaterThan: 180 } });
    expect(render({ cool: 90, archive: 30, purge: 0 }).actions.baseBlob).toEqual({ tierToCool: { daysAfterModificationGreaterThan: 90 } });
  });
});
