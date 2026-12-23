/** The Codex gateway while Codex hangs, dies or runs out of quota, the login keys are out of reach, or it is told to stop. */
import { createSign, generateKeyPairSync, randomUUID } from 'node:crypto';
import { ModelService, type Generation } from '@ziyixi/proto/modelrouter/inference/v1/inference_pb';
import {
  blackhole,
  eventually,
  expect,
  expectCall,
  onCall,
  reply,
  serviceTest,
  trickle,
  waitFor,
  type RawReply,
  type RunningService,
  type ServiceTestContext,
} from '@ziyixi/service-test';
import { fakeTraces } from '@ziyixi/service-test/traces';

const ISSUER = 'https://synthetic.cloudflareaccess.com';
const CODEX = 'https://codex.example.com';
const MODEL = 'gpt-6.2-sol';
const TRACE = '0af7651916cd43dd8448eb211c80319c';
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
/** The issuer's certificates. */
const KEYS = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'synthetic', alg: 'RS256', use: 'sig' }] };

const encoded = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');

/** What Access adds to a request that came with a service token. */
function assertion(): string {
  const now = Math.floor(Date.now() / 1000);
  const claims = { iss: ISSUER, aud: ['c'.repeat(64)], iat: now, exp: now + 3600, type: 'app' };
  const signed = `${encoded({ alg: 'RS256', kid: 'synthetic' })}.${encoded({ ...claims, common_name: 'synthetic', sub: '' })}`;
  return `${signed}.${createSign('RSA-SHA256').update(signed).sign(privateKey, 'base64url')}`;
}

const models = (service: RunningService, headers: Record<string, string> = {}) =>
  service.client(ModelService, { headers: { 'cf-access-jwt-assertion': assertion(), ...headers } });
const json = (value: unknown): RawReply => ({ body: JSON.stringify(value) });
const said = (value: unknown) => reply<unknown, RawReply>(json(value));

/** Turn events of an answer, as Codex reports them. */
const answered = (text: string) => ({
  result: { turn: { id: 'turn', items: [], status: 'inProgress' } },
  events: [
    [
      'item/completed',
      {
        threadId: 'thread',
        turnId: 'turn',
        completedAtMs: 1,
        item: { type: 'agentMessage', id: 'message', phase: 'final_answer', text },
      },
    ],
    ['turn/completed', { threadId: 'thread', turn: { id: 'turn', items: [], status: 'completed' } }],
  ],
});

/** A turn Codex gave up, with its reason. */
const refused = (codexErrorInfo: unknown) => ({
  result: { turn: { id: 'turn', items: [], status: 'inProgress' } },
  events: [
    [
      'turn/completed',
      {
        threadId: 'thread',
        turn: { id: 'turn', items: [], status: 'failed', error: { message: 'private text', codexErrorInfo } },
      },
    ],
  ],
});

/** A signed-in Codex that answers every turn; a test changes what it says. */
function codex({ mockHost, mockRoute }: ServiceTestContext) {
  onCall(mockHost(ISSUER, 'GET', '/cdn-cgi/access/certs')).willByDefault(said(KEYS));
  const rpc = (method: string) => mockHost(CODEX, 'POST', `/${method}`);
  const says = (method: string, result: unknown) => onCall(rpc(method)).willByDefault(said({ result }));
  says('initialize', { userAgent: 'synthetic/0.179.0 (test)' });
  says('account/read', { requiresOpenaiAuth: true, account: { type: 'chatgpt', email: null, planType: 'plus' } });
  onCall(rpc('skills/list')).willByDefault(
    reply(({ body }) => {
      const { cwds } = JSON.parse(Buffer.from(body).toString()) as { cwds: string[] };
      return json({ result: { data: cwds.map((cwd) => ({ cwd, errors: [], skills: [] })) } });
    }),
  );
  onCall(rpc('thread/start')).willByDefault(
    reply(({ body }) => {
      const { cwd } = JSON.parse(Buffer.from(body).toString()) as { cwd: string };
      const thread = {
        id: 'thread',
        sessionId: 'thread',
        cliVersion: '0.179.0',
        createdAt: 1,
        updatedAt: 1,
        cwd,
        ephemeral: true,
        modelProvider: 'openai',
        preview: '',
        source: 'appServer',
        status: { type: 'idle' },
        turns: [],
      };
      const policy = { approvalPolicy: 'never', approvalsReviewer: 'user', sandbox: { type: 'readOnly' } };
      return json({ result: { thread, cwd, model: MODEL, modelProvider: 'openai', ...policy } });
    }),
  );
  says('turn/interrupt', {});
  const turn = rpc('turn/start');
  onCall(turn).willByDefault(said(answered('fine')));
  return { turn, traces: fakeTraces(mockRoute) };
}

