/**
 * #5614 B2 - `otherDatabaseReference` refuses every spelling of a reference to a
 * database other than the one a KQL text runs against.
 *
 * Each refusal row names the input that breaks it (the management regex /
 * database() scan removed => that row goes green-to-RED). Each positive control
 * names what a guard that simply refused everything would break.
 */
import { describe, it, expect } from 'vitest';
import { otherDatabaseReference } from '../kql-database-reference';
import { contextlessDatabaseRefusal, isPlatformDatabase, kqlReceiptDatabase } from '../kql-workspace-db';

const OWN = 'loomws_ws_A';
const q = (s: string) => otherDatabaseReference(s, OWN);

describe('management syntax naming another database is refused', () => {
  it.each([
    ['.alter database loomws_ws_B policy retention softdelete = 1d', 'database loomws_ws_B'],
    ['.alter-merge database loomws_ws_B policy caching hot = 1d', 'database loomws_ws_B'],
    ['.show database loomws_ws_B schema', 'database loomws_ws_B'],
    ['.drop database loomws_ws_B', 'database loomws_ws_B'],
    ['.create database loomws_ws_B persist (@"a", @"b")', 'database loomws_ws_B'],
    [".alter database ['loomws_ws_B'] policy retention softdelete = 1d", 'database loomws_ws_B'],
    ['.alter database ["loomws_ws_B"] policy retention softdelete = 1d', 'database loomws_ws_B'],
    ['.show databases', '.show databases'],
    ['.show databases entities', '.show databases'],
    ['.show cluster', '.show cluster'],
    ['.alter cluster policy capacity ```{}```', '.alter cluster'],
  ])('%s', (text, found) => {
    // Breaks if the management arm of the guard is removed: it returns null.
    expect(q(text)).toBe(found);
  });

  it('a database() argument that is not a string literal cannot be verified and is refused', () => {
    // Breaks if the non-literal arm is removed: the argument could build loomws_<other> at parse time.
    expect(q("database(strcat('loomws_', 'ws_B')).T")).toMatch(/^database\(strcat/);
  });

  it('a comment between the verb and the name does not hide it', () => {
    expect(q('.alter database // note\n loomws_ws_B policy retention softdelete = 1d')).toBe('database loomws_ws_B');
  });
});

describe('query text naming another database or cluster is refused', () => {
  it.each([
    ["database('loomws_ws_B').Orders | take 1", "database('loomws_ws_B')"],
    ['database("loomws_ws_B").Orders', "database('loomws_ws_B')"],
    ["cluster('https://x.kusto.windows.net').database('loomws_ws_B').T", 'cluster(...)'],
    ["database // c\n('loomws_ws_B').T", "database('loomws_ws_B')"],
    ["database('other_legacy_db').T", "database('other_legacy_db')"],
  ])('%s', (text, found) => {
    expect(q(text)).toBe(found);
  });
});

describe('positive controls: the item\'s own database and plain text pass', () => {
  it.each([
    `.alter database ${OWN} policy retention softdelete = 30d`,
    `.alter database ["${OWN}"] policy caching hot = 7d`,
    `.show database ["${OWN}"] schema`,
    '.show database schema',
    `database('${OWN}').Orders | take 1`,
    'database().Orders | take 1',
    't2a2c17aaaf66_Orders | take 1',
    '.create table t2a2c17aaaf66_Orders (id:string, database:string)',
    '.show tables',
    // A string literal that merely CONTAINS the words is data, not a reference.
    'print "database loomws_ws_B", x = ".show databases"',
    'T | where Msg contains "cluster(\'x\')" | take 1'.replace("cluster('x')", 'x'),
  ])('%s', (text) => {
    // Breaks if the guard over-refuses (e.g. matches words inside string literals).
    expect(q(text)).toBeNull();
  });

  it('a verbatim string ending in a backslash does not desynchronise the scan', () => {
    // If the tokenizer treated the backslash as an escape, `.show databases`
    // below would be swallowed into the string and the reference missed.
    expect(q("print @'c:\\'\n| extend a = 1\n| union (database('loomws_ws_B').T)")).toBe("database('loomws_ws_B')");
  });

  it('a set of allowed databases admits each member and still refuses a stranger', () => {
    expect(otherDatabaseReference("database('d1').T | union database('d2').T", new Set(['d1', 'd2']))).toBeNull();
    expect(otherDatabaseReference("database('d1').T | union database('d3').T", new Set(['d1', 'd2']))).toBe("database('d3')");
  });
});

describe('platform and contextless databases', () => {
  it('names the platform databases (monitor + cluster default), case-insensitively', () => {
    expect(isPlatformDatabase('loomdb_workspace_monitor')).toBe(true);
    expect(isPlatformDatabase('LOOMDB_DEFAULT')).toBe(true);
    expect(isPlatformDatabase('loomws_ws_A')).toBe(false);
    expect(isPlatformDatabase('')).toBe(false);
  });

  it('a receipt naming a platform or another workspace\'s database yields no receipt database', () => {
    const rec = (database: string) => ({ provisioning: { status: 'created', secondaryIds: { database } } });
    expect(kqlReceiptDatabase(rec('loomdb_workspace_monitor'), 'ws-A')).toBeNull();
    expect(kqlReceiptDatabase(rec('loomws_ws_B'), 'ws-A')).toBeNull();
    // Positive controls: its own workspace database and an own legacy database.
    expect(kqlReceiptDatabase(rec('loomws_ws_A'), 'ws-A')).toBe('loomws_ws_A');
    expect(kqlReceiptDatabase(rec('Change_Feed_Monitoring'), 'ws-A')).toBe('Change_Feed_Monitoring');
    // A failed provisioning is not a receipt.
    expect(kqlReceiptDatabase({ provisioning: { status: 'failed', secondaryIds: { database: 'x' } } }, 'ws-A')).toBeNull();
  });

  it('contextlessDatabaseRefusal refuses every workspace database and platform database, and allows others', () => {
    expect(contextlessDatabaseRefusal('loomws_ws_A')).toContain('loomws_ws_A');
    expect(contextlessDatabaseRefusal('loomdb_workspace_monitor')).toContain('loomdb_workspace_monitor');
    expect(contextlessDatabaseRefusal('Change_Feed_Monitoring')).toBeNull();
    // #5614g: the cluster default database is shared by every workspace, so a contextless surface refuses it too.
    expect(contextlessDatabaseRefusal('loomdb_default')).toContain('loomdb_default');
    expect(contextlessDatabaseRefusal('loomdb-default')).not.toBeNull();
  });
});

describe('a bracketed database name', () => {
  it('is read with any whitespace around it', () => {
    expect(q('.show database [ other db ] schema')).toBe('database other db');
    expect(q(`.show database [ ${OWN} ] schema`)).toBeNull();
  });

  // BREAKS IF the name and the space after it can match the same characters: 60,000 spaces then took about 5 s.
  it('is checked in linear time when the bracket never closes', () => {
    const started = performance.now();
    expect(q(`.show database [a${' '.repeat(60_000)}x!`)).toBeNull();
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
