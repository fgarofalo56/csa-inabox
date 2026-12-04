#!/usr/bin/env node
/**
 * purge-bulk-delete.mjs — delete workspaces THROUGH THE CONSOLE API with
 * cascade=true, so each item's Azure backend is torn down, not only the Cosmos
 * doc (#5611). Called by purge-test-workspaces.sh --apply.
 *
 * Input : a file of workspace ids, one per line (--ids-file <path>).
 * Env   : LOOM_URL, SESSION_SECRET, LOOM_AUTOMATION_OID (a tenant admin).
 * Exit  : 0 every id deleted; 4 any id not deleted (named, with the route's
 *         own reason); 1 usage/auth/transport failure.
 *
 * Every failure message states only what was observed (deploy-integrity R7).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

/** Ids per POST. The route has a wall-clock budget and reports the rest as not_attempted. */
export const CHUNK = 25;

export function chunkIds(ids, size = CHUNK) {
  const out = [];
  for (let i = 0; i < ids.length; i += size) out.push(ids.slice(i, i + size));
  return out;
}

/** Mirrors lib/auth/session.ts (same derivation as exercise-services.mjs). */
export function mintCookie(secret, oid, ttlSecs = 1800) {
  const key = Buffer.from(crypto.hkdfSync('sha256', Buffer.from(secret, 'utf-8'),
    Buffer.alloc(32), Buffer.from('loom-session-v1'), 32));
  const upn = 'loom-purge@automation.local';
  const payload = { claims: { oid, name: 'Loom Purge [automation]', upn, email: upn },
    exp: Math.floor(Date.now() / 1000) + ttlSecs };
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([c.update(Buffer.from(JSON.stringify(payload), 'utf-8')), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), enc]).toString('base64url');
}

/** The request body. cascade MUST be literally true or backends leak. */
export function bulkDeleteBody(ids) {
  return { ids, cascade: true };
}

export function parseIds(text) {
  return Array.from(new Set(text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)));
}

async function main() {
  const i = process.argv.indexOf('--ids-file');
  const file = i > 0 ? process.argv[i + 1] : '';
  const fail = (m, code = 1) => { console.error(`::error::${m}`); process.exit(code); };
  const base = (process.env.LOOM_URL || '').replace(/\/+$/, '');
  if (!file) fail('usage: purge-bulk-delete.mjs --ids-file <path>');
  if (!base) fail('LOOM_URL is required.');
  if (!process.env.SESSION_SECRET) fail('SESSION_SECRET is required.');
  if (!process.env.LOOM_AUTOMATION_OID) fail('LOOM_AUTOMATION_OID is required (a tenant-admin principal).');
  const ids = parseIds(fs.readFileSync(file, 'utf8'));
  if (ids.length === 0) { console.log('No ids to delete.'); return; }
  const cookie = `loom_session=${mintCookie(process.env.SESSION_SECRET, process.env.LOOM_AUTOMATION_OID)}`;
  let deleted = 0;
  const failed = [];
  for (const chunk of chunkIds(ids)) {
    let res;
    try {
      res = await fetch(`${base}/api/workspaces/bulk-delete`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify(bulkDeleteBody(chunk)),
        signal: AbortSignal.timeout(300_000),
      });
    } catch (e) {
      fail(`POST /api/workspaces/bulk-delete did not complete (${e?.message || e}). ${deleted} deleted so far; the outcome for this batch of ${chunk.length} is UNKNOWN, not failed.`);
    }
    const json = await res.json().catch(() => null);
    if (res.status === 401) fail('HTTP 401 from bulk-delete: the minted session was rejected. Is SESSION_SECRET the value from THIS deployment?');
    if (!json) fail(`HTTP ${res.status} from bulk-delete with a non-JSON body; the outcome for this batch is UNKNOWN.`);
    deleted += Array.isArray(json.deleted) ? json.deleted.length : 0;
    for (const f of Array.isArray(json.failed) ? json.failed : []) failed.push(f);
    console.log(`batch of ${chunk.length}: HTTP ${res.status}, deleted ${json.deleted?.length ?? 0}, failed ${json.failed?.length ?? 0}`);
  }
  console.log(`PURGE RECEIPT (cascade=true): ${deleted}/${ids.length} deleted, ${failed.length} not deleted`);
  for (const f of failed) console.error(`  not deleted: ${f.id} -> ${f.error}${f.reason ? ` (${f.reason})` : ''}`);
  if (failed.length) process.exit(4);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
