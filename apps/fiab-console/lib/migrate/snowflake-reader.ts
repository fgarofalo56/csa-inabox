/**
 * Server-only: browse a Snowflake account through the `apps/loom-migrate`
 * reader, using a saved Loom connection.
 *
 * The reader speaks Snowflake's SQL REST API, which takes a token and no
 * password. For a `key-pair` connection the Console signs a short-lived JWT
 * here, so the private key stays in this process and only the JWT is sent on.
 *
 * Contract (ops, params, response shapes): `apps/loom-migrate/README.md`.
 */
import { createHash, createPrivateKey, createPublicKey, sign, type KeyObject } from 'node:crypto';

import { loadConnection, type LoomConnection } from '@/lib/azure/connections-store';
import { getKeyVaultSecretValue } from '@/lib/azure/kv-secrets-client';
import { normalizeSnowflakeAccount } from '@/lib/azure/snowflake-adf';
import {
  callSnowflakeReader, enumerateEstate, type EnumerateResult,
} from './migrate-client';

export const SNOWFLAKE_OPS = [
  'databases', 'schemas', 'tables', 'describe', 'routines', 'definition', 'warehouses',
  'roles', 'grants', 'policies', 'tags', 'dependencies', 'accessHistory', 'query',
] as const;
export type SnowflakeOp = (typeof SNOWFLAKE_OPS)[number];

/** The only request fields forwarded to the reader as op params. */
export const SNOWFLAKE_PARAMS = [
  'database', 'schema', 'table', 'name', 'objectType', 'argTypes', 'role', 'sql', 'days', 'maxRows',
] as const;

/** JWT lifetime. Snowflake accepts at most one hour. */
export const JWT_LIFETIME_SECONDS = 600;

export type SnowflakeBrowseResult =
  | { kind: 'not-found' }
  | { kind: 'gate'; missing: string[]; message: string }
  | { kind: 'reader'; status: number; body: Record<string, unknown> };

/** A stored PEM whose line breaks were lost (or typed as `\n`) still parses. */
function normalizePem(raw: string): string {
  const text = raw.replace(/\\n/g, '\n').trim();
  const match = /^-----BEGIN ([A-Z ]+)-----([A-Za-z0-9+/=\s]+)-----END \1-----$/.exec(text);
  if (!match) return text;
  const body = match[2].replace(/\s+/g, '').replace(/(.{64})/g, '$1\n').replace(/\n$/, '');
  return `-----BEGIN ${match[1]}-----\n${body}\n-----END ${match[1]}-----\n`;
}

/** The RSA private key, or null when the secret is not an unencrypted RSA PEM. */
function rsaKey(pem: string): KeyObject | null {
  try {
    const key = createPrivateKey(normalizePem(pem));
    return key.asymmetricKeyType === 'rsa' ? key : null;
  } catch {
    // The parser's message can describe the input, which is the private key.
    return null;
  }
}

const segment = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url');

/**
 * Snowflake key-pair JWT (RS256). `account` is the account identifier; for a
 * locator such as `xy12345.us-east-1` the region is not part of the claim.
 */
export function mintSnowflakeJwt(
  account: string,
  user: string,
  key: KeyObject,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): string {
  const spki = createPublicKey(key).export({ type: 'spki', format: 'der' });
  const fingerprint = `SHA256:${createHash('sha256').update(spki).digest('base64')}`;
  const subject = `${account.split('.')[0].toUpperCase()}.${user.toUpperCase()}`;
  const signing = `${segment({ alg: 'RS256', typ: 'JWT' })}.${segment({
    iss: `${subject}.${fingerprint}`,
    sub: subject,
    iat: nowSeconds,
    exp: nowSeconds + JWT_LIFETIME_SECONDS,
  })}`;
  return `${signing}.${sign('RSA-SHA256', Buffer.from(signing), key).toString('base64url')}`;
}

/**
 * The SQL API matches names exactly. An unquoted Snowflake name is upper case,
 * so a bare one is upper-cased; wrap it in double quotes to keep its case.
 */
function exactName(raw: string | undefined): string {
  const value = (raw || '').trim();
  if (value.length > 1 && value.startsWith('"') && value.endsWith('"')) return value.slice(1, -1);
  return /^[A-Za-z_][A-Za-z0-9_$]*$/.test(value) ? value.toUpperCase() : value;
}

type Gate = { kind: 'gate'; missing: string[]; message: string };

