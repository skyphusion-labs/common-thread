/**
 * The Worker signs the manifest of a sealed investigation (paper 3.1.3) when
 * SIGNER_PRIVATE_KEY is set, so GET /verify can read allValid true. Synthetic
 * data only.
 */
import { describe, expect, it, vi } from 'vitest';
import worker from '../../implementation/workers/index';
import { env, testDb } from '../helpers/test-env';
import { createInvestigation } from '../helpers/db';
import { generateKeyPair, signManifest } from '../../implementation/archive/signing';
import {
  investigationManifestPath,
  investigationSignaturesPath,
} from '../../implementation/archive/paths';
import { manifestSha256 } from '../../implementation/archive/signing';
import { ManifestSigner } from '../../implementation/archive/signing';
import { ManifestStore } from '../../implementation/archive/manifest';
import { collectArtifact } from '../../implementation/archive/example';
import { queryInvestigationFeatures } from '../../implementation/features/query';
import { TwitterAccountMetadataExtractor } from '../../implementation/extractors/account-metadata/twitter';
import { runAccountExtractors } from '../../implementation/extractors/runner';
import type { Env } from '../../implementation/workers/index';

function uid(): string {
  return `sig-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
}

function line(id: string, n: number): string {
  return JSON.stringify({
    hash: n.toString(16).padStart(64, '0'),
    source: 'synthetic',
    collectedAt: new Date(1700000000000 + n * 1000).toISOString(),
    investigationId: id,
    collectionMethod: { tool: 'test', version: '1' },
    status: 'present',
  }) + '\n';
}

async function setup(withManifest = true) {
  const id = uid();
  const { accessToken } = await createInvestigation(testDb(), { id, status: 'active' });
  if (withManifest) {
    await env.ARCHIVE.put(
      investigationManifestPath(id),
      new TextEncoder().encode(line(id, 1) + line(id, 2))
    );
  }
  return { id, headers: { 'X-Investigation-Token': accessToken } };
}

async function seal(id: string, headers: Record<string, string>, e: Env) {
  const res = await worker.fetch(
    new Request(`http://localhost/investigations/${id}/seal`, { method: 'POST', headers }),
    e
  );
  return { res, body: (await res.json()) as Record<string, any> };
}

async function verify(id: string, headers: Record<string, string>, e: Env = env) {
  const res = await worker.fetch(
    new Request(`http://localhost/verify?investigation=${id}`, { headers }),
    e
  );
  return (await res.json()) as Record<string, any>;
}

async function sigCount(id: string): Promise<number> {
  const res = await worker.fetch(
    new Request(`http://localhost/signatures?investigation=${id}`, {
      headers: (await setupHeaders.get(id)) ?? {},
    }),
    env
  );
  return ((await res.json()) as { count: number }).count;
}
const setupHeaders = new Map<string, Record<string, string>>();

