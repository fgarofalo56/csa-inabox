/**
 * What a pipeline, data flow, dataset, linked service or trigger of the shared
 * Synapse workspace or Data Factory may consist of when it is saved or run for a
 * caller without the Scale role.
 *
 * Such an object works with the identity of the workspace or factory. So this is
 * a list of what is understood: activity types, and the settings of each. A
 * setting that names data has a check of its own (`lib/api/synapse-references`),
 * and the others cannot name data, an address or an identity. Everything that is
 * not on the list needs the Scale role, also what a later version of the service adds.
 */
import { isObj, read, settingsOf, text, UnclearDefinition, type Obj } from '@/lib/api/definition-values';
import { hasLogins, hasOwnLogin, hidesWhoSignsIn, isLoginOf, loginName, plainText, storageHasOwnKey, withoutMasks } from '@/lib/api/linked-service-login';
import { isLakeService } from '@/lib/api/synapse-references';

export const PART_KINDS = ['pipeline', 'dataflow', 'dataset', 'linkedservice', 'trigger'] as const;
export type PartKind = (typeof PART_KINDS)[number];

/** `true`: the setting cannot name data, an address or an identity. A list holds one rule for all its entries. */
type Rule = true | 'activities' | readonly [Rule] | { readonly [key: string]: Rule };
type Rules = { readonly [key: string]: Rule };

const inert = (...keys: string[]): Rules => Object.fromEntries(keys.map((k) => [k, true]));

const needsScale = (what: string, part: string) => new UnclearDefinition(`${what} ${part}, which needs the Scale role.`);

const reference = inert('type', 'referencename', 'parameters');
/** Where a copy writes its temporary files or its log. The folder is checked. */
const folder: Rules = { linkedservicename: reference, path: true };

const FORMATS = ['avro', 'binary', 'delimitedtext', 'excel', 'json', 'orc', 'parquet', 'xml'];
const FILE_READ: Rules = {
  type: true, recursive: true,
  storesettings: inert(
    'type', 'recursive', 'wildcardfolderpath', 'wildcardfilename', 'prefix', 'filelistpath', 'partitionrootpath', 'enablepartitiondiscovery',
    'modifieddatetimestart', 'modifieddatetimeend', 'maxconcurrentconnections', 'deletefilesaftercompletion',
  ),
  formatsettings: inert('type', 'skiplinecount', 'compressionproperties', 'validationmode', 'detectdatatype', 'namespaces', 'namespaceprefixes'),
  ...inert('additionalcolumns', 'maxconcurrentconnections', 'sourceretrycount', 'sourceretrywait', 'skipheaderlinecount', 'treatemptyasnull'),
};
const FILE_WRITE: Rules = {
  type: true, copybehavior: true,
  storesettings: inert('type', 'copybehavior', 'maxconcurrentconnections', 'blocksizeinmb'),
  formatsettings: inert('type', 'fileextension', 'quotealltext', 'maxrowsperfile', 'filepattern'),
  ...inert('writebatchsize', 'writebatchtimeout', 'maxconcurrentconnections', 'sinkretrycount', 'sinkretrywait'),
};
/** These sign in with a login of their own (`checkLinkedService`), so their SQL has the rights of that login. */
const DATABASES = [
  'azuresql', 'azuresqldw', 'sqldw', 'sqlserver', 'sqlmi', 'sql', 'azurepostgresql', 'postgresql', 'postgresqlv2', 'azuremysql', 'mysql', 'snowflake', 'snowflakev2',
  'oracle', 'cosmosdbsqlapi',
];
const TABLE_READ = inert(
  'type', 'query', 'sqlreaderquery', 'oraclereaderquery', 'sqlreaderstoredprocedurename', 'storedprocedureparameters', 'querytimeout', 'isolationlevel',
  'partitionoption', 'partitionsettings', 'additionalcolumns', 'preferredregions', 'pagesize', 'maxconcurrentconnections', 'sourceretrycount', 'sourceretrywait',
);
const TABLE_WRITE = inert(
  'type', 'precopyscript', 'writebatchsize', 'writebatchtimeout', 'tableoption', 'writebehavior', 'upsertsettings', 'sqlwriterusetablelock',
  'sqlwriterstoredprocedurename', 'sqlwritertabletype', 'storedproceduretabletypeparametername', 'storedprocedureparameters', 'disablemetricscollection',
  'maxconcurrentconnections', 'sinkretrycount', 'sinkretrywait',
);
const typesOf = (rule: Rules, names: readonly string[], end: string) => names.map((n) => [`${n}${end}`, rule] as const);
const SOURCES = new Map<string, Rules>([
  ...typesOf(FILE_READ, [...FORMATS, 'blob', 'azureblobfs', 'filesystem'], 'source'), ...typesOf(TABLE_READ, DATABASES, 'source'),
]);
const SINKS = new Map<string, Rules>([
  ...typesOf(FILE_WRITE, [...FORMATS, 'blob', 'azureblobfs', 'filesystem'], 'sink'), ...typesOf(TABLE_WRITE, DATABASES, 'sink'),
]);