function gate(missing: string[], message: string): Gate {
  return { kind: 'gate', missing, message };
}

function connectionGate(conn: LoomConnection): Gate | null {
  if (conn.type !== 'snowflake') {
    return gate(['snowflake-connection'], `Connection "${conn.name}" is not a Snowflake connection. Pick a Snowflake connection.`);
  }
  if (conn.authMethod !== 'key-pair') {
    return gate(
      ['key-pair'],
      `Connection "${conn.name}" signs in with a password, and Snowflake's SQL REST API does not accept one. ` +
        'Create a Snowflake connection with the key pair sign-in: register the public key on the Snowflake user ' +
        '(ALTER USER <user> SET RSA_PUBLIC_KEY=...) and save the private key on the connection.',
    );
  }
  const missing: string[] = [];
  if (!/^[A-Za-z0-9_.-]+$/.test(normalizeSnowflakeAccount(conn.host))) missing.push('account identifier');
  if (!conn.username?.trim()) missing.push('user');
  if (!conn.secretRef) missing.push('private key');
  if (!missing.length) return null;
  return gate(missing, `Snowflake connection "${conn.name}" needs a valid ${missing.join(', ')}. Edit the connection.`);
}

export type OpenedConnection =
  | { kind: 'not-found' }
  | { kind: 'gate'; missing: string[]; message: string }
  | { kind: 'open'; name: string; connection: Record<string, string> };

/**
 * Open the caller's own connection and sign a short-lived bearer for it.
 *
 * `ownerId` is the partition the connection store files connections under (the
 * signed-in user's object id), so a connection saved by anyone else, in this
 * tenant or another, is simply not found.
 */
export async function openSnowflakeConnection(ownerId: string, connectionId: string): Promise<OpenedConnection> {
  const conn = await loadConnection(ownerId, connectionId);
  if (!conn) return { kind: 'not-found' };
  const blocked = connectionGate(conn);
  if (blocked) return blocked;

  const key = rsaKey(await getKeyVaultSecretValue(conn.secretRef as string, 'connection-secret'));
  if (!key) {
    return gate(
      ['private key'],
      `The secret saved for connection "${conn.name}" could not be read as an unencrypted RSA private key in PEM form. ` +
        'Passphrase-protected keys are not supported. Save an unencrypted PKCS#8 key on the connection.',
    );
  }

  const account = normalizeSnowflakeAccount(conn.host);
  const connection: Record<string, string> = {
    // Host names take a hyphen where the account name has an underscore.
    host: `https://${account.replace(/_/g, '-').toLowerCase()}.snowflakecomputing.com`,
    token: mintSnowflakeJwt(account, exactName(conn.username), key),
    tokenType: 'KEYPAIR_JWT',
  };
  for (const field of ['database', 'warehouse', 'role'] as const) {
    const value = exactName(conn[field]);
    if (value) connection[field] = value;
  }
  return { kind: 'open', name: conn.name, connection };
}

/** Run one read op over the caller's own connection. */
export async function runSnowflakeOp(
  ownerId: string,
  connectionId: string,
  op: SnowflakeOp,
  params: Record<string, unknown>,
): Promise<SnowflakeBrowseResult> {
  const opened = await openSnowflakeConnection(ownerId, connectionId);
  if (opened.kind !== 'open') return opened;
  const { status, body } = await callSnowflakeReader({ op, connection: opened.connection, params });
  return { kind: 'reader', status, body };
}

export type SnowflakeEnumerateResult =
  | { kind: 'not-found' }
  | { kind: 'gate'; missing: string[]; message: string }
  | { kind: 'enumerated'; result: EnumerateResult };

/**
 * Enumerate one database of the account behind the caller's own connection.
 * `database` overrides the connection's and is read the same way: upper-cased
 * unless it is written in double quotes.
 */
export async function enumerateSnowflake(
  ownerId: string,
  connectionId: string,
  database?: string,
): Promise<SnowflakeEnumerateResult> {
  const opened = await openSnowflakeConnection(ownerId, connectionId);
  if (opened.kind !== 'open') return opened;
  const catalog = exactName(database) || opened.connection.database || '';
  if (!catalog) {
    return {
      kind: 'gate',
      missing: ['database'],
      message: `Connection "${opened.name}" names no database. Type a database name, or add one to the connection.`,
    };
  }
  const result = await enumerateEstate('snowflake', { ...opened.connection, catalog });
  return { kind: 'enumerated', result };
}
