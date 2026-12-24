/**
 * What KQL reads outside its cluster, and which management commands are on the
 * list (`kql-external-sources.ts`).
 *
 * What breaks these: matching words in comments or strings, missing a literal
 * form (h'', @'', ```…```, 'a' 'b', \u escapes), or a list that lets an unknown
 * command through.
 */
import { describe, expect, it } from 'vitest';
import { isKqlCommand, readAdminCommand, readCommand, readExternalSources } from '../kql-external-sources';

const URL1 = 'https://lake.dfs.core.windows.net/bronze/a.csv';
const ok = (addresses: string[] = []) => ({ refused: null, addresses });

describe('externaldata', () => {
  it.each([
    ['a plain literal', `externaldata(a:string)['${URL1}']`],
    ['an obfuscated literal', `externaldata(a:string)[h'${URL1}']`],
    ['a verbatim literal', `externaldata(a:string)[@'${URL1}']`],
    ['an obfuscated verbatim literal', `externaldata(a:string)[h@"${URL1}"]`],
    ['a multi-line literal', `externaldata(a:string)[\`\`\`${URL1}\`\`\`]`],
    ['a literal split in two', "externaldata(a:string)['https://lake.dfs.core.' 'windows.net/bronze/a.csv']"],
    ['escaped characters', `externaldata(a:string)['\\u0068ttps://lake.dfs.core.windows.net/bronze/a.csv']`],
    ['comments between the parts', `externaldata // x ]\n (a:string) // y\n [ // z\n '${URL1}' ] with (format='csv')`],
    ['the older spelling', `external_data(a:string)['${URL1}']`],
    ['another case', `T | union (ExternalData(a:string)['${URL1}'])`],
  ])('returns the address from %s', (_n, kql) => {
    expect(readExternalSources(kql)).toEqual(ok([URL1]));
  });
  it('returns every address of a list', () => {
    expect(readExternalSources("externaldata(a:string)['https://x/1', h@'https://x/2']").addresses).toEqual(['https://x/1', 'https://x/2']);
  });
  it.each([
    ['a variable', "let u='https://x'; externaldata(a:string)[u]"],
    ['strcat', "externaldata(a:string)[strcat('https://x','/a')]"],
    ['no list', 'externaldata(a:string)'],
    ['an empty list', 'externaldata(a:string)[]'],
  ])('refuses %s', (_n, kql) => {
    expect(readExternalSources(kql).refused).toContain('externaldata');
  });
  it.each([
    "T | where a == 'externaldata(a:string)[u]'",
    '// externaldata(a:string)[u]\nT',
    'T | project externaldata',
  ])('reads nothing from %j', (kql) => {
    expect(readExternalSources(kql)).toEqual(ok());
  });
});

describe('evaluate', () => {
  it.each(['http_request(\'https://x\')', "sql_request('s','q')", 'python(typeof(*), \'x\')', "azure_digital_twins_query_request('u','q')",
    'some_new_plugin()', "hint.distribution=per_node http_request('x')", "hint.remote = auto sql_request('x','y')", "['http_request']('x')"])(
    'refuses %s', (call) => {
      expect(readExternalSources(`T | evaluate ${call}`).refused).toContain('plugin');
      expect(readExternalSources(`T | evaluate // c\n ${call}`).refused).toContain('plugin');
    });
  it.each(['pivot(a)', 'bag_unpack(d)', 'hint.distribution=per_node bag_unpack(d)', 'Autocluster()'])('accepts %s', (call) => {
    expect(readExternalSources(`T | evaluate ${call}`)).toEqual(ok());
  });
  it('is a column name when an operator follows', () => {
    expect(readExternalSources('T | where evaluate == 1 | project evaluate')).toEqual(ok());
  });
});