/** The settings of each activity type that is understood. */
const ACTIVITIES: { readonly [type: string]: Rules } = {
  copy: {
    ...inert(
      'source', 'sink', 'translator', 'enablestaging', 'parallelcopies', 'dataintegrationunits', 'enableskipincompatiblerow', 'preserve', 'preserverules',
      'skiperrorfile', 'validatedataconsistency',
    ),
    stagingsettings: { ...folder, enablecompression: true },
    redirectincompatiblerowsettings: folder,
    logstoragesettings: { ...folder, ...inert('loglevel', 'enablereliablelogging', 'type') },
    logsettings: { enablecopyactivitylog: true, copyactivitylogsettings: inert('loglevel', 'enablereliablelogging'), loglocationsettings: { ...folder, type: true } },
  },
  lookup: { source: true, dataset: reference, firstrowonly: true },
  getmetadata: { dataset: reference, fieldlist: true, storesettings: FILE_READ.storesettings, formatsettings: FILE_READ.formatsettings },
  delete: {
    dataset: reference, storesettings: FILE_READ.storesettings, ...inert('recursive', 'maxconcurrentconnections', 'enablelogging'),
    logstoragesettings: { ...folder, ...inert('loglevel', 'enablereliablelogging', 'type') },
  },
  validation: { dataset: reference, ...inert('timeout', 'sleep', 'minimumsize', 'childitems') },
  executepipeline: { pipeline: reference, ...inert('waitoncompletion', 'parameters') },
  executedataflow: {
    dataflow: reference, integrationruntime: inert('type', 'referencename'), staging: { linkedservice: reference, folderpath: true },
    ...inert('compute', 'tracelevel', 'continueonerror', 'runconcurrently', 'sourcestagingconcurrency'),
  },
  synapsenotebook: { notebook: reference, sparkpool: inert('type', 'referencename'), ...inert('parameters', 'snapshot', 'executorsize', 'driversize', 'numexecutors') },
  sparkjob: { sparkjob: reference, ...inert('args', 'executorsize', 'driversize', 'numexecutors') },
  synapsesparkjobdefinitionactivity: { sparkjob: reference, ...inert('args', 'executorsize', 'driversize', 'numexecutors') },
  foreach: { items: true, issequential: true, batchcount: true, activities: 'activities' },
  ifcondition: { expression: true, iftrueactivities: 'activities', iffalseactivities: 'activities' },
  switch: { on: true, cases: [{ value: true, activities: 'activities' }], defaultactivities: 'activities' },
  until: { expression: true, timeout: true, activities: 'activities' },
  wait: inert('waittimeinseconds'),
  setvariable: inert('variablename', 'value', 'setsystemvariable'),
  appendvariable: inert('variablename', 'value'),
  filter: inert('items', 'condition'),
  fail: inert('message', 'errorcode'),
};
const ACTIVITY: Rules = {
  ...inert('name', 'type', 'description', 'dependson', 'userproperties', 'state', 'oninactivemarkas', 'typeproperties'),
  policy: inert('timeout', 'retry', 'retryintervalinseconds', 'secureinput', 'secureoutput'),
  inputs: [reference], outputs: [reference],
};

/** What every object has, and what the service adds when it is read back. */
const COMMON = inert('type', 'description', 'annotations', 'folder', 'typeproperties', 'lastpublishtime', 'provisioningstate');

