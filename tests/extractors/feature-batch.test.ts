/**
 * Batched feature and provenance writes (#378; paper §3.1, §6.1.2, §6.3, §8.1).
 * Synthetic data only. Each test names the TM-CT1211-ERNST item it proves.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import worker from '../../implementation/workers/index';
import { env, testDb } from '../helpers/test-env';
import { createInvestigation } from '../helpers/db';
import { withDatabaseConnection, type DatabaseClient } from '../../implementation/db';
import {
  FEATURE_BATCH_PROVENANCE_ROWS,
  FEATURE_BATCH_ROWS,
  FeatureBatchWriteError,
  chunkFeatureRows,
  writeAccountFeatureBatch,
  writePairFeatureBatch,
  type FeatureBatchRow,
} from '../../implementation/extractors/feature-batch';
import { supersedeFeatureRows } from '../../implementation/extractors/feature-write-policy';
import { beginExtractorRun } from '../../implementation/extractors/run-record';
import { sealInvestigationIfActive } from '../../implementation/investigations/write-guard';
import { sanitizeJobErrorMessage } from '../../implementation/workers/job-error';

function uid(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
}

const CANARY = 'canary-feature-value-7f3a91';

async function startRun(id: string, name = 'synthetic-extractor'): Promise<number> {
  return beginExtractorRun(testDb(), {
    investigationId: id,
    extractorName: name,
    extractorVersion: '1',
    manifestHash: 'a'.repeat(64),
    startedAt: new Date().toISOString(),
  });
}

function context(id: string, runId: number, name = 'synthetic-extractor') {
  return {
    investigationId: id,
    extractorName: name,
    extractorVersion: '1',
    extractorRunId: runId,
  };
}

function accountRows(count: number, tag = 'a', account = 'alice'): FeatureBatchRow[] {
  return Array.from({ length: count }, (_, i) => ({
    identity: ['twitter', account, 'synthetic', `${tag}_feature_${i}`],
    packed: { feature_value_text: null, feature_value_numeric: i, feature_value_json: null },
    confidenceFlag: null,
    provenance: [{ artifact_hash: String(i).padStart(64, '0'), manifest_entry_hash: String(i).padStart(64, '1') }],
  }));
}

async function countRows(table: string, id: string, active = false): Promise<number> {
  const row = await testDb().prepare(
    `SELECT COUNT(*) AS c FROM ${table} WHERE investigation_id = ?${active ? ' AND superseded_at IS NULL' : ''}`
  ).bind(id).first<{ c: number }>();
  return Number(row?.c);
}

async function countProvenance(id: string): Promise<number> {
  const row = await testDb().prepare(
    `SELECT COUNT(*) AS c FROM account_feature_provenance p
     JOIN account_features f ON f.id = p.account_feature_id WHERE f.investigation_id = ?`
  ).bind(id).first<{ c: number }>();
  return Number(row?.c);
}

/** Hold the first statement that matches `holdOn` until the test releases it. */
function gated(real: DatabaseClient, holdOn: string) {
  const reached = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let held = false;
  const client: DatabaseClient = {
    prepare: (sql) => real.prepare(sql),
    withTransaction: (run) => real.withTransaction((tx) => run({
      prepare(sql) {
        const statement = tx.prepare(sql);
        if (sql.includes(holdOn) && !held) {
          held = true;
          const original = statement.run.bind(statement);
          statement.run = async () => {
            reached.resolve();
            await gate.promise;
            return original();
          };
        }
        return statement;
      },
    })),
  };
  return { client, reached: reached.promise, release: () => gate.resolve() };
}

/** Make the first statement that matches `failOn` throw an error that carries a value and SQL. */
function failing(
  real: DatabaseClient,
  failOn: string,
  message: string,
  thrown: Error[] = []
): DatabaseClient {
  return {
    prepare: (sql) => real.prepare(sql),
    withTransaction: (run) => real.withTransaction((tx) => run({
      prepare(sql) {
        const statement = tx.prepare(sql);
        if (sql.includes(failOn)) {
          statement.run = async () => {
            const error = Object.assign(new Error(message), { code: 'ER_SYNTHETIC', errno: 9999, sql });
            thrown.push(error);
            throw error;
          };
        }
        return statement;
      },
    })),
  };
}

