/**
 * Home's signed client of the deployment daemon's operations method (src/platform-ops-client.ts) against a fake daemon
 * (test/platform-daemon.ts, the checks of platform/src/personal_cloud/deployment/ops_commands.py): the request it signs
 * and how (known answers with a synthetic key made from a seed here), its nonce and expiry, the receipt it reads back,
 * every refusal as a closed code, nothing sent without its settings or for an operation the registry does not run
 * through the daemon, and the bounds of a call. Every credential is synthetic.
 */
import type * as platform from '@ziyixi/proto/platform/ops/v1/ops_command_service_wire';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ANSWER_MAX_BYTES,
  canonicalBytes,
  nonceOf,
  platformOps,
  platformOpsSettings,
  REQUEST_TTL_MS,
  signedRequest,
  wholeSeconds,
  type PlatformFetch,
  type PlatformOpsConfig,
} from '../src/platform-ops-client.ts';
import { PlatformOpsKey, type KeyMaker } from '../src/platform-ops-key.ts';
import { REGISTRY } from '../src/registry.ts';
import type { OperationDef, RegistryDef } from '../src/registry-types.ts';
import { closeStores, homeStore } from './backup-fixture.ts';
import { CONFIG, FakeDaemon, ORIGIN, refusal } from './platform-daemon.ts';

afterEach(closeStores);

const NOW = Date.parse('2026-11-28T12:00:00Z');
const RUN = 'op-0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0';
const NONCE = '0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0';
const PKCS8_PREFIX = '302e020100300506032b657004220420';
/** The synthetic seed 0x11..0x30 (test/platform-ops-key.test.ts): its key id and its signature of the reconcile below. */
const SEED = Array.from({ length: 32 }, (_, index) => (0x11 + index).toString(16).padStart(2, '0')).join('');
const KEY_ID = 'home_5eb94e50e45a';
const RECONCILE_SIGNATURE = 'mK1WigokxRwENLQJ2Vw4dTitIHriWXZKfMGIafdo31scKaF5cTsQz-nFSl3peS-myiMKsNIy2YZ3Pai3xuhaAg';

const seeded: KeyMaker = async () => {
  const pkcs8 = Uint8Array.from(PKCS8_PREFIX.concat(SEED).match(/../g) ?? [], (byte) => Number.parseInt(byte, 16));
  const key = await crypto.subtle.importKey('pkcs8', pkcs8, { name: 'Ed25519' }, true, ['sign']);
  const { x } = (await crypto.subtle.exportKey('jwk', key)) as JsonWebKey;
  return {
    public_raw: Uint8Array.from(atob((x ?? '').replaceAll('-', '+').replaceAll('_', '/')), (char) =>
      char.charCodeAt(0),
    ),
    private_pkcs8: pkcs8,
  };
};

const operation = (id: string, method: OperationDef['method'], tier: 'T1' | 'T2'): OperationDef => ({
  entry: 'newsletter',
  id,
  title: '合成操作',
  description: '测试用的合成操作。',
  method,
  tier,
  undo: tier === 'T1' ? 'idempotent' : 'manual',
  until_max_hours: null,
  target: null,
  per_utc_day: null,
  via: null,
  cost: { source_requests: 10, storage_requests: null, model_microusd: 0 },
  expected_signals: [],
});
/** The registry with the daemon's two operations declared for Newsletter, and one it declares over another method. */
const REG: RegistryDef = {
  ...REGISTRY,
  operations: [
    ...REGISTRY.operations.filter((op) => op.entry !== 'newsletter'),
    operation('newsletter_notion_reconcile', 'platform_op', 'T1'),
    operation('newsletter_notion_retry', 'platform_op', 'T2'),
    operation('synthetic_elsewhere', 'run_op', 'T1'),
  ],
};

let daemon: FakeDaemon;
let key: PlatformOpsKey;
let clock = NOW;
beforeEach(async () => {
  clock = NOW;
  daemon = new FakeDaemon(() => clock);
  key = new PlatformOpsKey(homeStore().storage, seeded);
  await daemon.install(KEY_ID, (await key.current(NOW)).public_key);
});

