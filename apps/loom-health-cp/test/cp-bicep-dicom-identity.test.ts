// W3-4: the federated credential that lets the DICOM engine pods authenticate as the tenant identity, and the client id output
// the control plane renders into the ServiceAccount annotation. Asserts on the ARM JSON `az bicep build` produces, because that
// is what ARM receives. The ServiceAccount name is LIFTED from the compiled subject and compared with dicomNames(), so a rename
// on either side fails here.
//
// LHDS_TENANT_BICEP points at a sandbox copy for a mutation run (storage.bicep must sit beside it). Not read by product code.
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { dicomNames } from '../src/jobs/dicom-tenant-engine.js';

const dir = dirname(fileURLToPath(import.meta.url));
const file = process.env.LHDS_TENANT_BICEP ? resolve(process.env.LHDS_TENANT_BICEP) : resolve(dir, '../../../platform/fiab/bicep/modules/health/tenant.bicep');

interface Arm {
  resources: Record<string, unknown>[];
  outputs: Record<string, { value: unknown }>;
  parameters: Record<string, { defaultValue?: string }>;
}
function compile(): Arm {
  // No skip when az is missing: a guard that silently skips watches nothing.
  const r = spawnSync('az', ['bicep', 'build', '--file', file, '--stdout'], { encoding: 'utf8', shell: process.platform === 'win32', maxBuffer: 32 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`az bicep build failed for ${file} (exit ${String(r.status)}): ${(r.stderr || String(r.error ?? '')).slice(0, 400)}`);
  const t = JSON.parse(r.stdout) as { resources: unknown; outputs: Arm['outputs']; parameters: Arm['parameters'] };
  return { resources: (Array.isArray(t.resources) ? t.resources : Object.values(t.resources as object)) as Record<string, unknown>[], outputs: t.outputs, parameters: t.parameters };
}

const FED = 'Microsoft.ManagedIdentity/userAssignedIdentities/federatedIdentityCredentials';
const ROLE = 'Microsoft.Authorization/roleAssignments';

describe('tenant.bicep: DICOM engine federation (W3-4)', () => {
  const t = compile();
  const creds = t.resources.filter((r) => r.type === FED);
  const dcm = creds.filter((r) => String((r.properties as { subject?: string }).subject).includes(':dcm-'));

  it('has exactly one DICOM credential, AKS issuer, AzureADTokenExchange, on the TENANT identity (not the -fhir one)', () => {
    expect(dcm).toHaveLength(1); // 0 = the engine pods could not authenticate; 2 = a second credential written without a dependsOn
    const p = dcm[0]?.properties as { issuer: string; audiences: string[] };
    expect(p.issuer).toBe("[string(parameters('stamp').aksOidcIssuerUrl)]");
    expect(p.audiences).toEqual(['api://AzureADTokenExchange']);
    // The credential's name is `<parent identity>/<credential>`: the parent must be the plain tenant identity, which holds the pixel role.
    const name = String(dcm[0]?.name);
    expect(name).toContain('id-lhds-');
    expect(name).not.toContain('-fhir'); // breaks if the credential lands on the FHIR identity (which has no Blob role)
  });

  it('the subject ServiceAccount equals the name the control plane renders (lifted, not transcribed)', () => {
    const subject = String((dcm[0]?.properties as { subject: string }).subject);
    // [format('system:serviceaccount:{0}:dcm-{1}', parameters('fhirNamespace'), parameters('tenantSlug'))]
    expect(subject).toMatch(/^\[format\('system:serviceaccount:\{0\}:(.+)\{1\}', parameters\('fhirNamespace'\), parameters\('tenantSlug'\)\)\]$/);
    const prefix = /:\{0\}:(.+)\{1\}'/.exec(subject)?.[1] ?? '';
    expect(`${prefix}acme`).toBe(dicomNames('acme').archive); // breaks if either side renames the ServiceAccount
    expect(t.parameters.fhirNamespace?.defaultValue).toBe('loom-health'); // the namespace the engine objects are applied into
  });

  it('adds NO role assignment for the credential or a new identity (the control plane RBAC Administrator ABAC grant stays valid)', () => {
    const fedName = String(dcm[0]?.name);
    expect(t.resources.filter((r) => r.type === ROLE && JSON.stringify(r).includes(fedName))).toEqual([]);
    expect(t.resources.filter((r) => r.type === 'Microsoft.ManagedIdentity/userAssignedIdentities')).toHaveLength(2); // tenant + fhir, none added
    expect(t.resources.filter((r) => r.type === ROLE).length).toBeGreaterThan(0); // positive control: role assignments were seen at all
  });

  it('outputs identityClientId read from the TENANT identity, not the FHIR one', () => {
    const v = (t.outputs.tenant?.value as Record<string, unknown>).identityClientId;
    expect(typeof v).toBe('string');
    expect(String(v)).toMatch(/clientId/);
    expect(String(v)).not.toContain('-fhir'); // breaks if it reads the fhir identity's client id (the ServiceAccount would federate to the wrong identity)
    expect(String(v)).not.toBe(String((t.outputs.tenant?.value as { fhirIdentity: { clientId: string } }).fhirIdentity.clientId)); // two different identities, two different expressions
  });
});
