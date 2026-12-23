// Static contract for the loom-health-fhir image (LHDS W2-1). Runs with
//   node --test apps/loom-health-fhir/tests/
// No docker needed. The docker build itself is the dynamic check (it fails if the
// baked validator cannot accept a valid and reject an invalid US Core Patient).
//
// assertion-design.md: every test names the input that breaks it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = resolve(APP, '..', '..');
const read = (p) => readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const dockerfile = read(join(APP, 'Dockerfile'));
const workflow = read(join(ROOT, '.github/workflows/build-fiab-images-acr-tasks.yml'));

const stage = (name) => {
  const m = dockerfile.split(/^FROM /m).find((s) => new RegExp(`\\sAS ${name}\\n`).test(s));
  assert.ok(m, `Dockerfile has no "AS ${name}" stage`);
  return m;
};

test('runtime base image digest equals the W0-measured HAPI digest', () => {
  // BREAKS when: either the Dockerfile FROM digest or the measurement script's default
  // digest is edited without the other (e.g. FROM bumped to a new digest, or changed to a tag).
  const from = dockerfile.match(/^FROM hapiproject\/hapi@(sha256:[0-9a-f]{64}) AS runtime$/m);
  assert.ok(from, 'runtime stage must be FROM hapiproject/hapi@sha256:<64 hex> (digest-pinned, no tag)');
  const measured = read(join(ROOT, 'scripts/measure/health/fhir-engine-deploy.sh')).match(
    /LHDS_HAPI_IMAGE:-hapiproject\/hapi@(sha256:[0-9a-f]{64})/,
  );
  assert.ok(measured, 'could not lift the W0 digest from fhir-engine-deploy.sh');
  assert.equal(from[1], measured[1]);
});

test('every baked artifact is pinned by a 64-hex sha256, with no duplicates', () => {
  // BREAKS when: a lock row has a short/blank/uppercase hash, or the same name#version is listed twice.
  const rows = read(join(APP, 'packages.lock.tsv')).split('\n').filter(Boolean).map((l) => l.split('\t'));
  assert.ok(rows.length >= 10, `expected the US Core closure (>=10 packages), got ${rows.length}`);
  const seen = new Set();
  for (const [name, version, sha] of rows) {
    assert.match(sha ?? '', /^[0-9a-f]{64}$/, `${name}#${version}: sha256 must be 64 lowercase hex`);
    assert.ok(!seen.has(`${name}#${version}`), `duplicate ${name}#${version}`);
    seen.add(`${name}#${version}`);
  }
  assert.ok(seen.has('hl7.fhir.us.core#6.1.0'), 'US Core 6.1.0 must be in the closure');
  const v = Object.fromEntries(read(join(APP, 'validator.lock')).split('\n').filter(Boolean).map((l) => l.split('=')));
  assert.match(v.sha256, /^[0-9a-f]{64}$/);
  assert.ok(v.url.includes(`/${v.version}/`), 'validator url must embed the pinned version');
});

test('validator version equals the org.hl7.fhir.core version the pinned HAPI ships (6.10.3)', () => {
  // BREAKS when: validator.lock is bumped without re-measuring the server's bundled core version.
  assert.match(read(join(APP, 'validator.lock')), /^version=6\.10\.3$/m);
  assert.match(dockerfile, /ai\.loom\.health\.validator-version="6\.10\.3"/);
});