describe('#378 MUST 1: each batch takes the seal check first, on its own connection', () => {
  it('a batch that starts after a seal writes zero rows', async () => {
    const id = uid('b1-after');
    await createInvestigation(testDb(), { id });
    const runId = await startRun(id);
    await writeAccountFeatureBatch(testDb(), context(id, runId), accountRows(3, 'first'));
    expect(await sealInvestigationIfActive(env.DB, id, new Date().toISOString())).toBe(true);

    await expect(writeAccountFeatureBatch(testDb(), context(id, runId), accountRows(3, 'second')))
      .rejects.toMatchObject({ code: 'read_only' });
    expect(await countRows('account_features', id)).toBe(3);
    expect(await countProvenance(id)).toBe(3);
  });

  it('a seal during a batch waits, and the batch commits whole', async () => {
    const id = uid('b1-during');
    await createInvestigation(testDb(), { id });
    const runId = await startRun(id);
    const hold = gated(testDb(), 'INSERT INTO account_features');
    const batch = writeAccountFeatureBatch(hold.client, context(id, runId), accountRows(5));
    await hold.reached;

    const seal = sealInvestigationIfActive(env.DB, id, new Date().toISOString());
    const early = await Promise.race([
      seal.then(() => 'sealed'),
      new Promise<string>((resolve) => setTimeout(() => resolve('waiting'), 300)),
    ]);
    expect(early).toBe('waiting');

    hold.release();
    expect(await batch).toBe(5);
    expect(await seal).toBe(true);
    expect(await countRows('account_features', id)).toBe(5);
    expect(await countProvenance(id)).toBe(5);
  });
});

describe('#378 MUST 2: a connection never carries a transaction or a lock into the next unit', () => {
  it('a batch that fails in the middle leaves the scoped connection free, and a seal succeeds at once', async () => {
    const id = uid('b2');
    await createInvestigation(testDb(), { id });
    const runId = await startRun(id);
    await withDatabaseConnection(testDb(), async (scoped) => {
      await expect(writeAccountFeatureBatch(
        failing(scoped, 'INSERT INTO account_feature_provenance', 'synthetic failure'),
        context(id, runId),
        accountRows(4)
      )).rejects.toBeInstanceOf(FeatureBatchWriteError);

      // The same scoped connection takes the next batch, and the failed one left nothing.
      expect(await countRows('account_features', id)).toBe(0);
      const started = Date.now();
      expect(await sealInvestigationIfActive(env.DB, id, new Date().toISOString())).toBe(true);
      expect(Date.now() - started).toBeLessThan(1000);
    });
  });
});

