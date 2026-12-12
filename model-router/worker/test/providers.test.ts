import { create } from '@ziyixi/proto/protobuf';
import { GenerateRequestSchema, type GenerateRequest } from '@ziyixi/proto/modelrouter/inference/v1/inference_pb';
import { describe, expect, it, vi } from 'vitest';
import type { ProviderContext } from '../src/types.ts';
import { modelCatalog, routeFor } from '../src/catalog.ts';
import {
  advanceClaudeBatch,
  cancelClaudeBatch,
  claudeSchema,
  generateClaude as invokeClaude,
  submitClaudeBatch,
  type ClaudeHistory,
  type ClaudeTurn,
} from '../src/providers/claude.ts';
import {
  apiKey,
  httpError,
  parseRetryAfter,
  providerStatus,
  refusedBeforeGeneration,
} from '../src/providers/common.ts';
import { generateGemini as invokeGemini } from '../src/providers/gemini.ts';
import { claudeUsage, estimateTokens, geminiUsage } from '../src/providers/usage.ts';
import { embedWorkersAI } from '../src/providers/workers-ai.ts';

const schema = {
  type: 'array',
  items: {
    type: 'object',
    properties: { value: { type: 'string' } },
    required: ['value'],
    additionalProperties: false,
  },
};

function config(value: Partial<Omit<GenerateRequest, '$typeName'>> = {}): GenerateRequest {
  return create(GenerateRequestSchema, { model: 'claude-opus-5-5', ...value });
}

function generateClaude(request: GenerateRequest, input: string, context: ProviderContext) {
  return invokeClaude({ ...request, input }, context);
}
function generateGemini(request: GenerateRequest, input: string, context: ProviderContext) {
  return invokeGemini({ ...request, input }, context);
}

function context(provider: 'anthropic' | 'gemini' | 'workers_ai', fetcher: typeof fetch = vi.fn()): ProviderContext {
  const name =
    provider === 'anthropic' ? 'claude-opus-5-5' : provider === 'gemini' ? 'gemini-3.8-flash' : '@cf/baai/bge-m3';
  return {
    env: {
      ANTHROPIC_API_KEY: 'synthetic-claude-key',
      GEMINI_API_KEY: 'synthetic-gemini-key',
    } as unknown as ProviderContext['env'],
    caller: 'mailsort',
    signal: new AbortController().signal,
    deadlineMs: Date.now() + 110_000,
    fetcher,
    route: routeFor(name),
  };
}

function requestBody(fetcher: typeof fetch): Record<string, unknown> {
  const body = vi.mocked(fetcher).mock.calls[0]?.[1]?.body;
  if (typeof body !== 'string') throw new Error('expected a synthetic JSON request');
  return JSON.parse(body) as Record<string, unknown>;
}

function claudeMessage(stop = 'end_turn') {
  return {
    id: 'synthetic-message',
    type: 'message',
    role: 'assistant',
    model: 'claude-opus-5-5',
    content: [
      { type: 'thinking', thinking: 'synthetic hidden reasoning' },
      { type: 'text', text: '[{"value":"synthetic"}]' },
    ],
    stop_reason: stop,
    usage: {
      input_tokens: 100,
      output_tokens: 50,
      cache_creation_input_tokens: 20,
      cache_read_input_tokens: 30,
      output_tokens_details: { thinking_tokens: 12 },
    },
  };
}

function event(type: string, value: unknown): string {
  return `event: ${type}\ndata: ${JSON.stringify(value)}\n\n`;
}

function streamResponse(
  options: { stop?: string; error?: boolean; stall?: boolean; signal?: AbortSignal } = {},
): Response {
  const chunks = [
    event('message_start', {
      type: 'message_start',
      message: {
        ...claudeMessage(),
        content: [],
        usage: { input_tokens: 100, output_tokens: 1, cache_creation_input_tokens: 20, cache_read_input_tokens: 30 },
      },
    }),
    event('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    event('content_block_delta', {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text: 'synthetic ' },
    }),
    event('content_block_stop', { type: 'content_block_stop', index: 0 }),
    event('content_block_start', {
      type: 'content_block_start',
      index: 1,
      content_block: {
        type: 'fallback',
        from: { model: 'claude-opus-5-5' },
        to: { model: 'claude-opus-5' },
        trigger: { type: 'refusal', category: 'synthetic' },
      },
    }),
    event('content_block_stop', { type: 'content_block_stop', index: 1 }),
    event('content_block_start', { type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } }),
    event('content_block_delta', {
      type: 'content_block_delta',
      index: 2,
      delta: { type: 'text_delta', text: 'continuation' },
    }),
    event('content_block_stop', { type: 'content_block_stop', index: 2 }),
  ];
  if (options.error)
    chunks.push(
      event('error', {
        type: 'error',
        error: { type: 'overloaded_error', message: 'private provider text must not escape' },
      }),
    );
  else if (!options.stall)
    chunks.push(
      event('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: options.stop ?? 'end_turn', stop_sequence: null },
        usage: { output_tokens: 50 },
      }),
      event('message_stop', { type: 'message_stop' }),
    );
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        chunks.forEach((chunk) => controller.enqueue(encoder.encode(chunk)));
        if (options.stall)
          options.signal?.addEventListener('abort', () => controller.error(new Error('synthetic aborted')));
        else controller.close();
      },
    }),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

function geminiMessage(finishReason = 'STOP') {
  return {
    modelVersion: 'gemini-3.7-flash-reported',
    candidates: [
      {
        finishReason,
        content: { parts: [{ text: 'hidden reasoning', thought: true }, { text: '[{"value":"synthetic"}]' }] },
      },
    ],
    usageMetadata: {
      promptTokenCount: 100,
      candidatesTokenCount: 30,
      thoughtsTokenCount: 20,
      cachedContentTokenCount: 10,
    },
  };
}

