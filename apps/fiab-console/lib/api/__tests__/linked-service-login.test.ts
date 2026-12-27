/**
 * A linked service signs in with one complete login of its own, or it needs the
 * Scale role. The rows are written out from the documentation, so that a login
 * added to the code alone is red here.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/app/api/lakehouse/_lib/storage-read', () => ({ admitStorageRead: async () => undefined }));

import { checkParts } from '@/lib/api/pipeline-parts';
import { storageHasOwnKey } from '@/lib/api/linked-service-login';

/** Settings with a login, and `line:` for the parts of a connection string. */
const FIELDS = {
  userName: 'u', user: 'u', password: 'x', privateKey: 'k', privateKeyPassphrase: 'x', accountKey: 'k', sasUri: 'https://a.example/?sv=1&sig=s', sasToken: '?sig=s',
  servicePrincipalId: 'i', servicePrincipalKey: 'k', servicePrincipalCredentialType: 'ServicePrincipalKey', servicePrincipalCredential: 'k', tenant: 't',
  'line:User ID': 'u', 'line:Password': 'x', 'line:AccountKey': 'k', 'line:SharedAccessSignature': 'sig=s',
} as const;
type Field = keyof typeof FIELDS;
const NAMES = Object.keys(FIELDS) as Field[];

const PRINCIPAL: Field[] = ['servicePrincipalId', 'servicePrincipalKey', 'tenant'];
const TYPED: Field[] = ['servicePrincipalId', 'servicePrincipalCredentialType', 'servicePrincipalCredential', 'tenant'];
const LINE: Field[][] = [['line:User ID', 'line:Password'], ['line:User ID', 'password']];
interface Row { type: string; page: string; address: string; auth: Record<string, Field[][]>; line: Record<string, Field[][]> }
const sql = (type: string, page: string): Row => ({
  type, page, address: 'server',
  auth: { SQL: [['userName', 'password']], ServicePrincipal: [TYPED, ['servicePrincipalId', 'servicePrincipalCredential', 'tenant']] }, line: { SQL: LINE, ServicePrincipal: [PRINCIPAL] },
});
/** The key of `auth` and `line` is the `authenticationType` of the login; '' when the type has none. `page` is below learn.microsoft.com/azure/data-factory. */
const ROWS: Row[] = [
  sql('AzureSqlDatabase', 'connector-azure-sql-database'), sql('AzureSqlDW', 'connector-azure-sql-data-warehouse'), sql('AzureSqlMI', 'connector-azure-sql-managed-instance'),
  { type: 'SqlServer', page: 'connector-sql-server', address: 'server', auth: { SQL: [['userName', 'password']] }, line: { SQL: LINE } },
  { type: 'AzurePostgreSql', page: 'connector-azure-database-for-postgresql', address: 'server', auth: { Basic: [['userName', 'password']], ServicePrincipal: [['userName', 'servicePrincipalCredentialType', ...PRINCIPAL]] }, line: { '': LINE } },
  { type: 'PostgreSql', page: 'connector-postgresql-legacy', address: 'server', auth: {}, line: { '': LINE } },
  { type: 'PostgreSqlV2', page: 'connector-postgresql', address: 'server', auth: { Basic: [['userName', 'password']] }, line: {} },
  { type: 'AzureMySql', page: 'connector-azure-database-for-mysql', address: 'server', auth: {}, line: { '': LINE } },
  { type: 'MySql', page: 'connector-mysql', address: 'server', auth: { '': [['userName', 'password']] }, line: { '': LINE } },
  { type: 'Snowflake', page: 'connector-snowflake-legacy', address: 'accountIdentifier', auth: { Basic: [['user', 'password']], KeyPair: [['user', 'privateKey'], ['user', 'privateKey', 'privateKeyPassphrase']] }, line: { Basic: LINE } },
  { type: 'SnowflakeV2', page: 'connector-snowflake', address: 'accountIdentifier', auth: { Basic: [['user', 'password']], KeyPair: [['user', 'privateKey'], ['user', 'privateKey', 'privateKeyPassphrase']] }, line: {} },
  { type: 'Oracle', page: 'connector-oracle', address: 'server', auth: { Basic: [['userName', 'password']] }, line: { '': LINE } },
  { type: 'CosmosDb', page: 'connector-azure-cosmos-db', address: 'accountEndpoint', auth: { '': [['accountKey'], TYPED] }, line: { '': [['line:AccountKey'], ['accountKey']] } },
  { type: 'AzureBlobFS', page: 'connector-azure-data-lake-storage', address: 'url', auth: { '': [['accountKey'], ['sasUri'], PRINCIPAL, TYPED] }, line: {} },
  { type: 'AzureBlobStorage', page: 'connector-azure-blob-storage', address: 'serviceEndpoint', auth: { '': [PRINCIPAL, TYPED] }, line: { '': [['line:AccountKey'], ['accountKey']] } },
];

