import { createHash, createHmac } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import fixture from '../../../contracts/fleet-report-v1/fixtures/healthy.json';
import type { Env } from '../src/env.ts';
import { handleRequest } from '../src/http.ts';
import { FleetApi } from '../src/index.ts';
import { Ops, VpsOps } from '../src/ops.ts';
import { handleReceipt } from '../src/receipt.ts';
import { MAX_REPORT_BYTES, REPORT_KEY_ID, REPORT_PATH, ReceiptError } from '../src/report.ts';
import { FleetState } from '../src/state.ts';

// FleetState and the HTTP and receipt surfaces, split from report.test.ts to keep each file a readable size.

function createFleetState(overrides: Partial<Env> = {}): { db: DatabaseSync; state: FleetState; env: Env } {
  const db = new DatabaseSync(':memory:');
  let depth = 0;
  const sql = {
    exec<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]) {
      const trimmed = query.trim();
      const stmt = db.prepare(trimmed);
      const params = bindings as (string | number | bigint | Uint8Array | null)[];
      if (/^(SELECT|PRAGMA|WITH)\b/i.test(trimmed)) {
        const rows = stmt.all(...params) as unknown as T[];
        return {
          toArray: () => rows,
          one: () => {
            const first = rows[0];
            if (rows.length !== 1 || !first) throw new Error(`Expected 1 row, got ${String(rows.length)}`);
            return first;
          },
          [Symbol.iterator]: () => rows[Symbol.iterator](),
        };
      }
      stmt.run(...params);
      const empty: T[] = [];
      return {
        toArray: () => empty,
        one: () => {
          throw new Error('Expected 1 row');
        },
        [Symbol.iterator]: () => empty[Symbol.iterator](),
      };
    },
  } as unknown as SqlStorage;
  const ctx = {
    storage: {
      sql,
      transactionSync<T>(fn: () => T): T {
        const sp = `sp_${String(++depth)}`;
        db.exec(`SAVEPOINT ${sp}`);
        try {
          const result = fn();
          db.exec(`RELEASE SAVEPOINT ${sp}`);
          return result;
        } catch (err) {
          db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
          db.exec(`RELEASE SAVEPOINT ${sp}`);
          throw err;
        } finally {
          depth -= 1;
        }
      },
    },
  } as unknown as DurableObjectState;
  const holder: { state?: FleetState } = {};
  const env: Env = {
    FLEET: {
      idFromName: (name: string) => name as unknown as DurableObjectId,
      get: () => holder.state as unknown as DurableObjectStub<FleetState>,
    } as unknown as DurableObjectNamespace<FleetState>,
    ASSETS: { fetch: () => Promise.resolve(new Response('ok')) } as unknown as Fetcher,
    PUBLIC_HOST: 'fleet.example.test',
    ACCESS_ISSUER: 'https://issuer.example.test',
    ACCESS_AUDIENCE: 'b'.repeat(64),
    HOST_KEY: 'vps',
    HOST_EPOCH: '1',
    REPORT_HMAC_KEY: 'a'.repeat(64),
    BUILD_SHA: '1'.repeat(40),
    ...overrides,
  };
  const state = new FleetState(ctx, env);
  holder.state = state;
  return { db, state, env };
}

const NOW = Date.parse('2026-10-03T00:00:00Z');