describe('Claude adapter', () => {
  it('preserves adaptive effort, cache blocks, schema, exact usage and shared credentials', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json(claudeMessage()));
    const result = await generateClaude(
      config({
        instructions: [createInstruction('stable instructions', true)],
        outputSchemaJson: JSON.stringify(schema),
      }),
      'synthetic input',
      context('anthropic', fetcher),
    );
    const init = vi.mocked(fetcher).mock.calls[0]?.[1] as RequestInit;
    const body = requestBody(fetcher);
    expect(body).toMatchObject({
      thinking: { type: 'adaptive' },
      max_tokens: 16_384,
      system: [{ text: 'stable instructions', cache_control: { type: 'ephemeral', ttl: '5m' } }],
      output_config: { effort: 'medium', format: { type: 'json_schema', schema } },
    });
    expect(body['messages']).toEqual([{ role: 'user', content: 'synthetic input' }]);
    expect(new Headers(init.headers).get('x-api-key')).toBe('synthetic-claude-key');
    expect(result.error).toBeUndefined();
    expect(result.output).toBe('[{"value":"synthetic"}]');
    expect(result.usage).toMatchObject({
      available: true,
      inputTokens: 150,
      outputTokens: 50,
      cachedInputTokens: 30,
      cacheWriteTokens: 20,
      estimatedCostMicrousd: 1506,
    });
  });

  it('collects long streams with server fallback into one final result', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(streamResponse());
    const ctx = { ...context('anthropic', fetcher), deadlineMs: Date.now() + 780_000 };
    const result = await generateClaude(
      config({ ...{ allowFallback: true, maxOutputTokens: 64_000 } }),
      'synthetic',
      ctx,
    );
    expect(result.output).toBe('synthetic continuation');
    expect(result.contributingModels).toEqual(['claude-opus-5-5', 'claude-opus-5']);
    expect(result.error).toBeUndefined();
    const init = vi.mocked(fetcher).mock.calls[0]?.[1];
    expect(JSON.parse(init?.body as string)).toMatchObject({ stream: true, fallbacks: 'default' });
    expect(new Headers(init?.headers).get('anthropic-beta')).toContain('server-side-fallback-2026-07-01');
  });

  it('retains partial token counts without claiming complete usage after a stream error', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(streamResponse({ error: true }));
    const result = await generateClaude(
      config({ ...{ maxOutputTokens: 64_000 } }),
      'synthetic',
      context('anthropic', fetcher),
    );
    expect(result.output).toBe('');
    expect(result.error?.message).toBe('claude_stream_interrupted');
    expect(result.usage).toMatchObject({
      available: false,
      inputTokens: 150,
      cachedInputTokens: 30,
      cacheWriteTokens: 20,
    });
    expect(result.usage.estimatedCostMicrousd).toBeUndefined();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(result)).not.toContain('private provider text');
  });

  it('aborts an unfinished stream by the invocation deadline', async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation((_input, init) =>
      Promise.resolve(
        streamResponse({
          stall: true,
          ...(init?.signal === undefined || init.signal === null ? {} : { signal: init.signal }),
        }),
      ),
    );
    const result = await generateClaude(config({ ...{ maxOutputTokens: 64_000 } }), 'synthetic', {
      ...context('anthropic', fetcher),
      deadlineMs: Date.now() + 40,
    });
    expect(result.error?.message).toBe('claude_deadline');
    expect(result.usage.available).toBe(false);
    expect(result.output).toBe('');
  });

  it.each([
    ['refusal', 'claude_refused'],
    ['max_tokens', 'claude_output_limit'],
  ])('keeps billable usage for %s', async (stop, message) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json(claudeMessage(stop)));
    const result = await generateClaude(config(), 'synthetic', context('anthropic', fetcher));
    expect(result.error).toMatchObject({ message, code: stop === 'refusal' ? 9 : 13 });
    expect(result.output).toBe('');
    expect(result.usage.available).toBe(true);
  });

  it('rejects unsupported explicit controls before a provider call', async () => {
    const ctx = context('anthropic');
    const result = await generateClaude(config({ ...{ effort: 'unsupported' } }), 'synthetic', ctx);
    expect(result.error?.code).toBe(3);
    expect(ctx.fetcher).not.toHaveBeenCalled();
  });

  it('sends one user turn', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json(claudeMessage()));
    await generateClaude(config(), 'synthetic user turn', context('anthropic', fetcher));
    expect(requestBody(fetcher)['messages']).toEqual([{ role: 'user', content: 'synthetic user turn' }]);
  });

  it('normalizes a confirmed API spend refusal separately from a rate limit', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        Response.json(
          { error: { type: 'rate_limit_error', details: { error_code: 'enforced_spend_limit_reached' } } },
          { status: 429 },
        ),
      );
    const result = await generateClaude(config(), 'synthetic', context('anthropic', fetcher));
    expect(result.error).toMatchObject({ code: 8, reason: 'MODEL_SPEND_LIMIT' });
    const credits = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json(
        {
          type: 'error',
          error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the API.' },
        },
        { status: 400 },
      ),
    );
    expect((await generateClaude(config(), 'synthetic', context('anthropic', credits))).error).toMatchObject({
      code: 8,
      reason: 'MODEL_SPEND_LIMIT',
    });
  });

  it.each([
    [400, 3, 'MODEL_INVALID_REQUEST'],
    [413, 3, 'MODEL_INVALID_REQUEST'],
    [422, 3, 'MODEL_INVALID_REQUEST'],
    [404, 9, 'MODEL_NOT_CONFIGURED'],
    [401, 7, 'MODEL_AUTH'],
  ])('reports HTTP %s before generation as %s with zero billed usage', async (status, code, reason) => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        Response.json(
          { type: 'error', error: { type: 'invalid_request_error', message: 'private provider text' } },
          { status },
        ),
      );
    const result = await generateClaude(config(), 'synthetic', context('anthropic', fetcher));
    expect(result.error).toMatchObject({ code, reason });
    expect(result.usage).toMatchObject({ available: true, inputTokens: 0, outputTokens: 0, estimatedCostMicrousd: 0 });
    expect(JSON.stringify(result)).not.toContain('private provider text');
  });

  it.each([
    ['Schema is too complex for compilation.', 'claude_schema_complexity'],
    ['Schema is too complex for compilation. Private provider detail.', 'claude_http_400'],
  ])('classifies only the exact schema complexity refusal (%s)', async (message, expected) => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        Response.json(
          { type: 'error', error: { type: 'invalid_request_error', message } },
          { status: 400, headers: { 'Retry-After': '7' } },
        ),
      );
    const ctx = {
      ...context('anthropic', fetcher),
      route: routeFor('claude-haiku-5-5'),
      deadlineMs: Date.now() + 180_000,
    };
    const result = await generateClaude(
      config({ model: 'claude-haiku-5-5', outputSchemaJson: JSON.stringify(schema) }),
      'synthetic',
      ctx,
    );
    expect(requestBody(fetcher)['stream']).toBe(true);
    expect(result.error).toMatchObject({
      code: 3,
      reason: 'MODEL_INVALID_REQUEST',
      message: expected,
      retryAfterSeconds: 7,
    });
    expect(result.usage).toMatchObject({ available: true, estimatedCostMicrousd: 0 });
    expect(JSON.stringify(result)).not.toContain(message);
  });

  it('reports the Router deadline as a timeout and only a real cancellation as cancelled', async () => {
    const hang = vi
      .fn<typeof fetch>()
      .mockImplementation(
        (_input, init) =>
          new Promise((_resolve, reject) =>
            init?.signal?.addEventListener('abort', () => reject(new Error('synthetic aborted'))),
          ),
      );
    for (const [reason, code, expected] of [
      [new DOMException('deadline', 'TimeoutError'), 4, 'MODEL_TIMEOUT'],
      [undefined, 1, 'MODEL_CANCELLED'],
    ] as const) {
      const controller = new AbortController();
      const pending = generateClaude(config(), 'synthetic', {
        ...context('anthropic', hang),
        signal: controller.signal,
      });
      setTimeout(() => controller.abort(reason), 10);
      expect((await pending).error).toMatchObject({ code, reason: expected });
    }
  });

  it('permits fallback on a Haiku route that has no fallback policy', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ ...claudeMessage(), model: 'claude-haiku-5-5' }));
    const ctx = { ...context('anthropic', fetcher), route: routeFor('claude-haiku-5-5') };
    const result = await generateClaude(config({ ...{ allowFallback: true } }), 'synthetic', ctx);
    expect(result.error).toBeUndefined();
    expect(requestBody(fetcher)['fallbacks']).toBeUndefined();
  });

  it('uses non-streaming JSON responses for stateless private callers within the output cap', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ ...claudeMessage(), model: 'claude-haiku-5-5' }));
    const ctx = {
      ...context('anthropic', fetcher),
      caller: 'private-app',
      route: routeFor('claude-haiku-5-5'),
      deadlineMs: Date.now() + 180_000,
    };
    const result = await generateClaude(
      config({ model: 'claude-haiku-5-5', maxOutputTokens: 8192, outputSchemaJson: JSON.stringify(schema) }),
      'synthetic',
      ctx,
    );
    expect(requestBody(fetcher)['stream']).toBe(false);
    expect(result.error).toBeUndefined();
    expect(result.output).toBe('[{"value":"synthetic"}]');
  });

  it('turns thinking off only for Haiku', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ ...claudeMessage(), model: 'claude-haiku-5-5' }));
    const haiku = { ...context('anthropic', fetcher), route: routeFor('claude-haiku-5-5') };
    const result = await generateClaude(config({ model: 'claude-haiku-5-5', thinkingOff: true }), 'synthetic', haiku);
    expect(result.error).toBeUndefined();
    expect(requestBody(fetcher)['thinking']).toEqual({ type: 'disabled' });
    expect(requestBody(fetcher)['output_config']).toMatchObject({ effort: 'low' });
    for (const [request, route] of [
      [config({ thinkingOff: true }), routeFor('claude-opus-5-5')],
      [config({ model: 'claude-sonnet-5-5', thinkingOff: true }), routeFor('claude-sonnet-5-5')],
    ] as const) {
      const refused = vi.fn<typeof fetch>();
      const outcome = await generateClaude(request, 'synthetic', { ...context('anthropic', refused), route });
      expect(outcome.error?.code).toBe(3);
      expect(refused).not.toHaveBeenCalled();
    }
  });
});

