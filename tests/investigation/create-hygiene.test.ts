import { describe, expect, it } from 'vitest';
import worker from '../../implementation/workers/index';
import { env, testDb } from '../helpers/test-env';
import { generateAccessToken } from '../../implementation/investigations/access';

function uid(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
}

describe('POST /investigations hygiene (#282)', () => {
  it('rejects an id that would break Content-Disposition or R2 keys', async () => {
    const res = await worker.fetch(
      new Request('http://localhost/investigations', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'CF-Connecting-IP': uid('ip-badid'),
        },
        body: JSON.stringify({ id: 'bad/"id\r\n', name: 'nope' }),
      }),
      env
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe('invalid_investigation_id');
  });

  it('returns 429 create_cap_exceeded after the per-IP window fills', async () => {
    const ip = uid('ip-cap');
    const createEnv = { ...env, MAX_INVESTIGATION_CREATES_PER_WINDOW: '2' };
    const statuses: number[] = [];
    for (let i = 0; i < 3; i++) {
      const res = await worker.fetch(
        new Request('http://localhost/investigations', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'CF-Connecting-IP': ip,
          },
          body: JSON.stringify({ id: uid(`cap-hygiene-${i}`), name: 'cap' }),
        }),
        createEnv
      );
      statuses.push(res.status);
    }
    expect(statuses.slice(0, 2)).toEqual([201, 201]);
    expect(statuses[2]).toBe(429);
    const body = (await (
      await worker.fetch(
        new Request('http://localhost/investigations', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'CF-Connecting-IP': ip,
          },
          body: JSON.stringify({ id: uid('cap-hygiene-extra'), name: 'cap' }),
        }),
        createEnv
      )
    ).json()) as { error?: string };
    expect(body.error).toBe('create_cap_exceeded');
  });

  it('assigns a fresh internal archive generation when a purged id is reused', async () => {
    const id = uid('archive-generation');
    const create = () => worker.fetch(
      new Request('http://localhost/investigations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': uid('ip-generation') },
        body: JSON.stringify({ id, name: 'archive test' }),
      }),
      env
    );
    const readGeneration = () => testDb().prepare('SELECT archive_generation FROM investigations WHERE id = ?')
      .bind(id).first<string>('archive_generation');

    const first = await create();
    expect(first.status).toBe(201);
    const body = await first.json() as { access_token: string };
    expect(body).not.toHaveProperty('archive_generation');
    const generation = await readGeneration();
    expect(generation).toMatch(/^[0-9a-f-]{36}$/);

    const deleted = await worker.fetch(
      new Request(`http://localhost/investigations/${id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${body.access_token}` },
      }),
      env
    );
    expect(deleted.status).toBe(200);
    expect(await readGeneration()).toBeNull();

    const second = await create();
    expect(second.status).toBe(201);
    const newGeneration = await readGeneration();
    expect(newGeneration).toMatch(/^[0-9a-f-]{36}$/);
    expect(newGeneration).not.toBe(generation);
    const retired = await testDb().prepare(
      'SELECT archive_generation FROM retired_archive_generations WHERE archive_generation IN (?, ?)'
    ).bind(generation, newGeneration).all<{ archive_generation: string }>();
    expect(retired.results).toEqual([{ archive_generation: generation }]);
  });

  it('treats a missing investigation the same as a bad token', async () => {
    const token = generateAccessToken();
    const missing = await worker.fetch(
      new Request(`http://localhost/investigations/${uid('missing-inv')}/summary`, {
        headers: { Authorization: `Bearer ${token}` },
      }),
      env
    );
    expect(missing.status).toBe(401);
    expect((await missing.json() as { code?: string }).code).toBe('invalid_token');

    const noToken = await worker.fetch(
      new Request(`http://localhost/investigations/${uid('missing-inv')}/summary`),
      env
    );
    expect(noToken.status).toBe(401);
    expect((await noToken.json() as { code?: string }).code).toBe('missing_token');
  });
});