/** A linked service that fills in these login settings, next to an address or in and next to a connection string. */
function service(row: Row, shape: 'auth' | 'line', fields: readonly Field[], over: Partial<Record<Field, string>> = {}): object {
  const value = (f: Field) => over[f] ?? FIELDS[f];
  const line = fields.filter((f) => f.startsWith('line:')).map((f) => `${f.slice(5)}=${value(f)};`).join('');
  return {
    ...(shape === 'line' ? { connectionString: `Database=d;${line}` } : { [row.address]: 'https://a.example', ...(line ? { connectionString: `Database=d;${line}` } : {}) }),
    ...Object.fromEntries(fields.filter((f) => !f.startsWith('line:')).map((f) => [f, value(f)])),
  };
}
function has(row: Row, typeProperties: object, stored = false): boolean {
  // A storage service without a key of its own is allowed, and its folders are checked.
  if (row.type.startsWith('AzureBlob')) {
    try { return storageHasOwnKey({ type: row.type, typeProperties }); } catch { return false; }
  }
  try { checkParts('linkedservice', { type: row.type, typeProperties }, stored); return true; } catch { return false; }
}
const keyOf = (fields: readonly Field[]) => [...fields].sort().join('+');
const listed = (row: Row, shape: 'auth' | 'line') => Object.values(row[shape]).flat();

describe.each(ROWS)('$type ($page)', (row) => {
  it.each(['auth', 'line'] as const)('a login setting alone, every pair, and every login with one more or one less (%s)', (shape) => {
    const complete = new Set(listed(row, shape).map(keyOf));
    const tried = new Map<string, Field[]>([['', []]]);
    const add = (f: Field[]) => tried.set(keyOf([...new Set(f)]), [...new Set(f)]);
    for (const a of NAMES) for (const b of NAMES) add([a, b]);
    for (const login of listed(row, shape)) {
      add(login);
      for (const f of NAMES) { add([...login, f]); add(login.filter((g) => g !== f)); }
    }
    const accepted = [...tried].filter(([, fields]) => has(row, service(row, shape, fields))).map(([key]) => key);
    // Red for a login that is not in the row, and for one of the row that is refused.
    expect(accepted.sort()).toEqual([...complete].sort());
    expect(tried.size).toBeGreaterThanOrEqual(NAMES.length * (NAMES.length + 1) / 2 + 1);
  });
  it('an empty value is no value', () => {
    for (const shape of ['auth', 'line'] as const) for (const login of listed(row, shape)) for (const f of login) {
      // An optional setting: the rest is a login by itself.
      if (listed(row, shape).some((l) => keyOf(l) === keyOf(login.filter((g) => g !== f)))) continue;
      for (const empty of ['', '  ', ...(f.startsWith('line:') ? ['""'] : ['***'])]) {
        // A mask counts in what the service returns, and not in a request.
        if (row.type.startsWith('AzureBlob') && empty === '***') continue;
        expect([keyOf(login), f, empty, has(row, service(row, shape, login, { [f]: empty }))]).toEqual([keyOf(login), f, empty, false]);
      }
    }
  });
  it('an authentication type goes with its own login only', () => {
    if (row.type.startsWith('AzureBlob')) return;
    const names = ['SQL', 'Basic', 'KeyPair', 'ServicePrincipal', 'AccountKey', 'SystemAssignedManagedIdentity', 'UserAssignedManagedIdentity', 'Windows'];
    for (const shape of ['auth', 'line'] as const) for (const [auth, logins] of Object.entries(row[shape])) for (const login of logins) {
      const accepted = names.filter((authenticationType) => has(row, { ...service(row, shape, login), authenticationType }));
      expect([keyOf(login), accepted]).toEqual([keyOf(login), auth ? [auth] : []]);
    }
  });
  it('a login needs an address', () => {
    for (const login of listed(row, 'auth')) {
      const { [row.address]: address, ...rest } = service(row, 'auth', login) as Record<string, unknown>;
      expect(address).toBeDefined();
      // A signed address has its own.
      expect([keyOf(login), has(row, rest)]).toEqual([keyOf(login), keyOf(login) === 'sasUri']);
    }
  });
  it('a login next to the address of the other shape is refused', () => {
    for (const login of listed(row, 'line')) expect(has(row, { ...service(row, 'line', login), [row.address]: 'https://a.example' })).toBe(false);
  });
});