function createInstruction(text: string, cache = false): GenerateRequest['instructions'][number] {
  return { $typeName: 'modelrouter.inference.v1.Instruction', text, cache };
}

describe('Gemini adapter', () => {
  it('preserves Retry-After from a quota response for the caller backoff', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        Response.json(
          { error: { message: 'private provider message' } },
          { status: 429, headers: { 'retry-after': '120' } },
        ),
      );
    const result = await generateGemini(config(), 'synthetic', context('gemini', fetcher));
    expect(result.error).toMatchObject({ code: 8, reason: 'MODEL_RATE_LIMIT', retryAfterSeconds: 120 });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(result.output).toBe('');
  });

  it('uses standard schemas, excludes thoughts and preserves model defaults', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json(geminiMessage()));
    const result = await generateGemini(
      config({ outputSchemaJson: JSON.stringify(schema) }),
      'synthetic',
      context('gemini', fetcher),
    );
    const body = requestBody(fetcher);
    expect(body['generationConfig']).toEqual({ responseMimeType: 'application/json', responseJsonSchema: schema });
    expect(result.output).toBe('[{"value":"synthetic"}]');
    expect(result.reportedModel).toBe('gemini-3.7-flash-reported');
    expect(result.usage).toMatchObject({ available: true, inputTokens: 100, outputTokens: 50, cachedInputTokens: 10 });
    expect(result.usage.estimatedCostMicrousd).toBeUndefined();
  });

  it('returns a rate limit after one actual-model request', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ error: { message: 'private provider message' } }, { status: 429 }))
      .mockResolvedValueOnce(Response.json(geminiMessage()));
    const ctx = context('gemini', fetcher);
    const result = await generateGemini(
      config({ ...{ allowFallback: true, effort: 'low', maxOutputTokens: 4096 } }),
      'synthetic',
      { ...ctx },
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(result.error?.reason).toBe('MODEL_RATE_LIMIT');
    // A refusal before generation bills nothing.
    expect(result.usage).toMatchObject({ available: true, inputTokens: 0, outputTokens: 0, estimatedCostMicrousd: 0 });
  });

  it.each([408, 503])('keeps usage unknown after HTTP %s', async (status) => {
    const result = await generateGemini(
      config(),
      'synthetic',
      context('gemini', vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status }))),
    );
    expect(result.error?.code).toBe(status === 408 ? 4 : 14);
    expect(result.usage.available).toBe(false);
  });

  it.each([
    [
      {
        status: 'INVALID_ARGUMENT',
        details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID' }],
      },
      7,
      'MODEL_AUTH',
    ],
    [{ status: 'FAILED_PRECONDITION' }, 9, 'MODEL_NOT_CONFIGURED'],
    [{ status: 'INVALID_ARGUMENT' }, 3, 'MODEL_INVALID_REQUEST'],
  ])('reads a Gemini 400 that is configuration, not the request: %j', async (error, code, reason) => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        Response.json({ error: { code: 400, message: 'private provider text', ...error } }, { status: 400 }),
      );
    const result = await generateGemini(config(), 'synthetic', context('gemini', fetcher));
    expect(result.error).toMatchObject({ code, reason, message: 'gemini_http_400' });
    expect(JSON.stringify(result)).not.toContain('private provider text');
  });

  it('reports an already expired Router deadline as a timeout', async () => {
    const result = await generateGemini(config(), 'synthetic', {
      ...context('gemini'),
      signal: AbortSignal.abort(new DOMException('deadline', 'TimeoutError')),
    });
    expect(result.error).toMatchObject({ code: 4, reason: 'MODEL_TIMEOUT' });
  });

  it.each([400, 401, 403])('does not try another model after HTTP %s', async (status) => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ error: { message: 'private body' } }, { status }));
    const ctx = context('gemini', fetcher);
    const result = await generateGemini(config({ ...{ allowFallback: true } }), 'synthetic', { ...ctx });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(result.error?.message).toBe(`gemini_http_${String(status)}`);
    expect(JSON.stringify(result)).not.toContain('private body');
  });

  it('reports no provider model when the response omits modelVersion', async () => {
    const reply: Record<string, unknown> = geminiMessage();
    delete reply['modelVersion'];
    const result = await generateGemini(
      config(),
      'synthetic',
      context('gemini', vi.fn<typeof fetch>().mockResolvedValue(Response.json(reply))),
    );
    expect(result.reportedModel).toBe('');
  });

  it('does not return truncated output as a success', async () => {
    const result = await generateGemini(
      config(),
      'synthetic',
      context('gemini', vi.fn<typeof fetch>().mockResolvedValue(Response.json(geminiMessage('MAX_TOKENS')))),
    );
    expect(result.output).toBe('');
    expect(result.error).toMatchObject({ code: 13, reason: 'MODEL_OUTPUT_LIMIT', message: 'gemini_output_limit' });
    expect(result.usage.available).toBe(true);
  });

  it('makes one native request when fallback is permitted', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json(geminiMessage()));
    const result = await generateGemini(
      config({ allowFallback: true }),
      'synthetic user turn',
      context('gemini', fetcher),
    );
    expect(result.error).toBeUndefined();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(requestBody(fetcher)['contents']).toEqual([{ role: 'user', parts: [{ text: 'synthetic user turn' }] }]);
  });
});