/** Throws unless every setting in `value` has a rule. `what` starts the message. */
function match(value: unknown, rule: Rule, what: string): void {
  if (rule === true || value === undefined || value === null) return;
  if (rule === 'activities') return checkActivities(value);
  if (Array.isArray(rule)) {
    if (!Array.isArray(value)) throw needsScale(what, 'has a setting that is not a list');
    for (const v of value) match(v, rule[0], what);
    return;
  }
  if (!isObj(value)) throw needsScale(what, 'has a setting that Loom cannot read');
  for (const key of Object.keys(value)) {
    const k = key.toLowerCase();
    read(value, k); // throws when the key is there twice
    if (!Object.hasOwn(rule, k)) {
      if (!settingsOf({ [k]: value[key] }).length || (Array.isArray(value[key]) && !(value[key] as unknown[]).length)) continue;
      throw needsScale(what, `sets "${key}"`);
    }
    match(value[key], (rule as Rules)[k], what);
  }
}

function checkActivities(list: unknown): void {
  if (list === undefined || list === null) return;
  if (!Array.isArray(list)) throw new UnclearDefinition('The activities of this pipeline are not a list, so Loom cannot check them.');
  for (const a of list) {
    const type = text(read(a, 'type'));
    const what = `The activity "${text(read(a, 'name'))}" (${type || 'no type'})`;
    const rule = Object.hasOwn(ACTIVITIES, type.toLowerCase()) ? ACTIVITIES[type.toLowerCase()] : null;
    if (!rule) throw new UnclearDefinition(`${what} needs the Scale role.`);
    match(a, ACTIVITY, what);
    const p = read(a, 'typeproperties');
    match(p, rule, what);
    for (const [side, types] of [['source', SOURCES], ['sink', SINKS]] as const) {
      const value = read(p, side);
      if (value === undefined || value === null) continue;
      const own = text(read(value, 'type'));
      const rules = types.get(own.toLowerCase());
      if (!rules) throw needsScale(what, `has the ${side} type "${own}"`);
      match(value, rules, what);
    }
  }
}

/** Options of the steps of a data flow script. None of them names data. */
const FLOW_OPTIONS: ReadonlySet<string> = new Set([
  'allowschemadrift', 'validateschema', 'inferdriftedcolumntypes', 'ignorenofilesfound', 'skiplines', 'dataset',
  'insertable', 'updateable', 'upsertable', 'deletable', 'keys', 'skipduplicatemapinputs', 'skipduplicatemapoutputs', 'columnnaming', 'lateral',
  'unpivotkey', 'startat', 'dense', 'caseinsensitive', 'errorhandling', 'jointype', 'broadcast', 'matchtype', 'ignorespaces', 'multiple', 'pickup', 'negate',
  'disjoint', 'byname', 'partitionby', 'saveorder', 'truncate', 'recreate', 'format', 'documentform', 'columndelimiter', 'quotechar', 'escapechar',
  'columnnamesasheader', 'singledocument', 'documentperline', 'unquotedcolumnnames', 'asc', 'desc', 'nullsfirst', 'timezone', 'maxseverity', 'unrollby',
]);
/** The options that say where a step reads or writes. Found in any text, so that no quoting hides them. */
const FLOW_PLACE = /\b(store|filesystem|container|folderpath|filename|wildcardpaths?|filelist\w*|partition(rootpath|filenames)|filepattern|rowurlcolumn|movefiles|purgefiles|query|tablename|schemaname|linkedservice|staged|staging\w*|(pre|post)(sql|command)s?|url|headers|body)\s*:/i;