const generate = (service: RunningService, timeoutMs = 20_000): Promise<Generation> =>
  models(service).generate({ model: MODEL, input: 'Synthetic input', timeoutMs });
const health = async (service: RunningService) =>
  (await (await service.fetch('/healthz')).json()) as { status: string; login_state: string };

serviceTest('answers a turn, and knows then that the login works', async (context) => {
  codex(context);
  const service = await context.start();
  expect(await health(service)).toMatchObject({ status: 'ok', login_state: 'unknown' });
  expect(await generate(service)).toMatchObject({ output: 'fine', model: MODEL });
  expect(await health(service)).toMatchObject({ login_state: 'ok' });
});

serviceTest('a Codex that hangs costs its caller the time it asked for, and is gone afterwards', async (context) => {
  const { turn } = codex(context);
  onCall(turn).willByDefault(blackhole());
  const service = await context.start();
  const at = performance.now();
  // Long enough for a busy machine to start Codex and reach the model: only then is it the model's silence that costs time.
  expect((await generate(service, 6000)).error).toMatchObject({ reason: 'MODEL_TIMEOUT' });
  expect(performance.now() - at).toBeLessThan(12_000);
  // The process that waited for the model has ended with the call.
  await turn.abandoned();
  onCall(turn).willByDefault(said(answered('fine')));
  expect(await generate(service)).toMatchObject({ output: 'fine' });
});

serviceTest('a Codex that dies in the middle of a turn fails that turn only', async (context) => {
  const { turn } = codex(context);
  onCall(turn).willByDefault(said({ exit: 1 }));
  const service = await context.start();
  expect((await generate(service)).error).toMatchObject({ code: 14, reason: 'MODEL_UNAVAILABLE' });
  onCall(turn).willByDefault(said(answered('fine')));
  expect(await generate(service)).toMatchObject({ output: 'fine' });
});

serviceTest("a spent quota is told apart from an outage, without the provider's text", async (context) => {
  const { turn } = codex(context);
  onCall(turn).willByDefault(said(refused('usageLimitExceeded')));
  const service = await context.start();
  const { error, output } = await generate(service);
  expect({ error, output }).toMatchObject({ error: { code: 8, reason: 'MODEL_QUOTA' }, output: '' });
  expect(JSON.stringify(error)).not.toContain('private text');
});

serviceTest('three turns without a login make the login invalid, and one that works makes it good', async (context) => {
  const { turn } = codex(context);
  onCall(turn).willByDefault(said(refused('unauthorized')));
  const service = await context.start();
  for (const state of ['unknown', 'unknown', 'invalid']) {
    expect((await generate(service)).error).toMatchObject({ reason: 'MODEL_AUTH' });
    expect(await health(service)).toMatchObject({ login_state: state });
  }
  onCall(turn).willByDefault(said(answered('fine')));
  await generate(service);
  expect(await health(service)).toMatchObject({ login_state: 'ok' });
});

