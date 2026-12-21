// #5627: tenant engines schedule on the stamp's autoscaling engines pool, and ONLY when the stamp has one.
//
// Breaking values (assertion-design.md), one per assertion group:
//  - a renderer that drops `...podPlacement(...)` leaves that pod with no nodeSelector/toleration: the per-pod table below goes
//    RED on exactly that pod (five pods: FHIR, DICOM LDAP, DICOM archive, DICOM refresher, DICOM gateway);
//  - a renderer that always emits a selector (ignoring "no pool") turns the "no pool" table RED, so a stamp without the pool
//    cannot leave engines Pending;
//  - the label/taint used here is deliberately NOT the bicep value (`lhdspool=eng-x`), so a renderer that hard-codes
//    `workload=engines` fails instead of passing by coincidence.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { renderDicomManifest, type DicomEngineSpec } from '../src/jobs/dicom-tenant-engine.js';
import { renderGatewayManifest } from '../src/jobs/dicom-tenant-gateway.js';
import { loadDicomEngineConfig } from '../src/jobs/dicom-tenant-host.js';
import { ENGINE_NODE_LABEL_ENV, ENGINE_NODE_TAINT_ENV, loadEnginePlacement, podPlacement } from '../src/jobs/engine-placement.js';
import { loadFhirEngineConfig } from '../src/jobs/fhir-engine-config.js';
import { renderEngineManifest } from '../src/jobs/fhir-engine-host.js';
import { renderEngineConfig } from '../src/jobs/fhir-tenant-config.js';

const dir = dirname(fileURLToPath(import.meta.url));
const jobsDir = process.env.LHDS_JOBS_SRC ? resolve(process.env.LHDS_JOBS_SRC) : resolve(dir, '../src/jobs');

const ENV = { [ENGINE_NODE_LABEL_ENV]: 'lhdspool=eng-x', [ENGINE_NODE_TAINT_ENV]: 'lhdspool=eng-x:NoSchedule' };
const placement = loadEnginePlacement(ENV);
const SELECTOR = { 'lhdspool': 'eng-x' };
const TOLERATION = { key: 'lhdspool', operator: 'Equal', value: 'eng-x', effect: 'NoSchedule' };

const SLUG = 'acme-health';
const PID = 'aaaaaaaa-2222-3333-4444-555555555555';
const DIGEST = (r: string, c: string) => `acr.example/${r}@sha256:${c.repeat(64)}`;
const IMAGES = { archive: DIGEST('loom-health-dicom', 'a'), ldap: DIGEST('loom-health-dicom-ldap', 'b'), pgClient: DIGEST('postgres', 'c'), gateway: DIGEST('loom-health-dicom-gateway', 'd') };
const dicomSpec: DicomEngineSpec = {
  tenantId: SLUG,
  databaseName: 'lhds_acme_health',
  identity: { name: 'id-x', clientId: '11111111-2222-3333-4444-555555555555', principalId: PID },
  blob: { account: 'sthpxacme', endpoint: 'https://sthpxacme.blob.core.windows.net', suffix: 'blob.core.windows.net', container: 'pixel' },
  stampBaseUrl: 'https://x.example',
};

type PodSpec = { nodeSelector?: Record<string, string>; tolerations?: unknown[] };
type Item = { kind: string; metadata: { name: string }; spec: any };

/** Every pod spec the control plane renders for a tenant engine, named. */
function pods(p: typeof placement): Array<{ name: string; spec: PodSpec }> {
  const fhirCfg = renderEngineConfig({
    tenantId: SLUG, stampId: 'dev01', stampBaseUrl: 'https://x.example', postgresFqdn: 'pg.example.postgres.database.azure.com',
    identity: { name: 'id-fhir', clientId: '11111111-2222-3333-4444-555555555555', principalId: PID },
    maxRequestsPerMinute: 600, pdpUrl: 'http://loom-health-pdp.loom-health.svc.cluster.local', pgAdminName: 'id-pgadmin',
  });
  const fhir = (JSON.parse(renderEngineManifest(fhirCfg, { image: 'acrx.azurecr.io/loom-health-fhir:v0.1', scrubberImage: `acrx.azurecr.io/loom-health-scrubber@sha256:${'c'.repeat(64)}`, namespace: 'loom-health', placement: p })) as { items: Item[] }).items;
  const dicom = (JSON.parse(renderDicomManifest({ spec: dicomSpec, images: IMAGES, namespace: 'loom-health', postgresFqdn: 'pg.example', placement: p })) as { items: Item[] }).items;
  const gw = (JSON.parse(renderGatewayManifest({ tenantId: SLUG, image: IMAGES.gateway, namespace: 'loom-health', pdpUrl: 'http://loom-health-pdp.loom-health.svc.cluster.local', stampBaseUrl: 'https://x.example/', placement: p })) as { items: Item[] }).items;
  const pick = (items: Item[], kind: string) => {
    const it = items.find((i) => i.kind === kind);
    if (!it) throw new Error(`no ${kind} rendered`);
    return it;
  };
  return [
    { name: 'fhir engine Deployment', spec: pick(fhir, 'Deployment').spec.template.spec },
    { name: 'dicom LDAP StatefulSet', spec: pick(dicom, 'StatefulSet').spec.template.spec },
    { name: 'dicom archive Deployment', spec: pick(dicom, 'Deployment').spec.template.spec },
    { name: 'dicom refresher CronJob', spec: pick(dicom, 'CronJob').spec.jobTemplate.spec.template.spec },
    { name: 'dicom gateway Deployment', spec: pick(gw, 'Deployment').spec.template.spec },
  ];
}