test('runtime stage downloads nothing; tools stage verifies what it fetches', () => {
  // BREAKS when: a curl/wget/ADD-url/pip/npm/mvn appears after the runtime FROM.
  const runtime = stage('runtime');
  assert.doesNotMatch(runtime, /\b(curl|wget|apt-get|pip|npm|mvn)\b|ADD\s+https?:/);
  // positive pair (absence alone is satisfied by deleting the feature):
  assert.match(runtime, /COPY --from=tools \/baked\/packages/);
  assert.match(runtime, /COPY --from=tools \/baked\/validator/);
  assert.match(stage('tools'), /fetch-baked-assets\.sh/);
  const fetch = read(join(APP, 'scripts/fetch-baked-assets.sh'));
  assert.match(fetch, /set -eu/);
  assert.match(fetch, /sha256 mismatch[\s\S]*exit 1/);
  // comments are stripped: the script's header text mentions the forbidden idiom by name
  assert.doesNotMatch(fetch.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n'), /\|\|\s*true/);
});

test('the build context named in the workflow matrix row contains every COPY source (#5171)', () => {
  // BREAKS when: the row's ctx is changed to "." (repo root) or another dir, or the Dockerfile
  // COPYs a path that is not under the row's context. loom-health-cp shipped exactly this
  // mismatch (#5171); the first COPY then fails the whole build.
  const row = workflow.match(/\{"name":"loom-health-fhir","ctx":"([^"]+)"(?:,"file":"([^"]+)")?[^}]*\}/);
  assert.ok(row, 'loom-health-fhir must have a row in the build-fiab-images-acr-tasks.yml default matrix');
  const ctx = resolve(ROOT, row[1]);
  const file = row[2] ? resolve(ROOT, row[2]) : join(ctx, 'Dockerfile');
  assert.equal(file, join(APP, 'Dockerfile'), 'the matrix row must point at THIS Dockerfile');
  let copies = 0;
  for (const m of dockerfile.matchAll(/^COPY (?!--from)(.+)$/gm)) {
    const parts = m[1].trim().split(/\s+/);
    for (const src of parts.slice(0, -1)) {
      copies += 1;
      assert.ok(existsSync(join(ctx, src)), `COPY source "${src}" does not exist under build context ${row[1]}`);
    }
  }
  assert.ok(copies >= 6, `expected to examine the Dockerfile's COPY sources, saw ${copies}`);
});

test('the patched OpenTelemetry agent is sha256-pinned and replaces the base one', () => {
  // BREAKS when: the lock loses its 64-hex sha256, the agent version drops below the fixed 2.26.1
  // (CVE-2026-33701; the v9.0.0-1 base still ships 2.24.0), or the runtime COPY is removed.
  const otel = Object.fromEntries(read(join(APP, 'otel-agent.lock')).split('\n').filter(Boolean).map((l) => l.split('=')));
  assert.match(otel.sha256, /^[0-9a-f]{64}$/);
  assert.equal(otel.version, '2.26.1');
  assert.match(stage('runtime'), /COPY --from=tools \/baked\/agent\/opentelemetry-javaagent\.jar \/app\/opentelemetry-javaagent\.jar/);
});

test('the war ships embedded Tomcat 11.0.29 (CVE-2026-118028), pinned by sha256, and the runtime serves the patched war', () => {
  // BREAKS when: tomcat.lock.tsv drops a jar or lists a version other than 11.0.29 (e.g. back to the base's 11.0.22),
  // a sha256 is not 64 hex, a url leaves Maven Central, or the runtime COPY of /baked/main.war is removed
  // (the server would then run the unpatched upstream war and Trivy fails closed again).
  const rows = read(join(APP, 'tomcat.lock.tsv')).split('\n').filter(Boolean).map((l) => l.split('\t'));
  assert.deepEqual(rows.map((r) => r[0]).sort(), [
    'tomcat-embed-core-11.0.29.jar',
    'tomcat-embed-el-11.0.29.jar',
    'tomcat-embed-websocket-11.0.29.jar',
  ]);
  for (const [file, sum, url] of rows) {
    assert.match(sum, /^[0-9a-f]{64}$/, `${file} sha256`);
    assert.ok(url.startsWith('https://repo1.maven.org/maven2/org/apache/tomcat/embed/') && url.endsWith(`/11.0.29/${file}`), `${file} url`);
  }
  assert.match(stage('runtime'), /COPY --from=tools \/baked\/main\.war \/app\/main\.war/);
  assert.match(stage('tools'), /--no-compress/);
});

