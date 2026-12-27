/**
 * With which login of its own a linked service of Synapse or Data Factory signs
 * in. A service without a complete one can sign in with the identity of the
 * workspace or factory, so `LOGINS` lists per type the logins that count, and
 * everything else is no login.
 */
import { isObj, read, settingsOf, text, UnclearDefinition, type Obj } from '@/lib/api/definition-values';

/** What the service returns in place of a secret. Some versions return a SecureString without a value. */
const MASKED = /^\*+$/;
/** The text of a setting that is plain text, also inside a SecureString. Null for an expression, a key vault secret or another object. */
export function plainText(value: unknown): string | null {
  const v = isObj(value) && text(read(value, 'type')).toLowerCase() === 'securestring' ? read(value, 'value') ?? '***' : value;
  if (v === undefined || v === null) return '';
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  // The service reads `@name` and `@{...}` as an expression. A password or a login may have an "@" inside.
  return typeof v === 'string' && !v.trimStart().startsWith('@') && !v.includes('@{') ? v : null;
}
/** True when a key or password is there: plain text that is more than blanks. */
export const hasSecret = (settings: unknown, key: string): boolean => !!plainText(read(settings, key))?.trim();

const CONNECTION_KEYS: ReadonlyMap<string, string> = new Map(Object.entries({
  server: 'server', datasource: 'server', address: 'server', addr: 'server', networkaddress: 'server', host: 'server', port: 'port',
  database: 'database', initialcatalog: 'database', db: 'database', schema: 'schema', warehouse: 'warehouse', role: 'role', sid: 'sid', servicename: 'servicename',
  userid: 'user', uid: 'user', user: 'user', username: 'user', password: 'password', pwd: 'password',
  accountendpoint: 'server', accountkey: 'accountkey', sharedaccesssignature: 'sharedaccesssignature',
  defaultendpointsprotocol: 'protocol', accountname: 'account', endpointsuffix: 'suffix', blobendpoint: 'server',
  integratedsecurity: 'integratedsecurity', trustedconnection: 'integratedsecurity', persistsecurityinfo: 'persistsecurityinfo',
  encrypt: 'encrypt', trustservercertificate: 'trustservercertificate', hostnameincertificate: 'hostnameincertificate',
  sslmode: 'sslmode', usesystemtruststore: 'usesystemtruststore', encryptionmethod: 'encryptionmethod', validateservercertificate: 'validateservercertificate',
  cryptoprotocolversion: 'cryptoprotocolversion', connectiontimeout: 'timeout', connecttimeout: 'timeout', timeout: 'timeout', commandtimeout: 'commandtimeout',
  multipleactiveresultsets: 'mars', pooling: 'pooling', maxpoolsize: 'maxpoolsize', minpoolsize: 'minpoolsize', applicationname: 'applicationname',
  applicationintent: 'applicationintent', packetsize: 'packetsize',
}));

/**
 * The settings of a connection string, `key=value;`, with the text of each.
 * Throws for a key that is not known or is there twice, and for a sign-in with
 * the identity that runs it.
 */
