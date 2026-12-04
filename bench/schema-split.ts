/**
 * Split the squashed mysql-schema.sql into single statements, so a Worker can
 * apply it through Hyperdrive one query at a time.
 *
 * Assumes what the schema file holds today: `--` line comments, statements
 * that end with `;` at end of line, and no procedures, triggers or DELIMITER.
 * tests/bench/schema-split.test.ts fails if the file stops meeting that.
 * Drops CREATE DATABASE and USE: the target database comes from the binding.
 *
 * It strips `--` to end of line anywhere, also inside a string literal. The
 * schema has no `--` in a literal today. The count test strips the same way,
 * so it cannot catch a literal that does; check by hand if the schema adds one.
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