describe('engine pods land on the engines pool (#5627)', () => {
  it('the five engine pod kinds are all found (positive control: the table is not empty)', () => {
    expect(pods(placement).map((p) => p.name)).toHaveLength(5);
  });

  for (const name of ['fhir engine Deployment', 'dicom LDAP StatefulSet', 'dicom archive Deployment', 'dicom refresher CronJob', 'dicom gateway Deployment']) {
    it(`${name} selects the pool and tolerates its taint`, () => {
      const pod = pods(placement).find((p) => p.name === name)!;
      expect(pod.spec.nodeSelector, `${name} lost its nodeSelector`).toEqual(SELECTOR);
      expect(pod.spec.tolerations, `${name} lost its toleration`).toEqual([TOLERATION]);
    });

    it(`${name} renders NO selector or toleration when the stamp has no engines pool`, () => {
      const pod = pods(undefined).find((p) => p.name === name)!;
      expect(pod.spec.nodeSelector).toBeUndefined();
      expect(pod.spec.tolerations).toBeUndefined();
    });
  }

  it('an untainted pool gets a selector and no toleration', () => {
    const p = loadEnginePlacement({ [ENGINE_NODE_LABEL_ENV]: 'lhdspool=eng-x' });
    expect(podPlacement(p)).toEqual({ nodeSelector: SELECTOR });
  });
});

describe('the control plane learns the pool from env only', () => {
  it('both loaders carry the env placement through', () => {
    const fhirEnv = { LOOM_HEALTH_CP_FHIR_IMAGE: 'acrx.azurecr.io/loom-health-fhir:v0.1', LOOM_HEALTH_CP_PG_CLIENT_IMAGE: IMAGES.pgClient, ...ENV };
    expect(loadFhirEngineConfig('commercial', fhirEnv)?.placement).toEqual(placement);
    const dicomEnv = { LOOM_HEALTH_CP_DICOM_IMAGE: IMAGES.archive, LOOM_HEALTH_CP_DICOM_LDAP_IMAGE: IMAGES.ldap, LOOM_HEALTH_CP_DICOM_GATEWAY_IMAGE: IMAGES.gateway, ...ENV };
    expect(loadDicomEngineConfig('commercial', dicomEnv)?.placement).toEqual(placement);
  });

  it('absent env = no placement; a taint without a label and malformed values are refused', () => {
    expect(loadEnginePlacement({})).toBeUndefined();
    expect(() => loadEnginePlacement({ [ENGINE_NODE_TAINT_ENV]: 'a=b:NoSchedule' })).toThrow(/without/);
    expect(() => loadEnginePlacement({ [ENGINE_NODE_LABEL_ENV]: 'no-equals' })).toThrow(/key>=<value/);
    expect(() => loadEnginePlacement({ ...ENV, [ENGINE_NODE_TAINT_ENV]: 'a=b:Bogus' })).toThrow(/NoSchedule/);
  });
});

describe('the label and toleration are lifted, never transcribed into a renderer', () => {
  const files = ['fhir-engine-host.ts', 'dicom-tenant-engine.ts', 'dicom-tenant-gateway.ts'];
  for (const f of files) {
    const src = readFileSync(resolve(jobsDir, f), 'utf8').replace(/\r\n/g, '\n');
    it(`${f} calls podPlacement and carries no scheduling literal of its own`, () => {
      expect(src, `${f} must spread podPlacement(...) into its pod spec`).toMatch(/\.\.\.podPlacement\(/);
      expect(src, `${f} hard-codes a nodeSelector`).not.toMatch(/nodeSelector\s*:/);
      expect(src, `${f} hard-codes tolerations`).not.toMatch(/tolerations\s*:/);
      expect(src, `${f} hard-codes the engines pool label`).not.toMatch(/workload['"]?\s*[:=]\s*['"]?engines/);
    });
  }
});