describe('manifest signing at seal', () => {
  it('signs on seal, and GET /verify reads allValid true', async () => {
    const { privateKey, publicKey } = await generateKeyPair();
    const { id, headers } = await setup();
    setupHeaders.set(id, headers);
    const e = { ...env, SIGNER_PRIVATE_KEY: privateKey, SIGNER_ID: 'practitioner-a' };

    const { res, body } = await seal(id, headers, e);
    expect(res.status).toBe(200);
    expect(body.manifest_signature).toBe('signed');
    expect(JSON.stringify(body)).not.toContain(privateKey);

    const v = await verify(id, headers);
    expect(v).toMatchObject({ totalSignatures: 1, validSignatures: 1, allValid: true });

    const listed = await worker.fetch(
      new Request(`http://localhost/signatures?investigation=${id}`, { headers }),
      env
    );
    const sigs = ((await listed.json()) as { signatures: Array<Record<string, string>> }).signatures;
    expect(sigs[0].publicKey).toBe(publicKey);
    expect(sigs[0].signerId).toBe('practitioner-a');
    expect(JSON.stringify(sigs)).not.toContain(privateKey);
  });

  it('writes one signature per manifest state: a repeat seal adds none', async () => {
    const { privateKey } = await generateKeyPair();
    const { id, headers } = await setup();
    setupHeaders.set(id, headers);
    const e = { ...env, SIGNER_PRIVATE_KEY: privateKey };

    expect((await seal(id, headers, e)).body.manifest_signature).toBe('signed');
    const again = await seal(id, headers, e);
    expect(again.body.manifest_signature).toBe('already_signed');
    expect(await sigCount(id)).toBe(1);
  });

  it('a repeat seal after the key is added signs the sealed manifest', async () => {
    const { privateKey } = await generateKeyPair();
    const { id, headers } = await setup();
    setupHeaders.set(id, headers);

    expect((await seal(id, headers, env)).body.manifest_signature).toBe('no_key');
    expect((await verify(id, headers)).allValid).toBe(false);

    const e = { ...env, SIGNER_PRIVATE_KEY: privateKey };
    expect((await seal(id, headers, e)).body.manifest_signature).toBe('signed');
    expect((await verify(id, headers)).allValid).toBe(true);
  });

  it('a tampered manifest line makes GET /verify read allValid false', async () => {
    const { privateKey } = await generateKeyPair();
    const { id, headers } = await setup();
    const e = { ...env, SIGNER_PRIVATE_KEY: privateKey };
    await seal(id, headers, e);
    expect((await verify(id, headers)).allValid).toBe(true);

    await env.ARCHIVE.put(
      investigationManifestPath(id),
      new TextEncoder().encode(line(id, 1) + line(id, 3))
    );
    const v = await verify(id, headers);
    expect(v).toMatchObject({ totalSignatures: 1, validSignatures: 0, allValid: false });
  });

  it('writes nothing without a key: no signature, allValid false', async () => {
    const { id, headers } = await setup();
    const { res, body } = await seal(id, headers, env);
    expect(res.status).toBe(200);
    expect(body.manifest_signature).toBe('no_key');
    expect(await env.ARCHIVE.head(investigationSignaturesPath(id))).toBeNull();
    expect(await verify(id, headers)).toMatchObject({ totalSignatures: 0, allValid: false });
  });

  it('writes nothing for a sealed investigation with no manifest', async () => {
    const { privateKey } = await generateKeyPair();
    const { id, headers } = await setup(false);
    const { res, body } = await seal(id, headers, { ...env, SIGNER_PRIVATE_KEY: privateKey });
    expect(res.status).toBe(200);
    expect(body.manifest_signature).toBe('no_manifest');
    expect(await env.ARCHIVE.head(investigationSignaturesPath(id))).toBeNull();
  });

  it('a bad key reports failed, still seals, and never logs the key', async () => {
    const { id, headers } = await setup();
    const badKey = 'c2hvcnQ='; // 5 bytes, not a 32 byte seed
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { res, body } = await seal(id, headers, { ...env, SIGNER_PRIVATE_KEY: badKey });
      expect(res.status).toBe(200);
      expect(body.investigation.status).toBe('sealed');
      expect(body.manifest_signature).toBe('failed');
      expect(spy).toHaveBeenCalled();
      expect(JSON.stringify(spy.mock.calls)).not.toContain(badKey);
    } finally {
      spy.mockRestore();
    }
  });

  describe('anchor: the Worker never signs a changed manifest', () => {
    const tamper = (id: string) =>
      env.ARCHIVE.put(investigationManifestPath(id), new TextEncoder().encode(line(id, 9)));

    async function packetStatus(id: string, headers: Record<string, string>, e: Env) {
      await testDb().prepare(
        `INSERT INTO attribution_runs (
           investigation_id, account_a, account_b, platform_a, platform_b,
           model_name, model_version, reasoning_prompt_version, input_feature_count,
           confidence_band, output_summary, output_json, started_at, completed_at, manifest_hash_at_run
         ) VALUES (?, 'alpha_synth', 'beta_synth', 'twitter', 'twitter',
           'test-model', 'test', 'test', 0, 'insufficient', 'Synthetic run', ?, ?, ?, 'test')`
      ).bind(id, JSON.stringify({ claims: [] }), 'n', 'n').run();
      return worker.fetch(
        new Request(`http://localhost/investigations/${id}/packet`, { headers }),
        e
      );
    }

    it('stores the manifest hash at seal', async () => {
      const { id, headers } = await setup();
      await seal(id, headers, env);
      const row = await testDb().prepare('SELECT sealed_manifest_sha256 AS h FROM investigations WHERE id = ?')
        .bind(id).first<{ h: string }>();
      expect(row?.h).toBe(await manifestSha256(env.ARCHIVE, id));
    });

    it('tamper and delete the sidecar: a repeat seal and a packet build sign nothing', async () => {
      const { privateKey } = await generateKeyPair();
      const e = { ...env, SIGNER_PRIVATE_KEY: privateKey };
      const { id, headers } = await setup();
      await seal(id, headers, env); // no key: anchor stored, nothing signed
      await tamper(id);
      await env.ARCHIVE.delete?.(investigationSignaturesPath(id));

      const again = await seal(id, headers, e);
      expect(again.body.manifest_signature).toBe('manifest_changed');
      expect(await env.ARCHIVE.head(investigationSignaturesPath(id))).toBeNull();

      const res = await packetStatus(id, headers, e);
      expect(res.status).toBe(200);
      expect(await env.ARCHIVE.head(investigationSignaturesPath(id))).toBeNull();
      expect((await verify(id, headers, e)).allValid).toBe(false);
    });

    it('tamper with the sidecar left in place: no second record, verify reads false', async () => {
      const { privateKey } = await generateKeyPair();
      const e = { ...env, SIGNER_PRIVATE_KEY: privateKey };
      const { id, headers } = await setup();
      setupHeaders.set(id, headers);
      await seal(id, headers, e);
      await tamper(id);
      expect((await seal(id, headers, e)).body.manifest_signature).toBe('manifest_changed');
      expect(await sigCount(id)).toBe(1);
      expect((await verify(id, headers, e)).allValid).toBe(false);
    });

    it('a row sealed before the anchor existed is not signed by a packet build; a repeat seal anchors and signs', async () => {
      const { privateKey } = await generateKeyPair();
      const e = { ...env, SIGNER_PRIVATE_KEY: privateKey };
      const id = uid();
      const { accessToken } = await createInvestigation(testDb(), { id, status: 'sealed' });
      const headers = { 'X-Investigation-Token': accessToken };
      setupHeaders.set(id, headers);
      await env.ARCHIVE.put(investigationManifestPath(id), new TextEncoder().encode(line(id, 1)));

      await packetStatus(id, headers, e);
      expect(await env.ARCHIVE.head(investigationSignaturesPath(id))).toBeNull();

      expect((await seal(id, headers, e)).body.manifest_signature).toBe('signed');
      expect(await sigCount(id)).toBe(1);
    });
  });

  describe('GET /verify trusts only the deployment key', () => {
    it('a swapped self-signed sidecar reads allValid false, untrusted', async () => {
      const dep = await generateKeyPair();
      const attacker = await generateKeyPair();
      const e = { ...env, SIGNER_PRIVATE_KEY: dep.privateKey };
      const { id, headers } = await setup();
      await seal(id, headers, e);
      expect((await verify(id, headers, e)).allValid).toBe(true);

      await env.ARCHIVE.put(
        investigationManifestPath(id),
        new TextEncoder().encode(line(id, 7))
      );
      const forged = await signManifest(attacker.privateKey, await manifestSha256(env.ARCHIVE, id), {
        signerId: 'copied',
      });
      await env.ARCHIVE.put(
        investigationSignaturesPath(id),
        new TextEncoder().encode(JSON.stringify(forged) + '\n')
      );

      const v = await verify(id, headers, e);
      expect(v).toMatchObject({
        keyChecked: true,
        totalSignatures: 1,
        validSignatures: 0,
        untrustedSignatures: 1,
        allValid: false,
      });
    });

    it('without a deployment key the response says the key was not checked', async () => {
      const { id, headers } = await setup();
      expect((await verify(id, headers)).keyChecked).toBe(false);
    });

    it('a rotated key: old record untrusted, and allValid reads true after the repeat seal', async () => {
      const oldKey = await generateKeyPair();
      const newKey = await generateKeyPair();
      const { id, headers } = await setup();
      await seal(id, headers, { ...env, SIGNER_PRIVATE_KEY: oldKey.privateKey });
      const e = { ...env, SIGNER_PRIVATE_KEY: newKey.privateKey };
      expect(await verify(id, headers, e)).toMatchObject({ untrustedSignatures: 1, validSignatures: 0, allValid: false });

      expect((await seal(id, headers, e)).body.manifest_signature).toBe('signed');
      expect(await verify(id, headers, e)).toMatchObject({
        totalSignatures: 2,
        validSignatures: 1,
        untrustedSignatures: 1,
        allValid: true,
      });
    });

    it('swapping sealed B manifest and sidecar over A does not read valid for A', async () => {
      const dep = await generateKeyPair();
      const e = { ...env, SIGNER_PRIVATE_KEY: dep.privateKey };
      const a = await setup();
      const b = await setup();
      await env.ARCHIVE.put(investigationManifestPath(b.id), new TextEncoder().encode(line(b.id, 5)));
      await seal(a.id, a.headers, e);
      await seal(b.id, b.headers, e);
      expect((await verify(a.id, a.headers, e)).allValid).toBe(true);

      for (const path of [investigationManifestPath(b.id), investigationSignaturesPath(b.id)]) {
        const bytes = new Uint8Array(await (await env.ARCHIVE.get(path))!.arrayBuffer());
        await env.ARCHIVE.put(path.replace(b.id, a.id), bytes);
      }
      expect(await verify(a.id, a.headers, e)).toMatchObject({
        matchesSeal: false,
        validSignatures: 0,
        allValid: false,
      });
    });

    it('with no private key, SIGNER_PUBLIC_KEY is the trusted key', async () => {
      const dep = await generateKeyPair();
      const attacker = await generateKeyPair();
      const { id, headers } = await setup();
      await seal(id, headers, { ...env, SIGNER_PRIVATE_KEY: dep.privateKey });
      const pub = { ...env, SIGNER_PUBLIC_KEY: dep.publicKey };
      expect(await verify(id, headers, pub)).toMatchObject({ keyChecked: true, allValid: true });
      const other = { ...env, SIGNER_PUBLIC_KEY: attacker.publicKey };
      expect(await verify(id, headers, other)).toMatchObject({
        keyChecked: true,
        untrustedSignatures: 1,
        allValid: false,
      });
    });

    it('a malformed key is reported, not read as no key', async () => {
      const dep = await generateKeyPair();
      const { id, headers } = await setup();
      await seal(id, headers, { ...env, SIGNER_PRIVATE_KEY: dep.privateKey });
      const bad = await verify(id, headers, { ...env, SIGNER_PRIVATE_KEY: 'c2hvcnQ=' });
      expect(bad).toMatchObject({ keyError: true, keyChecked: false });
      const fallback = await verify(id, headers, {
        ...env,
        SIGNER_PRIVATE_KEY: 'c2hvcnQ=',
        SIGNER_PUBLIC_KEY: dep.publicKey,
      });
      expect(fallback).toMatchObject({ keyError: true, keyChecked: true, allValid: true });
    });
  });

  describe('packet build', () => {
    async function addRun(id: string) {
      const now = new Date().toISOString();
      await testDb().prepare(
        `INSERT INTO attribution_runs (
           investigation_id, account_a, account_b, platform_a, platform_b,
           model_name, model_version, reasoning_prompt_version, input_feature_count,
           confidence_band, output_summary, output_json, started_at, completed_at, manifest_hash_at_run
         ) VALUES (?, 'alpha_synth', 'beta_synth', 'twitter', 'twitter',
           'test-model', 'test', 'test', 0, 'insufficient', 'Synthetic run', ?, ?, ?, 'test')`
      ).bind(id, JSON.stringify({ claims: [] }), now, now).run();
    }

    async function packet(id: string, headers: Record<string, string>, e: Env) {
      const res = await worker.fetch(
        new Request(`http://localhost/investigations/${id}/packet`, { headers }),
        e
      );
      expect(res.status).toBe(200);
      return (await res.json()) as { manifest_signature_status: { valid_signatures: number } };
    }

    it('signs a sealed investigation that has no signature yet, once', async () => {
      const { privateKey } = await generateKeyPair();
      const { id, headers } = await setup();
      setupHeaders.set(id, headers);
      await addRun(id);
      await seal(id, headers, env);
      expect(await sigCount(id)).toBe(0);

      const e = { ...env, SIGNER_PRIVATE_KEY: privateKey };
      expect((await packet(id, headers, e)).manifest_signature_status.valid_signatures).toBe(1);
      await packet(id, headers, e);
      expect(await sigCount(id)).toBe(1);
      expect((await verify(id, headers)).allValid).toBe(true);
    });

    it('a swapped self-signed sidecar is untrusted in both packets; no key reads key_checked false', async () => {
      const dep = await generateKeyPair();
      const attacker = await generateKeyPair();
      const e = { ...env, SIGNER_PRIVATE_KEY: dep.privateKey };
      const { id, headers } = await setup();
      await addRun(id);
      await seal(id, headers, e);

      await env.ARCHIVE.put(investigationManifestPath(id), new TextEncoder().encode(line(id, 7)));
      const forged = await signManifest(attacker.privateKey, await manifestSha256(env.ARCHIVE, id));
      await env.ARCHIVE.put(
        investigationSignaturesPath(id),
        new TextEncoder().encode(JSON.stringify(forged) + '\n')
      );

      type Status = { key_checked?: boolean; valid_signatures: number; untrusted_signatures?: number };
      const get = async (path: string, ee: Env) => {
        const res = await worker.fetch(new Request(`http://localhost${path}`, { headers }), ee);
        expect(res.status).toBe(200);
        return ((await res.json()) as { manifest_signature_status: Status }).manifest_signature_status;
      };
      const runId = (await testDb().prepare('SELECT MAX(id) AS id FROM attribution_runs WHERE investigation_id = ?')
        .bind(id).first<{ id: number }>())!.id;
      for (const path of [`/investigations/${id}/packet`, `/investigations/${id}/packet/${runId}`]) {
        expect(await get(path, e)).toMatchObject({
          key_checked: true,
          valid_signatures: 0,
          untrusted_signatures: 1,
        });
        expect(await get(path, env)).toMatchObject({ key_checked: false });
      }
    });

    it('a packet for A does not count B swapped manifest and sidecar', async () => {
      const dep = await generateKeyPair();
      const e = { ...env, SIGNER_PRIVATE_KEY: dep.privateKey };
      const a = await setup();
      const b = await setup();
      await env.ARCHIVE.put(investigationManifestPath(b.id), new TextEncoder().encode(line(b.id, 5)));
      await addRun(a.id);
      await seal(a.id, a.headers, e);
      await seal(b.id, b.headers, e);
      for (const path of [investigationManifestPath(b.id), investigationSignaturesPath(b.id)]) {
        const bytes = new Uint8Array(await (await env.ARCHIVE.get(path))!.arrayBuffer());
        await env.ARCHIVE.put(path.replace(b.id, a.id), bytes);
      }
      const status = (await packet(a.id, a.headers, e)).manifest_signature_status as unknown as {
        valid_signatures: number;
        matches_seal: boolean;
      };
      expect(status).toMatchObject({ valid_signatures: 0, matches_seal: false });
    });

    it('does not sign the open manifest of an active investigation', async () => {
      const { privateKey } = await generateKeyPair();
      const { id, headers } = await setup();
      setupHeaders.set(id, headers);
      await addRun(id);
      const e = { ...env, SIGNER_PRIVATE_KEY: privateKey };
      expect((await packet(id, headers, e)).manifest_signature_status.valid_signatures).toBe(0);
      expect(await sigCount(id)).toBe(0);
    });
  });
});