const client = (
  config: PlatformOpsConfig = CONFIG,
  fetcher: PlatformFetch = daemon.fetch,
  registry: RegistryDef = REG,
) => platformOps({ config, signer: key, registry, fetcher });

describe('the signed request', () => {
  it('is exactly the daemon’s fields, signed over its canonical bytes with known answers', async () => {
    const request = await signedRequest('newsletter_notion_reconcile', NONCE, key, NOW);
    expect(request).toEqual({
      op_id: 'newsletter_notion_reconcile',
      params: {},
      nonce: NONCE,
      expires_at: '2026-11-28T12:05:00Z',
      key_id: KEY_ID,
      signature: RECONCILE_SIGNATURE,
    });
    const signed = request as platform.RunOperationRequest;
    const fields = {
      op_id: signed.op_id,
      params: signed.params,
      nonce: signed.nonce,
      expires_at: signed.expires_at,
      key_id: signed.key_id,
    };
    expect(new TextDecoder().decode(canonicalBytes(fields))).toBe(
      `{"expires_at":"2026-11-28T12:05:00Z","key_id":"${KEY_ID}","nonce":"${NONCE}","op_id":"newsletter_notion_reconcile","params":{}}`,
    );
    // No verdict, target or other parameter: the engine decides from its own sync keys.
    expect(Object.keys(request?.params ?? { missing: true })).toEqual([]);
  });

  it('expires in whole seconds, within the daemon’s ten minutes, and refuses what the IDL refuses', async () => {
    expect(REQUEST_TTL_MS).toBeLessThan(10 * 60_000);
    expect(wholeSeconds(NOW + 1234)).toBe('2026-11-28T12:00:01Z');
    expect((await signedRequest('newsletter_notion_retry', NONCE, key, NOW + 999))?.expires_at).toBe(
      '2026-11-28T12:05:00Z',
    );
    for (const [op, nonce] of [
      ['newsletter_send', NONCE],
      ['newsletter_notion_retry', 'not-a-uuid'],
      ['newsletter_notion_retry', NONCE.toUpperCase()],
    ] as const) {
      expect(await signedRequest(op, nonce, key, NOW), `${op} ${nonce}`).toBeNull();
    }
  });

  it('takes its nonce from the run id', () => {
    expect(nonceOf(RUN)).toBe(NONCE);
    for (const id of [
      'op-0f1e2d3c-4b5a-3968-8776-a5b4c3d2e1f0',
      `x${RUN}`,
      `${RUN}0`,
      NONCE,
      'l-0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0',
    ])
      expect(nonceOf(id)).toBeNull();
  });
});