function partsOfLine(line: string): Map<string, { value: string; written: string }> {
  const unclear = (why: string) => new UnclearDefinition(`The connection string of this linked service ${why}, so it needs the Scale role.`);
  const jdbc = /^\s*jdbc:snowflake:\/\/[\w.-]+\/?\?(.*)$/is.exec(line);
  const [rest, end] = jdbc ? [jdbc[1], '&'] : [line, ';'];
  const found = new Map<string, { value: string; written: string }>();
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f]/.test(rest)) throw unclear('has a control character');
  for (let i = 0; i < rest.length;) {
    if (rest[i] === end || rest[i] === ' ') { i += 1; continue; }
    const start = i;
    const eq = rest.indexOf('=', i);
    if (eq < 0 || rest[eq + 1] === '=') throw unclear('has a part that Loom cannot read');
    const name = rest.slice(i, eq).trim();
    const key = CONNECTION_KEYS.get(name.toLowerCase().replace(/[\s_]/g, ''));
    if (!key) throw unclear(`sets "${name.slice(0, 60)}"`);
    if (found.has(key)) throw unclear(`sets "${name}" twice`);
    i = eq + 1;
    while (rest[i] === ' ') i += 1;
    let value = '';
    const quote = rest[i];
    if (quote === '"' || quote === "'") {
      for (i += 1; rest[i] !== quote || rest[i + 1] === quote; i += rest[i] === quote ? 2 : 1) {
        if (i >= rest.length) throw unclear('has a text without an end');
        value += rest[i];
      }
      i += 1;
      while (rest[i] === ' ') i += 1;
      if (i < rest.length && rest[i] !== end) throw unclear('has a part that Loom cannot read');
    } else {
      const stop = rest.indexOf(end, i);
      value = rest.slice(i, stop < 0 ? rest.length : stop).trim();
      i = stop < 0 ? rest.length : stop;
    }
    if (key === 'integratedsecurity' && !/^(false|no)$/i.test(value)) throw unclear('signs in with an identity');
    found.set(key, { value, written: rest.slice(start, i).trim() });
  }
  return found;
}
/** The settings of a connection string without their texts. Throws as above. */
export const connectionSettings = (line: string): Map<string, string> => new Map([...partsOfLine(line)].map(([k, v]) => [k, v.value]));

const LINE_SECRETS = ['password', 'accountkey', 'sharedaccesssignature'];
/** Words that a connection string Loom cannot read may have next to a secret, or a login in an address. */
const MAY_HOLD_SECRET = /pass|pwd|key|secret|token|signature|sig=|:\/\/[^/]*@/i;

/**
 * A linked service as Loom shows it: the connection string has no password or
 * key, whatever the service returned. One that Loom cannot read and that may
 * have a secret looks like one that is hidden as a whole.
 */
export function withoutLineSecrets<T>(service: T): T {
  const properties = isObj(service) ? service.properties : undefined;
  const p = isObj(properties) ? properties.typeProperties : undefined;
  if (!isObj(service) || !isObj(properties) || !isObj(p)) return service;
  const shown = (line: string): unknown => {
    try {
      const parts = partsOfLine(line);
      if (!LINE_SECRETS.some((k) => parts.has(k))) return line;
      if (!/^\s*jdbc:/i.test(line)) return [...parts].filter(([k]) => !LINE_SECRETS.includes(k)).map(([, v]) => v.written).join(';');
    } catch {
      if (!MAY_HOLD_SECRET.test(line)) return line;
    }
    return { type: 'SecureString' };
  };
  const typeProperties = Object.fromEntries(Object.entries(p).map(([k, v]) => [k, k.toLowerCase() === 'connectionstring' && typeof v === 'string' ? shown(v) : v]));
  return { ...service, properties: { ...properties, typeProperties } };
}

/** An error text without the secrets of the request that it is about. The service may repeat what it could not use. */
export function withoutSecretsOf(message: string, properties: unknown): string {
  const p = isObj(properties) ? properties.typeProperties : undefined;
  const secrets: string[] = [];
  for (const [key, v] of Object.entries(isObj(p) ? p : {})) {
    const value = isObj(v) ? v.value : v;
    if (typeof value !== 'string') continue;
    const line = key.toLowerCase() === 'connectionstring';
    if (line || isObj(v) || SECRETS.includes(key.toLowerCase())) secrets.push(value);
    if (!line) continue;
    try {
      const parts = partsOfLine(value);
      for (const k of LINE_SECRETS) secrets.push(parts.get(k)?.written ?? '', parts.get(k)?.value ?? '');
    } catch { /* the whole string is taken out */ }
  }
  return secrets.flatMap((s) => [s, JSON.stringify(s).slice(1, -1)]).filter((s) => s.trim()).sort((a, b) => b.length - a.length)
    .reduce((out, s) => out.replaceAll(s, '***'), message);
}

/** The settings in a request, where a mask is no secret: the service would store the mask. */
export const withoutMasks = (settings: unknown): Obj =>
  Object.fromEntries(Object.entries(isObj(settings) ? settings : {}).map(([k, v]) => [k, MASKED.test(plainText(v) ?? '') ? '' : v]));

