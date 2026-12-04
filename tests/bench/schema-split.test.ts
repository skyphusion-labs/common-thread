import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { schemaStatements } from '../../bench/schema-split';
// @ts-expect-error plain .mjs helper without type declarations
import { parseMysqlUrl } from '../../scripts/lib/mysql-url.mjs';

const schema = readFileSync(join(__dirname, '..', '..', 'mysql-schema.sql'), 'utf8');

describe('bench schemaStatements', () => {
  const statements = schemaStatements(schema);

  it('holds no construct the splitter cannot handle', () => {
    expect(schema).not.toMatch(/\bDELIMITER\b|CREATE\s+(TRIGGER|PROCEDURE|FUNCTION)\b/i);
  });

  it('yields one statement per line-ending semicolon, minus CREATE DATABASE and USE', () => {
    const codeOnly = schema
      .split('\n')
      .map((l) => l.replace(/--.*$/, ''))
      .join('\n');
    const terminators = (codeOnly.match(/;\s*$/gm) ?? []).length;
    expect(statements).toHaveLength(terminators - 2);
  });

  it('keeps every table and the schema_version row, and drops the database bootstrap', () => {
    const tables = schema.match(/CREATE TABLE (\w+)/g) ?? [];
    expect(tables.length).toBeGreaterThan(0);
    for (const t of tables) expect(statements.some((s) => s.startsWith(t))).toBe(true);
    expect(statements.some((s) => /schema_version/.test(s))).toBe(true);
    expect(statements.some((s) => /^(CREATE DATABASE|USE)\b/i.test(s))).toBe(false);
  });

  it('leaves no statement with an inner terminator', () => {
    for (const s of statements) expect(s).not.toMatch(/;\s*$/m);
  });
});

describe('parseMysqlUrl TLS', () => {
  it('turns ssl=true into a verifying TLS config', () => {
    const { config } = parseMysqlUrl('mysql://u:p%40x@h.example:3306/db?ssl=true');
    expect(config.password).toBe('p@x');
    expect(config.ssl).toEqual({ rejectUnauthorized: true, minVersion: 'TLSv1.2' });
  });

  it('accepts ssl-mode=REQUIRED', () => {
    expect(parseMysqlUrl('mysql://u:p@h/db?ssl-mode=REQUIRED').config.ssl).toEqual({
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
    });
  });

  it('stays plain TCP for ssl-mode=DISABLED', () => {
    expect(parseMysqlUrl('mysql://u:p@h/db?ssl-mode=DISABLED').config.ssl).toBeUndefined();
  });

  it('stays plain TCP without the parameter', () => {
    expect(parseMysqlUrl('mysql://u:p@127.0.0.1/db').config.ssl).toBeUndefined();
  });
});