test('the engine policy switches the starter\'s MCP server off', () => {
  // BREAKS when: the spring.ai.mcp.server.enabled key is removed or set to true. The starter defaults it on; on 9.0.0
  // its non-daemon session-sweeper thread then keeps a failed engine alive (engine-config-probe.sh C10e is the live check).
  const yaml = read(join(APP, 'config/application.yaml'));
  assert.match(yaml, /^spring:\n {2}ai:\n {4}mcp:\n {6}server:\n {8}enabled: false\n/m);
});

test('the version the plugin compiles against is the version the image is labelled with', () => {
  // BREAKS when: the Dockerfile base is re-pinned (and its label bumped) without moving <hapi.version> in the plugin
  // pom, or the other way round: the plugin would compile against a HAPI the server does not ship.
  const pom = read(join(APP, 'plugin/pom.xml')).match(/<hapi\.version>([\d.]+)<\/hapi\.version>/);
  const label = dockerfile.match(/^LABEL ai\.loom\.health\.hapi-version="([\d.]+)"$/m);
  assert.ok(pom && label, 'could not lift both versions');
  assert.equal(pom[1], label[1]);
});

test('verify-image.sh probes through the launcher class the Spring Boot 4 image starts with', () => {
  // BREAKS when: a probe goes back to the Boot 3.1 class name (org.springframework.boot.loader.PropertiesLauncher),
  // which the pinned war no longer contains, so both docker probes would die with ClassNotFoundException.
  const sh = read(join(APP, 'scripts/verify-image.sh'));
  const launchers = [...sh.matchAll(/^ {2}(org\.springframework\.boot\.loader\.[\w.]*PropertiesLauncher)\)/gm)].map((m) => m[1]);
  assert.deepEqual(launchers, Array(2).fill('org.springframework.boot.loader.launch.PropertiesLauncher'));
});