describe('provider isolation and usage', () => {
  it('keeps Retry-After delta/date semantics and the existing daily ceiling', () => {
    const now = Date.parse('2026-10-26T12:00:00Z');
    expect(parseRetryAfter('+12', now)).toBe(12);
    expect(parseRetryAfter(new Date(now + 120_000).toUTCString(), now)).toBe(120);
    expect(parseRetryAfter(new Date(now - 120_000).toUTCString(), now)).toBe(0);
    expect(parseRetryAfter('invalid', now)).toBe(0);
    expect(parseRetryAfter('-12', now)).toBe(0);
    expect(parseRetryAfter('999999', now)).toBe(86_400);
  });

  it.each([
    [401, 7, 'MODEL_AUTH', true],
    [403, 7, 'MODEL_AUTH', true],
    [429, 8, 'MODEL_RATE_LIMIT', true],
    [408, 4, 'MODEL_TIMEOUT', false],
    [409, 14, 'MODEL_UNAVAILABLE', true],
    [500, 14, 'MODEL_UNAVAILABLE', false],
    [503, 14, 'MODEL_UNAVAILABLE', false],
    [529, 14, 'MODEL_UNAVAILABLE', false],
    [400, 3, 'MODEL_INVALID_REQUEST', true],
    [413, 3, 'MODEL_INVALID_REQUEST', true],
    [422, 3, 'MODEL_INVALID_REQUEST', true],
    [404, 9, 'MODEL_NOT_CONFIGURED', true],
    [405, 9, 'MODEL_NOT_CONFIGURED', true],
    [410, 9, 'MODEL_NOT_CONFIGURED', true],
  ])(
    'maps a provider HTTP %i to code %i (%s), keeping Retry-After; billed nothing before generation: %s',
    (status, code, reason, refused) => {
      expect(httpError('synthetic', status, new Headers({ 'retry-after': '30' }))).toEqual({
        code,
        reason,
        message: `synthetic_http_${String(status)}`,
        retryAfterSeconds: 30,
      });
      expect(httpError('synthetic', status).retryAfterSeconds).toBe(0);
      expect(refusedBeforeGeneration(status)).toBe(refused);
    },
  );

  it('names a reason for every code a provider status carries, and the unknown ones as unavailable', () => {
    expect([1, 3, 4, 7, 8, 9, 13, 14, 2, 10].map((code) => [code, providerStatus(code, 'synthetic').reason])).toEqual([
      [1, 'MODEL_CANCELLED'],
      [3, 'MODEL_INVALID_REQUEST'],
      [4, 'MODEL_TIMEOUT'],
      [7, 'MODEL_AUTH'],
      [8, 'MODEL_QUOTA'],
      [9, 'MODEL_NOT_CONFIGURED'],
      [13, 'MODEL_INVALID_ANSWER'],
      [14, 'MODEL_UNAVAILABLE'],
      [2, 'MODEL_UNAVAILABLE'],
      [10, 'MODEL_UNAVAILABLE'],
    ]);
    expect(providerStatus(8, 'synthetic', 'MODEL_SPEND_LIMIT', 5)).toEqual({
      code: 8,
      message: 'synthetic',
      reason: 'MODEL_SPEND_LIMIT',
      retryAfterSeconds: 5,
    });
  });

  it('uses the same provider key for every authenticated calling app', () => {
    const ctx = context('anthropic');
    for (const caller of ['console', 'mailsort', 'todofy', 'newsletter']) {
      expect(apiKey({ ...ctx, caller }, 'ANTHROPIC')).toBe('synthetic-claude-key');
      expect(apiKey({ ...ctx, caller }, 'GEMINI')).toBe('synthetic-gemini-key');
    }
    expect(apiKey({ ...ctx, env: {} as ProviderContext['env'] }, 'ANTHROPIC')).toBeNull();
  });

  it('reports one shared catalog connection and requires the executor Access identity', () => {
    const ctx = context('anthropic');
    const models = modelCatalog(ctx.env);
    expect(
      models
        .filter((model) => model.provider === 'anthropic' || model.provider === 'google')
        .every((model) => model.configured),
    ).toBe(true);
    const executor = modelCatalog({
      ...ctx.env,
      CODEX_EXECUTOR_ORIGIN: 'https://synthetic-executor.example',
      CODEX_ACCESS_CLIENT_ID: 'synthetic-id',
      CODEX_ACCESS_CLIENT_SECRET: 'synthetic-secret',
    }).find((model) => model.provider === 'codex');
    expect(executor?.configured).toBe(true);
  });

  it('distinguishes missing usage from reported zero and prevents counting reasoning twice', () => {
    expect(geminiUsage(undefined).available).toBe(false);
    expect(geminiUsage({ promptTokenCount: 0, candidatesTokenCount: 0 }).available).toBe(true);
    expect(
      claudeUsage(
        { input_tokens: 10, output_tokens: 50, output_tokens_details: { thinking_tokens: 20 } },
        'claude-opus-5-5',
        'claude-opus-5-5',
      ).outputTokens,
    ).toBe(50);
  });
});

