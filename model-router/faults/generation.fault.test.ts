/** Model calls while a provider, the Codex gateway, D1, R2 or the Router itself fails: the production bundle and its real D1. */
import { ModelService } from '@ziyixi/proto/modelrouter/inference/v1/inference_pb';
import {
  blackhole,
  callReal,
  crash,
  cutAfter,
  eventually,
  expect,
  expectCall,
  fail,
  onCall,
  replyHttp,
  resetConnection,
  serviceTest,
  type RunningService,
} from '@ziyixi/service-test';
import { ask, claude, claudeStream, codex, gemini, openai } from './providers.ts';

const DAY = 24 * 60 * 60_000;
/** What a refusal, a reset connection and an answer that is not one are called. */
const API_FAILURES = ['MODEL_UNAVAILABLE', 'MODEL_UNAVAILABLE', 'MODEL_INVALID_ANSWER'];
const CODEX_FAILURES = ['MODEL_EXECUTOR_UNAVAILABLE', 'MODEL_EXECUTOR_UNAVAILABLE', 'MODEL_UNAVAILABLE'];
const PROVIDERS = { claude, codex, gemini, openai };

const states = async (service: RunningService): Promise<unknown[]> =>
  (await service.sql('DB', 'SELECT state FROM requests ORDER BY started_ms')).map(({ state }) => state);

/** The next day's cleanup, which Home's status armed, has run once the calls are in these states. */
async function afterCleanup(service: RunningService, expected: readonly string[]): Promise<void> {
  await service.call({ entrypoint: 'Ops' }, 'status');
  await service.advanceClock(DAY);
  await eventually(async () => {
    expect(await states(service)).toEqual(expected);
  });
}

for (const [name, provider] of Object.entries(PROVIDERS)) {
  const other = provider === claude ? openai : claude;

  serviceTest(`ends a call to a silent ${name} at its deadline while the others answer`, async (context) => {
    const silent = provider.route(context);
    onCall(silent).willByDefault(blackhole());
    onCall(other.route(context)).willByDefault(other.fine);
    const service = await context.start({ timeScale: 0.02 });
    const waiting = ask(service, provider, 60_000);
    await silent.called();
    expect((await ask(service, other)).output).toBe('fine');
    expect((await waiting).error?.reason).toBe('MODEL_TIMEOUT');
    await silent.abandoned();
    expect(silent.calls).toHaveLength(1);
  });

  serviceTest(`asks ${name} once, says what went wrong and goes on`, async (context) => {
    const route = provider.route(context);
    expectCall(route)
      .willOnce(replyHttp(503, '<html>try later</html>', { 'content-type': 'text/html' }))
      .willOnce(resetConnection())
      .willOnce(replyHttp(200, '<html>not an answer</html>', { 'content-type': 'text/html' }))
      .willOnce(provider.fine);
    const service = await context.start();
    const outcomes = [];
    for (let call = 0; call < 4; call += 1) {
      const { error, output } = await ask(service, provider);
      outcomes.push(error?.reason ?? output);
    }
    expect(outcomes).toEqual([...(name === 'codex' ? CODEX_FAILURES : API_FAILURES), 'fine']);
  });
}

for (const provider of [claude, gemini, openai])
  serviceTest(
    `tells a refused key from a limit of ${provider.model} and passes on how long to wait`,
    async (context) => {
      const type = { 'content-type': 'application/json' };
      expectCall(provider.route(context))
        .willOnce(replyHttp(401, '{"error":{"type":"authentication_error"}}', type))
        .willOnce(replyHttp(429, '{"error":{"type":"rate_limit_error"}}', { ...type, 'retry-after': '30' }));
      const service = await context.start();
      expect((await ask(service, provider)).error?.reason).toBe('MODEL_AUTH');
      expect((await ask(service, provider)).error).toMatchObject({
        reason: 'MODEL_RATE_LIMIT',
        retryAfterSeconds: 30,
      });
    },
  );

serviceTest('answers with the API models while the Codex gateway’s machine is off', async (context) => {
  onCall(claude.route(context)).willByDefault(claude.fine);
  await context.takeDown('codex_gateway');
  const service = await context.start();
  expect((await ask(service, codex)).error?.reason).toBe('MODEL_EXECUTOR_UNAVAILABLE');
  expect((await ask(service, claude)).output).toBe('fine');
});