/** One way to sign in. Every setting it names must be filled in, and no other login setting may be. */
interface Login {
  /** Its `authenticationType`. Without one here, the type has no such setting. */
  auth?: string;
  /** The setting with the address. A connection string has the address itself. */
  at?: string;
  /** Another address setting that may be there. */
  also?: string;
  own?: readonly string[];
  /** The parts of the login that the connection string has. Absent: there is no connection string. */
  line?: readonly string[];
}

const TYPED_PRINCIPAL = ['serviceprincipalid', 'serviceprincipalcredentialtype', 'serviceprincipalcredential', 'tenant'];
const KEY_PRINCIPAL = ['serviceprincipalid', 'serviceprincipalkey', 'tenant'];
const inLine = (auth?: string): Login[] => [{ auth, line: ['user', 'password'] }, { auth, line: ['user'], own: ['password'] }];
const principal = (at: string): Login[] => [{ at, own: TYPED_PRINCIPAL }, { at, own: KEY_PRINCIPAL }];
const SIGNED: Login = { own: ['sasuri'] };

const SQL: Login[] = [{ auth: 'sql', at: 'server', own: ['username', 'password'] }, ...inLine('sql')];
const SQL_OR_PRINCIPAL: Login[] = [
  ...SQL,
  { auth: 'serviceprincipal', at: 'server', own: TYPED_PRINCIPAL }, { auth: 'serviceprincipal', at: 'server', own: TYPED_PRINCIPAL.filter((k) => k !== 'serviceprincipalcredentialtype') },
  { auth: 'serviceprincipal', line: [], own: KEY_PRINCIPAL },
];
const SNOWFLAKE: Login[] = [
  { auth: 'basic', at: 'accountidentifier', also: 'host', own: ['user', 'password'] }, { auth: 'keypair', at: 'accountidentifier', also: 'host', own: ['user', 'privatekey'] },
  { auth: 'keypair', at: 'accountidentifier', also: 'host', own: ['user', 'privatekey', 'privatekeypassphrase'] },
];

/** The logins of each type that is understood, from the page of its connector in the documentation. */
const LOGINS: ReadonlyMap<string, readonly Login[]> = new Map([
  ['azuresqldatabase', SQL_OR_PRINCIPAL], ['azuresqldw', SQL_OR_PRINCIPAL], ['azuresqlmi', SQL_OR_PRINCIPAL], ['sqlserver', SQL],
  ['azurepostgresql', [
    { auth: 'basic', at: 'server', own: ['username', 'password'] }, ...inLine(),
    { auth: 'serviceprincipal', at: 'server', own: ['username', 'serviceprincipalcredentialtype', ...KEY_PRINCIPAL] },
  ]],
  ['postgresql', inLine()], ['postgresqlv2', [{ auth: 'basic', at: 'server', own: ['username', 'password'] }]],
  ['azuremysql', inLine()], ['mysql', [{ at: 'server', own: ['username', 'password'] }, ...inLine()]],
  ['snowflake', [...SNOWFLAKE, ...inLine('basic')]], ['snowflakev2', SNOWFLAKE],
  ['oracle', [{ auth: 'basic', at: 'server', own: ['username', 'password'] }, ...inLine()]],
  ['cosmosdb', [{ line: ['accountkey'] }, { line: [], own: ['accountkey'] }, { at: 'accountendpoint', own: ['accountkey'] }, { at: 'accountendpoint', own: TYPED_PRINCIPAL }]],
  ['azureblobfs', [{ at: 'url', own: ['accountkey'] }, { ...SIGNED, also: 'url' }, ...principal('url')]],
  ['azureblobstorage', [{ line: ['accountkey'] }, { line: [], own: ['accountkey'] }, SIGNED, ...principal('serviceendpoint')]],
]);
export const hasLogins = (type: string): boolean => LOGINS.has(type.toLowerCase());
/** The types above that cannot sign in with an identity, so a hidden connection string has a login of its own. */
const NO_IDENTITY: ReadonlySet<string> = new Set(['azuremysql', 'mysql', 'oracle', 'postgresql', 'snowflake']);