describe('a stored linked service', () => {
  const [db] = ROWS;
  const stored = (typeProperties: object, row = db) => has(row, typeProperties, true);
  it('hides the secret, and names who signs in', () => {
    expect(stored({ connectionString: 'Server=s;User ID=u', encryptedCredential: 'x' })).toBe(true);
    expect(stored({ server: 's', userName: 'u', password: { type: 'SecureString' } })).toBe(true);
    // Without a name it can be the identity of the factory.
    expect(stored({ connectionString: 'Server=s', encryptedCredential: 'x' })).toBe(false);
    expect(stored({ server: 's', encryptedCredential: 'x' })).toBe(false);
    expect(stored({ server: 's', password: '***' })).toBe(false);
  });
  it('a connection string that is a secret as a whole counts only for a type that cannot sign in with an identity', () => {
    // Breaking inputs: count it for a database of Azure; count it for none.
    const plain = ['Snowflake', 'PostgreSql', 'AzureMySql', 'MySql', 'Oracle'];
    const secret = (row: Row) => {
      const { connectionString: value } = service(row, 'line', listed(row, 'line')[0]) as { connectionString: string };
      return { connectionString: { type: 'SecureString', value } };
    };
    const rows = ROWS.filter((r) => listed(r, 'line').length);
    expect(rows.length).toBe(12);
    for (const p of [{ connectionString: '**********' }, { connectionString: '**********', encryptedCredential: 'x' }, { connectionString: { type: 'SecureString' } }]) {
      expect(rows.filter((r) => stored(p, r)).map((r) => r.type).sort()).toEqual([...plain].sort());
    }
    expect(rows.filter((r) => has(r, secret(r))).map((r) => r.type).sort()).toEqual([...plain].sort());
    // The refusal says what to do, and the same login in two fields is accepted.
    for (const r of rows.filter((x) => !plain.includes(x.type))) {
      expect(() => checkParts('linkedservice', { type: r.type, typeProperties: secret(r) }, false)).toThrow(/Send the connection string as plain text, with its password or key/);
      const split = listed(r, 'line').find((l) => l.includes('password') || l.includes('accountKey'))!;
      expect([r.type, has(r, service(r, 'line', split))]).toEqual([r.type, true]);
    }
  });
  it('a hidden secret with nothing else is no login of a type that can sign in with an identity', () => {
    const hidden = (type: string, more: object = {}) => stored({ encryptedCredential: 'x', ...more }, ROWS.find((r) => r.type === type)!);
    expect([hidden('AzureBlobStorage'), hidden('AzureBlobFS'), hidden('CosmosDb')]).toEqual([false, false, false]);
    expect(hidden('AzureBlobFS', { url: 'https://a.example' })).toBe(true);
    expect(hidden('CosmosDb', { accountEndpoint: 'https://a.example' })).toBe(true);
  });
  it('a certificate and a signature without a signature are no login', () => {
    const [cosmos, lake] = ['CosmosDb', 'AzureBlobFS'].map((t) => ROWS.find((r) => r.type === t)!);
    expect(has(cosmos, service(cosmos, 'auth', TYPED, { servicePrincipalCredentialType: 'ServicePrincipalCert' }))).toBe(false);
    expect(has(lake, service(lake, 'auth', ['sasUri'], { sasUri: 'https://a.example/?sv=1' }))).toBe(false);
    expect(has(lake, { url: 'https://a.example', accountKey: 'k', somethingNew: 1 })).toBe(false);
  });
});
