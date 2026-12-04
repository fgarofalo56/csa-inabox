// W3-4 slice 3 (#5555): ADR-004 storage path format and the bounded archive reload after a token refresh.
//
// assertion-design.md: every assertion names the value that breaks it. LHDS_DICOM_ENGINE_SRC / LHDS_DICOM_STORAGE_SRC / LHDS_DESCRIPTOR_SCRIPT point the
// source-text checks at a sandbox copy for a mutation run; product code never reads them.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { archiveReloadUrl, ARCHIVE_PORT, dicomNames, TENANT_LABEL, renderDicomManifest, renderArchivePolicy, type DicomEngineSpec } from '../src/jobs/dicom-tenant-engine.js';
import { dicomBlobPath, dicomStoragePathFormat } from '../src/jobs/dicom-tenant-storage.js';

const dir = dirname(fileURLToPath(import.meta.url));
const read = (p: string): string => readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const scriptPath = process.env.LHDS_DESCRIPTOR_SCRIPT ? resolve(process.env.LHDS_DESCRIPTOR_SCRIPT) : resolve(dir, '../../loom-health-dicom/ldap/descriptor-sync.sh');

const SLUG = 'acme-health';
const OTHER = 'zeta-clinic';
const DIGEST = (c: string) => `acr.example/loom-health-dicom@sha256:${c.repeat(64)}`;
const IMAGES = { archive: DIGEST('a'), ldap: DIGEST('b'), pgClient: DIGEST('c') };
const spec = (slug: string): DicomEngineSpec =>
  ({
    tenantId: slug,
    identity: { clientId: '11111111-2222-3333-4444-555555555555', name: 'id', principalId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' },
    blob: { account: 'sthpxacmehealth0a1b2c3d', container: 'pixel', endpoint: 'https://sthpxacmehealth0a1b2c3d.blob.core.windows.net', suffix: 'core.windows.net' },
  }) as unknown as DicomEngineSpec;

interface Item {
  kind: string;
  metadata: { name: string };
  spec: Record<string, any>;
}
const items = (slug = SLUG): Item[] => (JSON.parse(renderDicomManifest({ spec: spec(slug), images: IMAGES, namespace: 'loom-health', postgresFqdn: 'pg.example' })) as { items: Item[] }).items;

/**
 * Expand a dcm4chee AttributesFormat for one instance. Only the tokens the format is allowed to use are understood: anything else THROWS, so a
 * format that drifts to `{...,hash}` (the upstream default) cannot be expanded and the test goes red instead of comparing two wrong things.
 */
function expand(format: string, receivedAt: Date, uids: Record<string, string>): string {
  return format.replace(/\{([^}]*)\}/g, (_m, tok: string) => {
    if (tok === 'now,date,yyyy') return String(receivedAt.getUTCFullYear()).padStart(4, '0');
    if (tok in uids) return uids[tok]!;
    throw new Error(`format token {${tok}} is not part of the ADR-004 layout`);
  });
}

describe('A: the archive storage path format is the ADR-004 layout', () => {
  const study = '1.2.840.113619.2.55.3.604688119.969.1234567890.1';
  const series = '1.2.840.113619.2.55.3.604688119.969.1234567890.2';
  const sop = '1.2.840.113619.2.55.3.604688119.969.1234567890.3';
  const uids = { '0020000D': study, '0020000E': series, '00080018': sop };

  it('rendered for one fixture, the dcm4chee format equals dicomBlobPath exactly', () => {
    // BREAKS when: the format gains `,hash` (upstream default hashes uids), reorders series/study, uses the study DATE year, or drops the tenant prefix.
    const at = new Date('2026-12-31T23:30:00Z');
    const want = dicomBlobPath(SLUG, at, study, series, sop);
    expect(want).toBe(`${SLUG}/2026/${study}/${series}/${sop}`); // positive control: the fixture is the documented layout
    expect(expand(dicomStoragePathFormat(SLUG), at, uids)).toBe(want);
  });

  it('the year is the RECEIPT year, not a fixed one: two receipt years render two paths', () => {
    // BREAKS when: the year is hard-coded or taken from a study date token.
    const f = dicomStoragePathFormat(SLUG);
    expect(expand(f, new Date('2026-01-01T00:00:00Z'), uids)).not.toBe(expand(f, new Date('2027-01-01T00:00:00Z'), uids));
  });

  it('the format is not the upstream default (date tree + hashed uids)', () => {
    // BREAKS when: the default `{now,date,yyyy/MM/dd}` or any `,hash` token is used.
    const f = dicomStoragePathFormat(SLUG);
    expect(f).not.toContain('hash');
    expect(f).not.toContain('MM/dd');
    expect(f.startsWith(`${SLUG}/`)).toBe(true);
  });

  it('refuses a slug that would break the format (a brace or quote would be re-parsed by MessageFormat)', () => {
    // BREAKS when: the slug check is dropped from dicomStoragePathFormat.
    for (const bad of ["a'b", 'a{b', 'A_B', '', '-x']) expect(() => dicomStoragePathFormat(bad)).toThrow();
  });

  it('the refresher is handed exactly this format for ITS tenant (not another tenant, not a literal)', () => {
    // BREAKS when: the env is dropped, renders another tenant's slug, or the CP/script formats diverge.
    for (const slug of [SLUG, OTHER]) {
      const cj = items(slug).find((i) => i.kind === 'CronJob')!;
      const env = cj.spec.jobTemplate.spec.template.spec.containers[0].env as { name: string; value?: string }[];
      expect(env.find((e) => e.name === 'STORAGE_PATH_FORMAT')?.value).toBe(dicomStoragePathFormat(slug));
    }
    expect(dicomStoragePathFormat(SLUG)).not.toBe(dicomStoragePathFormat(OTHER));
  });

  it('the archive JVM is pinned to UTC so {now,date,yyyy} agrees with dicomBlobPath (getUTCFullYear)', () => {
    // BREAKS when: -Duser.timezone=UTC leaves the archive container's JAVA_OPTS (a receipt near New Year would land in another year than the CP computes).
    // JAVA_OPTS is honoured: the 5.35.2 image's standalone.conf only applies its defaults when JAVA_OPTS is empty.
    const sts = items().find((i) => JSON.stringify(i).includes('"JAVA_OPTS"'))!;
    const env = sts.spec.template.spec.containers.flatMap((c: { env?: { name: string; value?: string }[] }) => c.env ?? []);
    const opts = env.find((e: { name: string }) => e.name === 'JAVA_OPTS')?.value as string;
    expect(opts, 'positive control: JAVA_OPTS is rendered').toContain('-Xmx');
    expect(opts.split(' ')).toContain('-Duser.timezone=UTC');
  });

  it('the lifecycle rule prefix `pixel/` matches the container the blobs land in (read-only check of the bicep)', () => {
    // BREAKS when: the container constant and the lifecycle prefixMatch diverge (tiering would silently apply to nothing).
    const bicep = read(resolve(dir, '../../../platform/fiab/bicep/modules/health/tenant.bicep'));
    const storage = read(process.env.LHDS_DICOM_STORAGE_SRC ? resolve(process.env.LHDS_DICOM_STORAGE_SRC) : resolve(dir, '../src/jobs/dicom-tenant-storage.ts'));
    const container = /export const PIXEL_CONTAINER = '([^']+)'/.exec(storage)?.[1];
    expect(container).toBe('pixel');
    expect(bicep).toContain(`prefixMatch: ['${container}/']`);
  });
});

