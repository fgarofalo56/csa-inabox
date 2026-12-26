import { describe, expect, it } from 'vitest';
import { dbtCommandProblem } from '../dbt-commands';

describe('dbtCommandProblem', () => {
  it.each([
    'dbt deps', 'dbt run', 'dbt docs generate', 'dbt build --full-refresh --fail-fast', 'dbt run --target prod --threads 8',
    'dbt test --select +fct_orders tag:nightly source:raw.orders state:modified+ --exclude path/to/model', '  dbt   run  -s @fct,tag:x ',
  ])('allows %s', (command) => expect(dbtCommandProblem(command)).toBeNull());

  // Each row breaks one rule: the program, the verb, the options, and the shape of each value.
  it.each([
    'rm -rf /', 'dbt', 'dbt run-operation x', 'dbt docs serve', 'dbt debug', 'dbt run --vars {a:1}', 'dbt run --profiles-dir /x', 'dbt run --project-dir=/x',
    'dbt run extra', 'dbt run --select', 'dbt run --select $(x)', 'dbt run --select a;b', 'dbt run --target', 'dbt run --target ../x', 'dbt run --threads many', 'dbt run --select a --macro-path m',
    'dbt run | cat', '', null, 7,
  ])('refuses %s', (command) => expect(dbtCommandProblem(command)).toMatch(/\w/));
});