/**
 * #514: one decision reads the manifest object once. A bucket whose manifest
 * changes after the first read must not yield a reading that mixes the two.
 */
describe('single manifest read per decision (#514)', () => {
  function flipping(real: Env['ARCHIVE'], path: string, flipped: Uint8Array) {
    const state = { manifestReads: 0 };
    const bucket = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === 'get') {
          return async (key: string) => {
            if (key !== path) return target.get(key);
            state.manifestReads += 1;
            if (state.manifestReads === 1) return target.get(key);
            return {
              arrayBuffer: async () => flipped.slice().buffer as ArrayBuffer,
              text: async () => new TextDecoder().decode(flipped),
            };
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    }) as Env['ARCHIVE'];
    return { bucket, state };
  }

  it('GET /verify reads the manifest once and never reads allValid true from a flipped second read', async () => {
    const { privateKey } = await generateKeyPair();
    const { id, headers } = await setup();
    const e = { ...env, SIGNER_PRIVATE_KEY: privateKey };
    await seal(id, headers, e);
    expect((await verify(id, headers, e)).allValid).toBe(true);

    // Sealed bytes first, other bytes after: the reading stays on the first.
    const other = new TextEncoder().encode(line(id, 9));
    const f = flipping(env.ARCHIVE, investigationManifestPath(id), other);
    const v = await verify(id, headers, { ...e, ARCHIVE: f.bucket });
    expect(f.state.manifestReads).toBe(1);
    expect(v.allValid).toBe(true);

    // Other bytes first (a real tamper), sealed bytes after: must read false.
    const sealed = new Uint8Array(await (await env.ARCHIVE.get(investigationManifestPath(id)))!.arrayBuffer());
    await env.ARCHIVE.put(investigationManifestPath(id), other);
    const g = flipping(env.ARCHIVE, investigationManifestPath(id), sealed);
    const w = await verify(id, headers, { ...e, ARCHIVE: g.bucket });
    expect(g.state.manifestReads).toBe(1);
    expect(w.allValid).toBe(false);
  });

  it('verifyAllWithHash returns the hash of the bytes it verified', async () => {
    const { privateKey } = await generateKeyPair();
    const { id, headers } = await setup();
    await seal(id, headers, { ...env, SIGNER_PRIVATE_KEY: privateKey });
    const path = investigationManifestPath(id);
    const first = await manifestSha256(env.ARCHIVE, id);
    const f = flipping(env.ARCHIVE, path, new TextEncoder().encode(line(id, 9)));
    const out = await new ManifestSigner({ bucket: f.bucket, investigationId: id }).verifyAllWithHash();
    expect(f.state.manifestReads).toBe(1);
    expect(out.manifestHash).toBe(first);
    expect(out.results.every((r) => r.valid)).toBe(true);
  });

  it('snapshot derives entries and hash from one read', async () => {
    const { id } = await setup();
    const path = investigationManifestPath(id);
    const first = await manifestSha256(env.ARCHIVE, id);
    const f = flipping(env.ARCHIVE, path, new TextEncoder().encode(line(id, 9)));
    const snap = await new ManifestStore({ bucket: f.bucket, investigationId: id }).snapshot();
    expect(f.state.manifestReads).toBe(1);
    expect(snap.present).toBe(true);
    expect(snap.sha256).toBe(first);
    expect(snap.entries.map((x) => x.hash)).toEqual([(1).toString(16).padStart(64, '0'), (2).toString(16).padStart(64, '0')]);
  });

  // A sealed investigation whose one cited signal has provenance to one
  // manifest entry, so the packet extract is not empty.
  async function citedSetup() {
    const db = testDb();
    const id = uid();
    const { accessToken } = await createInvestigation(db, { id, status: 'active' });
    const headers = { 'X-Investigation-Token': accessToken };
    const original = await collectArtifact(
      env,
      new TextEncoder().encode(JSON.stringify({ id: '100', username: 'alpha_synth', name: 'Original' })),
      {
        source: 'https://x.com/alpha_synth/profile',
        investigationId: id,
        account: 'alpha_synth',
        tool: 'apify-twitter-profile',
        toolVersion: '1',
        mimeType: 'application/json',
      }
    );
    await runAccountExtractors({ DB: db, ARCHIVE: env.ARCHIVE }, {
      investigationId: id,
      extractors: [new TwitterAccountMetadataExtractor()],
    });
    const [feature] = (await queryInvestigationFeatures(env.DB, { investigationId: id, scope: 'account' }))
      .account_features.filter((f) => f.feature_name === 'display_name');
    const output = { claims: [{ citations: [{ signal_id: `account:${feature.id}` }] }] };
    const now = new Date().toISOString();
    const run = await db.prepare(
      `INSERT INTO attribution_runs (
         investigation_id, account_a, account_b, platform_a, platform_b,
         model_name, model_version, reasoning_prompt_version, input_feature_count,
         confidence_band, output_summary, output_json, started_at, completed_at, manifest_hash_at_run
       ) VALUES (?, 'alpha_synth', 'beta_synth', 'twitter', 'twitter',
         'test-model', 'test', 'test', 1, 'insufficient', 'Synthetic run', ?, ?, ?, 'test')`
    ).bind(id, JSON.stringify(output), now, now).run();
    await seal(id, headers, env);
    return { id, headers, runId: Number(run.meta.last_row_id), artifactHash: original.hash };
  }

  for (const scope of ['per-run', 'investigation'] as const) {
    it(`the ${scope} packet reads the manifest once; extract and hash come from that read`, async () => {
      const { id, headers, runId, artifactHash } = await citedSetup();
      const path = investigationManifestPath(id);
      // Later reads return a manifest without the cited entry.
      const f = flipping(env.ARCHIVE, path, new TextEncoder().encode(line(id, 9)));
      const url = scope === 'per-run'
        ? `http://localhost/investigations/${id}/packet/${runId}`
        : `http://localhost/investigations/${id}/packet`;
      const res = await worker.fetch(new Request(url, { headers }), { ...env, ARCHIVE: f.bucket });
      expect(res.status).toBe(200);
      expect(f.state.manifestReads).toBe(1);
      const body = (await res.json()) as {
        manifest_extract: Array<{ hash: string }>;
        manifest_signature_status: { matches_seal: boolean };
      };
      expect(body.manifest_extract.map((x) => x.hash)).toEqual([artifactHash]);
      expect(body.manifest_signature_status.matches_seal).toBe(true);
    });
  }
});