describe('RunOperation and GetOperation', () => {
  it('sends it with the bearer and Home’s service token, and reads the receipt back by the run’s id', async () => {
    const ops = client();
    const sent = await ops.run('newsletter', 'newsletter_notion_reconcile', RUN, NOW);
    expect(sent).toEqual({
      ok: true,
      value: {
        name: `operations/${NONCE}`,
        operation_id: NONCE,
        op_id: 'newsletter_notion_reconcile',
        state: 'queued',
        started_at: '2026-11-28T12:00:00Z',
      },
    });
    expect(daemon.received).toHaveLength(1);
    expect(daemon.received[0]).toMatchObject({
      method: 'POST',
      path: '/api/ops/v1/operations:run',
      headers: {
        authorization: `Bearer ${CONFIG.PLATFORM_OPS_TOKEN}`,
        'cf-access-client-id': CONFIG.PLATFORM_OPS_ACCESS_CLIENT_ID,
        'cf-access-client-secret': CONFIG.PLATFORM_OPS_ACCESS_CLIENT_SECRET,
        'content-type': 'application/json',
      },
    });
    expect(Object.keys(daemon.received[0]?.body as object).sort()).toEqual([
      'expires_at',
      'key_id',
      'nonce',
      'op_id',
      'params',
      'signature',
    ]);
    daemon.finish(NONCE, 'succeeded', null, {
      checked: 3,
      confirmed: 2,
      absent: 1,
      retried: 0,
      conflict: 0,
      unavailable: 0,
      remaining: 1,
    });
    const read = await ops.get('newsletter', 'newsletter_notion_reconcile', RUN);
    expect(read).toMatchObject({
      ok: true,
      value: { state: 'succeeded', finished_at: '2026-11-28T12:00:00Z', counters: { confirmed: 2, remaining: 1 } },
    });
    expect(daemon.received[1]).toMatchObject({ method: 'GET', path: `/api/ops/v1/operations/${NONCE}` });
    expect(
      await ops.get('newsletter', 'newsletter_notion_reconcile', 'op-00000000-0000-4000-8000-000000000001'),
    ).toEqual({ ok: false, code: 'not_found' });
  });

  it('is the same operation when the same signed request comes again, and nonce_reused once it is signed afresh', async () => {
    const ops = client();
    const first = await ops.run('newsletter', 'newsletter_notion_reconcile', RUN, NOW);
    expect(await ops.run('newsletter', 'newsletter_notion_reconcile', RUN, NOW + 500)).toEqual(first);
    expect(await ops.run('newsletter', 'newsletter_notion_reconcile', RUN, NOW + 2000)).toEqual({
      ok: false,
      code: 'nonce_reused',
    });
    expect(daemon.operations.size).toBe(1);
  });

  it('answers the daemon’s refusals as closed codes', async () => {
    const ops = client();
    // A key the VPS does not hold, a skewed clock, a second operation while one is open.
    daemon.keys.clear();
    expect(await ops.run('newsletter', 'newsletter_notion_reconcile', RUN, NOW)).toEqual({
      ok: false,
      code: 'signature_invalid',
    });
    await daemon.install(KEY_ID, (await key.current(NOW)).public_key);
    clock = NOW + REQUEST_TTL_MS + 1000;
    expect(await ops.run('newsletter', 'newsletter_notion_reconcile', RUN, NOW)).toEqual({
      ok: false,
      code: 'request_expired',
    });
    clock = NOW;
    await ops.run('newsletter', 'newsletter_notion_reconcile', RUN, NOW);
    const busy = await ops.run('newsletter', 'newsletter_notion_retry', 'op-00000000-0000-4000-8000-000000000002', NOW);
    expect(busy).toMatchObject({ ok: true, value: { state: 'refused', code: 'busy' } });
    // The operations bearer, and the edge's refusal of the service token (a page, or a login redirect).
    expect(
      await client({ ...CONFIG, PLATFORM_OPS_TOKEN: 'another-synthetic-bearer-0123456' }).run(
        'newsletter',
        'newsletter_notion_retry',
        RUN,
        NOW,
      ),
    ).toEqual({ ok: false, code: 'unauthorized' });
    expect(
      await client({ ...CONFIG, PLATFORM_OPS_ACCESS_CLIENT_SECRET: 'wrong' }).get(
        'newsletter',
        'newsletter_notion_retry',
        RUN,
      ),
    ).toEqual({ ok: false, code: 'access_denied' });
    daemon.overrides.push(
      () => new Response(null, { status: 302, headers: { location: `${ORIGIN}/cdn-cgi/access/login` } }),
    );
    expect(await ops.get('newsletter', 'newsletter_notion_retry', RUN)).toEqual({ ok: false, code: 'access_denied' });
    // A request the daemon would rewrite is refused there, as Home's own check refuses it here.
    daemon.overrides.push(() => refusal(400, 'BAD_REQUEST'));
    expect(
      await ops.run('newsletter', 'newsletter_notion_retry', 'op-00000000-0000-4000-8000-000000000003', NOW),
    ).toEqual({ ok: false, code: 'invalid_input' });
    // Anything else says nothing about the operation.
    for (const answer of [
      () => new Response('', { status: 503 }),
      () => refusal(404, 'NOT_FOUND'),
      () => refusal(400, 'SOMETHING_NEWER'),
    ]) {
      daemon.overrides.push(answer);
      expect(await ops.get('newsletter', 'newsletter_notion_retry', RUN)).toEqual({ ok: false, code: 'unavailable' });
    }
  });

  it('sends nothing without its settings, for an operation not run through the daemon, or for another id', async () => {
    const missing: Partial<typeof CONFIG>[] = [
      { PLATFORM_OPS_ORIGIN: '' },
      { PLATFORM_OPS_ORIGIN: 'http://platform-runtime.example.test' },
      { PLATFORM_OPS_ORIGIN: `${ORIGIN}/api` },
      { PLATFORM_OPS_TOKEN: '' },
      { PLATFORM_OPS_TOKEN: 'short' },
      { PLATFORM_OPS_TOKEN: 'synthetic operations bearer 0123456789' },
      { PLATFORM_OPS_ACCESS_CLIENT_ID: '' },
      { PLATFORM_OPS_ACCESS_CLIENT_SECRET: '' },
    ];
    for (const change of missing) {
      const config = { ...CONFIG, ...change };
      expect(platformOpsSettings(config), JSON.stringify(change)).toBeNull();
      expect(await client(config).run('newsletter', 'newsletter_notion_reconcile', RUN, NOW)).toEqual({
        ok: false,
        code: 'not_configured',
      });
      expect(await client(config).get('newsletter', 'newsletter_notion_reconcile', RUN)).toEqual({
        ok: false,
        code: 'not_configured',
      });
    }
    expect(await client({}).run('newsletter', 'newsletter_notion_reconcile', RUN, NOW)).toEqual({
      ok: false,
      code: 'not_configured',
    });
    for (const [app, op] of [
      ['newsletter', 'synthetic_elsewhere'],
      ['newsletter', 'newsletter_send'],
      ['mail-hero', 'newsletter_notion_reconcile'],
    ]) {
      expect(await client().run(app as string, op as string, RUN, NOW)).toEqual({ ok: false, code: 'not_offered' });
    }
    expect(await client().run('newsletter', 'newsletter_notion_reconcile', 'op-not-a-uuid', NOW)).toEqual({
      ok: false,
      code: 'invalid_input',
    });
    expect(daemon.received).toEqual([]);
  });

  it('bounds a call: a timeout, a lost connection, an answer too large, unreadable or for another operation', async () => {
    const answers: [PlatformFetch, string][] = [
      [() => Promise.reject(new DOMException('slow', 'TimeoutError')), 'timeout'],
      [() => Promise.reject(new TypeError('connection reset')), 'unavailable'],
      [
        () =>
          Promise.resolve(
            Response.json({ name: `operations/${NONCE}`, operation_id: NONCE, padding: 'x'.repeat(ANSWER_MAX_BYTES) }),
          ),
        'invalid_output',
      ],
      [() => Promise.resolve(new Response('not json', { status: 200 })), 'invalid_output'],
      [
        () =>
          Promise.resolve(
            Response.json({
              name: 'operations/00000000-0000-4000-8000-000000000009',
              operation_id: '00000000-0000-4000-8000-000000000009',
              op_id: 'newsletter_notion_reconcile',
              state: 'queued',
              started_at: '2026-11-28T12:00:00Z',
            }),
          ),
        'invalid_output',
      ],
      [
        () =>
          Promise.resolve(
            Response.json({
              name: `operations/${NONCE}`,
              operation_id: NONCE,
              op_id: 'newsletter_notion_retry',
              state: 'queued',
              started_at: '2026-11-28T12:00:00Z',
            }),
          ),
        'invalid_output',
      ],
      [
        () =>
          Promise.resolve(
            Response.json({
              name: `operations/${NONCE}`,
              operation_id: NONCE,
              op_id: 'newsletter_notion_reconcile',
              state: 'queued',
              code: 'Free Text',
              started_at: '2026-11-28T12:00:00Z',
            }),
          ),
        'invalid_output',
      ],
    ];
    for (const [fetcher, code] of answers) {
      expect(await client(CONFIG, fetcher).run('newsletter', 'newsletter_notion_reconcile', RUN, NOW)).toEqual({
        ok: false,
        code,
      });
    }
    // Redirects are never followed, and every call has its own deadline.
    const inits: RequestInit[] = [];
    await client(CONFIG, (_url, init) => {
      inits.push(init);
      return Promise.resolve(new Response('', { status: 503 }));
    }).get('newsletter', 'newsletter_notion_reconcile', RUN);
    expect(inits[0]).toMatchObject({ method: 'GET', redirect: 'manual' });
    expect(inits[0]?.signal).toBeInstanceOf(AbortSignal);
  });
});