describe('FleetState change tracking, retention cap, and ops entrypoints', () => {
  const hashText = (text: string) => createHash('sha256').update(text).digest('hex');

  it('records state transitions (first_receipt, added, resolved) and caps change history at 256 rows', () => {
    const { db, state } = createFleetState();
    const firstText = JSON.stringify({ ...fixture, sequence: 1, receipt_id: '11111111-2222-4333-8444-555555555501' });
    const firstHash = hashText(firstText);
    expect(state.accept(firstText, firstHash, NOW)).toEqual({ accepted: true, sequence: 1 });
    // Duplicate retry with identical hash is idempotent and adds no change row.
    expect(state.accept(firstText, firstHash, NOW)).toEqual({ accepted: false, sequence: 1 });
    expect(() => state.accept(firstText, '0'.repeat(64), NOW)).toThrow(ReceiptError);

    // Alternate ssh failed / active across 135 sequences (> 256 state transitions) to verify the 256-entry cap.
    for (let seq = 2; seq <= 270; seq += 1) {
      const sshState = seq % 2 === 0 ? 'failed' : 'active';
      const payload = JSON.stringify({
        ...fixture,
        sequence: seq,
        receipt_id: `11111111-2222-4333-8444-${String(seq).padStart(12, '0')}`,
        daemons: { ...fixture.daemons, ssh: { state: sshState } },
      });
      expect(state.accept(payload, hashText(payload), NOW)).toEqual({ accepted: true, sequence: seq });
    }

    const totalChanges = (db.prepare('SELECT COUNT(*) AS n FROM changes').get() as { n: number }).n;
    expect(totalChanges).toBe(256);

    const view = JSON.parse(state.view(NOW)) as { changes: { code: string }[] };
    expect(view.changes).toHaveLength(32);
    expect(view.changes[0]?.code).toBe('daemon_ssh_failed');
    expect(view.changes[1]?.code).toBe('resolved_daemon_ssh_failed');
  });

  it('lists the runs of the jobs a report names, or of the recorded ones without its list, and refuses a malformed parent', async () => {
    const { env, state } = createFleetState({ DEV_AUTH_BYPASS: 'true', DEV_NOW: '2026-10-03T00:00:00Z' });
    const row = { state: 'ready', readiness_probe: false, active_count: 0 };
    const text = JSON.stringify({
      ...fixture,
      workload_inventory: {
        state: 'observed',
        workloads: [],
        jobs: ['alpha', 'beta'].map((key, index) => ({
          ...row,
          workload_key: key,
          last_schedule_time: `2026-10-02T2${String(index)}:00:00Z`,
          last_success_time: `2026-10-02T2${String(index)}:04:00Z`,
        })),
      },
    });
    state.accept(text, hashText(text), NOW);
    const read = async (path: string) => {
      const response = await handleRequest(new Request(`http://127.0.0.1/api/v1/${path}`), env);
      const body = await response.json<{ job_runs?: { name: string }[] }>();
      return { status: response.status, body };
    };
    const names = async (path: string) => (await read(path)).body.job_runs?.map((run) => run.name.split('/')[1]) ?? [];
    expect((await read('jobs/alpha/runs')).body).toEqual({
      job_runs: [
        {
          name: `jobs/alpha/runs/${String(Date.parse('2026-10-02T20:00:00Z') / 1000)}`,
          schedule_time: '2026-10-02T20:00:00Z',
          state: 'succeeded',
          end_time: '2026-10-02T20:04:00Z',
        },
      ],
    });
    expect(await names('jobs/-/runs')).toEqual(['alpha', 'beta']);
    expect(await names('jobs/-/runs?start_time=2026-10-02T20:30:00Z')).toEqual(['beta']);
    expect(await names('jobs/gone/runs')).toEqual([]);
    for (const path of ['jobs/Alpha/runs', 'jobs/-/runs?page_token=next', 'jobs/-/runs?page_size=-1'])
      expect((await read(path)).status).toBe(400);
    // What was recorded stays when the next report could not read the list, or read a part of it.
    let sequence = fixture.sequence;
    const report = (workload_inventory: unknown) => {
      sequence += 1;
      const next = JSON.stringify({ ...fixture, sequence, workload_inventory });
      state.accept(next, hashText(next), NOW);
    };
    report({ state: 'unavailable', workloads: [], jobs: [] });
    expect(await names('jobs/-/runs')).toEqual(['beta', 'alpha']);
    expect(await names('jobs/-/runs?start_time=2026-10-02T20:30:00Z')).toEqual(['beta']);
    const alpha = { ...row, workload_key: 'alpha', last_schedule_time: '2026-10-02T20:00:00Z' };
    report({ state: 'truncated', workloads: [], jobs: [alpha] });
    expect(await names('jobs/-/runs')).toEqual(['alpha', 'beta']);
    report({ state: 'observed', workloads: [], jobs: [alpha] });
    expect(await names('jobs/-/runs')).toEqual(['alpha']);
  });

  it('keeps when a workload’s running release changed, and nothing while it could not be verified', () => {
    const { state } = createFleetState();
    const runtimeOf = (sha: string | null) => {
      const runtime = structuredClone(fixture.runtime);
      const release = runtime.workloads[0]?.release as { actual: { source_sha: string } | null };
      if (sha === null || release.actual === null) release.actual = null;
      else release.actual.source_sha = sha;
      return runtime;
    };
    ['1', '1', null, '2'].forEach((digit, index) => {
      const text = JSON.stringify({
        ...fixture,
        sequence: index + 1,
        receipt_id: `11111111-2222-4333-8444-55555555550${String(index)}`,
        runtime: runtimeOf(digit === null ? null : digit.repeat(40)),
      });
      state.accept(text, hashText(text), NOW + index * 60_000);
    });
    const { releases } = JSON.parse(state.view(NOW)) as { releases: unknown[] };
    expect(releases).toEqual([
      { observation_time: '2026-10-03T00:03:00Z', workload: 'newsletter', source_sha: '2'.repeat(40) },
      { observation_time: '2026-10-03T00:00:00Z', workload: 'newsletter', source_sha: '1'.repeat(40) },
    ]);
  });

  it('delegates Ops and VpsOps (by its props) status() and rejects setGuard()', async () => {
    const { env } = createFleetState();
    const ctx = (props?: unknown) => ({ props }) as unknown as ExecutionContext;
    const fleetOps = new Ops(ctx(), env);
    expect((await fleetOps.status()).app).toBe('fleet');
    for (const app of ['newsletter', 'codex-gateway']) {
      const vps = new VpsOps(ctx({ app }), env);
      expect((await vps.status()).app).toBe(app);
      await expect(vps.setGuard({ level: 'normal', reason: '', until: null })).rejects.toThrow('invalid_input');
    }
    // Only an app Fleet reports for (the keys of SIGNALS, generated from app.toml), named by the binding.
    for (const props of [undefined, {}, { app: 'fleet' }, { app: 'mail-hero' }, { app: 1 }]) {
      await expect(new VpsOps(ctx(props), env).status()).rejects.toThrow('unavailable');
    }
    await expect(fleetOps.setGuard({ level: 'normal', reason: '', until: null })).rejects.toThrow('invalid_input');
  });
});

