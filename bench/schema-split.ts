/**
 * Split the squashed mysql-schema.sql into single statements, so a Worker can
 * apply it through Hyperdrive one query at a time.
 *
 * Assumes what the schema file holds today: `--` line comments, statements
 * that end with `;` at end of line, and no procedures, triggers or DELIMITER.
 * tests/bench/schema-split.test.ts fails if the file stops meeting that.
 * Drops CREATE DATABASE and USE: the target database comes from the binding.
 */
export function schemaStatements(sql: string): string[] {
  const noComments = sql
    .split('\n')
    .map((line) => line.replace(/--.*$/, ''))
    .join('\n');
  return noComments
    .split(/;\s*$/m)
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .filter((s) => !/^CREATE DATABASE\b/i.test(s) && !/^USE\s/i.test(s));
}