/** A data flow script is a list of steps, `input step(option: value, ...) ~> output`. */
function checkFlowScript(script: string): void {
  const what = 'This data flow';
  const place = FLOW_PLACE.exec(script);
  if (place) throw needsScale(what, `sets "${place[1]}" in its script`);
  let code = '';
  for (let i = 0; i < script.length; i += 1) {
    const c = script[i];
    if (c === '/' && (script[i + 1] === '*' || script[i + 1] === '/')) throw new UnclearDefinition('The script of this data flow has a comment, so Loom cannot check it.');
    if (c !== '"' && c !== "'") { code += c; continue; }
    const from = i;
    for (i += 1; i < script.length && script[i] !== c; i += 1) if (script[i] === '\\') i += 1;
    if (i >= script.length) throw new UnclearDefinition('The script of this data flow has a text without an end, so Loom cannot check it.');
    code += ' '.repeat(i - from + 1);
  }
  const options = [...code.matchAll(/([\w$]+)\s*:/g)];
  if (options.length !== code.split(':').length - 1) throw new UnclearDefinition('The script of this data flow has an option that Loom cannot read.');
  for (const [, option] of options) {
    if (!FLOW_OPTIONS.has(option.toLowerCase())) throw needsScale(what, `sets "${option}" in its script`);
  }
  const call = /\b(call|externalcall)\s*\(/i.exec(code);
  if (call) throw needsScale(what, 'calls an address');
}

function checkDataFlow(properties: Obj): void {
  const what = 'This data flow';
  const type = text(read(properties, 'type'));
  if (type.toLowerCase() !== 'mappingdataflow') throw new UnclearDefinition(`A data flow of the type "${type || '(none)'}" needs the Scale role.`);
  const step = { name: true, description: true, dataset: reference } as const;
  match(properties, COMMON, what);
  const p = read(properties, 'typeproperties');
  match(p, { sources: [step], sinks: [step], transformations: [inert('name', 'description')], script: true, scriptlines: true }, what);
  const lines = read(p, 'scriptlines');
  const script = read(p, 'script');
  if ((lines !== undefined && lines !== null && !(Array.isArray(lines) && lines.every((l) => typeof l === 'string')))
    || (script !== undefined && script !== null && typeof script !== 'string')) {
    throw new UnclearDefinition('The script of this data flow is not text, so Loom cannot check it.');
  }
  checkFlowScript(((lines ?? []) as string[]).join('\n'));
  checkFlowScript((script ?? '') as string);
}

const FILE_DATASETS = new Set([...FORMATS, 'delimitedtext', 'azureblob', 'azureblobfsfile']);
const TABLE_DATASETS = new Set([
  'azuresqltable', 'azuresqldwtable', 'azuresqlmitable', 'sqlservertable', 'azurepostgresqltable', 'postgresqltable', 'postgresqlv2table', 'azuremysqltable', 'mysqltable',
  'snowflaketable', 'snowflakev2table', 'oracletable', 'cosmosdbsqlapicollection',
]);
const FILE_DATASET: Rules = {
  location: inert('type', 'filesystem', 'container', 'folderpath', 'filename'),
  ...inert(
    'folderpath', 'filename', 'format', 'compression', 'compressioncodec', 'compressionlevel', 'avrocompressioncodec', 'avrocompressionlevel', 'orccompressioncodec',
    'encodingname', 'encoding', 'rowdelimiter', 'columndelimiter', 'quotechar', 'escapechar', 'firstrowasheader', 'nullvalue', 'sheetname', 'sheetindex', 'range',
    'modifieddatetimestart', 'modifieddatetimeend',
  ),
};

function checkDataset(properties: Obj): void {
  const type = text(read(properties, 'type'));
  const what = `The dataset type "${type || '(none)'}"`;
  const files = FILE_DATASETS.has(type.toLowerCase());
  if (!files && !TABLE_DATASETS.has(type.toLowerCase())) throw new UnclearDefinition(`${what} needs the Scale role.`);
  match(properties, { ...COMMON, linkedservicename: reference, ...inert('parameters', 'schema', 'structure') }, 'This dataset');
  match(read(properties, 'typeproperties'), files ? FILE_DATASET : inert('tablename', 'schema', 'table', 'collectionname'), 'This dataset');
}

const DATABASE_SERVICE = inert(
  'connectionstring', 'server', 'host', 'port', 'database', 'username', 'user', 'password', 'authenticationtype', 'encrypt', 'trustservercertificate', 'hostnameincertificate',
  'sslmode', 'sslca', 'usesystemtruststore', 'accountidentifier', 'warehouse', 'role', 'schema', 'privatekey', 'privatekeypassphrase', 'accountendpoint', 'accountkey',
  'encryptedcredential', 'connecttimeout', 'commandtimeout', 'pooling', 'azurecloudtype',
  'serviceprincipalid', 'serviceprincipalkey', 'serviceprincipalcredential', 'serviceprincipalcredentialtype', 'tenant',
);
/** A database signs in with a login that its author gives. Lake storage may use the identity of the workspace, because its folders are checked. */
function checkLinkedService(properties: Obj, stored: boolean): void {
  const type = text(read(properties, 'type'));
  const what = `The linked service type "${type || '(none)'}"`;
  const p = read(properties, 'typeproperties');
  match(properties, { ...COMMON, connectvia: inert('type', 'referencename'), ...inert('parameters', 'version') }, 'This linked service');
  for (const [key, v] of Object.entries(isObj(p) ? p : {})) {
    if (/^azurekeyvault/i.test(text(read(v, 'type')))) throw needsScale('This linked service', 'reads its key from a key vault');
    if (plainText(v) === null) throw needsScale('This linked service', `sets "${key}" to something other than plain text`);
  }
  // The service encrypts what it stores. In a request it can be another service's.
  if (!stored && settingsOf(p).includes('encryptedcredential')) throw needsScale('This linked service', 'sets "encryptedCredential"');
  if (hidesWhoSignsIn(type, p)) {
    throw new UnclearDefinition('The whole connection string of this linked service is a secret, so Loom cannot see who signs in. Send the connection string as plain text, with its password or key in it; the service stores that encrypted. In the forms of Loom, leave it out of the connection string and fill in the field for the password or key. Otherwise it needs the Scale role.');
  }
  const given = stored ? p : withoutMasks(p);
  if (isLakeService(properties)) {
    if (!storageHasOwnKey({ type, typeProperties: given })) match(p, inert('url', 'serviceendpoint', 'accountkind', 'azurecloudtype'), 'This linked service');
    return;
  }
  if (!hasLogins(type)) throw new UnclearDefinition(`${what} needs the Scale role.`);
  match(p, DATABASE_SERVICE, 'This linked service');
  const login = loginName(p);
  if (login && !isLoginOf(type, login)) throw needsScale('This linked service', 'signs in with an identity');
  if (!hasOwnLogin(type, given)) throw needsScale('This linked service', 'does not have exactly one complete login of its own');
}

function checkTrigger(properties: Obj): void {
  const type = text(read(properties, 'type'));
  const run = { pipelinereference: { ...reference, name: true }, parameters: true } as const;
  match(properties, { ...COMMON, runtimestate: true, pipelines: [run], pipeline: run }, 'This trigger');
  const rules: { readonly [type: string]: Rules } = {
    scheduletrigger: inert('recurrence'),
    tumblingwindowtrigger: inert('frequency', 'interval', 'starttime', 'endtime', 'delay', 'maxconcurrency', 'retrypolicy', 'dependson'),
    // `scope` and `blobPathBeginsWith` are checked as a folder.
    blobeventstrigger: inert('scope', 'events', 'blobpathbeginswith', 'blobpathendswith', 'ignoreemptyblobs'),
  };
  if (!Object.hasOwn(rules, type.toLowerCase())) throw new UnclearDefinition(`The trigger type "${type || '(none)'}" needs the Scale role.`);
  match(read(properties, 'typeproperties'), rules[type.toLowerCase()], 'This trigger');
}

/**
 * Throws `UnclearDefinition`, with the part that needs the Scale role, unless
 * every part of the definition is understood. `stored` is for one that the
 * service returned, where secrets are masked.
 */
export function checkParts(kind: PartKind, properties: unknown, stored: boolean): void {
  if (!isObj(properties)) throw new UnclearDefinition('This has no definition that Loom can check.');
  if (kind === 'pipeline') {
    match(properties, { ...COMMON, ...inert('parameters', 'variables', 'concurrency', 'policy', 'rundimensions', 'activities') }, 'This pipeline');
    checkActivities(read(properties, 'activities'));
  } else if (kind === 'dataflow') checkDataFlow(properties);
  else if (kind === 'dataset') checkDataset(properties);
  else if (kind === 'linkedservice') checkLinkedService(properties, stored);
  else checkTrigger(properties);
}
