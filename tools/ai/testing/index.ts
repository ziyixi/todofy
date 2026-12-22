/**
 * The Model Router as the fault tests of an AI feature see it, and the tests every feature needs.
 *
 *   import { aiFaultTests, answer, quotaUsedUp } from '@ziyixi/service-test/ai';
 *   const { generate } = mock('model_router', ModelService);
 *   expectCall(generate).willOnce(quotaUsedUp()).willRepeatedly(answer(classify, { results: [] }));
 *
 * A failure is told as the Router tells it (proto/modelrouter/inference/v1 ModelError): what went wrong while the model
 * ran is an answer with an error, and only the Router's own refusal is an HTTP status.
 */
import { matches, type Feature, type OutputOf } from '@ziyixi/ai-kit';
import {
  ModelService,
  type GenerateRequest,
  type GenerationSchema,
} from '@ziyixi/proto/modelrouter/inference/v1/inference_pb';
import type { MessageInitShape } from '@ziyixi/proto/protobuf';
import { Code } from '@ziyixi/proto/rpc-status';
import {
  blackhole,
  crash,
  expect,
  expectCall,
  onCall,
  reply,
  serviceTest,
  type Action,
  type MockMethod,
  type RunningService,
  type ServiceTestContext,
} from '@ziyixi/service-test';

type Generated = MessageInitShape<typeof GenerationSchema>;
type Generate = Action<GenerateRequest, Generated>;
/** What the model says: the feature's output, or how it follows from the request. */
export type Says<F extends Feature> = OutputOf<F> | ((request: GenerateRequest) => OutputOf<F>);

const MINUTE = 60_000;
const USAGE = {
  available: true,
  inputTokens: 1000,
  outputTokens: 100,
  estimatedCostMicrousd: 250,
  billingKind: 'api',
} as const;

/** An answer the Router would let through: it has to fit the output format the request itself carries. */
export function answer<F extends Feature>(feature: F, says: Says<F>): Generate {
  return reply((request) => {
    const output = typeof says === 'function' ? (says as (request: GenerateRequest) => OutputOf<F>)(request) : says;
    const text = feature.output.type === 'string';
    if (!text && !matches(JSON.parse(request.outputSchemaJson), output))
      throw new Error(`this is not an answer to ${feature.name}: ${JSON.stringify(output)}`);
    return {
      name: 'requests/1',
      model: request.model,
      output: text ? String(output) : JSON.stringify(output),
      usage: USAGE,
    };
  });
}

/** The model failed for this reason; its tokens are paid for when it ran. */
export function failed(reason: string, code: Code, more: { retryAfterSeconds?: number; ran?: boolean } = {}): Generate {
  const error = { reason, code, message: 'synthetic failure', retryAfterSeconds: more.retryAfterSeconds ?? 0 };
  return reply((request) => ({
    name: 'requests/1',
    model: request.model,
    error,
    ...(more.ran ? { usage: USAGE } : {}),
  }));
}
export const quotaUsedUp = (): Generate => failed('MODEL_QUOTA', Code.RESOURCE_EXHAUSTED, { retryAfterSeconds: 3600 });
export const badAnswer = (): Generate => failed('MODEL_INVALID_ANSWER', Code.INTERNAL, { ran: true });
export const timedOut = (): Generate => failed('MODEL_TIMEOUT', Code.DEADLINE_EXCEEDED);
/** An answer that does not have the declared form, from a Router that did not check it; for a text, no text. */
export const wrongShape = (): Generate =>
  reply((request) => ({
    name: 'requests/1',
    model: request.model,
    output: request.outputSchemaJson === '' ? '' : '{"unexpected":true}',
    usage: USAGE,
  }));

/** How an application uses a feature, for the tests every feature needs. `S` is what it sets up for each of them. */
export interface AiUse<F extends Feature, S> {
  readonly says: Says<F>;
  /** The dependencies besides the Model Router, all well; what it returns is passed to the rest. */
  readonly setUp: (context: ServiceTestContext) => S;
  /** Gives the service one item that needs the feature and lets it start on it. */
  readonly trigger: (service: RunningService, set: S) => Promise<void>;
  /** Lets time pass, and the service do what is due by then. */
  readonly pass: (service: RunningService, set: S, ms: number) => Promise<void>;
  /** Fails unless what needs no model works. */
  readonly unharmed: (service: RunningService, set: S) => Promise<void>;
  /** Resolves once the item has its result. */
  readonly done: (service: RunningService, set: S) => Promise<void>;
}

/** Long enough for any of our applications to try an item again after one failure. */
const RETRIED_MS = 65 * MINUTE;

/**
 * The service while the Model Router fails: the rest of it goes on, the item gets its result afterwards, and no answer
 * is paid for that was not needed.
 */
export function aiFaultTests<F extends Feature, S>(feature: F, use: AiUse<F, S>): void {
  const { says, trigger, pass, unharmed, done } = use;
  const faultTest = (
    name: string,
    body: (context: ServiceTestContext, generate: MockMethod<GenerateRequest, Generated>, set: S) => Promise<void>,
  ): void => {
    serviceTest(`${feature.name} ${name}`, async (context) => {
      const { generate } = context.mock('model_router', ModelService);
      await body(context, generate, use.setUp(context));
    });
  };

  faultTest('asks the model once for an item', async ({ start }, generate, set) => {
    expectCall(generate).willOnce(answer(feature, says));
    const service = await start();
    await trigger(service, set);
    await done(service, set);
    await pass(service, set, RETRIED_MS);
    await unharmed(service, set);
  });

  faultTest(
    'leaves the rest of the service alone while the Router is silent',
    async ({ start, limits }, generate, set) => {
      onCall(generate).willByDefault(blackhole());
      const service = await start({ timeScale: 0.005 });
      await trigger(service, set);
      await generate.called();
      await unharmed(service, set);
      // It gives up in time, and not before the Router could have said that the model took too long.
      expect(limits('model_router').attempt_ms).toBeGreaterThan(feature.timeoutMs);
      await generate.abandoned();
    },
  );

  for (const [what, failure] of [
    ['a used-up quota', quotaUsedUp()],
    ['an answer the Router refused', badAnswer()],
    ['an answer of the wrong form', wrongShape()],
    ['a model that took too long', timedOut()],
  ] as const) {
    faultTest(`does the item after ${what}`, async ({ start }, generate, set) => {
      expectCall(generate).willOnce(failure).willOnce(answer(feature, says));
      const service = await start();
      await trigger(service, set);
      await generate.called();
      await unharmed(service, set);
      await pass(service, set, RETRIED_MS);
      await done(service, set);
    });
  }

  faultTest('does the item after a crash that lost the answer', async ({ start }, generate, set) => {
    const answered = answer(feature, says);
    expectCall(generate)
      .willOnce(crash({ after: answered }))
      .willOnce(answered);
    const service = await start();
    // The request that starts the item may end with the service.
    await trigger(service, set).catch(() => undefined);
    await service.crashed();
    await service.restart();
    await unharmed(service, set);
    await pass(service, set, RETRIED_MS);
    await done(service, set);
  });
}