describe('text inside commands', () => {
  it('reads a function body and the query of an update policy', () => {
    expect(readExternalSources(".create-or-alter function F() { evaluate http_request('x') }").refused).toContain('http_request');
    const policy = JSON.stringify([{ IsEnabled: true, Source: 'S', Query: 'S | evaluate http_request(1)' }]);
    expect(readExternalSources(`.alter table T policy update @'${policy}'`).refused).toContain('http_request');
    expect(readExternalSources(".alter-merge table T policy update '[{\"Query\":\"S | evaluate sql_request(1)\"}]'").refused).toContain('sql_request');
    expect(readExternalSources(".alter table T policy row_level_security enable \"T | evaluate http_request(1)\"").refused).toContain('http_request');
    expect(readExternalSources('.alter table T policy update \'[{"Query":"S | extend a=1"}]\'')).toEqual(ok());
  });
  it('treats the rows of an inline ingest as data', () => {
    expect(readExternalSources('.ingest inline into table T <|\n1,evaluate http_request(2)')).toEqual(ok());
  });
});

describe('readCommand', () => {
  it.each([
    '.show tables', '.show database DB policy caching', '.show table T details', '.show external tables',
    '.show operations 11111111-2222-3333-4444-555555555555', '.create table T (a:string)', '.create-merge table T (a:string)',
    '.create-or-alter function with (docstring="d") F() { T }', '.create ifnotexists table T (a:int)',
    '.create async materialized-view MV on table T { T | summarize count() }', '.alter table T policy retention softdelete = 7d',
    '.alter database DB policy caching hot = 7d', '.delete table T policy update', '.drop table T ifexists', '.drop function F ifexists',
    '.drop external table E', '.rename table A to B', '.set-or-append async T <| S | take 1', '.append T <| .show tables',
    '.ingest inline into table T <| 1,2', '// note\n .show tables',
    ".create table T ingestion csv mapping 'm' '[]'", '.create table admins (a:int)',
  ])('accepts %s', (kql) => {
    expect(isKqlCommand(kql)).toBe(true);
    expect(readCommand(kql)).toEqual(ok());
  });
  it.each([
    ".create external table E (a:int) kind=storage dataformat=csv (h@'https://x/a')", ".create-or-alter external table E (a:int) kind=delta ('x')",
    '.create-or-alter continuous-export X to table E <| T', ".export to csv ('https://x/a') <| T", '.export async to table E <| T',
    ".add database DB admins ('aaduser=x')", ".add table T admins ('aaduser=x')", ".set database DB admins ('aaduser=x')",
    ".drop database DB viewers ('aaduser=x')", ".drop table T admins ('aaduser=x')", ".drop table ['T x'] ingestors ('aaduser=x')",
    '.drop database DB', '.create database X', '.show queries', '.show cluster', '.show databases', '.show principal roles', '.show operations',
    '.execute database script <| .show tables', '.alter cluster policy capacity x', ".alter database DB policy managed_identity '[]'",
    ".alter table T policy callout '[]'", '.cancel query x', '.create user x', '.append T <| .show queries',
    '.unknown', '.', "/* c */ .show tables", '.show /**/ queries',
  ])('leaves %s to a tenant admin', (kql) => {
    expect(readCommand(kql).refused).toBeTruthy();
  });
  it.each([
    [`.ingest into table T ('${URL1}')`, [URL1]],
    [`.ingest async into table ['T'] (h@'${URL1};managed_identity=system') with (format='csv')`, [`${URL1};managed_identity=system`]],
    [`.ingest into T '${URL1}'`, [URL1]],
    ["// c\n.ingest into table T ('https://x/' 'a', @'https://x/b')", ['https://x/a', 'https://x/b']],
  ])('returns the addresses of %s', (kql, addresses) => {
    expect(readCommand(kql)).toEqual(ok(addresses));
  });
  it('refuses an ingest address that is not a literal', () => {
    expect(readCommand('.ingest into table T (u)').refused).toContain('.ingest');
  });
});

describe('readAdminCommand', () => {
  it('returns the addresses of a command outside the list', () => {
    expect(readAdminCommand(".export async to csv (h@'https://x/' 'a;impersonate') <| T")).toEqual(ok(['https://x/a;impersonate']));
    expect(readAdminCommand('.show queries')).toEqual(ok());
  });
  it('refuses a connection string to a database', () => {
    expect(readAdminCommand(".create external table E (a:int) kind=sql table=T ('Server=x')").refused).toBeTruthy();
    expect(readAdminCommand(".export to sql T ('Server=x') <| S").refused).toBeTruthy();
  });
});
