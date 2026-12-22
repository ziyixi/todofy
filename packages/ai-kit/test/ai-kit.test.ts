import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { create } from '@ziyixi/proto/protobuf';
import { fromWire, toWire } from '@ziyixi/proto/wire-json';
import {
  GenerateRequestSchema,
  GenerationSchema,
  type Generation,
} from '@ziyixi/proto/modelrouter/inference/v1/inference_pb';
import {
  AiError,
  ask,
  listModels,
  matches,
  outageWaitMs,
  render,
  requestFor,
  type OutputOf,
  type VarsOf,
} from '../src/index.ts';
import failures from '../testdata/failures.json';
import renders from '../testdata/render.json';
import { answer as feature } from '../testdata/synthetic.ts';

const VARS = { topic: 'mail', limit: 3, items: [{ id: 'a' }], note: '', strict: false };
const OUTPUT = { answers: [{ id: 'a', verdict: 'yes' as const, score: 0.5 }] };
const USAGE = {
  $typeName: 'modelrouter.inference.v1.Usage' as const,
  available: true,
  inputTokens: 150,
  outputTokens: 50,
  cachedInputTokens: 30,
  cacheWriteTokens: 20,
  estimatedCostMicrousd: 1506,
  billingKind: 'api',
};

/** A Router that echoes the model and gives this generation. */
function router(generation: Partial<Omit<Generation, '$typeName' | '$unknown'>> = {}) {
  return {
    fetch: vi.fn(async (request: Request) => {
      const { model } = fromWire(GenerateRequestSchema, await request.clone().json()).message;
      const answer = { name: 'requests/synthetic', model, output: JSON.stringify(OUTPUT), usage: USAGE, ...generation };
      return Response.json(toWire(GenerationSchema, create(GenerationSchema, answer)));
    }),
  };
}

const failed = (reason: string, code: number, retryAfterSeconds = 0) =>
  router({
    output: '',
    error: { $typeName: 'modelrouter.inference.v1.ModelError', code, reason, message: 'Synthetic.', retryAfterSeconds },
  });

const refusal = (binding: Parameters<typeof ask>[0]) =>
  ask(binding, feature, { vars: VARS }).then(
    () => null,
    (error: unknown) => error,
  );

describe('the prompt', () => {
  it.each(renders)('renders the shared vector %#', ({ vars, replace, system, input }) => {
    expect(render(feature, vars, replace)).toEqual({ system, input });
  });

  it('types the inputs and the answer from the declaration', () => {
    expectTypeOf<VarsOf<typeof feature>>().toEqualTypeOf<{
      readonly topic: string;
      readonly limit: number;
      readonly items: readonly unknown[];
      readonly note: string;
      readonly strict: boolean;
    }>();
    expectTypeOf<OutputOf<typeof feature>['answers'][number]['verdict']>().toEqualTypeOf<'yes' | 'no'>();
  });
});

describe('a question', () => {
  it('sends the declared settings, and the caller’s model and effort instead when given', () => {
    expect(requestFor(feature, { vars: VARS })).toMatchObject({
      model: 'claude-haiku-5-5',
      effort: 'low',
      timeoutMs: 30_000,
      maxOutputTokens: 500,
      allowFallback: false,
      outputSchemaJson: JSON.stringify(feature.output),
      input: '{"items":[{"id":"a"}] }',
      feature: feature.name,
    });
    expect(requestFor(feature, { vars: VARS, model: 'gpt-6.2-sol', effort: 'high' })).toMatchObject({
      model: 'gpt-6.2-sol',
      effort: 'high',
    });
  });

  it('carries pictures as the Router takes them', () => {
    const bytes = Uint8Array.from({ length: 20_000 }, (_, at) => at % 251);
    const { pictures } = requestFor(feature, { vars: VARS, pictures: [{ mimeType: 'image/png', bytes }] });
    expect(pictures).toMatchObject([
      { mimeType: 'image/png', dataBase64: expect.stringMatching(/^AAECAwQF/) as string },
    ]);
    expect(Uint8Array.from(atob(pictures[0]?.dataBase64 ?? ''), (letter) => letter.charCodeAt(0))).toEqual(bytes);
    expect(requestFor(feature, { vars: VARS }).pictures).toEqual([]);
  });

  it('never gives the model more than the declared time, nor less than a second', () => {
    const timeout = (timeoutMs: number) => requestFor(feature, { vars: VARS, timeoutMs }).timeoutMs;
    expect([20_000, 40_000, 5].map(timeout)).toEqual([20_000, 30_000, 1000]);
  });

  it('takes ordinary text as it is, unless it is blank', async () => {
    const text = { ...feature, output: { type: 'string' } } as const;
    expect(requestFor(text, { vars: VARS }).outputSchemaJson).toBe('');
    expect((await ask(router({ output: '{"a' }), text, { vars: VARS })).output).toBe('{"a');
    await expect(ask(router({ output: ' \n' }), text, { vars: VARS })).rejects.toMatchObject({
      code: 'bad_answer',
    });
  });

  it('holds a list to the limit one of its inputs gives', async () => {
    const list = { ...feature, output: { type: 'array', maxItems: 'limit', items: { type: 'integer' } } } as const;
    const sent = JSON.parse(requestFor(list, { vars: VARS }).outputSchemaJson) as unknown;
    expect(sent).toEqual({ type: 'array', maxItems: 3, items: { type: 'integer' } });
    expect((await ask(router({ output: '[1,2,3]' }), list, { vars: VARS })).output).toEqual([1, 2, 3]);
    await expect(ask(router({ output: '[1,2,3,4]' }), list, { vars: VARS })).rejects.toMatchObject({
      code: 'bad_answer',
    });
  });

  it('gives the typed answer with its tokens and price', async () => {
    const usage = { inputTokens: 150, outputTokens: 50, cacheReadTokens: 30, cacheWriteTokens: 20, costMicros: 1506 };
    expect(await ask(router(), feature, { vars: VARS })).toEqual({ model: 'claude-haiku-5-5', output: OUTPUT, usage });
  });

  it('prices a subscription at 0, and claims nothing it was not told', async () => {
    const usageOf = async (usage: Partial<typeof USAGE>) =>
      (await ask(router({ usage: { ...USAGE, ...usage } }), feature, { vars: VARS })).usage;
    expect(await usageOf({ billingKind: 'subscription' })).toMatchObject({ inputTokens: 150, costMicros: 0 });
    expect(await usageOf({ billingKind: '' })).toMatchObject({ costMicros: 1506 });
    expect(await usageOf({ available: false })).toBeUndefined();
    const { estimatedCostMicrousd: _, ...unpriced } = USAGE;
    expect((await ask(router({ usage: unpriced }), feature, { vars: VARS })).usage).toMatchObject({
      inputTokens: 150,
      costMicros: undefined,
    });
  });

  it.each([
    ['text that is not JSON', '{'],
    ['a missing property', '{"answers":[{"id":"a","verdict":"yes"}]}'],
    ['an extra property', '{"answers":[],"more":1}'],
    ['a value outside the enumeration', '{"answers":[{"id":"a","verdict":"maybe","score":1}]}'],
    ['an answer the application refuses', JSON.stringify({ answers: [] })],
  ])('refuses %s as a bad answer and keeps its usage', async (_case, output) => {
    const accept = ({ answers }: OutputOf<typeof feature>) => answers.length === 1;
    await expect(ask(router({ output }), feature, { vars: VARS, accept })).rejects.toMatchObject({
      kind: 'content',
      code: 'bad_answer',
      usage: { inputTokens: 150 },
    });
  });

  it('checks optional, null and nested values', () => {
    const answers = (more: object) => ({ answers: [{ id: 'a', verdict: 'no', score: 1, ...more }] });
    expect(matches(feature.output, answers({ remark: null }))).toBe(true);
    expect(matches(feature.output, answers({ remark: 'x' }))).toBe(true);
    expect(matches(feature.output, answers({ remark: 1 }))).toBe(false);
    expect(matches(feature.output, { answers: {} })).toBe(false);
    expect(matches(feature.output, null)).toBe(false);
    expect(matches({ type: 'object', additionalProperties: { type: 'integer' } }, { a: 1, b: 1.5 })).toBe(false);
  });
});