/** One streamed Messages response built from whole content blocks, the way the API sends server tool turns. */
function blockStream(
  content: Record<string, unknown>[],
  stop = 'end_turn',
  usage: Record<string, unknown> = {},
): Response {
  const chunks = [
    event('message_start', {
      type: 'message_start',
      message: {
        ...claudeMessage(),
        model: 'claude-sonnet-5-5',
        content: [],
        usage: { input_tokens: 1000, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      },
    }),
  ];
  content.forEach((block, index) => {
    if (block['type'] === 'text') {
      chunks.push(
        event('content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } }),
      );
      chunks.push(
        event('content_block_delta', {
          type: 'content_block_delta',
          index,
          delta: { type: 'text_delta', text: block['text'] },
        }),
      );
    } else if (block['type'] === 'server_tool_use') {
      chunks.push(
        event('content_block_start', { type: 'content_block_start', index, content_block: { ...block, input: {} } }),
      );
      chunks.push(
        event('content_block_delta', {
          type: 'content_block_delta',
          index,
          delta: { type: 'input_json_delta', partial_json: JSON.stringify(block['input']) },
        }),
      );
    } else {
      chunks.push(event('content_block_start', { type: 'content_block_start', index, content_block: block }));
    }
    chunks.push(event('content_block_stop', { type: 'content_block_stop', index }));
  });
  chunks.push(
    event('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: stop, stop_sequence: null },
      usage: { output_tokens: 200, ...usage },
    }),
  );
  chunks.push(event('message_stop', { type: 'message_stop' }));
  return new Response(chunks.join(''), { headers: { 'content-type': 'text/event-stream' } });
}

function bodyOf(fetcher: typeof fetch, call: number): Record<string, unknown> {
  const body = vi.mocked(fetcher).mock.calls[call]?.[1]?.body;
  if (typeof body !== 'string') throw new Error('expected a synthetic JSON request');
  return JSON.parse(body) as Record<string, unknown>;
}

function sonnet(fetcher: typeof fetch): ProviderContext {
  return {
    ...context('anthropic', fetcher),
    caller: 'newsletter',
    route: routeFor('claude-sonnet-5-5'),
    deadlineMs: Date.now() + 900_000,
  };
}

const search = {
  type: 'server_tool_use',
  id: 'srvtoolu_search',
  name: 'web_search',
  input: { query: 'synthetic query' },
};
const searchResult = {
  type: 'web_search_tool_result',
  tool_use_id: 'srvtoolu_search',
  content: [
    {
      type: 'web_search_result',
      url: 'https://synthetic.example/listed',
      title: 'Synthetic',
      encrypted_content: 'synthetic',
      page_age: null,
    },
  ],
};
const fetchUse = {
  type: 'server_tool_use',
  id: 'srvtoolu_fetch',
  name: 'web_fetch',
  input: { url: 'https://synthetic.example/listed' },
};
const fetchResult = {
  type: 'web_fetch_tool_result',
  tool_use_id: 'srvtoolu_fetch',
  content: {
    type: 'web_fetch_result',
    url: 'https://synthetic.example/final',
    retrieved_at: '2026-12-04T00:00:00Z',
    content: {
      type: 'document',
      source: { type: 'text', media_type: 'text/plain', data: 'synthetic page' },
      title: 'Synthetic',
    },
  },
};
const failedFetch = {
  type: 'web_fetch_tool_result',
  tool_use_id: 'srvtoolu_failed',
  content: { type: 'web_fetch_tool_error', error_code: 'url_not_accessible' },
};
const failedFetchUse = {
  type: 'server_tool_use',
  id: 'srvtoolu_failed',
  name: 'web_fetch',
  input: { url: 'https://synthetic.example/blocked' },
};

describe('Claude conversations', () => {
  it('sends web tools, keeps history and reports searched and fetched pages', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        blockStream(
          [
            { type: 'thinking', thinking: 'synthetic plan', signature: 'synthetic-signature' },
            search,
            searchResult,
            fetchUse,
            fetchResult,
            failedFetchUse,
            failedFetch,
            { type: 'text', text: 'Narration before the answer.' },
            { type: 'text', text: '```json\n[{"value":"synthetic"}]\n```' },
          ],
          'end_turn',
          { server_tool_use: { web_search_requests: 1, web_fetch_requests: 2 } },
        ),
      );
    const history: ClaudeHistory = { messages: [] };
    const result = await invokeClaude(
      {
        ...config({
          model: 'claude-sonnet-5-5',
          instructions: [createInstruction('stable synthetic instructions', true)],
          outputSchemaJson: JSON.stringify(schema),
        }),
        input: 'synthetic task',
      },
      sonnet(fetcher),
      { history, webResearch: true },
    );
    expect(result.error).toBeUndefined();
    expect(result.output).toBe('[{"value":"synthetic"}]');
    expect(result.observations).toEqual({
      searched: true,
      openedUrls: ['https://synthetic.example/listed', 'https://synthetic.example/final'],
    });
    // $2/M input, $10/M output and $10 per thousand searches.
    expect(result.usage.estimatedCostMicrousd).toBe(2000 + 2000 + 10_000);
    const body = bodyOf(fetcher, 0);
    expect(body['stream']).toBe(true);
    expect(body['cache_control']).toEqual({ type: 'ephemeral' });
    expect(body['thinking']).toBeUndefined();
    expect((body['tools'] as { name: string }[]).map((tool) => tool.name)).toEqual(['web_search', 'web_fetch']);
    expect(JSON.stringify(body['system'])).toContain('web_fetch with that exact URL');
    expect(body['output_config']).toMatchObject({ effort: 'medium', format: { type: 'json_schema' } });
    expect(result.history?.messages.map((message) => message.role)).toEqual(['user', 'assistant']);
    expect(history.messages).toEqual([]);
    expect(JSON.stringify(result.history)).not.toContain('__json_buf');
    expect((result.history?.messages[1]?.content as { type: string }[]).map((block) => block.type)).toContain(
      'web_fetch_tool_result',
    );
  });

  it.each([
    ['[{"value":"synthetic"}]}\n]', '[{"value":"synthetic"}]'],
    ['[{"value":"brace } and \\" quote"}]}', '[{"value":"brace } and \\" quote"}]'],
    ['[{"value":"one"}] [{"value":"two"}]', '[{"value":"one"}] [{"value":"two"}]'],
  ])('keeps only a complete answer followed by stray closing brackets: %s', async (text, output) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(blockStream([{ type: 'text', text }], 'end_turn'));
    const result = await invokeClaude(
      { ...config({ model: 'claude-sonnet-5-5', outputSchemaJson: JSON.stringify(schema) }), input: 'synthetic task' },
      sonnet(fetcher),
      { history: { messages: [] }, webResearch: false },
    );
    expect(result.output).toBe(output);
  });

  it('prices cache writes a streamed tool loop added after message_start', async () => {
    const chunks = [
      event('message_start', {
        type: 'message_start',
        message: {
          ...claudeMessage(),
          model: 'claude-sonnet-5-5',
          content: [],
          usage: {
            input_tokens: 10,
            output_tokens: 1,
            cache_creation_input_tokens: 1000,
            cache_read_input_tokens: 0,
            cache_creation: { ephemeral_5m_input_tokens: 1000, ephemeral_1h_input_tokens: 0 },
          },
        },
      }),
      event('content_block_start', {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '[]' },
      }),
      event('content_block_stop', { type: 'content_block_stop', index: 0 }),
      event('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: {
          output_tokens: 100,
          input_tokens: 20,
          cache_creation_input_tokens: 3000,
          cache_read_input_tokens: 2000,
        },
      }),
      event('message_stop', { type: 'message_stop' }),
    ];
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(chunks.join(''), { headers: { 'content-type': 'text/event-stream' } }));
    const result = await invokeClaude(
      { ...config({ model: 'claude-sonnet-5-5' }), input: 'synthetic task' },
      sonnet(fetcher),
      { history: { messages: [] }, webResearch: true },
    );
    expect(result.usage).toMatchObject({
      inputTokens: 5020,
      cachedInputTokens: 2000,
      cacheWriteTokens: 3000,
      outputTokens: 100,
    });
    // 20 x $2 + 2,000 x $0.10 + 3,000 x $2.50 (5-minute writes) + 100 x $10, per million tokens.
    expect(result.usage.estimatedCostMicrousd).toBe(40 + 200 + 7500 + 1000);
  });

  it('sends earlier turns back unchanged and appends the new one', async () => {
    const earlier: ClaudeHistory = {
      messages: [
        { role: 'user', content: 'first synthetic turn' },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'kept', signature: 'kept-signature' },
            { type: 'text', text: '{"a":1}' },
          ],
        },
      ],
      unconstrained: true,
      container: 'container_synthetic',
    };
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(blockStream([{ type: 'text', text: 'Here: {"value":"second"} done' }]));
    const result = await invokeClaude(
      {
        ...config({ model: 'claude-sonnet-5-5', outputSchemaJson: JSON.stringify({ type: 'object' }) }),
        input: 'second synthetic turn',
      },
      sonnet(fetcher),
      { history: earlier, webResearch: false },
    );
    const body = bodyOf(fetcher, 0);
    expect(body['messages']).toEqual([...earlier.messages, { role: 'user', content: 'second synthetic turn' }]);
    expect(body['container']).toBe('container_synthetic');
    expect(body['tools']).toBeUndefined();
    expect(body['output_config']).toEqual({ effort: 'medium' });
    expect(JSON.stringify(body['system'])).toContain('exactly one JSON value');
    expect(result.output).toBe('{"value":"second"}');
    expect(result.history).toMatchObject({ unconstrained: true, container: 'container_synthetic' });
    expect(result.history?.messages).toHaveLength(4);
  });

  it('resumes a paused turn into the same assistant message and adds up every request', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        blockStream([search, searchResult], 'pause_turn', { server_tool_use: { web_search_requests: 1 } }),
      )
      .mockResolvedValueOnce(blockStream([fetchUse, fetchResult, { type: 'text', text: '[]' }]));
    const result = await invokeClaude(
      { ...config({ model: 'claude-sonnet-5-5', outputSchemaJson: JSON.stringify(schema) }), input: 'synthetic task' },
      sonnet(fetcher),
      { history: { messages: [] }, webResearch: true },
    );
    expect(fetcher).toHaveBeenCalledTimes(2);
    const resumed = bodyOf(fetcher, 1)['messages'] as { role: string }[];
    expect(resumed.map((message) => message.role)).toEqual(['user', 'assistant']);
    expect(result.output).toBe('[]');
    expect(result.usage).toMatchObject({ inputTokens: 2000, outputTokens: 400 });
    expect(result.usage.estimatedCostMicrousd).toBe(2 * (2000 + 2000) + 10_000);
    expect(result.observations).toEqual({
      searched: true,
      openedUrls: ['https://synthetic.example/listed', 'https://synthetic.example/final'],
    });
    const assistant = result.history?.messages[1]?.content as { type: string }[];
    expect(result.history?.messages).toHaveLength(2);
    expect(assistant.map((block) => block.type)).toEqual([
      'server_tool_use',
      'web_search_tool_result',
      'server_tool_use',
      'web_fetch_tool_result',
      'text',
    ]);
  });

  it('prices only the searches the response completed, not a larger reported count', async () => {
    const failedSearch = {
      type: 'web_search_tool_result',
      tool_use_id: 'srvtoolu_search_failed',
      content: { type: 'web_search_tool_result_error', error_code: 'max_uses_exceeded' },
    };
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        blockStream([search, searchResult, failedSearch], 'pause_turn', {
          server_tool_use: { web_search_requests: 2 },
        }),
      )
      .mockResolvedValueOnce(
        blockStream([{ type: 'text', text: '[]' }], 'end_turn', { server_tool_use: { web_search_requests: 2 } }),
      );
    const result = await invokeClaude(
      { ...config({ model: 'claude-sonnet-5-5', outputSchemaJson: JSON.stringify(schema) }), input: 'synthetic task' },
      sonnet(fetcher),
      { history: { messages: [] }, webResearch: true },
    );
    expect(result.output).toBe('[]');
    // One completed search in the first response, none in the resumed one: tokens of both requests plus one search.
    expect(result.usage.estimatedCostMicrousd).toBe(2 * (2000 + 2000) + 10_000);
  });

  it('asks for JSON in the instructions when the API will not constrain a research context', async () => {
    const rejected = Response.json(
      { type: 'error', error: { type: 'invalid_request_error', message: 'synthetic incompatible format' } },
      { status: 400 },
    );
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(rejected)
      .mockResolvedValueOnce(blockStream([{ type: 'text', text: '[]' }]));
    const result = await invokeClaude(
      { ...config({ model: 'claude-sonnet-5-5', outputSchemaJson: JSON.stringify(schema) }), input: 'synthetic task' },
      sonnet(fetcher),
      { history: { messages: [] }, webResearch: true },
    );
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(bodyOf(fetcher, 0)['output_config']).toMatchObject({ format: { type: 'json_schema' } });
    expect(bodyOf(fetcher, 1)['output_config']).toEqual({ effort: 'medium' });
    expect(result.output).toBe('[]');
    expect(result.history?.unconstrained).toBe(true);
  });

  it('does not save a failed turn into the history', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        Response.json({ type: 'error', error: { type: 'overloaded_error', message: 'synthetic' } }, { status: 529 }),
      );
    const result = await invokeClaude(
      { ...config({ model: 'claude-sonnet-5-5' }), input: 'synthetic task' },
      sonnet(fetcher),
      { history: { messages: [] }, webResearch: true },
    );
    expect(result.error).toBeDefined();
    expect(result.history).toBeUndefined();
    const cut = vi
      .fn<typeof fetch>()
      .mockResolvedValue(blockStream([{ type: 'text', text: '{"partial' }], 'max_tokens'));
    const limited = await invokeClaude(
      { ...config({ model: 'claude-sonnet-5-5' }), input: 'synthetic task' },
      sonnet(cut),
      { history: { messages: [] }, webResearch: false },
    );
    expect(limited.error?.reason).toBe('MODEL_OUTPUT_LIMIT');
    expect(limited.history).toBeUndefined();
  });

  it('stops after too many pauses instead of looping', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementation(() => Promise.resolve(blockStream([search, searchResult], 'pause_turn')));
    const result = await invokeClaude(
      { ...config({ model: 'claude-sonnet-5-5' }), input: 'synthetic task' },
      sonnet(fetcher),
      { history: { messages: [] }, webResearch: true },
    );
    expect(result.error?.message).toBe('claude_incomplete');
    expect(fetcher).toHaveBeenCalledTimes(8);
    expect(result.usage.inputTokens).toBe(8000);
  });
});

