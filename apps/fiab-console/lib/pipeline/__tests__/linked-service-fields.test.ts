/**
 * A password or key from its own field becomes one setting of the connection
 * string, exactly as entered, or nothing is sent. Loom does not show it again.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/app/api/lakehouse/_lib/storage-read', () => ({ admitStorageRead: async () => undefined }));

import { connectionSettings, withoutLineSecrets, withoutSecretsOf } from '@/lib/api/linked-service-login';
import { checkParts } from '@/lib/api/pipeline-parts';
import { typePropertiesOf } from '../linked-service-fields';

const SQL = 'Server=tcp:s,1433;Database=d;User ID=u';
const POSTGRES = 'host=h;port=5432;database=d;user=u;sslmode=require';
const BLOB = 'DefaultEndpointsProtocol=https;AccountName=a';
const KEY = 'QUJD+/8=';
const join = (type: string, connectionString: string, value: string) => typePropertiesOf(type, [
  { key: 'connectionString', value: connectionString }, { key: type === 'AzureBlobStorage' ? 'accountKey' : 'password', value, secret: true },
]);

describe('the password or key of a linked service', () => {
  it.each([
    ['AzureSqlDatabase', SQL, 'Password'], ['AzureSqlDW', SQL, 'Password'], ['AzurePostgreSql', POSTGRES, 'Password'],
  ])('%s: one plain connection string, quoted as the provider reads it', (type, line, name) => {
    for (const [value, written] of [
      ['plain', 'plain'], ['p@ss{1}', 'p@ss{1}'], ['a;b', '"a;b"'], ['a"b', `'a"b'`], ["a'b", `"a'b"`], [`a;b'c"d`, `"a;b'c""d"`], ['a=b', '"a=b"'], ['=', '"="'],
      [' a b ', '" a b "'], ['""', `'""'`], ['x;Integrated Security=True', '"x;Integrated Security=True"'], ['x";Server=other;"', `'x";Server=other;"'`],
    ]) {
      const sent = join(type, line, value);
      expect(sent).toEqual({ connectionString: `${line};${name}=${written}` });
      expect(Object.fromEntries(connectionSettings(String(sent.connectionString)))).toEqual({ ...Object.fromEntries(connectionSettings(line)), password: value });
      // The rules for a linked service accept it as a login of its own.
      expect(() => checkParts('linkedservice', { type, typeProperties: sent }, false)).not.toThrow();
    }
    expect(join(type, `${line}; `, 'x')).toEqual({ connectionString: `${line};${name}=x` });
  });

  it('Blob storage: the account key without quotes, and only base64', () => {
    const sent = join('AzureBlobStorage', BLOB, KEY);
    expect(sent).toEqual({ connectionString: `${BLOB};AccountKey=${KEY}` });
    expect(() => checkParts('linkedservice', { type: 'AzureBlobStorage', typeProperties: sent }, false)).not.toThrow();
    for (const bad of ['a;BlobEndpoint=https://x.example', 'a b', '"QUJD"', 'a=b', "a'", ` ${KEY}`]) {
      expect(() => join('AzureBlobStorage', BLOB, bad)).toThrow(/may only have letters.*Nothing was sent/);
    }
  });

  it('says why instead of sending, and never repeats the value', () => {
    const refuses = (line: string, value: string, why: RegExp, type = 'AzureSqlDatabase') => {
      let text = '';
      try { join(type, line, value); } catch (e) { text = (e as Error).message; }
      expect(text).toMatch(why);
      expect(text).not.toContain(value);
    };
    for (const has of ['Password=old', 'pwd=old', 'Password=', 'AccountKey=old']) refuses(`${SQL};${has}`, 'new-value', /already has a password or key/);
    refuses(`${BLOB};SharedAccessSignature=sig`, KEY, /already has a password or key/, 'AzureBlobStorage');
    refuses(`${SQL};Something New=1`, 'new-value', /sets "Something New", so Loom cannot add the password/);
    refuses(`${SQL};Integrated Security=True`, 'new-value', /signs in with an identity, so Loom cannot add/);
    refuses(`${SQL};Database="open`, 'new-value', /so Loom cannot add/);
    for (const value of ['a@{b}', 'line\nbreak']) refuses(SQL, value, /"@\{" or a control character/);
  });

  it('other types, and services without a connection string, keep the field as a SecureString', () => {
    const secret = { type: 'SecureString', value: 'x' };
    expect(typePropertiesOf('CosmosDb', [{ key: 'connectionString', value: 'AccountEndpoint=https://c.example;Database=d' }, { key: 'accountKey', value: 'x', secret: true }]))
      .toEqual({ connectionString: 'AccountEndpoint=https://c.example;Database=d', accountKey: secret });
    expect(typePropertiesOf('AzurePostgreSql', [{ key: 'server', value: 's' }, { key: 'password', value: 'x', secret: true }])).toEqual({ server: 's', password: secret });
    expect(typePropertiesOf('AzureSqlDatabase', [{ key: 'connectionString', value: SQL }])).toEqual({ connectionString: SQL });
    expect(typePropertiesOf('AzureDatabricks', [{ key: 'domain', value: 'd' }, { key: 'accessToken', value: 'x', secret: true }])).toEqual({ domain: 'd', accessToken: secret });
  });
});

describe('what Loom shows of a linked service', () => {
  const shown = (connectionString: unknown) => (withoutLineSecrets({ name: 'n', properties: { type: 'T', typeProperties: { connectionString, encryptedCredential: 'e' } } }));
  const of = (connectionString: unknown) => ({ name: 'n', properties: { type: 'T', typeProperties: { connectionString, encryptedCredential: 'e' } } });
  it('has the connection string without its password or key', () => {
    for (const [line, rest] of [
      [`${SQL};Password="a;b'c""d";Encrypt=True`, `${SQL};Encrypt=True`], [`pwd=x;${POSTGRES}`, POSTGRES], [`${BLOB};AccountKey=${KEY}`, BLOB],
      ['BlobEndpoint=https://a.example;SharedAccessSignature=sv=1&sig=s', 'BlobEndpoint=https://a.example'],
    ]) expect(shown(line)).toEqual(of(rest));
    // Nothing to hide: as it is.
    for (const line of [SQL, `${SQL};Something New=1`, 'mongodb://h.example/db']) expect(shown(line)).toEqual(of(line));
    expect(withoutLineSecrets({ name: 'n' })).toEqual({ name: 'n' });
  });
  it('hides one that it cannot read and that may have a secret', () => {
    for (const line of [`${SQL};Something New=1;Password=x`, 'mongodb://u:x@h.example/db', 'jdbc:snowflake://a.example/?user=u&password=x&db=d']) {
      expect(shown(line)).toEqual(of({ type: 'SecureString' }));
    }
  });
  it('and an error text has no secret of the request', () => {
    const line = `${SQL};Password="a;""b"`;
    const clean = (message: string, typeProperties: object) => withoutSecretsOf(message, { type: 'T', typeProperties });
    expect(clean(`failed 400: value ${line} is bad`, { connectionString: line })).toBe('failed 400: value *** is bad');
    expect(clean(`failed 400: ${JSON.stringify({ v: line })}`, { connectionString: line })).toBe('failed 400: {"v":"***"}');
    expect(clean('failed near a;"b here', { connectionString: line })).toBe('failed near *** here');
    expect(clean('failed for tok-1 on host', { accessToken: { type: 'SecureString', value: 'tok-1' }, domain: 'host' })).toBe('failed for *** on host');
    expect(clean('failed 404', { connectionString: SQL })).toBe('failed 404');
  });
});