describe('#378 MUST 3: batches are bounded', () => {
  it('splits rows at FEATURE_BATCH_ROWS and at a repeated identity', () => {
    expect(FEATURE_BATCH_ROWS).toBe(50);
    const chunks = chunkFeatureRows(accountRows(120));
    expect(chunks.map((chunk) => chunk.length)).toEqual([50, 50, 20]);
    const repeated = [...accountRows(2), ...accountRows(1)];
    expect(chunkFeatureRows(repeated).map((chunk) => chunk.length)).toEqual([2, 1]);
  });

  it('a seal during a 16 account ingest completes within 2 s and stops all feature writes', async () => {
    const id = `b3-${crypto.randomUUID()}`;
    const created = await worker.fetch(new Request('http://localhost/investigations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, name: 'Synthetic seal bound' }),
    }), env);
    expect(created.status).toBe(201);
    const { access_token: token } = (await created.json()) as { access_token: string };
    const items = Array.from({ length: 16 * 12 }, (_, i) => {
      const author = `fixture${Math.floor(i / 12) + 1}`;
      return {
        type: 'tweet', id: String(i + 1), url: `https://x.com/${author}/status/${i + 1}`,
        author: { userName: author },
        text: `Synthetic post ${i % 12} about a public event.`,
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
      };
    });
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => { throw new Error('Outbound fetch is disabled in this test.'); }) as typeof fetch;
    try {
      const ingest = worker.fetch(new Request(`http://localhost/investigations/${id}/ingest/apify-twitter`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(items),
      }), env);
      // Wait until feature batches are landing, then seal.
      for (let i = 0; i < 200 && (await countRows('account_features', id)) === 0; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(await countRows('account_features', id)).toBeGreaterThan(0);

      const started = Date.now();
      const seal = await worker.fetch(new Request(`http://localhost/investigations/${id}/seal`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}` },
      }), env);
      const elapsed = Date.now() - started;
      expect(seal.status).toBe(200);
      expect(elapsed).toBeLessThan(2000);

      const accountsAtSeal = await countRows('account_features', id);
      const pairsAtSeal = await countRows('pair_features', id);
      await ingest;
      expect(await countRows('account_features', id)).toBe(accountsAtSeal);
      expect(await countRows('pair_features', id)).toBe(pairsAtSeal);
    } finally {
      globalThis.fetch = realFetch;
    }
  }, 60_000);
});

describe('#378 MUST 4: a feature row and its provenance commit together, linked by identity', () => {
  it('a failed provenance write leaves no feature row', async () => {
    const id = uid('b4-fail');
    await createInvestigation(testDb(), { id });
    const runId = await startRun(id);
    await expect(writeAccountFeatureBatch(
      failing(testDb(), 'INSERT INTO account_feature_provenance', 'synthetic failure'),
      context(id, runId),
      accountRows(6)
    )).rejects.toBeInstanceOf(FeatureBatchWriteError);
    expect(await countRows('account_features', id)).toBe(0);
    expect(await countProvenance(id)).toBe(0);
  });

  it('each feature gets its own provenance, for account and pair batches', async () => {
    const id = uid('b4-link');
    await createInvestigation(testDb(), { id });
    const runId = await startRun(id);
    // Insert in the reverse of identity order, to catch a link made by position.
    const rows = accountRows(8).reverse();
    await writeAccountFeatureBatch(testDb(), context(id, runId), rows);
    const { results } = await testDb().prepare(
      `SELECT f.feature_name, p.artifact_hash, p.manifest_entry_hash
       FROM account_features f JOIN account_feature_provenance p ON p.account_feature_id = f.id
       WHERE f.investigation_id = ?`
    ).bind(id).all<{ feature_name: string; artifact_hash: string; manifest_entry_hash: string }>();
    expect(results).toHaveLength(8);
    for (const row of rows) {
      const found = results!.find((r) => r.feature_name === row.identity[3]);
      expect(found?.artifact_hash).toBe(row.provenance[0].artifact_hash);
      expect(found?.manifest_entry_hash).toBe(row.provenance[0].manifest_entry_hash);
    }

    const pairRuns = await startRun(id, 'synthetic-pair');
    const pairRows: FeatureBatchRow[] = Array.from({ length: 5 }, (_, i) => ({
      identity: ['twitter', 'twitter', 'alice', 'bob', 'synthetic', `pair_${i}`],
      packed: { feature_value_text: null, feature_value_numeric: i, feature_value_json: null },
      confidenceFlag: null,
      provenance: [
        { artifact_hash: `${i}`.padStart(64, 'c'), manifest_entry_hash: null },
        { artifact_hash: `${i}`.padStart(64, 'd'), manifest_entry_hash: null },
      ],
    }));
    await writePairFeatureBatch(testDb(), context(id, pairRuns, 'synthetic-pair'), pairRows);
    const pairs = await testDb().prepare(
      `SELECT f.feature_name, GROUP_CONCAT(p.artifact_hash ORDER BY p.artifact_hash) AS hashes
       FROM pair_features f JOIN pair_feature_provenance p ON p.pair_feature_id = f.id
       WHERE f.investigation_id = ? GROUP BY f.feature_name`
    ).bind(id).all<{ feature_name: string; hashes: string }>();
    expect(pairs.results).toHaveLength(5);
    for (const row of pairRows) {
      const hashes = row.provenance.map((p) => p.artifact_hash).sort().join(',');
      expect(pairs.results!.find((r) => r.feature_name === row.identity[5])?.hashes).toBe(hashes);
    }
  });
});

describe('#378 MUST 5: every batched statement names the investigation', () => {
  it('a batch in one investigation changes zero rows in another with the same accounts', async () => {
    const a = uid('b5-a');
    const b = uid('b5-b');
    await createInvestigation(testDb(), { id: a });
    await createInvestigation(testDb(), { id: b });
    const runA = await startRun(a);
    const runB = await startRun(b);
    await writeAccountFeatureBatch(testDb(), context(b, runB), accountRows(4));
    await writeAccountFeatureBatch(testDb(), context(a, runA), accountRows(4));
    // Same identities again in A: A supersedes its own rows only.
    await writeAccountFeatureBatch(testDb(), context(a, runA), accountRows(4));
    expect(await countRows('account_features', a)).toBe(8);
    expect(await countRows('account_features', a, true)).toBe(4);
    expect(await countRows('account_features', b)).toBe(4);
    expect(await countRows('account_features', b, true)).toBe(4);
  });

  it('superseding by id changes no row of another investigation', async () => {
    const a = uid('b5-ids-a');
    const b = uid('b5-ids-b');
    await createInvestigation(testDb(), { id: a });
    await createInvestigation(testDb(), { id: b });
    const runB = await startRun(b);
    await writeAccountFeatureBatch(testDb(), context(b, runB), accountRows(3));
    const ids = (await testDb().prepare('SELECT id FROM account_features WHERE investigation_id = ?')
      .bind(b).all<{ id: number }>()).results!.map((r) => r.id);
    await supersedeFeatureRows(testDb(), 'account_features', a, ids);
    expect(await countRows('account_features', b, true)).toBe(3);
  });
});

describe('#378 MUST 6: prior rows are superseded and kept', () => {
  it('a second batch with the same identities keeps the first rows and their provenance', async () => {
    const id = uid('b6');
    await createInvestigation(testDb(), { id });
    const runId = await startRun(id);
    await writeAccountFeatureBatch(testDb(), context(id, runId), accountRows(4));
    await writeAccountFeatureBatch(testDb(), context(id, runId), accountRows(4));
    expect(await countRows('account_features', id)).toBe(8);
    expect(await countRows('account_features', id, true)).toBe(4);
    expect(await countProvenance(id)).toBe(8);
  });

  it('no source file deletes feature rows, except purge', () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (entry.isFile() && path.endsWith('.ts') && !path.endsWith('investigations/purge.ts')) {
          if (/DELETE\s+FROM\s+(account|pair|event)_features/i.test(readFileSync(path, 'utf8'))) offenders.push(path);
        }
      }
    };
    walk(join(process.cwd(), 'implementation'));
    expect(offenders).toEqual([]);
  });
});

describe('#378 MUST 7: a failed batch stores no row value or SQL in error text', () => {
  it('the thrown error and the sanitized job text hold neither the value nor the SQL', async () => {
    const id = uid('b7');
    await createInvestigation(testDb(), { id });
    const runId = await startRun(id);
    const rows = accountRows(2);
    rows[0].packed.feature_value_text = CANARY;
    let caught: unknown;
    const thrown: Error[] = [];
    try {
      await writeAccountFeatureBatch(
        failing(testDb(), 'INSERT INTO account_features', `Duplicate entry '${CANARY}' for key 'synthetic'`, thrown),
        context(id, runId),
        rows
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(FeatureBatchWriteError);
    const text = `${(caught as Error).message} ${(caught as Error).stack ?? ''} ${JSON.stringify(caught)}`;
    expect(text).not.toContain(CANARY);
    expect(text).not.toMatch(/INSERT INTO/i);
    const jobText = sanitizeJobErrorMessage(caught);
    expect(jobText).not.toContain(CANARY);
    expect(jobText).not.toMatch(/INSERT INTO/i);
    // The control: the driver error that the batch swallowed did carry both.
    expect(thrown).toHaveLength(1);
    expect(thrown[0].message).toContain(CANARY);
    expect((thrown[0] as Error & { sql: string }).sql).toMatch(/INSERT INTO account_features/);
  });
});

describe('#378 MUST 8: no connection is shared between requests in the Worker', () => {
  it('db.ts and the worker modules hold no module scope connection or pool', () => {
    const root = process.cwd();
    const db = readFileSync(join(root, 'implementation/db.ts'), 'utf8');
    expect(db).not.toMatch(/createPool|createPoolCluster/);
    // Every connection comes from createMysqlConnection inside a function.
    const moduleScope = db.split('\n').filter((line) => /^(let|var|const)\s/.test(line));
    for (const line of moduleScope) expect(line).not.toMatch(/createMysqlConnection|createConnection|mysql\./);

    const dir = join(root, 'implementation/workers');
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.ts')) continue;
      const source = readFileSync(join(dir, name), 'utf8');
      expect(source, name).not.toMatch(/createPool|createConnection|createMysqlConnection|from 'mysql2/);
      for (const line of source.split('\n').filter((l) => /^(let|var)\s/.test(l))) {
        expect(line, name).not.toMatch(/Database|connection|pool/i);
      }
    }
  });
});

/** Count transactions, and run `after` when the first one has committed. */
function afterFirstCommit(real: DatabaseClient, after: () => Promise<void> = async () => {}) {
  let transactions = 0;
  const client: DatabaseClient = {
    prepare: (sql) => real.prepare(sql),
    withTransaction: async (run) => {
      transactions += 1;
      const first = transactions === 1;
      const result = await real.withTransaction(run);
      if (first) await after();
      return result;
    },
  };
  return { client, transactions: () => transactions };
}

function withProvenance(count: number, each: number): FeatureBatchRow[] {
  return accountRows(count).map((row, i) => ({
    ...row,
    provenance: Array.from({ length: each }, (_, j) => ({
      artifact_hash: `${i}-${j}`.padStart(64, '0'),
      manifest_entry_hash: 'a'.repeat(64),
    })),
  }));
}

describe('#529 N12: one batch transaction has a bound on provenance rows', () => {
  it('splits between feature rows and writes an oversized row alone', () => {
    const sizes = (rows: FeatureBatchRow[]) => chunkFeatureRows(rows).map((chunk) => chunk.length);
    expect(FEATURE_BATCH_PROVENANCE_ROWS).toBe(1000);
    expect(sizes(withProvenance(3, 400))).toEqual([2, 1]);
    expect(sizes(withProvenance(2, 500))).toEqual([2]);
    expect(sizes(withProvenance(2, 1001))).toEqual([1, 1]);
  });

  it('a seal between two batches leaves every committed feature with all of its provenance', async () => {
    const id = uid('n12');
    await createInvestigation(testDb(), { id });
    const runId = await startRun(id);
    const db = afterFirstCommit(testDb(), async () => {
      expect(await sealInvestigationIfActive(env.DB, id, new Date().toISOString())).toBe(true);
    });

    await expect(writeAccountFeatureBatch(db.client, context(id, runId), withProvenance(3, 400)))
      .rejects.toMatchObject({ code: 'read_only' });

    expect(db.transactions()).toBe(2);
    const { results } = await testDb().prepare(
      `SELECT f.feature_name, COUNT(p.artifact_hash) AS c FROM account_features f
       LEFT JOIN account_feature_provenance p ON p.account_feature_id = f.id
       WHERE f.investigation_id = ? GROUP BY f.id ORDER BY f.id`
    ).bind(id).all<{ feature_name: string; c: number }>();
    expect(results!.map((row) => Number(row.c))).toEqual([400, 400]);
  });
});

/** Two rows that differ only in how the account is written. The second is later. */
function twoSpellings(first: string, second: string): FeatureBatchRow[] {
  return [first, second].map((account, i) => ({
    ...accountRows(1, 'same', account)[0],
    packed: { feature_value_text: null, feature_value_numeric: i + 1, feature_value_json: null },
    provenance: [{ artifact_hash: String(i + 1).padStart(64, 'e'), manifest_entry_hash: 'a'.repeat(64) }],
  }));
}

async function activeWithProvenance(id: string) {
  const { results } = await testDb().prepare(
    `SELECT f.account_identifier AS account, f.feature_value_numeric AS value, p.artifact_hash AS hash
     FROM account_features f JOIN account_feature_provenance p ON p.account_feature_id = f.id
     WHERE f.investigation_id = ? AND f.superseded_at IS NULL ORDER BY f.id`
  ).bind(id).all<{ account: string; value: number; hash: string }>();
  return results!.map((row) => [row.account, Number(row.value), row.hash]);
}

describe('#529 N13: identities that the table collation finds equal are one identity', () => {
  it.each([
    ['case', 'Alice', 'alice'],
    ['an accent', 'jose', 'jos\u00e9'],
    ['an ignorable character', 'carol', 'car\u200bol'],
  ])('the later row wins at chunk sizes 1 and 50 (%s)', async (_name, first, second) => {
    for (const maxRows of [1, 50]) {
      const id = uid(`n13-${maxRows}`);
      await createInvestigation(testDb(), { id });
      const runId = await startRun(id);
      expect(await writeAccountFeatureBatch(
        testDb(), { ...context(id, runId), maxRows }, twoSpellings(first, second)
      )).toBe(2);
      expect(await activeWithProvenance(id)).toEqual([[second, 2, '2'.padStart(64, 'e')]]);
      // Nothing is deleted: the row that lost stays, superseded.
      expect(await countRows('account_features', id)).toBe(2);
    }
  });

  // Some collations join a trailing space and some do not, so no winner is fixed.
  it('gives the same active rows at chunk sizes 1 and 50 (a trailing space)', async () => {
    const results: unknown[] = [];
    for (const maxRows of [1, 50]) {
      const id = uid(`n13-space-${maxRows}`);
      await createInvestigation(testDb(), { id });
      const runId = await startRun(id);
      expect(await writeAccountFeatureBatch(
        testDb(), { ...context(id, runId), maxRows }, twoSpellings('bob', 'bob ')
      )).toBe(2);
      results.push(await activeWithProvenance(id));
      expect(await countRows('account_features', id)).toBe(2);
    }
    expect(results[1]).toEqual(results[0]);
  });

  it('writes row by row when the database joins two rows that the fold kept apart', async () => {
    // Small and full-size hiragana are equal to the database. The fold misses this.
    const rows = twoSpellings('\u3041', '\u3042');
    expect(chunkFeatureRows(rows)).toHaveLength(1);

    for (const maxRows of [1, 50]) {
      const id = uid(`n13-retry-${maxRows}`);
      await createInvestigation(testDb(), { id });
      const runId = await startRun(id);
      expect(await writeAccountFeatureBatch(testDb(), { ...context(id, runId), maxRows }, rows)).toBe(2);
      expect(await activeWithProvenance(id)).toEqual([['\u3042', 2, '2'.padStart(64, 'e')]]);
      expect(await countRows('account_features', id)).toBe(2);
      expect(await countProvenance(id)).toBe(2);
    }
  });

  it.each([Number.NaN, 0, -1])('keeps the row limit when maxRows is %s', async (maxRows) => {
    const id = uid('n12-max');
    await createInvestigation(testDb(), { id });
    const runId = await startRun(id);
    const db = afterFirstCommit(testDb());
    await writeAccountFeatureBatch(db.client, { ...context(id, runId), maxRows }, accountRows(FEATURE_BATCH_ROWS + 1));
    expect(db.transactions()).toBe(2);
  });

  it('rolls the batch back when the read-back does not match the rows written', async () => {
    const id = uid('n13-readback');
    await createInvestigation(testDb(), { id });
    const runId = await startRun(id);
    const real = testDb();
    let emptied = 0;
    const client: DatabaseClient = {
      prepare: (sql) => real.prepare(sql),
      withTransaction: (run) => real.withTransaction((tx) => run({
        prepare(sql) {
          const statement = tx.prepare(sql);
          if (sql.startsWith('SELECT id, platform')) {
            emptied += 1;
            statement.all = async <T>() => ({
              success: true, meta: { changes: 0, last_row_id: 0, duration: 0 }, results: [] as T[],
            });
          }
          return statement;
        },
      })),
    };

    await expect(writeAccountFeatureBatch(client, context(id, runId), accountRows(3)))
      .rejects.toBeInstanceOf(FeatureBatchWriteError);
    expect(emptied).toBe(1);
    expect(await countRows('account_features', id)).toBe(0);
    expect(await countProvenance(id)).toBe(0);
  });

  it('the prior-row SELECT finds no row of another investigation', async () => {
    const a = uid('n13-prior-a');
    const b = uid('n13-prior-b');
    await createInvestigation(testDb(), { id: a });
    await createInvestigation(testDb(), { id: b });
    const runA = await startRun(a);
    await writeAccountFeatureBatch(testDb(), context(b, await startRun(b)), accountRows(3));
    const real = testDb();
    const statements: string[] = [];
    const client: DatabaseClient = {
      prepare: (sql) => real.prepare(sql),
      withTransaction: (run) => real.withTransaction((tx) => run({
        prepare(sql) {
          statements.push(sql);
          return tx.prepare(sql);
        },
      })),
    };

    // A has no prior row, so there is nothing to supersede and no UPDATE runs.
    await writeAccountFeatureBatch(client, context(a, runA), accountRows(3));
    expect(statements.filter((sql) => sql.includes('SET superseded_at'))).toEqual([]);
    expect(await countRows('account_features', b, true)).toBe(3);
  });
});
