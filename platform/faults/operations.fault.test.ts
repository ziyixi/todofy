/** The signed operations channel while the daemon is killed, Newsletter misbehaves or the disk is full. */
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import {
  blackhole,
  crash,
  cutAfter,
  expect,
  expectCall,
  garbage,
  onCall,
  reply,
  replyHttp,
  serviceTest,
  waitFor,
  type RawReply,
  type RawRequest,
  type RunningService,
} from '@ziyixi/service-test';
import { fakeTraces, workOf } from '@ziyixi/service-test/traces';

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const TOKEN = 'synthetic-operations-token-0003';
const ENV = {
  NEWSLETTER_OPS_TOKEN: 'synthetic-newsletter-ops-0004',
  PLATFORM_OPS_PUBLIC_KEYS: JSON.stringify({ home_1: publicKey.export({ format: 'jwk' }).x }),
  PLATFORM_OPS_TOKEN: TOKEN,
};
const ROUTE = '/internal/ops/notion/reconcile';
const COUNTS = { checked: 2, confirmed: 1, absent: 1, retried: 0, conflict: 0, unavailable: 0, remaining: 1 };
const done = reply<RawRequest, RawReply>({
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ version: 1, ...COUNTS }),
});

interface Operation {
  readonly state: string;
  readonly code?: string;
  readonly counters?: Readonly<Record<string, number>>;
}

/** A request as Home signs it: over its other fields as JSON with sorted keys. */
function signed(nonce: string) {
  const fields = {
    expires_at: new Date(Date.now() + 300_000).toISOString().replace(/\.\d+Z$/u, 'Z'),
    key_id: 'home_1',
    nonce,
    op_id: 'newsletter_notion_reconcile',
    params: {},
  };
  return { ...fields, signature: sign(null, Buffer.from(JSON.stringify(fields)), privateKey).toString('base64url') };
}

const call = (service: RunningService, path: string, body?: unknown) =>
  service.fetch(`/api/ops/v1/${path}`, {
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
  });

/** The operation once it ended. */
const ended = (service: RunningService, nonce: string): Promise<Operation> =>
  waitFor(
    async () => {
      const operation = (await (await call(service, `operations/${nonce}`)).json()) as Operation;
      expect(['queued', 'running']).not.toContain(operation.state);
      return operation;
    },
    { timeout: 10_000, interval: 20 },
  );

serviceTest('an operation the power cut off is never started again', async ({ mockRoute, start }) => {
  fakeTraces(mockRoute);
  const route = mockRoute('newsletter_ops', 'POST', ROUTE);
  expectCall(route)
    .willOnce(crash({ after: done }))
    .willOnce(done);
  const service = await start({ env: ENV });
  const [first, second] = [randomUUID(), randomUUID()];
  const request = signed(first);
  expect((await call(service, 'operations:run', request)).status).toBe(200);
  await service.crashed();
  await service.restart();
  expect(await ended(service, first)).toMatchObject({ state: 'failed', code: 'interrupted' });
  // Home, which heard nothing, sends the same request again.
  const again = await call(service, 'operations:run', request);
  expect([again.status, ((await again.json()) as Operation).state]).toEqual([200, 'failed']);
  expect((await call(service, 'operations:run', signed(second))).status).toBe(200);
  expect(await ended(service, second)).toMatchObject({ state: 'succeeded', counters: { checked: 2 } });
  expect(route.calls).toHaveLength(2);
});

for (const [what, action, code] of [
  ['silence', blackhole(), 'newsletter_unavailable'],
  ['nonsense', garbage(), 'newsletter_unavailable'],
  ['half an answer', cutAfter(20, done), 'newsletter_unavailable'],
  ['a failure', replyHttp(500, 'private words of the engine'), 'newsletter_unavailable'],
  ['a refused credential', replyHttp(401), 'newsletter_unauthorized'],
] as const)
  serviceTest(`${what} from Newsletter ends the operation once, with its reason`, async ({ mockRoute, start }) => {
    fakeTraces(mockRoute);
    const route = mockRoute('newsletter_ops', 'POST', ROUTE);
    expectCall(route).willOnce(action);
    const service = await start({ env: ENV, timeScale: 0.002 });
    const nonce = randomUUID();
    expect((await call(service, 'operations:run', signed(nonce))).status).toBe(200);
    expect(await ended(service, nonce)).toEqual(expect.objectContaining({ state: 'failed', code }));
    expect(route.calls).toHaveLength(1);
    expect(service.output).not.toContain('private words');
  });

serviceTest('a full disk accepts no operation, and says so', async ({ mockRoute, start }) => {
  fakeTraces(mockRoute);
  onCall(mockRoute('newsletter_ops', 'POST', ROUTE)).willByDefault(done);
  const service = await start({ env: ENV });
  await service.restart({ env: ENV, maxFileBytes: 128 * 1024 });
  const accepted: string[] = [];
  let refused = '';
  while (refused === '' && accepted.length < 200) {
    const nonce = randomUUID();
    const { status } = await call(service, 'operations:run', signed(nonce));
    if (status === 200) accepted.push(nonce);
    else [refused] = [nonce, expect(status).toBeGreaterThanOrEqual(500)];
  }
  expect((await service.fetch('/healthz')).status).toBe(200);
  await service.restart({ env: ENV });
  expect((await call(service, `operations/${refused}`)).status).toBe(404);
  for (const nonce of accepted) await ended(service, nonce);
  const nonce = randomUUID();
  expect((await call(service, 'operations:run', signed(nonce))).status).toBe(200);
  expect(await ended(service, nonce)).toMatchObject({ state: 'succeeded' });
});

serviceTest('refused operations settings stop only the channel', async ({ start }) => {
  const service = await start({ env: { ...ENV, NEWSLETTER_OPS_TOKEN: TOKEN } });
  expect((await service.fetch('/healthz')).status).toBe(200);
  expect((await call(service, 'operations:run', signed(randomUUID()))).status).toBe(401);
});

serviceTest('an operation is one piece of work, from Home to Newsletter', async ({ mockRoute, start }) => {
  const traces = fakeTraces(mockRoute);
  const route = mockRoute('newsletter_ops', 'POST', ROUTE);
  onCall(route).willByDefault(done);
  const service = await start({ env: ENV });
  const nonce = randomUUID();
  expect((await call(service, 'operations:run', signed(nonce))).status).toBe(200);
  await ended(service, nonce);
  await service.stop();
  const steps = traces.spans.filter((span) => workOf(span).includes(nonce));
  expect(steps.map(({ name }) => name).toSorted()).toEqual(['operation.accept', 'operation.run']);
  const asked = traces.spans.find(({ name }) => name === 'call.newsletter_ops');
  expect(steps.map(({ spanId }) => spanId)).toContain(asked?.parentSpanId);
  expect(route.calls[0]?.input.headers['traceparent']).toContain(asked?.spanId);
});
