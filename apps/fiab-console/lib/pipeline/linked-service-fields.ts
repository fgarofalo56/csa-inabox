/**
 * The `typeProperties` of a linked service from the fields of a form. Every form
 * that creates or tests one uses this. A secret goes out as a SecureString, but
 * for the types in `JOINED` the documentation has that field only as a key vault
 * reference: there the password or key belongs inside the plain connection
 * string. So the form has its own masked field, and the value is added here,
 * just before the request. Callers send the result and do not keep it.
 */
import { connectionSettings, plainText } from '@/lib/api/linked-service-login';

export interface FilledField { key: string; value: unknown; secret?: boolean }

/** Per type, the setting that is part of its connection string. */
const JOINED: ReadonlyMap<string, 'Password' | 'AccountKey'> = new Map([
  ['azuresqldatabase', 'Password'], ['azuresqldw', 'Password'], ['azurepostgresql', 'Password'], ['azureblobstorage', 'AccountKey'],
]);

/** The value as ADO.NET reads it (SqlClient and Npgsql): quoted when it has more than plain characters, with the quote in it doubled. */
function quoted(value: string): string {
  if (/^[^\s;"'=]+$/.test(value)) return value;
  return value.includes('"') && !value.includes("'") ? `'${value}'` : `"${value.replaceAll('"', '""')}"`;
}

/**
 * The connection string with this password or key. Throws, without the value in
 * the message, when Loom cannot add exactly that one setting.
 */
function withLogin(line: string, name: 'Password' | 'AccountKey', value: string): string {
  const what = name === 'Password' ? 'password' : 'account key';
  let before: Map<string, string>;
  try {
    before = connectionSettings(line);
  } catch (e) {
    throw new Error(`${(e as Error).message.replace(', so it needs the Scale role.', '')}, so Loom cannot add the ${what} to it. Nothing was sent.`);
  }
  if (['password', 'accountkey', 'sharedaccesssignature'].some((k) => before.has(k))) {
    throw new Error(`The connection string already has a password or key. Remove it there and give the ${what} only in its own field. Nothing was sent.`);
  }
  // A storage connection string has no quotes, and a key is base64.
  if (name === 'AccountKey' && !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    throw new Error('The account key may only have letters, digits, "+" and "/", with "=" at the end. Nothing was sent.');
  }
  const joined = `${line.trimEnd().replace(/;$/, '')};${name}=${name === 'Password' ? quoted(value) : value}`;
  let after: Map<string, string> | null = null;
  try { after = connectionSettings(joined); } catch { /* refused below */ }
  const same = after?.size === before.size + 1 && after.get(name.toLowerCase()) === value && [...before].every(([k, v]) => after!.get(k) === v);
  // The service reads "@{" in a text as an expression.
  if (!same || plainText(joined) === null) {
    throw new Error(`Loom cannot add the ${what} to the connection string: one of them has "@{" or a control character. Nothing was sent.`);
  }
  return joined;
}

/** What the service gets for these filled in fields. Throws with a text for the user when they do not fit together. */
export function typePropertiesOf(type: string, fields: readonly FilledField[]): Record<string, unknown> {
  const name = JOINED.get(type.trim().toLowerCase());
  const at = (key: string) => fields.find((f) => f.key.toLowerCase() === key && typeof f.value === 'string' && f.value.trim());
  const line = name && at('connectionstring');
  const login = name && at(name.toLowerCase());
  return Object.fromEntries(fields.flatMap((f): [string, unknown][] => {
    if (name && line && login && f === login) return [];
    if (name && line && login && f === line) return [[f.key, withLogin(String(line.value), name, String(login.value))]];
    return [[f.key, f.secret ? { type: 'SecureString', value: String(f.value) } : f.value]];
  }));
}