/** A synthetic Message Batches API: each ended batch answers the next queued result, the others stay in progress. */
function batchApi(results: Record<string, unknown>[], options: { inProgress?: number; failCheck?: number } = {}) {
  const created: Record<string, unknown>[] = [];
  const cancelled: string[] = [];
  let checksInProgress = options.inProgress ?? 0;
  let failedChecks = options.failCheck ?? 0;
  const batch = (id: string, status: string) => ({
    id,
    type: 'message_batch',
    processing_status: status,
    request_counts: {},
    created_at: '2026-12-10T00:00:00Z',
    ended_at: null,
    expires_at: '2026-12-11T00:00:00Z',
    archived_at: null,
    cancel_initiated_at: null,
    results_url: status === 'ended' ? `https://api.anthropic.com/v1/messages/batches/${id}/results` : null,
  });
  const fetcher = vi.fn<typeof fetch>().mockImplementation((input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (new Headers(init?.headers).get('x-api-key') !== 'synthetic-claude-key')
      return Promise.resolve(
        Response.json(
          { type: 'error', error: { type: 'authentication_error', message: 'synthetic' } },
          { status: 401 },
        ),
      );
    const path = url.pathname;
    if (init?.method === 'POST' && path === '/v1/messages/batches') {
      created.push(JSON.parse(init.body as string) as Record<string, unknown>);
      return Promise.resolve(Response.json(batch(`msgbatch_${String(created.length)}`, 'in_progress')));
    }
    const cancel = /^\/v1\/messages\/batches\/([^/]+)\/cancel$/.exec(path);
    if (cancel?.[1]) {
      cancelled.push(cancel[1]);
      return Promise.resolve(Response.json(batch(cancel[1], 'canceling')));
    }
    const resultsPath = /^\/v1\/messages\/batches\/([^/]+)\/results$/.exec(path);
    if (resultsPath) {
      const result = results.shift();
      return Promise.resolve(
        new Response(result ? `${JSON.stringify({ custom_id: 'turn', result })}\n` : '', {
          headers: { 'content-type': 'application/binary' },
        }),
      );
    }
    const retrieve = /^\/v1\/messages\/batches\/([^/]+)$/.exec(path);
    if (retrieve?.[1]) {
      if (failedChecks > 0) {
        failedChecks -= 1;
        return Promise.resolve(
          Response.json({ type: 'error', error: { type: 'api_error', message: 'synthetic' } }, { status: 500 }),
        );
      }
      if (checksInProgress > 0) {
        checksInProgress -= 1;
        return Promise.resolve(Response.json(batch(retrieve[1], 'in_progress')));
      }
      return Promise.resolve(Response.json(batch(retrieve[1], 'ended')));
    }
    return Promise.resolve(
      Response.json({ type: 'error', error: { type: 'not_found_error', message: 'synthetic' } }, { status: 404 }),
    );
  });
  return { fetcher, created, cancelled };
}