describe('a failure', () => {
  it.each(failures as [string, number, string, string][])(
    '%s (code %i) is %s, %s',
    async (reason, rpcCode, kind, code) => {
      const error = await refusal(failed(reason, rpcCode));
      expect(error).toBeInstanceOf(AiError);
      expect(error).toMatchObject({ kind, code, refusal: { reason, rpcCode }, usage: { costMicros: 1506 } });
    },
  );

  it('of the Router itself names its reason and HTTP status', async () => {
    const details = [
      { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'MODEL_AUTH', domain: 'model-router.example' },
    ];
    const body = { error: { code: 401, status: 'UNAUTHENTICATED', message: 'Synthetic.', details } };
    expect(await refusal({ fetch: () => Promise.resolve(Response.json(body, { status: 401 })) })).toMatchObject({
      kind: 'configuration',
      code: 'auth',
      refusal: { reason: 'MODEL_AUTH', rpcCode: 16, httpStatus: 401 },
    });
  });

  it('of the transport is an outage, with an HTTP status only when there was one', async () => {
    const page = await refusal({ fetch: () => Promise.resolve(new Response('<html>', { status: 502 })) });
    expect((page as AiError).refusal).toEqual({ reason: 'MODEL_UNAVAILABLE', rpcCode: 14, httpStatus: 502 });
    const network = await refusal({ fetch: () => Promise.reject(new TypeError('synthetic')) });
    expect((network as AiError).refusal).toEqual({ reason: 'MODEL_UNAVAILABLE', rpcCode: 14 });
    expect(await refusal(undefined)).toMatchObject({ kind: 'configuration', code: 'not_configured' });
  });

  it('of a Router that never answers comes 10 s after the model would have been stopped', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort());
    const silent = { fetch: ({ signal }: Request) => Promise.reject(signal.reason as Error) };
    expect(await refusal(silent)).toMatchObject({ kind: 'infrastructure', code: 'unavailable' });
    expect(timeout).toHaveBeenCalledExactlyOnceWith(feature.timeoutMs + 10_000);
    timeout.mockRestore();
  });

  it('of the list of models is one of the same kinds', async () => {
    const model = { id: 'claude-haiku-5-5', provider: 'anthropic', kind: 'text', configured: true };
    expect(await listModels({ fetch: () => Promise.resolve(Response.json({ models: [model] })) })).toMatchObject([
      model,
    ]);
    const down = listModels({ fetch: () => Promise.reject(new TypeError('synthetic')) });
    await expect(down).rejects.toMatchObject({ kind: 'infrastructure', code: 'unavailable' });
  });

  it('waits 5 minutes doubling to an hour, at least Retry-After, and an hour for a quota', async () => {
    const minutes = (error: unknown, held: number) => outageWaitMs(error as AiError, held) / 60_000;
    const outage = await refusal(failed('MODEL_BUSY', 14));
    expect([1, 2, 3, 4, 5, 60].map((held) => minutes(outage, held))).toEqual([5, 10, 20, 40, 60, 60]);
    expect(minutes(await refusal(failed('MODEL_RATE_LIMIT', 8, 7200)), 1)).toBe(120);
    expect(minutes(await refusal(failed('MODEL_QUOTA', 8)), 1)).toBe(60);
  });
});
