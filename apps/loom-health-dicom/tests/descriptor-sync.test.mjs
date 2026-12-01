// Behavioural contract for ldap/descriptor-sync.sh (LHDS W3-4, ADR-002 token refresher).
//   node --test apps/loom-health-dicom/tests/
// No docker, no cluster: ldapsearch / ldapmodify are stubs that record what the script would write and read it back.
// What the stubs CANNOT show (and nothing here claims): that a running archive uses a rewritten credential without a restart.
// That is the ADR-002 kill criterion, measured live.
//
// assertion-design.md: every test names the input that breaks it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, chmodSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = process.env.LHDS_DESCRIPTOR_SCRIPT ? resolve(process.env.LHDS_DESCRIPTOR_SCRIPT) : join(APP, 'ldap/descriptor-sync.sh');
const JWT = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJlLXZhbHVl';
const ENDPOINT = 'https://sthpxacme.blob.core.windows.net';
const haveSh = spawnSync('sh', ['-c', 'exit 0']).status === 0;
const opts = { skip: !haveSh && 'no sh on PATH' };

function run(env, token = JWT) {
  const dir = mkdtempSync(join(tmpdir(), 'lhd-desc-'));
  try {
    const out = join(dir, 'written.ldif').replace(/\\/g, '/');
    const tok = join(dir, 'token').replace(/\\/g, '/');
    if (token !== null) writeFileSync(tok, token);
    const stub = (name, body) => { writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`); chmodSync(join(dir, name), 0o755); };
    stub('ldapmodify', `while [ $# -gt 0 ]; do [ "$1" = -f ] && cp "$2" "${out}"; shift; done`);
    stub('ldapsearch', [
      'for last; do :; done; base=""; prev=""; for a; do [ "$prev" = -b ] && base="$a"; prev="$a"; done',
      'case "$last" in',
      '  dn) case "$base" in dcmStorageID=*) [ "${STUB_SD_RC:-32}" = 0 ] && { echo "dn: $base"; exit 0; }; exit "${STUB_SD_RC:-32}";; esac; echo "dn: $base"; exit 0;;',
      `  dcmProperty) [ "\${STUB_STALE:-}" = 1 ] && { echo "dcmProperty: credential=OLD"; exit 0; }; grep '^dcmProperty:' "${out}" | grep -v '^dcmProperty: ' ; grep '^dcmProperty: ' "${out}"; exit 0;;`,
      `  dcmObjectStorageID) [ "\${STUB_AE_WRONG:-}" = 1 ] && { echo "dcmObjectStorageID: fs1"; exit 0; }; grep '^dcmObjectStorageID:' "${out}"; exit 0;;`,
      'esac',
      'exit 0',
    ].join('\n'));
    const r = spawnSync('sh', [SCRIPT], {
      env: {
        ...process.env, PATH: dir + delimiter + process.env.PATH, LDAP_ROOTPASS: 'stub', BLOB_ACCOUNT: 'sthpxacme', BLOB_ENDPOINT: ENDPOINT,
        BLOB_CONTAINER: 'pixel', AZURE_TENANT_ID: '00000000-0000-0000-0000-000000000000', TOKEN_FILE: tok, ...env,
      },
      encoding: 'utf8',
    });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, ldif: existsSync(out) ? readFileSync(out, 'utf8').replace(/\r\n/g, '\n') : '' };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('absent descriptor: ADDS the entry with the azureAd properties, binds the AE, and read-back markers print', opts, () => {
  // BREAKS when: the add path is lost (no changetype: add), an azureAd property is dropped, or the AE is not rebound.
  const r = run({ STUB_SD_RC: '32' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^LOOM_DESCRIPTOR=created$/m);
  assert.match(r.stdout, /^LOOM_CREDENTIAL_READBACK=1$/m);
  assert.match(r.stdout, /^LOOM_AE_BOUND=1$/m);
  assert.match(r.ldif, /^changetype: add$/m);
  assert.match(r.ldif, /^dcmURI: jclouds:azureblob:https:\/\/sthpxacme\.blob\.core\.windows\.net$/m);
  for (const p of ['jclouds.azureblob.auth=azureAd', 'jclouds.azureblob.account=sthpxacme', 'jclouds.oauth.credential-type=bearerTokenCredentials', 'jclouds.oauth.resource=https://storage.azure.com', 'container=pixel']) {
    assert.ok(r.ldif.includes(`dcmProperty: ${p}`), `missing ${p}`);
  }
  assert.ok(r.ldif.includes(`dcmProperty: credential=${JWT}`));
  assert.match(r.ldif, /^dcmObjectStorageID: azure1$/m);
});

test('existing descriptor: REPLACES the properties (refresh), never adds a second entry', opts, () => {
  // BREAKS when: a refresh takes the add path (LDAP would answer already-exists on a live archive) or keeps the old credential.
  const r = run({ STUB_SD_RC: '0' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^LOOM_DESCRIPTOR=refreshed$/m);
  assert.match(r.ldif, /^replace: dcmProperty$/m);
  assert.doesNotMatch(r.ldif, /^changetype: add$/m);
  assert.ok(r.ldif.includes(`dcmProperty: credential=${JWT}`), 'positive control: the new credential is written');
});

test('the token is never printed: not on stdout, not on stderr, in either path', opts, () => {
  // BREAKS when: a marker, an error or `set -x` echoes any part of the token.
  for (const rc of ['32', '0']) {
    const r = run({ STUB_SD_RC: rc });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes('LOOM_CREDENTIAL_READBACK=1'), 'positive control: the script ran to the end');
    assert.ok(!r.stdout.includes(JWT.slice(10, 40)) && !r.stderr.includes(JWT.slice(10, 40)));
  }
});

test('an unexpected ldapsearch failure (not "no such object") aborts WITHOUT writing: a broken LDAP must not read as absent', opts, () => {
  // BREAKS when: any non-zero search result is treated as absent (rc 5 would then drive an add over a live entry).
  const r = run({ STUB_SD_RC: '5' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /exited 5/);
  assert.equal(r.ldif, '', 'nothing may be written');
});

test('a stale read-back (LDAP still holds the old credential) fails the script', opts, () => {
  // BREAKS when: the read-back is dropped or compares the wrong value: the script would report a refresh that did not happen.
  const r = run({ STUB_SD_RC: '0', STUB_STALE: '1' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /not the one just written/);
  assert.doesNotMatch(r.stdout, /LOOM_CREDENTIAL_READBACK=1/);
});

test('an AE that does not point at the descriptor fails the script', opts, () => {
  const r = run({ STUB_SD_RC: '32', STUB_AE_WRONG: '1' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /does not point at azure1/);
  assert.doesNotMatch(r.stdout, /LOOM_AE_BOUND=1/);
});

test('a token file that is not a JWT (an error body) is refused BEFORE anything is written', opts, () => {
  // BREAKS when: the shape check is dropped: an HTML/JSON error body would become the archive credential.
  for (const bad of ['{"error":"invalid_client"}', '<html>403</html>', 'eyJabc.def', 'eyJabc.def.g h']) {
    const r = run({ STUB_SD_RC: '32' }, bad);
    assert.equal(r.status, 3, `${bad}: ${r.stderr}`);
    assert.equal(r.ldif, '', `${bad}: nothing may be written`);
  }
});

test('a missing or empty token file is refused', opts, () => {
  assert.equal(run({}, null).status, 3);
  assert.equal(run({}, '').status, 3);
});

test('a non-blob endpoint is refused (a typo must not register a descriptor pointing elsewhere)', opts, () => {
  const r = run({ BLOB_ENDPOINT: 'http://evil.example' });
  assert.equal(r.status, 2);
  assert.equal(r.ldif, '');
});

test('the Gov endpoint passes through unchanged (the suffix comes from the caller, never a literal in the script)', opts, () => {
  const src = readFileSync(SCRIPT, 'utf8');
  assert.ok(!src.includes('core.windows.net') && !src.includes('usgovcloudapi.net'), 'a literal cloud suffix in the script would leak across clouds');
  const gov = 'https://sthpxacme.blob.core.usgovcloudapi.net';
  const r = run({ STUB_SD_RC: '32', BLOB_ENDPOINT: gov });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.ldif.includes(`dcmURI: jclouds:azureblob:${gov}`));
});

test('the Dockerfile ships and marks executable the script the chart and CP run', () => {
  const df = readFileSync(join(APP, 'ldap/Dockerfile'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(df, /^COPY descriptor-sync\.sh \/opt\/loom\/descriptor-sync\.sh$/m);
  assert.match(df, /^RUN chmod 0555 .*\/opt\/loom\/descriptor-sync\.sh/m);
  assert.match(df, /^COPY harden\.sh /m, 'positive control: the Dockerfile was actually read');
});