describe('HTTP and receipt error surfaces (http.ts & receipt.ts)', () => {
  const signBytes = (secret: string, bytes: Uint8Array) => {
    const key = Uint8Array.from(secret.match(/../g)?.map((h) => Number.parseInt(h, 16)) ?? []);
    return createHmac('sha256', key).update(bytes).digest('hex');
  };

  it('keeps the receipt behind the public host or a direct loopback connection', async () => {
    const { env } = createFleetState({ DEV_AUTH_BYPASS: 'true' });
    for (const origin of ['https://other.example.test', 'http://fleet.example.test', 'http://other.example.test']) {
      expect((await handleRequest(new Request(origin + REPORT_PATH), env)).status).toBe(404);
    }
    const proxied = new Request('http://127.0.0.1' + REPORT_PATH, { headers: { 'cf-ray': 'synthetic' } });
    expect((await handleRequest(proxied, env)).status).toBe(404);
    const local = await handleRequest(new Request('http://127.0.0.1' + REPORT_PATH), env);
    expect(local.status).toBe(405);
    expect(local.headers.get('cache-control')).toBe('no-store');
  });

  it('ignores a development clock on the public host and requires a current receipt key', async () => {
    const previous = 'a'.repeat(64);
    const { env, state } = createFleetState({
      REPORT_HMAC_KEY_PREVIOUS: previous,
      REPORT_HMAC_KEY: 'b'.repeat(64),
      DEV_NOW: '2026-10-02T00:00:00Z',
    });
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const body = new TextEncoder().encode(JSON.stringify(fixture));
    const send = (settings: Env) =>
      handleRequest(
        new Request('https://fleet.example.test' + REPORT_PATH, {
          method: 'POST',
          body,
          headers: {
            'content-type': 'application/json',
            'x-fleet-key-id': REPORT_KEY_ID,
            'x-fleet-signature': signBytes(previous, body),
          },
        }),
        settings,
      );
    expect((await send({ ...env, REPORT_HMAC_KEY: '' })).status).toBe(503);
    expect((await send(env)).status).toBe(200);
    expect(JSON.parse(state.view(NOW))).toMatchObject({ receive_time: '2026-10-03T00:00:00Z' });
  });

  it('authenticates node reads and reports Fleet as the domain of a refused program binding', async () => {
    const { env, state } = createFleetState({
      ACCESS_OWNER: 'owner@example.test',
      ACCESS_ISSUER: 'https://synthetic.cloudflareaccess.com',
    });
    const nodes = vi.spyOn(state, 'nodes');
    const request = new Request('https://fleet.example.test/api/v1/nodes');
    expect((await handleRequest(request, env)).status).toBe(401);
    expect(nodes).not.toHaveBeenCalled();
    const api = new FleetApi({ props: {} } as unknown as ExecutionContext, env);
    const denied = await api.fetch(request);
    expect(denied.status).toBe(401);
    const result = await denied.json<{ error: { details: unknown[] } }>();
    expect(result.error.details).toContainEqual(
      expect.objectContaining({ domain: 'fleet.ziyixi.science', reason: 'UNAUTHORIZED' }),
    );
  });

  it('rejects malformed receipt methods, headers, unconfigured HMAC key, empty/invalid UTF-8/oversized bodies, and DO exceptions', async () => {
    const { env } = createFleetState();
    const url = `https://fleet.example.test${REPORT_PATH}`;

    // 405 Method Not Allowed
    const getRes = await handleReceipt(new Request(url, { method: 'GET' }), env, NOW);
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get('allow')).toBe('POST');

    // 415 Unsupported Media Type
    const textRes = await handleReceipt(
      new Request(url, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' }),
      env,
      NOW,
    );
    expect(textRes.status).toBe(415);

    // 401 Missing x-fleet-key-id or malformed signature
    const noKeyRes = await handleReceipt(
      new Request(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-fleet-signature': 'a'.repeat(64) },
        body: '{}',
      }),
      env,
      NOW,
    );
    expect(noKeyRes.status).toBe(401);

    // 503 Unconfigured REPORT_HMAC_KEY
    const unconfiguredRes = await handleReceipt(
      new Request(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-fleet-key-id': REPORT_KEY_ID,
          'x-fleet-signature': 'a'.repeat(64),
        },
        body: '{}',
      }),
      { ...env, REPORT_HMAC_KEY: '' },
      NOW,
    );
    expect(unconfiguredRes.status).toBe(503);

    // 400 Empty (null) body
    const emptyBodyRes = await handleReceipt(
      new Request(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-fleet-key-id': REPORT_KEY_ID,
          'x-fleet-signature': 'a'.repeat(64),
        },
      }),
      env,
      NOW,
    );
    expect(emptyBodyRes.status).toBe(400);

    // 400 Invalid UTF-8 bytes with valid HMAC signature
    const badUtf8 = new Uint8Array([0xff, 0xfe]);
    const badUtf8Res = await handleReceipt(
      new Request(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-fleet-key-id': REPORT_KEY_ID,
          'x-fleet-signature': signBytes(env.REPORT_HMAC_KEY ?? '', badUtf8),
        },
        body: badUtf8,
      }),
      env,
      NOW,
    );
    expect(badUtf8Res.status).toBe(400);

    // 413 Oversized body
    const huge = new Uint8Array(MAX_REPORT_BYTES + 1);
    const hugeRes = await handleReceipt(
      new Request(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-fleet-key-id': REPORT_KEY_ID,
          'x-fleet-signature': 'a'.repeat(64),
        },
        body: huge,
      }),
      env,
      NOW,
    );
    expect(hugeRes.status).toBe(413);

    // 503 Unexpected DO exception
    const validBytes = new TextEncoder().encode(JSON.stringify(fixture));
    const validSig = signBytes(env.REPORT_HMAC_KEY ?? '', validBytes);
    const brokenEnv: Env = {
      ...env,
      FLEET: {
        idFromName: (name: string) => name as unknown as DurableObjectId,
        get: () =>
          ({ accept: () => Promise.reject(new Error('sqlite_io_error')) }) as unknown as DurableObjectStub<FleetState>,
      } as unknown as DurableObjectNamespace<FleetState>,
    };
    const doErrRes = await handleReceipt(
      new Request(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-fleet-key-id': REPORT_KEY_ID, 'x-fleet-signature': validSig },
        body: validBytes,
      }),
      brokenEnv,
      NOW,
    );
    expect(doErrRes.status).toBe(503);
    expect(await doErrRes.json()).toEqual({ error: 'unavailable' });
  });

  it('handles owner HTTP surface: wrong host 404, auth 503, non-GET 405, non-empty pageToken 400, DO exception 503, unknown /api/* 404, and asset fallback', async () => {
    const { env } = createFleetState({
      DEV_AUTH_BYPASS: 'true',
      DEV_NOW: '2026-10-03T00:00:00Z',
      ACCESS_OWNER: 'owner@example.test',
    });

    // Wrong host / non-local HTTP -> 404
    const wrongHost = await handleRequest(new Request('https://wrong.example.test/api/v1/status'), env);
    expect(wrongHost.status).toBe(404);

    // Auth not_configured / keys_unavailable -> 503
    const noBypassEnv: Env = { ...env, DEV_AUTH_BYPASS: 'false' };
    const unconfiguredAuth = await handleRequest(new Request('https://fleet.example.test/api/v1/status'), {
      ...noBypassEnv,
      ACCESS_AUDIENCE: '',
    });
    expect(unconfiguredAuth.status).toBe(503);

    const unavailable = vi.fn().mockRejectedValue(new Error('network_down'));
    vi.stubGlobal('fetch', unavailable);
    const header = btoa(JSON.stringify({ alg: 'RS256', kid: 'synthetic' }));
    const keysUnavailableAuth = await handleRequest(
      new Request('https://fleet.example.test/api/v1/status', {
        headers: { 'cf-access-jwt-assertion': `${header}.e30.AA` },
      }),
      {
        ...noBypassEnv,
        ACCESS_ISSUER: 'https://synthetic.cloudflareaccess.com',
        ACCESS_AUDIENCE: 'b'.repeat(64),
        ACCESS_OWNER: 'owner@example.test',
      },
    );
    expect(unavailable).toHaveBeenCalledOnce();
    expect(keysUnavailableAuth.status).toBe(503);
    vi.unstubAllGlobals();

    // Non-GET/HEAD on owner surface -> 405
    const postOwner = await handleRequest(new Request('http://127.0.0.1/api/v1/status', { method: 'POST' }), env);
    expect(postOwner.status).toBe(405);
    expect(postOwner.headers.get('allow')).toBe('GET, HEAD');

    // listNodes with non-empty page_token -> 400
    const badPageToken = await handleRequest(new Request('http://127.0.0.1/api/v1/nodes?page_token=next'), env);
    expect(badPageToken.status).toBe(400);

    // Unknown /api/* route -> 404
    const unknownApi = await handleRequest(new Request('http://127.0.0.1/api/v1/unknown'), env);
    expect(unknownApi.status).toBe(404);

    // A subpath of the receipt (which Access's bypass also covers) is no receipt: the owner surface answers it.
    const receiptSubpath = await handleRequest(new Request(`http://127.0.0.1${REPORT_PATH}/extra`), env);
    expect(receiptSubpath.status).toBe(404);
    const postSubpath = await handleRequest(
      new Request(`http://127.0.0.1${REPORT_PATH}/extra`, { method: 'POST', body: '{}' }),
      env,
    );
    expect(postSubpath.status).toBe(405);

    // DO exception in fromState -> 503
    const brokenDoEnv: Env = {
      ...env,
      FLEET: {
        idFromName: (name: string) => name as unknown as DurableObjectId,
        get: () => ({ view: () => Promise.reject(new Error('do_down')) }) as unknown as DurableObjectStub<FleetState>,
      } as unknown as DurableObjectNamespace<FleetState>,
    };
    const doFailure = await handleRequest(new Request('http://127.0.0.1/api/v1/fleetStatus'), brokenDoEnv);
    expect(doFailure.status).toBe(503);

    // Asset fallback with STRICT_CSP
    const assetRes = await handleRequest(new Request('http://127.0.0.1/'), env);
    expect(assetRes.status).toBe(200);
    expect(assetRes.headers.get('content-security-policy')).toContain("default-src 'self'");
  });
});