serviceTest('says that an answer stopped in the middle, from the Codex gateway and from Claude', async (context) => {
  expectCall(codex.route(context)).willOnce(cutAfter(20, codex.fine)).willOnce(codex.fine);
  expectCall(claude.route(context)).willOnce(cutAfter(400, claudeStream)).willOnce(claudeStream);
  const service = await context.start();
  expect((await ask(service, codex)).error?.reason).toBe('MODEL_EXECUTOR_INTERRUPTED');
  expect((await ask(service, codex)).output).toBe('fine');
  expect((await ask(service, claude, 180_000)).error?.reason).toBe('MODEL_UNAVAILABLE');
  expect((await ask(service, claude, 180_000)).output).toBe('fine');
});

serviceTest('asks no model when D1 cannot register the call', async (context) => {
  expectCall(claude.route(context)).willOnce(claude.fine);
  const service = await context.start();
  expectCall(context.binding('DB'), { sql: /INSERT INTO requests/ }).willOnce(fail());
  await expect(ask(service, claude)).rejects.toMatchObject({ status: { reason: 'MODEL_STORAGE_UNAVAILABLE' } });
  expect((await ask(service, claude)).output).toBe('fine');
});

serviceTest('gives the answer although D1 cannot record it', async (context) => {
  onCall(claude.route(context)).willByDefault(claude.fine);
  const service = await context.start();
  expectCall(context.binding('DB'), { sql: /UPDATE requests SET model/ }).willOnce(fail());
  expect((await ask(service, claude)).output).toBe('fine');
  await service.logged(/model_request_finish_unrecorded/);
  await afterCleanup(service, ['interrupted']);
});

for (const [who, app] of [
  ['the console', 'console'],
  ['a private caller', 'private-jobs'],
] as const)
  serviceTest(`gives ${who} the answer although D1 never says that it recorded it`, async (context) => {
    onCall(claude.route(context)).willByDefault(claude.fine);
    const service = await context.start({ timeScale: 0.02 });
    const client = service.client(
      ModelService,
      app === 'console' ? {} : { binding: { entrypoint: 'Inference', props: { app } } },
    );
    const sql = app === 'console' ? /UPDATE requests SET model/ : /INSERT INTO requests/;
    expectCall(context.binding('DB'), { sql }).willOnce(blackhole({ after: callReal() }));
    const request = { model: claude.model, input: 'Are you there?', maxOutputTokens: 1000 };
    expect((await client.generate(request)).output).toBe('fine');
    expect(await states(service)).toEqual(['succeeded']);
  });

for (const [what, sql] of [
  ['register a call', /INSERT INTO requests/],
  ['say what a caller spent', /AS cost\s+FROM requests WHERE app = /],
  ['count the calls that run', /AS running FROM requests/],
] as const)
  serviceTest(`refuses one call and not the next when D1 is silent as it should ${what}`, async (context) => {
    onCall(claude.route(context)).willByDefault(claude.fine);
    const service = await context.start({ timeScale: 0.02 });
    expectCall(context.binding('DB'), { sql }).willOnce(blackhole());
    await expect(ask(service, claude)).rejects.toMatchObject({ status: { reason: 'MODEL_STORAGE_UNAVAILABLE' } });
    expect((await ask(service, claude)).output).toBe('fine');
  });

serviceTest('goes on with its daily work after a day on which D1 was silent', async (context) => {
  onCall(claude.route(context)).willByDefault(claude.fine);
  const service = await context.start({ timeScale: 0.02 });
  expectCall(context.binding('DB'), { sql: /UPDATE requests SET model/ }).willOnce(fail());
  await ask(service, claude);
  const cleanup = expectCall(context.binding('DB'), { sql: /SET state = 'interrupted'/ }).willOnce(blackhole());
  await service.call({ entrypoint: 'Ops' }, 'status');
  await service.advanceClock(DAY);
  await eventually(() => {
    expect(cleanup.calls).toBe(1);
  });
  await afterCleanup(service, ['interrupted']);
});

serviceTest('gives the answer although R2 cannot keep it', async (context) => {
  onCall(claude.route(context)).willByDefault(claude.fine);
  const service = await context.start();
  await ask(service, claude);
  expectCall(context.binding('REQUEST_BODIES'), { method: 'put' }).willOnce(fail());
  await expect(ask(service, claude)).rejects.toMatchObject({ status: { reason: 'MODEL_STORAGE_UNAVAILABLE' } });
  expect((await ask(service, claude)).output).toBe('fine');
});

serviceTest('counts a call that a crash cut off as interrupted, and goes on', async (context) => {
  expectCall(claude.route(context)).willOnce(crash()).willOnce(claude.fine);
  const service = await context.start();
  await expect(ask(service, claude)).rejects.toThrow();
  await service.crashed();
  await service.restart();
  expect((await ask(service, claude)).output).toBe('fine');
  await afterCleanup(service, ['interrupted', 'succeeded']);
});
