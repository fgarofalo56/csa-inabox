// Static contract for the Entra JDBC auth layer of the archive image (LHDS W3-4 slice 2, #5555).
//   node --test apps/loom-health-dicom/tests/jdbc-auth-image.test.mjs
// No docker. The live proof (the plugin loads through pgjdbc's own module class loader) is scripts/verify-jdbc-auth.sh.
//
// assertion-design.md: every test names the input that breaks it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const dockerfile = read(join(APP, 'Dockerfile'));
const dockerignore = read(join(APP, '.dockerignore'));
const values = read(join(APP, 'chart/values.yaml'));
const rows = read(join(APP, 'jdbc-auth.lock.tsv'))
  .split('\n')
  .filter((l) => l.trim() !== '')
  .map((l) => {
    const [group, artifact, version, file, sha256, url] = l.split('\t');
    return { group, artifact, version, file, sha256, url };
  });

test('the lock has the plugin and every row is pinned: 6 columns, sha256, Maven Central URL that names the file', () => {
  // BREAKS when: a row loses its checksum or is a branch/snapshot URL, a row is not tab-separated (undefined fields), or the plugin row is removed.
  assert.ok(rows.length >= 10, `lock has ${rows.length} rows; the closure is ~17`);
  for (const r of rows) {
    assert.match(r.sha256 ?? '', /^[0-9a-f]{64}$/, `${r.file}: sha256`);
    assert.equal(r.url, `https://repo1.maven.org/maven2/${r.group.replaceAll('.', '/')}/${r.artifact}/${r.version}/${r.file}`, `${r.file}: url is not the canonical Central path of its own coordinates`);
    assert.equal(r.file, `${r.artifact}-${r.version}.jar`);
  }
  const plugin = rows.filter((r) => r.artifact === 'azure-identity-extensions');
  assert.equal(plugin.length, 1);
  assert.equal(plugin[0].version, '1.3.1');
});

test('the lock adds no netty (a second netty is CVE surface; the JDK http client replaces azure-core-http-netty) and no pgjdbc', () => {
  // BREAKS when: azure-core-http-netty / reactor-netty / any io.netty jar is added to the lock, or a pgjdbc copy forks the WildFly one.
  assert.equal(rows.filter((r) => /netty/.test(r.group + r.artifact)).length, 0);
  assert.equal(rows.filter((r) => r.artifact === 'postgresql').length, 0);
  assert.equal(rows.filter((r) => r.artifact === 'azure-core-http-jdk-httpclient').length, 1, 'positive control: the replacement HTTP client is present');
});

test('the Dockerfile verifies every jar by sha256 at build time and writes them into the org.postgresql module', () => {
  // BREAKS when: the checksum check or the Maven-Central URL guard is removed, the lock stops being COPY-ed into the fetch stage, or the jars go to
  // a separate module (measured: that is a dependency cycle with pgjdbc and the plugin class does not link).
  assert.match(dockerfile, /^COPY jdbc-auth\.lock\.tsv \/jdbc-auth\.lock\.tsv$/m);
  assert.match(dockerfile, /sha256sum -c -/);
  assert.match(dockerfile, /https:\/\/repo1\.maven\.org\/maven2\/\*/);
  assert.match(dockerfile, /^ARG PGMOD_DIR=\/opt\/wildfly\/modules\/org\/postgresql\/main$/m);
  assert.match(dockerfile, /^COPY --from=jarpatch \/jdbc-auth\/ \$\{PGMOD_DIR\}\/$/m);
  assert.match(dockerfile, /module name="org\.slf4j"/);
  assert.doesNotMatch(dockerfile, /ai\.loom\.azure-jdbc-auth/, 'a separate plugin module cycles with org.postgresql');
});

test('the build runs the probe (plugin load + real HTTP client) and the probe really creates the client', () => {
  // BREAKS when: the build-time probe RUN is removed, the probe stops asserting the JDK client class, or the probe source leaves the build context.
  assert.match(dockerfile, /^COPY jdbc-auth-probe\/JdbcAuthProbe\.java /m);
  assert.match(dockerfile, /java -jar \/opt\/wildfly\/jboss-modules\.jar -mp "\$M" ai\.loom\.probe /);
  assert.match(dockerfile, /grep -q 'JdkHttpClient' \/tmp\/probe\.json/);
  const probe = read(join(APP, 'jdbc-auth-probe/JdbcAuthProbe.java'));
  assert.match(probe, /getMethod\("createDefault"\)\.invoke\(null\)/);
  assert.ok(!dockerignore.split('\n').map((l) => l.trim()).includes('jdbc-auth-probe'), 'the probe dir must not be dockerignored');
});

test('no Node tooling in the image (the CP build was frozen by a CRITICAL in npm bundled cross-spawn)', () => {
  // BREAKS when: the Dockerfile installs node/npm/yarn/pnpm.
  assert.doesNotMatch(dockerfile, /\b(npm|npx|yarn|pnpm|nodejs)\b/i);
  assert.match(dockerfile, /^FROM dcm4che\/dcm4chee-arc-psql@sha256:[0-9a-f]{64}$/m, 'positive control: the runtime base is still the pinned archive');
});

test('.dockerignore admits the lock (the build context is this directory) and the chart default carries no leading "?"', () => {
  // BREAKS when: the lock is added to .dockerignore (the COPY fails at build), or chart postgres.jdbcParams regains a leading "?" (setenv.sh prepends
  // its own, giving "??sslmode=" which pgjdbc parses as a property named "?sslmode": sslmode is silently dropped).
  const ignored = dockerignore.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  assert.ok(ignored.length > 0, 'positive control: .dockerignore was read');
  assert.equal(ignored.filter((l) => l === 'jdbc-auth.lock.tsv' || l === '*.tsv' || l === '*').length, 0);
  assert.match(values, /^ {2}jdbcParams: "sslmode=require&currentSchema=dcm4chee"/m);
});