serviceTest('without the login keys nobody gets in, and the service stays up', async (context) => {
  codex(context);
  onCall(context.mockHost(ISSUER, 'GET', '/cdn-cgi/access/certs')).willByDefault(blackhole());
  const service = await context.start();
  const waiting = expect(generate(service)).rejects.toMatchObject({
    status: { reason: 'ACCESS_KEYS_UNAVAILABLE' },
  });
  expect(await health(service)).toMatchObject({ status: 'ok' });
  await waiting;
});

serviceTest('login keys that trickle in without an end keep nobody waiting', async (context) => {
  codex(context);
  expectCall(context.mockHost(ISSUER, 'GET', '/cdn-cgi/access/certs'))
    .willOnce(trickle())
    .willRepeatedly(said(KEYS));
  const service = await context.start();
  await expect(generate(service)).rejects.toMatchObject({ status: { reason: 'ACCESS_KEYS_UNAVAILABLE' } });
  await generate(service);
});

serviceTest('many turns that think for long do not keep the next caller out', async (context) => {
  const { turn } = codex(context);
  // Codex took the turn and has said nothing since.
  onCall(turn).willByDefault(said({ ...answered('fine'), events: [] }));
  const service = await context.start();
  const thinking = Promise.allSettled(Array.from({ length: 20 }, () => generate(service, 60_000)));
  await waitFor(
    () => {
      expect(turn.calls).toHaveLength(20);
    },
    { timeout: 20_000 },
  );
  onCall(turn).willByDefault(said(answered('fine')));
  expect(await generate(service, 10_000)).toMatchObject({ output: 'fine' });
  await service.kill();
  await thinking;
});

serviceTest('told to stop, it finishes the open conversation first', async (context) => {
  codex(context);
  const service = await context.start();
  const client = models(service);
  const name = `conversations/${randomUUID()}`;
  await client.createConversation({ name, model: MODEL });
  const stopped = service.stop();
  expect(await client.generate({ conversation: name, input: 'Synthetic input' })).toMatchObject({ output: 'fine' });
  await client.closeConversation({ name });
  // uvicorn passes the signal on once it is done.
  expect(await stopped).toMatchObject({ signal: 'SIGTERM' });
});

serviceTest('the turns of a conversation are steps of the calls that asked for them', async (context) => {
  const { traces } = codex(context);
  const service = await context.start();
  const client = models(service, { traceparent: `00-${TRACE}-b7ad6b7169203331-01` });
  const id = randomUUID();
  await client.createConversation({ name: `conversations/${id}`, model: MODEL });
  await client.generate({ conversation: `conversations/${id}`, input: 'Synthetic input' });
  await client.closeConversation({ name: `conversations/${id}` });
  await service.stop();

  const inside = (name: string) => {
    const span = traces.spans.find((found) => found.name === name);
    return traces.spans.find(({ spanId }) => spanId === span?.parentSpanId);
  };
  expect(inside('codex.start')?.name).toMatch(/^POST\..*conversations/);
  expect(inside('codex.turn')?.name).toMatch(/^POST\..*generate/);
  expect(new Set(traces.spans.map(({ traceId }) => traceId))).toEqual(new Set([TRACE]));
  expect(traces.bodies.join('')).toContain(id);
  expect(traces.bodies.join('')).not.toMatch(/Synthetic input|fine|gpt/);
});

serviceTest('a trace store that never answers costs neither a turn nor the stop', async (context) => {
  const { traces } = codex(context);
  expectCall(traces.exports).willRepeatedly(blackhole());
  const service = await context.start();
  expect(await generate(service)).toMatchObject({ output: 'fine' });
  expect((await service.stop()).tookMs).toBeLessThan(6000);
});

serviceTest('killed, it leaves no Codex behind', async (context) => {
  const { turn } = codex(context);
  onCall(turn).willByDefault(blackhole());
  const service = await context.start();
  const lost = generate(service).catch(() => undefined);
  await eventually(() => {
    expect(turn.calls).toHaveLength(1);
  });
  await service.kill();
  await lost;
  await eventually(() => {
    expect(turn.calls[0]?.abandonedAfterMs).toBeDefined();
  });
});