describe('B: the bounded reload after the descriptor rewrite', () => {
  it('the refresher is told the reload URL of THIS tenant archive Service', () => {
    // BREAKS when: ARCHIVE_RELOAD_URL is dropped, or names another tenant's Service, port or path.
    for (const slug of [SLUG, OTHER]) {
      const cj = items(slug).find((i) => i.kind === 'CronJob')!;
      const env = cj.spec.jobTemplate.spec.template.spec.containers[0].env as { name: string; value?: string }[];
      const url = env.find((e) => e.name === 'ARCHIVE_RELOAD_URL')?.value;
      expect(url).toBe(`http://${dicomNames(slug).archive}:${ARCHIVE_PORT}/dcm4chee-arc/ctrl/reload`);
      expect(url).toBe(archiveReloadUrl(slug));
    }
    expect(archiveReloadUrl(SLUG)).not.toBe(archiveReloadUrl(OTHER));
  });

  it('the descriptor script reloads with a POST, fails closed, and is bounded', () => {
    // BREAKS when: the wget POST is removed, the failure branch stops exiting non-zero, or the retry count constant is lost.
    const sh = read(scriptPath);
    expect(sh).toMatch(/wget [^\n]*--post-data= "\$ARCHIVE_RELOAD_URL"/);
    expect(sh).toMatch(/exit 4/);
    expect(sh).toMatch(/RELOAD_TRIES="\$\{RELOAD_TRIES:-5\}"/);
  });
});

describe('C: archive ingress admits this tenant refresher on 8080 only', () => {
  const policy = (slug = SLUG) => items(slug).find((i) => i.kind === 'NetworkPolicy' && i.metadata.name === dicomNames(slug).archive)!;
  const peers = (slug = SLUG) => (policy(slug).spec.ingress as { from: { podSelector: { matchLabels: Record<string, string> } }[]; ports: { port: number }[] }[]).flatMap((r) => r.from.map((f) => f.podSelector.matchLabels));
  const ports = (slug = SLUG) => (policy(slug).spec.ingress as { ports: { port: number }[] }[]).flatMap((r) => r.ports.map((p) => p.port)).sort((a, b) => a - b);

  it('has the refresher peer (app + tenant label) and the gateway peer', () => {
    // BREAKS when: the refresher peer is dropped (the reload would be refused by the CNI), or its tenant label is another tenant's.
    const p = peers();
    const ref = p.find((m) => m.app === dicomNames(SLUG).refresher);
    expect(ref, JSON.stringify(p)).toBeDefined();
    expect(ref![TENANT_LABEL]).toBe(SLUG);
    expect(p.some((m) => m['app.kubernetes.io/name'] === 'loom-health-dicom-gateway')).toBe(true);
    expect(peers(OTHER).some((m) => m.app === dicomNames(SLUG).refresher)).toBe(false);
  });

  it('the port set is EXACTLY [8080]: 2575 and 11112 stay closed', () => {
    // BREAKS when: the refresher peer is added with another port (e.g. 2575 or 11112) or the rule gains a port.
    expect(ports()).toEqual([8080]);
    const out = JSON.stringify(renderArchivePolicy(SLUG, 'loom-health', {}));
    expect(out).not.toContain('2575');
    expect(out).not.toContain('11112');
  });
});