function batchMessage(content: Record<string, unknown>[], stop = 'end_turn', usage: Record<string, unknown> = {}) {
  return {
    type: 'succeeded',
    message: {
      id: 'msg_batch_synthetic',
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-5-5',
      content,
      stop_reason: stop,
      stop_sequence: null,
      usage: {
        input_tokens: 1000,
        output_tokens: 100,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        ...usage,
      },
    },
  };
}

const batchRequest = () => ({
  ...config({
    model: 'claude-sonnet-5-5',
    instructions: [createInstruction('stable synthetic instructions', true)],
    outputSchemaJson: JSON.stringify(schema),
  }),
  input: 'synthetic task',
});
function paramsOf(
  created: Record<string, unknown>[],
  index: number,
): { custom_id: string; params: Record<string, unknown> } {
  const request = (
    created[index]?.['requests'] as { custom_id: string; params: Record<string, unknown> }[] | undefined
  )?.[0];
  if (request === undefined) throw new Error('expected a synthetic batch request');
  return request;
}

async function runBatch(
  fetcher: typeof fetch,
  conversation = { history: { messages: [] } as ClaudeHistory, webResearch: true },
) {
  let step = await submitClaudeBatch(batchRequest(), sonnet(fetcher), conversation);
  for (let check = 0; check < 20; check++) {
    if ('result' in step) return step.result;
    const next = await advanceClaudeBatch(
      batchRequest(),
      sonnet(fetcher),
      conversation,
      'batchId' in step ? step.batchId : '',
      step.turn,
    );
    if (!('running' in next)) step = next;
  }
  throw new Error('the synthetic batch did not end');
}

describe('Claude batch turns', () => {
  it('submits the streamed request body as one batch request and reads its result at half the token price', async () => {
    const api = batchApi(
      [
        batchMessage(
          [search, searchResult, fetchUse, fetchResult, { type: 'text', text: '[{"value":"synthetic"}]' }],
          'end_turn',
          { server_tool_use: { web_search_requests: 1 } },
        ),
      ],
      { inProgress: 1 },
    );
    const step = await submitClaudeBatch(batchRequest(), sonnet(api.fetcher), {
      history: { messages: [] },
      webResearch: true,
    });
    expect(step).toMatchObject({ batchId: 'msgbatch_1' });
    const request = paramsOf(api.created, 0);
    expect(request.custom_id).toBe('turn');
    expect(request.params['stream']).toBeUndefined();
    expect(request.params['cache_control']).toEqual({ type: 'ephemeral' });
    expect((request.params['tools'] as { name: string }[]).map((tool) => tool.name)).toEqual([
      'web_search',
      'web_fetch',
    ]);
    expect(request.params['output_config']).toMatchObject({ effort: 'medium', format: { type: 'json_schema' } });
    expect(request.params['messages']).toEqual([{ role: 'user', content: 'synthetic task' }]);
    if (!('turn' in step)) throw new Error('expected a submitted turn');
    // The turn is kept between checks as plain data.
    const kept = JSON.parse(JSON.stringify(step.turn)) as ClaudeTurn;
    expect(
      await advanceClaudeBatch(
        batchRequest(),
        sonnet(api.fetcher),
        { history: { messages: [] }, webResearch: true },
        step.batchId,
        kept,
      ),
    ).toEqual({ running: true });
    const ended = await advanceClaudeBatch(
      batchRequest(),
      sonnet(api.fetcher),
      { history: { messages: [] }, webResearch: true },
      step.batchId,
      kept,
    );
    if (!('result' in ended)) throw new Error('expected an ended turn');
    expect(ended.result.error).toBeUndefined();
    expect(ended.result.output).toBe('[{"value":"synthetic"}]');
    expect(ended.result.observations).toEqual({
      searched: true,
      openedUrls: ['https://synthetic.example/listed', 'https://synthetic.example/final'],
    });
    // Half of $2/M input and $10/M output; the $10 per thousand search fee stays whole.
    expect(ended.result.usage.estimatedCostMicrousd).toBe((2000 + 1000) / 2 + 10_000);
    expect(ended.result.history?.messages.map((message) => message.role)).toEqual(['user', 'assistant']);
  });

  it('continues a paused turn in a new batch with the paused blocks', async () => {
    const api = batchApi([
      batchMessage([search, searchResult], 'pause_turn'),
      batchMessage([{ type: 'text', text: '[]' }]),
    ]);
    const result = await runBatch(api.fetcher);
    expect(api.created).toHaveLength(2);
    expect((paramsOf(api.created, 1).params['messages'] as { role: string }[]).map((message) => message.role)).toEqual([
      'user',
      'assistant',
    ]);
    expect(result.output).toBe('[]');
    expect(result.usage).toMatchObject({ inputTokens: 2000, outputTokens: 200 });
    expect((result.history?.messages[1]?.content as { type: string }[]).map((block) => block.type)).toEqual([
      'server_tool_use',
      'web_search_tool_result',
      'text',
    ]);
  });

  it('asks for JSON in the instructions when the batch request could not constrain a first turn', async () => {
    const api = batchApi([
      {
        type: 'errored',
        error: { type: 'error', error: { type: 'invalid_request_error', message: 'synthetic incompatible format' } },
      },
      batchMessage([{ type: 'text', text: '[]' }]),
    ]);
    const result = await runBatch(api.fetcher);
    expect(api.created).toHaveLength(2);
    expect(paramsOf(api.created, 0).params['output_config']).toMatchObject({ format: { type: 'json_schema' } });
    expect(paramsOf(api.created, 1).params['output_config']).toEqual({ effort: 'medium' });
    expect(JSON.stringify(paramsOf(api.created, 1).params['system'])).toContain('exactly one JSON value');
    expect(result.output).toBe('[]');
    expect(result.history?.unconstrained).toBe(true);
  });

  it.each([
    [{ type: 'canceled' }, 1, 'claude_cancelled'],
    [{ type: 'expired' }, 4, 'claude_batch_expired'],
    [
      { type: 'errored', error: { type: 'error', error: { type: 'overloaded_error', message: 'synthetic' } } },
      14,
      'claude_http_529',
    ],
    [
      {
        type: 'errored',
        error: {
          type: 'error',
          error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the API.' },
        },
      },
      8,
      'claude_spend_limit',
    ],
  ])('maps an ended request that did not succeed: %j', async (outcome, code, message) => {
    const api = batchApi([outcome]);
    const result = await runBatch(api.fetcher, {
      history: {
        messages: [
          { role: 'user', content: 'earlier' },
          { role: 'assistant', content: [] },
        ],
      },
      webResearch: true,
    });
    expect(result.error).toMatchObject({ code, message });
    expect(result.history).toBeUndefined();
    expect(api.created).toHaveLength(1);
  });

  it('keeps the turn with the provider when a check fails for a while', async () => {
    const api = batchApi([batchMessage([{ type: 'text', text: '[]' }])], { failCheck: 1 });
    const step = await submitClaudeBatch(batchRequest(), sonnet(api.fetcher), {
      history: { messages: [] },
      webResearch: false,
    });
    if (!('turn' in step)) throw new Error('expected a submitted turn');
    expect(
      await advanceClaudeBatch(
        batchRequest(),
        sonnet(api.fetcher),
        { history: { messages: [] }, webResearch: false },
        step.batchId,
        step.turn,
      ),
    ).toEqual({ running: true });
    const ended = await advanceClaudeBatch(
      batchRequest(),
      sonnet(api.fetcher),
      { history: { messages: [] }, webResearch: false },
      step.batchId,
      step.turn,
    );
    expect(ended).toMatchObject({ result: { output: '[]' } });
  });

  it('reports a refused submission without a batch and cancels a submitted one', async () => {
    const refused = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json(
        {
          type: 'error',
          error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the API.' },
        },
        { status: 400 },
      ),
    );
    const step = await submitClaudeBatch(batchRequest(), sonnet(refused), {
      history: {
        messages: [
          { role: 'user', content: 'earlier' },
          { role: 'assistant', content: [] },
        ],
      },
      webResearch: true,
    });
    expect(step).toMatchObject({
      result: { error: { code: 8, reason: 'MODEL_SPEND_LIMIT' }, usage: { available: true, estimatedCostMicrousd: 0 } },
    });
    const api = batchApi([]);
    await cancelClaudeBatch(sonnet(api.fetcher), 'msgbatch_synthetic');
    expect(api.cancelled).toEqual(['msgbatch_synthetic']);
  });
});

