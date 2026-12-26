/** The dbt commands a job may run, and the arguments each may take. */

const COMMANDS: ReadonlySet<string> = new Set([
  'deps', 'seed', 'run', 'build', 'test', 'snapshot', 'compile', 'parse', 'docs generate',
]);
/** Options that take no value. */
const FLAGS: ReadonlySet<string> = new Set(['--full-refresh', '--fail-fast', '--no-fail-fast']);
/** Options followed by one or more model selectors. */
const SELECTORS: ReadonlySet<string> = new Set(['--select', '-s', '--exclude', '--models', '-m']);
const SELECTOR = /^[@+]?[A-Za-z0-9_*][A-Za-z0-9_.:*+,/@-]*$/;
const TARGET = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/;

/** What is wrong with `command`, or null when a job may run it. */
export function dbtCommandProblem(command: unknown): string | null {
  const words = typeof command === 'string' ? command.trim().split(/\s+/) : [];
  if (words.shift() !== 'dbt') return 'A command starts with "dbt".';
  let verb = words.shift() ?? '';
  if (verb === 'docs') verb = `docs ${words.shift() ?? ''}`;
  if (!COMMANDS.has(verb)) return `"dbt ${verb}" is not one of: ${[...COMMANDS].join(', ')}.`;
  while (words.length) {
    const option = words.shift()!;
    if (FLAGS.has(option)) continue;
    if (option === '--target' || option === '-t') {
      if (!TARGET.test(words.shift() ?? '')) return `${option} needs the name of a target.`;
    } else if (option === '--threads') {
      if (!/^\d{1,2}$/.test(words.shift() ?? '')) return '--threads needs a number.';
    } else if (SELECTORS.has(option)) {
      let count = 0;
      for (; words.length && !words[0].startsWith('-'); count++) {
        const selector = words.shift()!;
        if (!SELECTOR.test(selector)) return `"${selector}" is not a model selector.`;
      }
      if (!count) return `${option} needs a model selector.`;
    } else {
      return `The option "${option}" cannot be used here.`;
    }
  }
  return null;
}