/** The settings of any login above, and which of them the service hides when it returns them. */
const SECRETS = ['password', 'privatekey', 'privatekeypassphrase', 'accountkey', 'sasuri', 'sastoken', 'serviceprincipalkey', 'serviceprincipalcredential'];
const OWN = [...SECRETS, 'username', 'user', 'serviceprincipalid', 'serviceprincipalcredentialtype', 'tenant'];
const IN_LINE = ['user', 'password', 'accountkey', 'sharedaccesssignature'];
const ADDRESSES = ['server', 'host', 'url', 'serviceendpoint', 'accountendpoint', 'accountidentifier'];

/** The way to sign in that a linked service names, or ''. */
export const loginName = (p: unknown): string =>
  (plainText(read(p, 'authenticationtype')) ?? '').trim().toLowerCase().replaceAll(' ', '').replace('sqlauthentication', 'sql');
/** True when the type can sign in with a login of its own under this name. */
export const isLoginOf = (type: string, name: string): boolean => !!LOGINS.get(type.toLowerCase())?.some((l) => l.auth === name);

/** True when the whole connection string is a secret, on a type where it can also name an identity. */
export function hidesWhoSignsIn(type: string, p: unknown): boolean {
  const line = read(p, 'connectionstring');
  return hasLogins(type) && !NO_IDENTITY.has(type.toLowerCase()) && (isObj(line) || MASKED.test(plainText(line)?.trim() ?? ''));
}

/**
 * True when a linked service of this type has exactly one complete login of its
 * own. In a stored definition `encryptedCredential` stands for the secret that
 * the service hides, next to an address or a name that shows the login. A masked
 * connection string counts for a type that has no sign-in with an identity.
 * Throws for a connection string that Loom cannot read.
 */
export function hasOwnLogin(type: string, p: unknown): boolean {
  const filled = (keys: readonly string[]) => keys.filter((k) => hasSecret(p, k));
  const raw = plainText(read(p, 'connectionstring'))?.trim() ?? '';
  const masked = MASKED.test(raw);
  if (hidesWhoSignsIn(type, p)) return false;
  const parts = raw && !masked ? connectionSettings(raw) : new Map<string, string>();
  const line = IN_LINE.filter((k) => parts.get(k)?.trim());
  const own = filled(OWN);
  const at = filled(ADDRESSES);
  const name = loginName(p);
  const hidden = hasSecret(p, 'encryptedcredential') && (NO_IDENTITY.has(type.toLowerCase()) || [...own, ...at, ...parts.keys()].length > 0);
  const complete = (needs: readonly string[], has: readonly string[]) =>
    has.every((k) => needs.includes(k)) && needs.every((k) => has.includes(k) || (hidden && SECRETS.includes(k)));

  if (own.includes('serviceprincipalcredentialtype') && !/^\s*ServicePrincipalKey\s*$/i.test(plainText(read(p, 'serviceprincipalcredentialtype'))!)) return false;
  const signed = plainText(read(p, 'sasuri'))?.trim() ?? '';
  if (own.includes('sasuri') && !MASKED.test(signed) && !/[?&]sig=[^&\s]/i.test(signed)) return false;
  return (LOGINS.get(type.toLowerCase()) ?? []).some((l) => {
    if (name && l.auth !== name) return false;
    if (!!raw !== !!l.line) return false;
    if (l.line && !masked && !complete(l.line, line)) return false;
    if (l.at && !at.includes(l.at)) return false;
    return at.every((k) => k === l.at || k === l.also) && complete(l.own ?? [], own);
  });
}

const STORAGE_SETTINGS: ReadonlySet<string> = new Set([
  'url', 'serviceendpoint', 'connectionstring', 'accountkey', 'sasuri', 'encryptedcredential', 'accountkind', 'azurecloudtype', 'serviceprincipalid',
  'serviceprincipalkey', 'serviceprincipalcredential', 'serviceprincipalcredentialtype', 'tenant',
]);
/** True when a storage service signs in with a key of its own and sets nothing that Loom does not know. */
export const storageHasOwnKey = (linkedService: unknown): boolean => {
  const p = read(linkedService, 'typeproperties');
  return settingsOf(p).every((n) => STORAGE_SETTINGS.has(n)) && hasOwnLogin(text(read(linkedService, 'type')), p);
};