// Strip Java block and line comments (a block-comment line need not start with "*"), then lift the real
// registrations. shellCount emulates the build's `grep -cE '^[[:space:]]*svc\.registerInterceptor\('` on the raw text.
function liftRegistrations(src) {
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  const registered = [...code.matchAll(/svc\.registerInterceptor\(new (\w+)\(/g)].map((m) => m[1]);
  const shellCount = src.split('\n').filter((l) => /^[ \t]*svc\.registerInterceptor\(/.test(l)).length;
  return { code, registered, shellCount };
}

test('liftRegistrations: a block-comment line starting with svc. is a real, detected discrepancy (#5316)', () => {
  // BREAKS when: comments are not stripped. The fixture has ONE real registration and ONE block-comment line
  // that starts with "svc." (no leading "*", the shape the old "*"-prefix filter missed). Real = 1, but the
  // shell grep would count 2: the helper must report exactly that split. The control (no comment) must agree.
  const clean = 'class P {\n  void r() {\n    svc.registerInterceptor(new A());\n  }\n}\n';
  assert.deepEqual(
    (({ registered, shellCount }) => ({ registered, shellCount }))(liftRegistrations(clean)),
    { registered: ['A'], shellCount: 1 });
  const trap = 'class P {\n  /*\n  svc.registerInterceptor(new Ghost());\n  */\n  void r() {\n    svc.registerInterceptor(new A());\n    // svc.registerInterceptor(new Line());\n  }\n}\n';
  const t = liftRegistrations(trap);
  assert.deepEqual(t.registered, ['A'], 'neither the block-comment nor the // registration is real');
  assert.equal(t.shellCount, 2, 'the raw grep counts the block-comment line: this is the divergence the contract test must catch');
});

test('the image build and verify script expect exactly the interceptors the plugin registers', () => {
  // BREAKS when: LoomPlugin.java registers 0 interceptors (a registerInterceptor line removed or
  // commented out) so the list below shrinks; the register() calls and the
  // registeredInterceptors() literal list disagree (2 vs 1); PDP/audit order flips; or the
  // Dockerfile / verify-image.sh lose the ">0" guard or go back to a hard-coded "interceptors":0.
  const src = read(join(APP, 'plugin/src/main/java/ai/loom/health/fhir/LoomPlugin.java'));
  const { code, registered, shellCount } = liftRegistrations(src);
  assert.deepEqual(registered, ['LoomPdpInterceptor', 'LoomAuditInterceptor'], 'PDP must register before audit');
  // The Dockerfile and verify-image.sh count with `grep -cE '^[[:space:]]*svc\.registerInterceptor\('` over
  // the RAW file. That count must equal the number of real (non-comment) registrations, or the build
  // would expect a probe count the plugin cannot report (#5316 item 4).
  assert.equal(shellCount, registered.length,
    `the shell grep counts ${shellCount} line(s) starting with svc.registerInterceptor( but ${registered.length} are real code: a comment line begins with it`);
  const literal = code.match(/new String\[\] \{([^}]*)\}/);
  assert.ok(literal, 'registeredInterceptors() literal list not found');
  const names = [...literal[1].matchAll(/"(ai\.loom[^"]+)"/g)].map((m) => m[1]);
  assert.equal(names.length, registered.length);
  // The class-name check (formerly only in the Java test, which the image build skips): each hand-listed
  // name is a real class declared at that path, in that package, and is the class register() instantiates.
  assert.deepEqual(names.map((n) => n.split('.').pop()), registered, 'literal list and register() must name the same classes in the same order');
  for (const fq of names) {
    const file = join(APP, 'plugin/src/main/java', ...fq.split('.')) + '.java';
    assert.ok(existsSync(file), `${fq} is listed in registeredInterceptors() but ${file} does not exist (renamed or moved class)`);
    const text = read(file);
    const simple = fq.split('.').pop();
    assert.ok(text.includes(`package ${fq.slice(0, fq.lastIndexOf('.'))};`), `${fq}: package declaration does not match the listed name`);
    assert.match(text, new RegExp(`\\bpublic class ${simple}\\b`), `${fq}: no "public class ${simple}" declaration`);
    assert.match(text, /^@Interceptor\b/m, `${fq}: not annotated @Interceptor (HAPI would register it but fire no hooks)`);
  }
  for (const [name, text] of [['Dockerfile', dockerfile], ['verify-image.sh', read(join(APP, 'scripts/verify-image.sh'))]]) {
    assert.ok(text.includes("grep -cE '^[[:space:]]*svc\\.registerInterceptor\\('"),
      `${name} must lift the expected count from LoomPlugin.java, anchored so a commented-out registration is not counted`);
    assert.ok(text.includes('"$EXPECTED" -gt 0'), `${name} must fail when the plugin registers 0 interceptors`);
    assert.doesNotMatch(text, /"interceptors":\d/, `${name} must not hard-code an interceptor count`);
  }
});

test('the image is no longer labelled a skeleton, and the build skips plugin tests', () => {
  // BREAKS when: the plugin-state LABEL reverts to "skeleton-no-interceptors" (or any value
  // containing "skeleton"), or the mvn package step loses -DskipTests (the plugin tests start
  // Jetty and belong to the CI test lane, not the image build).
  assert.match(dockerfile, /LABEL ai\.loom\.health\.plugin-state="pdp-audit-interceptors"/);
  assert.doesNotMatch(dockerfile, /skeleton/i);
  assert.match(stage('tools'), /mvn -B -q -f plugin\/pom\.xml package -DskipTests/);
});

test('runtime stage COPYs config/application.yaml to the exact path the CP renders (B2b)', () => {
  // BREAKS when: the COPY is deleted (SPRING_CONFIG_ADDITIONAL_LOCATION is `optional:`, so the engine
  // would silently boot WITHOUT partition mode), or its destination differs from the path in
  // fhir-tenant-config.ts. The destination is LIFTED from the CP source, never transcribed.
  const cp = read(join(ROOT, 'apps/loom-health-cp/src/jobs/fhir-tenant-config.ts'));
  const loc = cp.match(/SPRING_CONFIG_ADDITIONAL_LOCATION[^\n]*?optional:file:(\/[^'"`\s]+)/);
  assert.ok(loc, 'could not lift the SPRING_CONFIG_ADDITIONAL_LOCATION path from fhir-tenant-config.ts');
  assert.equal(loc[1], '/opt/loom/fhir/config/application.yaml');
  const runtime = stage('runtime');
  const copy = [...runtime.matchAll(/^COPY (?!--)(\S+) (\S+)$/gm)].find((m) => m[1] === 'config/application.yaml');
  assert.ok(copy, 'runtime stage must COPY config/application.yaml');
  assert.equal(copy[2], loc[1], 'COPY destination must equal the path the CP renders');
  assert.ok(existsSync(join(APP, copy[1])), 'COPY source must exist in the build context');
});

test('jdbc-auth.lock.tsv pins the Entra plugin and every jar by sha256; the image bakes and probes them (B2b)', () => {
  // BREAKS when: a row loses its 64-hex sha256 or a non-Central url, the plugin jar leaves the lock,
  // a jar HAPI already ships (jackson, reactor-core, slf4j, pgjdbc) is baked a second time (a
  // classpath fork), a non-linux-x86_64 native sneaks in, the runtime stage stops copying
  // /baked/jdbc-auth into /app/extra-classes, or the build-stage probe is removed.
  const rows = read(join(APP, 'jdbc-auth.lock.tsv')).split('\n').filter(Boolean).map((l) => l.split('\t'));
  assert.ok(rows.length >= 10, `expected the plugin + its closure (>=10 jars), got ${rows.length}`);
  const files = new Set();
  for (const [g, a, v, file, sha, url] of rows) {
    assert.match(sha ?? '', /^[0-9a-f]{64}$/, `${file}: sha256 must be 64 lowercase hex`);
    assert.ok(url?.startsWith('https://repo1.maven.org/maven2/') && url.endsWith(`/${file}`), `${file}: url must be Maven Central and end in the file name`);
    assert.ok(url.includes(`/${g.replace(/\./g, '/')}/${a}/${v}/`), `${file}: url must embed group/artifact/version`);
    assert.ok(!files.has(file), `duplicate ${file}`);
    files.add(file);
    // HAND-KEPT list, a cheap early signal only. The authoritative overlap gate is the tools-stage `comm -12`
    // of the war's real lib list against the baked set (asserted below), which fails the build on any overlap.
    assert.doesNotMatch(a, /^(jackson-|reactor-core$|reactive-streams$|slf4j-|postgresql$|nimbus-jose-jwt$|json-smart$|jspecify$)/, `${a} is already shipped by HAPI; baking it forks the class path`);
    assert.doesNotMatch(file, /osx|windows|aarch_64|kqueue/, `${file}: only linux-x86_64 natives belong in this image`);
  }
  assert.ok(files.has('azure-identity-extensions-1.3.1.jar'), 'azure-identity-extensions 1.3.1 must be pinned');
  assert.match(stage('runtime'), /^COPY --from=tools \/baked\/jdbc-auth\/ \/app\/extra-classes\/$/m);
  assert.match(stage('tools'), /JdbcAuthProbe/);
  assert.match(stage('tools'), /"loadable":true/);
  // The jdbc loop must itself call verify() on the downloaded file against the lock's sha column. BREAKS when
  // that line is deleted (the generic "sha256 mismatch" text lives in verify() and would still be present).
  const fetch = read(join(APP, 'scripts/fetch-baked-assets.sh'));
  assert.match(fetch, /^ {2}verify "\$OUT\/jdbc-auth\/\$FILE" "\$SUM" "\$FILE"$/m);
  assert.match(fetch, /sha256 mismatch/);
  // Build-stage gates: war lib list vs baked set must be compared (overlap fails the build), and the probe's
  // class path must list the war's libs FIRST, as PropertiesLauncher does at runtime.
  const tools = stage('tools');
  assert.match(tools, /comm -12 \/tmp\/war-artifacts\.txt \/tmp\/baked-artifacts\.txt/);
  assert.match(tools, /-cp "\/hapi\/lib\/WEB-INF\/lib\/\*:\/baked\/jdbc-auth\/\*:/);
});

test('the hapiwar probe stage uses the same HAPI digest as runtime (B2b)', () => {
  // BREAKS when: hapiwar and runtime FROM digests diverge, so the build-time probe would test libs the
  // runtime does not ship.
  const d = [...dockerfile.matchAll(/^FROM hapiproject\/hapi@(sha256:[0-9a-f]{64}) AS (hapiwar|runtime)$/gm)];
  assert.equal(d.length, 2, 'expected exactly the hapiwar and runtime stages on the HAPI image');
  assert.equal(d[0][1], d[1][1]);
});

// ---- W2-5: the engine logs only to the scrubber sidecar's pipe --------------------------------------------------
const logback = read(join(APP, 'config', 'logback-loom.xml'));
const cpConfig = read(join(ROOT, 'apps', 'loom-health-cp', 'src', 'jobs', 'fhir-tenant-config.ts'));
// Lift the CP's constants out of the source instead of transcribing them (assertion-design 3).
const cpConst = (name) => {
  const m = cpConfig.match(new RegExp(`export const ${name} = '([^']+)';`));
  assert.ok(m, `could not lift ${name} from fhir-tenant-config.ts`);
  return m[1];
};

test('logback-loom.xml has NO console appender and exactly one real sink: the pipe, behind a non-blocking async appender', () => {
  // BREAKS when: a ConsoleAppender (or STDOUT/STDERR target) is added or restored, so request content reaches container stdout
  // unscrubbed; or neverBlock is dropped (a full or dead pipe then parks request threads); or the root logger gets a second appender.
  const xml = logback.replace(/<!--[\s\S]*?-->/g, ''); // comments explain the policy and mention the words; only live config counts
  assert.doesNotMatch(xml, /ConsoleAppender|System\.out|System\.err|STDOUT|STDERR/);
  const appenders = [...xml.matchAll(/<appender name="([A-Z_]+)" class="([\w.]+)"/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(appenders, [['FIFO', 'ch.qos.logback.core.FileAppender'], ['ASYNC_FIFO', 'ch.qos.logback.classic.AsyncAppender']]);
  assert.match(xml, /<neverBlock>true<\/neverBlock>/);
  assert.match(xml, /<discardingThreshold>0<\/discardingThreshold>/);
  assert.deepEqual([...xml.matchAll(/<root level="[A-Z]+">([\s\S]*?)<\/root>/g)].map((m) => [...m[1].matchAll(/ref="([A-Z_]+)"/g)].map((r) => r[1])), [['ASYNC_FIFO']]);
  // Positive pair: the sink path is the pipe the control plane renders (default value in the XML == CP constant).
  // (ENGINE_LOG_FIFO is `${ENGINE_LOG_DIR}/engine.fifo`; the dir is lifted, the file name is checked on the same line.)
  assert.ok(xml.includes(`<file>\${LOOM_LOG_FIFO:-${cpConst('ENGINE_LOG_DIR')}/engine.fifo}</file>`));
  assert.match(cpConfig, /export const ENGINE_LOG_FIFO = `\$\{ENGINE_LOG_DIR\}\/engine\.fifo`;/);
});

test('the image carries logback-loom.xml at the path the control plane selects with LOGGING_CONFIG', () => {
  // BREAKS when: the COPY is removed or moved. Spring then cannot load LOGGING_CONFIG and falls back to the starter's CONSOLE
  // appender, which is the unscrubbed-stdout state this wiring exists to prevent.
  const target = cpConst('ENGINE_LOGBACK_CONFIG').replace(/^file:/, '');
  assert.equal(target, '/opt/loom/fhir/config/logback-loom.xml');
  const runtime = stage('runtime');
  assert.ok(runtime.includes(`COPY config/logback-loom.xml ${target}\n`), `runtime stage must COPY config/logback-loom.xml to ${target}`);
  assert.ok(existsSync(join(APP, 'config', 'logback-loom.xml')));
});