describe('Claude schema translation', () => {
  it('drops keywords the grammar compiler rejects, loosens wide repeats and states both in the description', () => {
    const translated = claudeSchema({
      type: 'object',
      additionalProperties: false,
      required: ['items'],
      minProperties: 1,
      properties: {
        items: {
          type: 'array',
          minItems: 3,
          maxItems: 9,
          uniqueItems: true,
          items: { type: 'string', minLength: 1, maxLength: 80, pattern: '^[a-z]{1,64}-\\d{2,4}$', format: 'uri' },
        },
        score: { type: 'number', description: 'Synthetic confidence.', minimum: 0, maximum: 1 },
        tags: { anyOf: [{ type: 'string', format: 'synthetic-format' }, { type: 'null' }] },
        one: { type: 'array', minItems: 1, uniqueItems: false, items: { type: 'integer', multipleOf: 2 } },
        named: {
          type: 'object',
          additionalProperties: false,
          required: ['maxLength'],
          properties: { maxLength: { type: 'string' } },
        },
      },
      $defs: { reused: { type: 'string', maxLength: 4 } },
    });
    expect(translated).toEqual({
      type: 'object',
      additionalProperties: false,
      required: ['items'],
      description: 'Must also satisfy: minProperties 1.',
      properties: {
        items: {
          type: 'array',
          description: 'Must also satisfy: minItems 3, maxItems 9, unique items.',
          items: {
            type: 'string',
            pattern: '^[a-z]+-\\d{2,4}$',
            format: 'uri',
            description: 'Must also satisfy: minLength 1, maxLength 80, pattern ^[a-z]{1,64}-\\d{2,4}$.',
          },
        },
        score: { type: 'number', description: 'Synthetic confidence.\nMust also satisfy: minimum 0, maximum 1.' },
        tags: {
          anyOf: [{ type: 'string', description: 'Must also satisfy: format synthetic-format.' }, { type: 'null' }],
        },
        one: {
          type: 'array',
          minItems: 1,
          items: { type: 'integer', description: 'Must also satisfy: multipleOf 2.' },
        },
        named: {
          type: 'object',
          additionalProperties: false,
          required: ['maxLength'],
          properties: { maxLength: { type: 'string' } },
        },
      },
      $defs: { reused: { type: 'string', description: 'Must also satisfy: maxLength 4.' } },
    });
  });
});

describe('Workers AI embeddings', () => {
  it('returns 1024-dimensional vectors in input order and leaves unreported usage unknown', async () => {
    const run = vi.fn(() => Promise.resolve({ data: [Array<number>(1024).fill(1), Array<number>(1024).fill(2)] }));
    const ctx = context('workers_ai');
    const result = await embedWorkersAI(['first synthetic', 'second synthetic'], {
      ...ctx,
      env: { AI: { run } } as unknown as ProviderContext['env'],
    });
    expect(run).toHaveBeenCalledWith('@cf/baai/bge-m3', { text: ['first synthetic', 'second synthetic'] });
    expect(result.vectors.map((vector) => vector[0])).toEqual([1, 2]);
    expect(result.vectors.every((vector) => vector.length === 1024)).toBe(true);
    expect(result.usage).toMatchObject({ available: false, billingKind: 'platform_quota' });
    expect(result.usage.estimatedQuotaUnits).toBeCloseTo(0.01075);
  });

  it('keeps the retained CJK/3.5 estimate separate from reported consumption', () => {
    expect(estimateTokens('abcd中文')).toBe(4);
  });

  it('rejects incorrect dimensions instead of returning partial vectors', async () => {
    const ctx = context('workers_ai');
    const result = await embedWorkersAI(['synthetic'], {
      ...ctx,
      env: { AI: { run: () => Promise.resolve({ data: [[1, 2]] }) } } as unknown as ProviderContext['env'],
    });
    expect(result.vectors).toEqual([]);
    expect(result.error?.message).toBe('embedding_invalid_response');
  });

  it('reports its own expired deadline as a timeout', async () => {
    const ctx = context('workers_ai');
    const run = vi.fn(() => Promise.resolve({ data: [Array<number>(1024).fill(1)] }));
    const result = await embedWorkersAI(['synthetic'], {
      ...ctx,
      env: { AI: { run } } as unknown as ProviderContext['env'],
      signal: AbortSignal.abort(new DOMException('deadline', 'TimeoutError')),
    });
    expect(result.error).toMatchObject({ code: 4, reason: 'MODEL_TIMEOUT' });
    expect(run).not.toHaveBeenCalled();
  });

  it('recognizes platform quota errors without exposing their content', async () => {
    const ctx = context('workers_ai');
    const result = await embedWorkersAI(['synthetic'], {
      ...ctx,
      env: {
        AI: { run: () => Promise.reject(new Error('4006 quota: private provider message')) },
      } as unknown as ProviderContext['env'],
    });
    expect(result.error?.code).toBe(8);
    expect(JSON.stringify(result)).not.toContain('private provider message');
  });
});
