import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { parseStatus } from '@ziyixi/proto/rpc-status';
import { gunzipSync } from 'node:zlib';
import { startHarness, machineToken, origin } from './runtime-harness.ts';
import { newBackup, type BackupStep, type BackupComplete } from '../src/backup.ts';
import { callerBudget, PROVIDER_STOP_MICROUSD } from '../src/budget.ts';

const generatePath = '/api/model/v1/generations:generate';
const sol = 'gpt-6.1-sol';
const api = 'openai/gpt-6.1-sol';
const gemini = 'gemini-3.5-flash-lite';
const bge = '@cf/baai/bge-m3';
const schema = JSON.stringify({
  type: 'object',
  properties: { answer: { type: 'string' } },
  required: ['answer'],
  additionalProperties: false,
});

async function seedCost(
  h: Awaited<ReturnType<typeof startHarness>>,
  cost: number,
  { model = api, state = 'succeeded', started = Date.now(), legacy = false, app = 'console', reason = '' } = {},
) {
  const id = crypto.randomUUID();
  const generation = {
    usage: { estimated_cost_microusd: cost, billing_kind: 'api' },
    ...(reason ? { error: { code: 16, reason } } : {}),
  };
  await h.db
    .prepare('INSERT INTO requests VALUES (?,?,?,?,?,?,?,?,?,?)')
    .bind(
      id,
      app,
      model,
      state,
      started,
      started,
      `requests/${app}/${id}.json`,
      started + 86400000,
      '',
      JSON.stringify(legacy ? generation : { generation }),
    )
    .run();
}

describe('Router with native D1, private R2 and SQLite Durable Objects', () => {
  let harness: Awaited<ReturnType<typeof startHarness>>;
  beforeAll(async () => {
    harness = await startHarness();
  });
  afterAll(async () => {
    await harness.dispose();
  });
  beforeEach(async () => {
    await harness.db.prepare('DELETE FROM requests').run();
    const objects = await harness.bucket.list();
    if (objects.objects.length) await harness.bucket.delete(objects.objects.map((object) => object.key));
    harness.calls.length = 0;
    harness.geminiOutputs.length = 0;
    harness.executorOutputs.length = 0;
    harness.openaiOutputs.length = 0;
    harness.openaiReplies.length = 0;
  });

  it('authenticates and checks Origin, custom header and JSON before reading input', async () => {
    for (const headers of [
      { origin, 'content-type': 'application/json' },
      { origin: 'https://foreign.example.test', 'x-csrf-token': '1', 'content-type': 'application/json' },
      { origin, 'x-csrf-token': '1', 'content-type': 'text/plain' },
    ]) {
      const response = await harness.mf.dispatchFetch(origin + generatePath, {
        method: 'POST',
        headers,
        body: '{broken synthetic body',
      });
      expect(response.status).toBe(403);
    }
    expect(harness.calls).toHaveLength(0);
    const accepted = await harness.models.generate({ model: gemini, input: 'Synthetic input' });
    expect(accepted.output).toBe('{"answer":"synthetic"}');
    expect((await harness.owner.listRequests({})).requests[0]?.app).toBe('console');
  });

  it('catalog lists actual models/providers and rejects unused request options', async () => {
    const models = (await harness.models.listModels({})).models;
    expect(models).toHaveLength(11);
    expect(models.find((model) => model.id === sol)).toMatchObject({ provider: 'codex', kind: 'text' });
    expect(models.some((model) => /gemini-(email|report)/.test(model.id))).toBe(false);
    for (const body of [
      { model: gemini, input: 'Synthetic', temperature: 0.4 },
      { model: gemini, input: 'Synthetic', metadata: { app: 'other' } },
      { model: 'models/gemini-email', input: 'Synthetic' },
      { model: sol, input: 'Synthetic', max_output_tokens: 100 },
    ]) {
      const response = await harness.mf.dispatchFetch(origin + generatePath, {
        method: 'POST',
        headers: { origin, 'x-csrf-token': '1', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(400);
    }
    expect(harness.calls).toHaveLength(0);
  });

  it('returns a slim final result and keeps trace metadata and bodies in the owner console', async () => {
    const answer = await harness.models.generate({
      model: sol,
      input: 'Synthetic private prompt',
      effort: 'medium',
      outputSchemaJson: schema,
    });
    expect(answer).toMatchObject({
      model: sol,
      output: '{"answer":"synthetic executor result"}',
      usage: {
        available: true,
        inputTokens: 14,
        outputTokens: 5,
        billingKind: 'subscription',
        estimatedCostMicrousd: 78,
      },
    });
    expect(answer).not.toHaveProperty('state');
    expect(answer).not.toHaveProperty('parameters');
    const row = (await harness.owner.listRequests({})).requests[0]!;
    expect(row).toMatchObject({
      app: 'console',
      provider: 'codex',
      state: 'succeeded',
      reportedModel: '',
      contentAvailable: false,
    });
    expect(row.request).toBeUndefined();
    expect(row.generation?.output).toBe('');
    const detail = await harness.owner.getRequest({ name: answer.name });
    expect(detail.contentAvailable).toBe(true);
    expect(detail.request).toMatchObject({ model: sol, input: 'Synthetic private prompt', effort: 'medium' });
    expect(detail.generation?.output).toBe(answer.output);
    const stored = await harness.db
      .prepare('SELECT generation_json FROM requests')
      .first<{ generation_json: string }>();
    expect(stored?.generation_json).not.toContain('Synthetic private prompt');
    expect(harness.calls[0]?.caller).toBeNull();
    expect(harness.calls[0]?.bearer).toBeNull();
  });

  it('uses binding identity and excludes machine callers from owner history', async () => {
    const answer = await harness.forCaller('mailsort').generate({ model: gemini, input: 'Synthetic mail' });
    expect((await harness.owner.getRequest({ name: answer.name })).app).toBe('mailsort');
    expect((await harness.caller('unknown', generatePath, { model: gemini, input: 'Synthetic' })).status).toBe(403);
    expect((await harness.caller('todofy', '/api/model/v1/requests')).status).toBe(403);
  });

  it('restricts the private binding to an allowlisted catalog and bounded independent generation', async () => {
    const app = 'private-app';
    const client = harness.forCaller(app);
    const models = (await client.listModels({})).models;
    expect(models.map((model) => model.id)).toEqual([
      api,
      'openai/gpt-6.1-terra',
      'openai/gpt-6-luna',
      'claude-haiku-5-5',
    ]);
    expect(models[0]).toMatchObject({
      configured: true,
      reservationInputMicrousdPerToken: 10,
      reservationOutputMicrousdPerToken: 15,
    });
    expect(models[3]).toMatchObject({
      provider: 'anthropic',
      reservationInputMicrousdPerToken: 1,
      reservationOutputMicrousdPerToken: 2.5,
    });

    const request = { model: api, input: 'Synthetic binding input', maxOutputTokens: 128 };
    for (const model of [sol, gemini, 'openai/gpt-6-astra', 'claude-opus-5-5']) {
      await expect(client.generate({ ...request, model })).rejects.toMatchObject({
        status: { reason: 'MODEL_NOT_ALLOWED' },
      });
    }
    const conversation = `conversations/${crypto.randomUUID()}`;
    for (const override of [
      { maxOutputTokens: 0 },
      { maxOutputTokens: 127 },
      { maxOutputTokens: 16_001 },
      { conversation },
      { allowFallback: true },
    ]) {
      await expect(client.generate({ ...request, ...override })).rejects.toMatchObject({
        status: { reason: 'INVALID_PARAMETER' },
      });
    }
    const forged = { 'x-router-app': 'console', 'x-router-owner': 'true' };
    expect((await harness.caller(app, '/api/model/v1/requests', undefined, forged)).status).toBe(403);
    expect(
      (await harness.caller(app, '/api/model/v1/embeddings:embed', { model: bge, inputs: ['Synthetic'] }, forged))
        .status,
    ).toBe(403);
    expect((await harness.caller(app, '/api/model/v1/conversations', { name: conversation, model: sol })).status).toBe(
      403,
    );
    expect((await harness.caller(app, `/api/model/v1/${conversation}:close`, {})).status).toBe(403);
    const worker = await harness.mf.getWorker(`caller-${app}`);
    expect((await worker.fetch(origin + '/api/model/v1/models', { method: 'HEAD' })).status).toBe(403);
    expect((await worker.fetch(origin + generatePath, { method: 'OPTIONS' })).status).toBe(403);
    expect(harness.calls).toHaveLength(0);
    expect(await harness.db.prepare('SELECT count(*) AS n FROM requests').first('n')).toBe(0);

    const answer = await client.generate(request);
    expect(answer.error).toBeUndefined();
    const trace = await harness.owner.getRequest({ name: answer.name });
    expect(trace.app).toBe(app);
    expect(trace.contentAvailable).toBe(false);
    expect((await harness.bucket.list()).objects).toHaveLength(0);
    expect((await client.generate({ ...request, maxOutputTokens: 16_000 })).error).toBeUndefined();
    expect(harness.calls.map((call) => call.body.max_output_tokens)).toEqual([128, 16_000]);
    const haikuMin = await client.generate({
      model: 'claude-haiku-5-5',
      input: 'Synthetic binding input',
      maxOutputTokens: 128,
    });
    expect(haikuMin.error?.reason).toBe('MODEL_NOT_CONFIGURED');
    expect((await harness.owner.getRequest({ name: haikuMin.name })).app).toBe(app);
    const haikuMax = await client.generate({
      model: 'claude-haiku-5-5',
      input: 'Synthetic binding input',
      maxOutputTokens: 16_000,
    });
    expect(haikuMax.error?.reason).toBe('MODEL_NOT_CONFIGURED');
  });

  it('limits the external Newsletter token to Codex and Claude models before registering a request', async () => {
    for (const refused of [
      () => harness.newsletter.generate({ model: gemini, input: 'Synthetic API-billed attempt' }),
      () => harness.newsletter.embed({ model: bge, inputs: ['Synthetic embedding attempt'] }),
      () => harness.newsletter.generate({ model: api, input: 'Synthetic denied API call' }),
      () => harness.models.createConversation({ name: `conversations/${crypto.randomUUID()}`, model: api }),
    ])
      await expect(refused()).rejects.toMatchObject({
        status: { reason: expect.stringMatching(/^(MODEL_NOT_ALLOWED|MODEL_CAPABILITY_UNSUPPORTED)$/) as unknown },
      });
    expect(harness.calls).toHaveLength(0);
    expect(await harness.db.prepare('SELECT count(*) AS n FROM requests').first('n')).toBe(0);
    const answer = await harness.newsletter.generate({ model: sol, input: 'Synthetic Codex input' });
    expect(answer.error).toBeUndefined();
    expect((await harness.owner.getRequest({ name: answer.name })).app).toBe('newsletter');
    // In-account bindings and the owner keep their model choices.
    expect(
      (await harness.forCaller('mailsort').generate({ model: gemini, input: 'Synthetic binding input' })).error,
    ).toBeUndefined();
  });

  it('refuses a wrong Newsletter token on every machine path before the body, even beside the owner bypass', async () => {
    const wrong = ['synthetic-wrong-token', `${machineToken}x`, machineToken.slice(0, -1), machineToken.toUpperCase()];
    for (const token of wrong)
      for (const [method, path] of [
        ['GET', '/api/model/v1/models'],
        ['POST', generatePath],
        ['POST', '/api/model/v1/embeddings:embed'],
        ['POST', '/api/model/v1/conversations'],
        ['POST', `/api/model/v1/conversations/${crypto.randomUUID()}:close`],
        ['POST', '/api/model/v1/batches'],
      ] as const) {
        const response = await harness.mf.dispatchFetch(origin + path, {
          method,
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          ...(method === 'POST' ? { body: '{broken synthetic body' } : {}),
        });
        expect(response.status, `${token} ${path}`).toBe(401);
        expect(response.headers.get('cache-control')).toContain('no-store');
        const text = await response.text();
        expect(parseStatus(response.status, JSON.parse(text))).toMatchObject({
          status: 'UNAUTHENTICATED',
          reason: 'MODEL_AUTH',
        });
        expect(text).not.toContain(token);
      }
    expect(harness.calls).toHaveLength(0);
    expect(await harness.db.prepare('SELECT count(*) AS n FROM requests').first('n')).toBe(0);
    expect((await harness.bucket.list()).objects).toHaveLength(0);
  });

  it('validates embedding requests and records Workers AI embeddings in D1 and R2', async () => {
    for (const invalidReq of [
      { model: sol, inputs: ['Synthetic non-embedding model'] },
      { model: bge, inputs: [] },
      { model: bge, inputs: Array.from({ length: 51 }, (_, index) => `item-${index}`) },
      { model: bge, inputs: ['valid', ''] },
      { model: bge, inputs: ['x'.repeat(32769)] },
    ]) {
      await expect(harness.models.embed(invalidReq)).rejects.toMatchObject({
        status: { status: 'INVALID_ARGUMENT', reason: 'INVALID_EMBEDDING_REQUEST' },
      });
    }
    expect(await harness.db.prepare('SELECT count(*) AS n FROM requests').first('n')).toBe(0);

    // The app bindings list no embedding model; the owner's console may use every model.
    await expect(harness.forCaller('todofy').embed({ model: bge, inputs: ['synthetic'] })).rejects.toMatchObject({
      status: { status: 'PERMISSION_DENIED', reason: 'MODEL_NOT_ALLOWED' },
    });
    const embedding = await harness.models.embed({
      model: bge,
      inputs: ['first synthetic text', 'second synthetic text'],
    });
    expect(embedding.error).toBeUndefined();
    expect(embedding.model).toBe(bge);
    expect(embedding.vectors).toHaveLength(2);
    expect(embedding.vectors[0]?.values).toHaveLength(1024);
    expect(embedding.vectors[0]?.values[0]).toBe(1);
    expect(embedding.vectors[1]?.values[0]).toBe(2);
    expect(embedding.usage).toMatchObject({ available: false, billingKind: 'platform_quota' });
    expect(embedding.usage?.estimatedQuotaUnits).toBeGreaterThan(0);

    const detail = await harness.owner.getRequest({ name: embedding.name });
    expect(detail).toMatchObject({
      app: 'console',
      provider: 'cloudflare',
      state: 'succeeded',
      contentAvailable: true,
    });
    expect(detail.request?.input).toBe(JSON.stringify(['first synthetic text', 'second synthetic text']));
    expect(JSON.parse(detail.generation!.output)).toHaveLength(2);
  });

  it('keeps failed structured output and consumed tokens visible without returning invalid JSON as success', async () => {
    harness.geminiOutputs.push('{"wrong":true}');
    const answer = await harness.models.generate({
      model: gemini,
      input: 'Synthetic schema input',
      outputSchemaJson: schema,
    });
    expect(answer.error?.reason).toBe('MODEL_INVALID_ANSWER');
    expect(answer.error?.message).toBe(
      'The model did not return the requested output format. ' +
        '/: Instance does not have required property "answer". /: Property "wrong" does not match additional properties schema.',
    );
    expect(answer.output).toBe('');
    expect(answer.usage?.inputTokens).toBe(12);
    expect((await harness.owner.getRequest({ name: answer.name })).state).toBe('failed');
  });

  it('refuses an uncompilable output pattern at admission, before registering or calling a model', async () => {
    const escaped = JSON.stringify({
      type: 'object',
      properties: { slug: { type: 'string', pattern: '^news\\-[0-9]+$' } },
      required: ['slug'],
    });
    for (const refused of [
      () => harness.models.generate({ model: gemini, input: 'Synthetic pattern input', outputSchemaJson: escaped }),
      () => harness.newsletter.generate({ model: sol, input: 'Synthetic pattern input', outputSchemaJson: escaped }),
      () =>
        harness.models.createConversation({
          name: `conversations/${crypto.randomUUID()}`,
          model: sol,
          outputSchemaJson: escaped,
        }),
    ])
      await expect(refused()).rejects.toMatchObject({
        status: {
          status: 'INVALID_ARGUMENT',
          reason: 'INVALID_SCHEMA',
          message: expect.stringContaining('/properties/slug/pattern') as unknown,
        },
      });
    expect(harness.calls).toHaveLength(0);
    expect(await harness.db.prepare('SELECT count(*) AS n FROM requests').first('n')).toBe(0);
    expect((await harness.bucket.list()).objects).toHaveLength(0);
  });

  it('preserves the safe executor error reason instead of replacing it with generic unavailability', async () => {
    harness.failNextGeneration('ACCESS_KEYS_UNAVAILABLE');
    const answer = await harness.models.generate({ model: sol, input: 'Synthetic diagnostic' });
    expect(answer.error).toMatchObject({ code: 14, reason: 'ACCESS_KEYS_UNAVAILABLE' });
    expect((await harness.owner.getRequest({ name: answer.name })).generation?.error?.reason).toBe(
      'ACCESS_KEYS_UNAVAILABLE',
    );
  });

  it('reports the Router deadline as MODEL_TIMEOUT, not a cancellation', async () => {
    harness.delayNextGemini(4000);
    const answer = await harness.models.generate({ model: gemini, input: 'Synthetic slow input', timeoutMs: 1500 });
    expect(answer.error).toMatchObject({ code: 4, reason: 'MODEL_TIMEOUT' });
    expect((await harness.owner.getRequest({ name: answer.name })).state).toBe('failed');
  });

  it('preserves two Codex turns and observed web actions, then acknowledges cleanup', async () => {
    const name = `conversations/${crypto.randomUUID()}`;
    expect(
      await harness.models.createConversation({
        name,
        model: sol,
        instructions: [{ text: 'Synthetic instructions', cache: true }],
        webResearch: true,
        outputSchemaJson: schema,
      }),
    ).toEqual({ $typeName: 'google.protobuf.Empty' });
    const first = await harness.models.generate({ conversation: name, input: 'Synthetic first turn' });
    const second = await harness.models.generate({ conversation: name, input: 'Synthetic correction' });
    expect(first.observations).toMatchObject({
      searched: true,
      openedUrls: ['https://example.test/synthetic-research-evidence'],
    });
    expect(second.name).not.toBe(first.name);
    expect(second.usage?.inputTokens).toBe(14);
    await harness.models.closeConversation({ name });
    await harness.models.closeConversation({ name });
    await expect(harness.models.generate({ conversation: name, input: 'After close' })).rejects.toMatchObject({
      status: { reason: 'CONVERSATION_CLOSED' },
    });
    expect(harness.calls.filter((call) => call.path.endsWith(':close'))).toHaveLength(1);
  });

  it('rejects concurrent turns, cross-app closes, and aborts in-flight turns as MODEL_CANCELLED on closeConversation', async () => {
    const name = `conversations/${crypto.randomUUID()}`;
    await harness.models.createConversation({ name, model: sol });
    await expect(
      harness.models.generate({ conversation: name, model: sol, input: 'Invalid turn override' }),
    ).rejects.toMatchObject({ status: { status: 'INVALID_ARGUMENT', reason: 'INVALID_MODEL_REQUEST' } });
    await expect(harness.forCaller('mailsort').closeConversation({ name })).rejects.toMatchObject({
      status: { status: 'NOT_FOUND', reason: 'CONVERSATION_NOT_FOUND' },
    });

    harness.delayNextExecutor(5000);
    const inFlight = harness.models.generate({ conversation: name, input: 'In-flight turn' });
    await expect
      .poll(() => harness.calls.filter((call) => call.path.endsWith('generations:generate')).length, {
        timeout: 2000,
        interval: 20,
      })
      .toBe(1);

    await expect(harness.models.generate({ conversation: name, input: 'Concurrent turn' })).rejects.toMatchObject({
      status: { status: 'FAILED_PRECONDITION', reason: 'CONVERSATION_BUSY' },
    });

    await harness.models.closeConversation({ name });
    const cancelled = await inFlight;
    expect(cancelled.error).toMatchObject({ code: 1, reason: 'MODEL_CANCELLED' });
    expect(cancelled.output).toBe('');
    expect((await harness.owner.getRequest({ name: cancelled.name })).state).toBe('cancelled');
  });

  it('routes the same native model through separate connections and preserves canonical request identities', async () => {
    const subscription = await harness.models.generate({ model: sol, input: 'Synthetic subscription call' });
    const paid = await harness
      .forCaller('todofy')
      .generate({ model: api, input: 'Synthetic API call', effort: 'high', maxOutputTokens: 1000 });
    expect(subscription).toMatchObject({ model: sol, usage: { billingKind: 'subscription' } });
    expect(paid).toMatchObject({
      model: api,
      output: '{"answer":"synthetic API result"}',
      usage: {
        available: true,
        billingKind: 'api',
        inputTokens: 100,
        outputTokens: 50,
        cachedInputTokens: 20,
        estimatedCostMicrousd: 662,
      },
    });
    expect(harness.calls.map((call) => call.path)).toEqual([
      '/api/codex/v1/model/generations:generate',
      '/v1/responses',
    ]);
    expect(harness.calls[1]?.body.model).toBe('gpt-6.1-sol');
    expect(harness.calls[1]?.caller).toBeNull();
    const detail = await harness.owner.getRequest({ name: paid.name });
    expect(detail).toMatchObject({ app: 'todofy', provider: 'openai', reportedModel: sol, generation: { model: api } });
    expect(detail.request?.model).toBe(api);
    const filtered = await harness.owner.listRequests({ model: api });
    expect(filtered.requests.map((row) => row.generation?.name)).toEqual([paid.name]);
    const buckets = (await harness.owner.getUsage({ days: 1 })).buckets;
    expect(buckets.find((row) => row.model === api)).toMatchObject({
      provider: 'openai',
      billingKind: 'api',
      requestCount: 1,
      estimatedCostMicrousd: 662,
    });
    expect(buckets.find((row) => row.model === sol)).toMatchObject({
      provider: 'codex',
      billingKind: 'subscription',
      requestCount: 1,
    });
    const stored = await harness.db
      .prepare('SELECT generation_json FROM requests WHERE id = ?')
      .bind(paid.name.slice(9))
      .first<string>('generation_json');
    expect(stored).not.toContain('Synthetic API call');
    expect(stored).not.toContain('synthetic-openai-key');
  });

  it('keeps reported snapshots separate from filterable API model IDs without guessing their price', async () => {
    harness.openaiReplies.push({
      body: {
        model: 'gpt-6.1-sol-synthetic-snapshot',
        status: 'completed',
        service_tier: 'default',
        output: [
          { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Synthetic snapshot result' }] },
        ],
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          total_tokens: 15,
          input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
        },
      },
    });
    const answer = await harness.models.generate({ model: api, input: 'Synthetic snapshot request' });
    expect(answer.model).toBe(api);
    expect(answer.usage?.estimatedCostMicrousd).toBeUndefined();
    expect(await harness.owner.getRequest({ name: answer.name })).toMatchObject({
      reportedModel: 'gpt-6.1-sol-synthetic-snapshot',
      generation: { model: api },
    });
  });

  it('retains a Standard/default-cache estimate through the Mailsort binding and usage ledger when billing details are omitted', async () => {
    harness.openaiReplies.push({
      body: {
        model: 'gpt-6.1-sol',
        status: 'completed',
        output: [
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Synthetic classification result' }],
          },
        ],
        usage: {
          input_tokens: 1200,
          output_tokens: 12,
          total_tokens: 1212,
          input_tokens_details: { cached_tokens: 200, cache_write_tokens: 400 },
        },
      },
    });
    const answer = await harness
      .forCaller('mailsort')
      .generate({ model: api, input: 'Synthetic classification request' });
    expect(answer.error).toBeUndefined();
    expect(answer.usage).toMatchObject({
      available: true,
      billingKind: 'api',
      inputTokens: 1200,
      outputTokens: 12,
      cachedInputTokens: 200,
      cacheWriteTokens: 400,
      estimatedCostMicrousd: 2340,
    });
    expect(harness.calls[0]?.body.service_tier).toBe('default');
    expect(await harness.owner.getRequest({ name: answer.name })).toMatchObject({
      app: 'mailsort',
      state: 'succeeded',
      generation: { usage: { estimatedCostMicrousd: 2340 } },
    });
    expect((await harness.owner.getUsage({ days: 1 })).buckets.find((row) => row.model === api)).toMatchObject({
      provider: 'openai',
      billingKind: 'api',
      estimatedCostMicrousd: 2340,
    });
  });

  it('uses the root-array envelope across OpenAI and Codex and rejects invalid output while retaining consumed usage', async () => {
    const arraySchema = {
      type: 'array',
      maxItems: 2,
      items: {
        type: 'object',
        properties: { title: { type: 'string' } },
        required: ['title'],
        additionalProperties: false,
      },
    };
    const items = [{ title: 'Synthetic reading' }];
    harness.openaiOutputs.push(JSON.stringify({ result: items }), '{"result":[{"wrong":true}]}');
    const request = { model: api, input: 'Synthetic recommendations', outputSchemaJson: JSON.stringify(arraySchema) };
    const answer = await harness.models.generate(request);
    expect(answer.error).toBeUndefined();
    expect(JSON.parse(answer.output)).toEqual(items);
    expect(harness.calls[0]?.body.text).toEqual({
      format: {
        type: 'json_schema',
        name: 'router_output',
        strict: true,
        schema: {
          type: 'object',
          properties: { result: arraySchema },
          required: ['result'],
          additionalProperties: false,
        },
      },
    });
    const invalid = await harness.models.generate(request);
    expect(invalid.output).toBe('');
    expect(invalid.error?.reason).toBe('MODEL_INVALID_ANSWER');
    expect(invalid.error?.message).toContain('/0: Instance does not have required property "title".');
    expect(invalid.usage).toMatchObject({ available: true, inputTokens: 100, outputTokens: 50 });
    expect((await harness.owner.getRequest({ name: invalid.name })).state).toBe('failed');

    harness.executorOutputs.push(JSON.stringify({ result: items }));
    const codexAnswer = await harness.models.generate({
      model: sol,
      input: 'Synthetic Codex recommendations',
      outputSchemaJson: JSON.stringify(arraySchema),
    });
    expect(codexAnswer.error).toBeUndefined();
    expect(JSON.parse(codexAnswer.output)).toEqual(items);
    const detail = await harness.owner.getRequest({ name: codexAnswer.name });
    expect(JSON.parse(detail.request!.outputSchemaJson)).toEqual(arraySchema);
    expect(JSON.parse(detail.generation!.output)).toEqual(items);
  });

  it('keeps exhausted credits separate from rate limiting without retrying or falling back', async () => {
    for (const code of ['credit_balance_exhausted', 'insufficient_quota', 'rate_limit_exceeded']) {
      harness.openaiReplies.push({
        status: 429,
        headers: { 'retry-after': '12' },
        body: { error: { code, message: 'Synthetic private provider detail' } },
      });
      const answer = await harness.models.generate({
        model: api,
        input: 'Synthetic credit boundary',
        allowFallback: true,
      });
      expect(answer.error?.reason).toBe(code === 'rate_limit_exceeded' ? 'MODEL_RATE_LIMIT' : 'MODEL_SPEND_LIMIT');
      expect(answer.usage).toMatchObject({ billingKind: 'api', available: true, estimatedCostMicrousd: 0 });
      const detail = await harness.owner.getRequest({ name: answer.name });
      expect(detail.generation?.error?.message).not.toContain('Synthetic private provider detail');
    }
    expect(harness.calls).toHaveLength(3);
    expect(harness.calls.every((call) => call.path === '/v1/responses')).toBe(true);
  });

  it('stops new API calls at the monthly estimated limit before registering or calling a provider', async () => {
    await seedCost(harness, 5_000_000);
    await seedCost(harness, 5_000_000, { model: 'openai/gpt-6-luna', state: 'failed', legacy: true });
    const bodiesBefore = (await harness.bucket.list()).objects.length;
    await expect(
      harness.models.generate({ model: api, input: 'Synthetic monthly limit refusal' }),
    ).rejects.toMatchObject({
      status: { status: 'RESOURCE_EXHAUSTED', reason: 'MODEL_SPEND_LIMIT' },
    });
    expect(harness.calls).toHaveLength(0);
    expect(await harness.db.prepare('SELECT count(*) AS n FROM requests').first('n')).toBe(2);
    expect((await harness.bucket.list()).objects).toHaveLength(bodiesBefore);
  });

  it('allows a call just below the estimated limit and stops the next call after its cost is recorded', async () => {
    // Earlier failed calls in the shared harness counted their reserved amounts, so this one starts from an empty month;
    // another caller's spend keeps the console's own cap (budget.json) out of the way.
    const isolated = await startHarness();
    try {
      await seedCost(isolated, PROVIDER_STOP_MICROUSD.openai - 1, { app: 'newsletter' });
      expect(
        (await isolated.models.generate({ model: api, input: 'Synthetic below-limit request' })).error,
      ).toBeUndefined();
      await expect(
        isolated.models.generate({ model: api, input: 'Synthetic after-limit request' }),
      ).rejects.toMatchObject({ status: { reason: 'MODEL_SPEND_LIMIT' } });
      expect(isolated.calls).toHaveLength(1);
      expect(await isolated.db.prepare('SELECT count(*) AS n FROM requests').first('n')).toBe(2);
    } finally {
      await isolated.dispose();
    }
  });

  it('counts a call without an estimate at its reserved amount', async () => {
    const isolated = await startHarness();
    try {
      await seedCost(isolated, PROVIDER_STOP_MICROUSD.openai - 200_000, { app: 'newsletter' });
      // A snapshot without a price leaves the estimate unknown.
      isolated.openaiReplies.push({
        body: {
          model: 'gpt-6.1-sol-synthetic-snapshot',
          status: 'completed',
          output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Synthetic' }] }],
          usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        },
      });
      const unpriced = await isolated.models.generate({ model: api, input: 'Synthetic unpriced request' });
      expect(unpriced.usage?.estimatedCostMicrousd).toBeUndefined();
      // Its default 16384 output tokens at the reservation rate pass the remaining $0.20.
      await expect(
        isolated.models.generate({ model: api, input: 'Synthetic request after the unpriced one' }),
      ).rejects.toMatchObject({ status: { reason: 'MODEL_SPEND_LIMIT' } });
    } finally {
      await isolated.dispose();
    }
  });

  it("counts a call without an estimate at its reserved amount against its caller's cap", async () => {
    const isolated = await startHarness();
    try {
      // The console's budget.json cap is $2; the provider's stop is far away.
      await seedCost(isolated, callerBudget('console').capMicrousd - 200_000);
      isolated.openaiReplies.push({
        body: {
          model: 'gpt-6.1-sol-synthetic-snapshot',
          status: 'completed',
          output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Synthetic' }] }],
          usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        },
      });
      const unpriced = await isolated.models.generate({ model: api, input: 'Synthetic unpriced console request' });
      expect(unpriced.usage?.estimatedCostMicrousd).toBeUndefined();
      await expect(
        isolated.models.generate({ model: api, input: 'Synthetic console request after the unpriced one' }),
      ).rejects.toMatchObject({ status: { reason: 'CALLER_SPEND_LIMIT' } });
      expect(isolated.calls).toHaveLength(1);
    } finally {
      await isolated.dispose();
    }
  });

  it('counts only the current UTC month and the OpenAI API model prefix', async () => {
    const now = new Date();
    const start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
    const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
    const stop = PROVIDER_STOP_MICROUSD.openai;
    await seedCost(harness, stop, { started: start - 1 });
    await seedCost(harness, stop, { started: next });
    await seedCost(harness, stop, { model: sol, started: start });
    await seedCost(harness, stop - 1_000_000, { started: start, app: 'newsletter' });
    expect(
      (await harness.models.generate({ model: api, input: 'Synthetic current-month request' })).error,
    ).toBeUndefined();
    expect(harness.calls).toHaveLength(1);
  });

  it('leaves Codex and Claude on their existing paths when the OpenAI API estimate is at the limit', async () => {
    await seedCost(harness, PROVIDER_STOP_MICROUSD.openai, { app: 'newsletter' });
    expect(
      (await harness.models.generate({ model: sol, input: 'Synthetic Codex request at API limit' })).error,
    ).toBeUndefined();
    const claude = await harness.models.generate({
      model: 'claude-opus-5-5',
      input: 'Synthetic Claude request at API limit',
    });
    // This harness has no Claude key; its usual configuration error still registers the invocation.
    expect(claude.error?.reason).toBe('MODEL_NOT_CONFIGURED');
    expect((await harness.owner.getRequest({ name: claude.name })).provider).toBe('anthropic');
    expect(await harness.db.prepare('SELECT count(*) AS n FROM requests').first('n')).toBe(3);
    expect(harness.calls.map((call) => call.path)).toEqual(['/api/codex/v1/model/generations:generate']);
  });

  it('reads historical OpenAI-labelled subscription records as Codex without rewriting metadata or bodies', async () => {
    const answer = await harness.models.generate({ model: sol, input: 'Synthetic historical subscription input' });
    const id = answer.name.slice(9);
    const original = await harness.db
      .prepare('SELECT generation_json,body_key FROM requests WHERE id = ?')
      .bind(id)
      .first<{ generation_json: string; body_key: string }>();
    const raw = JSON.parse(original!.generation_json) as { provider: string };
    raw.provider = 'openai';
    const historical = JSON.stringify(raw);
    await harness.db.prepare('UPDATE requests SET generation_json = ? WHERE id = ?').bind(historical, id).run();
    const body = await harness.bucket.get(original!.body_key);
    const bodyBefore = await body!.text();
    expect((await harness.owner.getRequest({ name: answer.name })).provider).toBe('codex');
    expect((await harness.owner.listRequests({})).requests[0]?.provider).toBe('codex');
    expect((await harness.owner.getUsage({ days: 1 })).buckets[0]?.provider).toBe('codex');
    // Older catalog aliases also carry an explicit subscription billing identity.
    await harness.db.prepare('UPDATE requests SET model = ? WHERE id = ?').bind('models/sol-6-1', id).run();
    expect((await harness.owner.getRequest({ name: answer.name })).provider).toBe('codex');
    expect(
      await harness.db.prepare('SELECT generation_json FROM requests WHERE id = ?').bind(id).first('generation_json'),
    ).toBe(historical);
    expect(await (await harness.bucket.get(original!.body_key))!.text()).toBe(bodyBefore);
  });

  it('paginates metadata and aggregates actual-model hourly/daily usage with separate billing kinds', async () => {
    for (const model of [sol, gemini, sol])
      await harness.models.generate({ model, input: 'Synthetic aggregate input' });
    const first = await harness.owner.listRequests({ pageSize: 2 });
    expect(first.requests).toHaveLength(2);
    const last = await harness.owner.listRequests({ pageSize: 2, pageToken: first.nextPageToken });
    expect(last.requests).toHaveLength(1);
    expect(new Set([...first.requests, ...last.requests].map((row) => row.generation?.name)).size).toBe(3);
    const usage = await harness.owner.getUsage({ days: 1 });
    expect(usage.buckets).toHaveLength(2);
    expect(usage.buckets.find((bucket) => bucket.model === sol)).toMatchObject({
      provider: 'codex',
      billingKind: 'subscription',
      requestCount: 2,
      inputTokens: 28,
      estimatedCostMicrousd: 156,
      usageAvailableCount: 2,
    });
    expect(usage.buckets.find((bucket) => bucket.model === gemini)).toMatchObject({
      provider: 'google',
      billingKind: 'api',
      requestCount: 1,
    });
    expect(
      usage.buckets.every((bucket) => bucket.time?.seconds === BigInt(Math.floor(Date.now() / 3600000) * 3600)),
    ).toBe(true);
    const daily = await harness.owner.getUsage({ days: 7 });
    expect(
      daily.buckets.every((bucket) => bucket.time?.seconds === BigInt(Math.floor(Date.now() / 86400000) * 86400)),
    ).toBe(true);
  });

  it('keeps unknown usage and incomplete estimates distinct from zero', async () => {
    const answer = await harness.models.generate({ model: sol, input: 'Synthetic usage gap' });
    const row = await harness.db
      .prepare('SELECT generation_json FROM requests WHERE id = ?')
      .bind(answer.name.slice(9))
      .first<{ generation_json: string }>();
    const record = JSON.parse(row!.generation_json) as { generation: { usage: object } };
    record.generation.usage = { available: false, billing_kind: 'subscription' };
    await harness.db
      .prepare('UPDATE requests SET generation_json = ? WHERE id = ?')
      .bind(JSON.stringify(record), answer.name.slice(9))
      .run();
    const point = (await harness.owner.getUsage({ days: 1 })).buckets[0]!;
    expect(point.usageAvailableCount).toBe(0);
    expect(point.costAvailableCount).toBe(0);
    expect(point.estimatedCostMicrousd).toBeUndefined();
  });

  it('keeps known cost subtotals and coverage with priced and unpriced failures in one D1 bucket', async () => {
    const answers = [];
    for (let index = 0; index < 4; index++)
      answers.push(await harness.models.generate({ model: sol, input: 'Synthetic mixed cost coverage' }));
    const started = Math.floor(Date.now() / 3_600_000) * 3_600_000 + 1;
    await harness.db.prepare('UPDATE requests SET started_ms = ?').bind(started).run();
    for (const [index, usage] of [
      [
        1,
        {
          available: true,
          input_tokens: 14,
          output_tokens: 5,
          billing_kind: 'subscription',
          estimated_cost_microusd: 78,
        },
      ],
      [
        2,
        {
          available: true,
          input_tokens: 0,
          output_tokens: 0,
          billing_kind: 'subscription',
          estimated_cost_microusd: 0,
        },
      ],
      [3, { available: false, billing_kind: 'subscription' }],
    ] as const) {
      const id = answers[index]!.name.slice(9);
      const row = await harness.db
        .prepare('SELECT generation_json FROM requests WHERE id = ?')
        .bind(id)
        .first<{ generation_json: string }>();
      const record = JSON.parse(row!.generation_json) as { state: string; generation: { usage: object } };
      record.state = 'failed';
      record.generation.usage = usage;
      await harness.db
        .prepare("UPDATE requests SET generation_json = ?,state = 'failed' WHERE id = ?")
        .bind(JSON.stringify(record), id)
        .run();
    }
    const point = (await harness.owner.getUsage({ days: 1 })).buckets[0]!;
    expect(point).toMatchObject({
      requestCount: 4,
      successCount: 1,
      failureCount: 3,
      usageAvailableCount: 3,
      costAvailableCount: 3,
      estimatedCostMicrousd: 156,
    });
    // Reported zero is priced; an unpriced failure is still distinguishable from zero.
    await harness.db.prepare('DELETE FROM requests WHERE id != ?').bind(answers[2]!.name.slice(9)).run();
    expect((await harness.owner.getUsage({ days: 1 })).buckets[0]).toMatchObject({
      costAvailableCount: 1,
      estimatedCostMicrousd: 0,
    });
  });

  it('marks calls cut off before finish() interrupted in the daily sweep and keeps Ops aware until then', async () => {
    const answers = [];
    for (let index = 0; index < 4; index++)
      answers.push(await harness.models.generate({ model: gemini, input: 'Synthetic cut-off call' }));
    const ids = answers.map((answer) => answer.name.slice(9));
    const yesterday = Date.now() - 86400000;
    // The fourth is a batch turn two hours in: within its context's lifetime, so neither stuck nor swept.
    for (const [id, started, batch] of [
      [ids[0], yesterday, false],
      [ids[1], Date.now() - 5 * 60000, false],
      [ids[3], Date.now() - 2 * 3600000, true],
    ] as const) {
      const row = await harness.db
        .prepare('SELECT generation_json FROM requests WHERE id = ?')
        .bind(id)
        .first<{ generation_json: string }>();
      const record = JSON.parse(row!.generation_json) as Record<string, unknown>;
      delete record.completed_at;
      record.state = 'running';
      if (batch) record.batch = true;
      await harness.db
        .prepare(
          "UPDATE requests SET state = 'running', completed_ms = NULL, started_ms = ?, generation_json = ? WHERE id = ?",
        )
        .bind(started, JSON.stringify(record), id)
        .run();
    }
    const ops = await harness.mf.getWorker('router-ops-probe');
    const before = (await (await ops.fetch(origin)).json()) as {
      counters: Record<string, number>;
      signals: { code: string }[];
    };
    expect(before.counters.interrupted).toBe(1);
    expect(before.signals.map((signal) => signal.code)).toContain('model_execution_unknown');
    await harness.mf.dispatchFetch(origin + '/__test/cleanup');
    const states = Object.fromEntries(
      (await harness.db.prepare('SELECT id, state FROM requests').all<{ id: string; state: string }>()).results.map(
        (row) => [row.id, row.state],
      ),
    );
    expect(states).toEqual({
      [ids[0]!]: 'interrupted',
      [ids[1]!]: 'running',
      [ids[2]!]: 'succeeded',
      [ids[3]!]: 'running',
    });
    const detail = await harness.owner.getRequest({ name: answers[0]!.name });
    expect(detail.state).toBe('interrupted');
    expect(detail.completedAt).toBeDefined();
    expect(
      (await harness.owner.getUsage({ days: 7 })).buckets.reduce((sum, bucket) => sum + bucket.failureCount, 0),
    ).toBe(1);
    const after = (await (await ops.fetch(origin)).json()) as { counters: Record<string, number> };
    expect(after.counters.interrupted).toBe(0);
  });

  it('retains metadata after body expiry and bounds cleanup to old history', async () => {
    const answer = await harness.models.generate({ model: gemini, input: 'Synthetic expiry input' });
    await harness.db
      .prepare('UPDATE requests SET content_expire_ms = ? WHERE id = ?')
      .bind(Date.now() - 1000, answer.name.slice(9))
      .run();
    const expired = await harness.owner.getRequest({ name: answer.name });
    expect(expired.contentAvailable).toBe(false);
    expect(expired.request).toBeUndefined();
    expect(expired.generation?.output).toBe('');
    await harness.db
      .prepare('UPDATE requests SET started_ms = ? WHERE id = ?')
      .bind(Date.now() - 91 * 86400000, answer.name.slice(9))
      .run();
    await harness.mf.dispatchFetch(origin + '/__test/cleanup');
    expect(await harness.db.prepare('SELECT count(*) AS n FROM requests').first('n')).toBe(0);
  });

  it('reads original historical bodies without requiring deleted public fields', async () => {
    const id = crypto.randomUUID();
    const key = `requests/todofy/${id}.json`;
    await harness.db
      .prepare('INSERT INTO requests VALUES (?,?,?,?,?,?,?,?,?,?)')
      .bind(
        id,
        'todofy',
        gemini,
        'succeeded',
        Date.now(),
        Date.now(),
        key,
        Date.now() + 86400000,
        'legacy-hash',
        JSON.stringify({
          name: `requests/${id}`,
          model: 'models/gemini-email',
          reported_model: gemini,
          state: 'succeeded',
          usage: { available: true, input_tokens: 3, output_tokens: 1, total_tokens: 4, billing_kind: 'api' },
        }),
      )
      .run();
    await harness.bucket.put(
      key,
      JSON.stringify({
        config: { model: 'models/gemini-email', parameters: { effort: 'low', temperature: 0.7 } },
        input: 'Synthetic old input',
        output: 'Synthetic old result',
      }),
    );
    const detail = await harness.owner.getRequest({ name: `requests/${id}` });
    expect(detail).toMatchObject({
      provider: 'google',
      reportedModel: gemini,
      state: 'succeeded',
      contentAvailable: true,
    });
    expect(detail.request).toMatchObject({ model: 'models/gemini-email', input: 'Synthetic old input', effort: 'low' });
    expect(detail.generation?.output).toBe('Synthetic old result');
  });

  it('uses actual D1/R2 bindings for complete gzip metadata and retained body copies', async () => {
    const answer = await harness.models.generate({ model: gemini, input: 'Synthetic backup input' });
    let cursor = newBackup(Date.now() + 86400000);
    for (let step = 0; step < 12; step += 1) {
      const response = await harness.mf.dispatchFetch(origin + '/__test/backup-step', {
        method: 'POST',
        body: JSON.stringify(cursor),
      });
      expect(response.status).toBe(200);
      const next = (await response.json()) as BackupStep;
      if (!next.next) break;
      cursor = next.next;
    }
    const marker = await harness.backups.get(`${cursor.prefix}complete.json`);
    expect((await marker?.json()) as BackupComplete).toMatchObject({ requests: 1, bodies: 1 });
    const page = await harness.backups.get(`${cursor.prefix}requests/00000.ndjson.gz`);
    const rows = new TextDecoder().decode(gunzipSync(new Uint8Array(await page!.arrayBuffer())));
    expect(rows).toContain(answer.name.slice(9));
    const copy = await harness.backups.get(`${cursor.prefix}bodies/requests/console/${answer.name.slice(9)}.json`);
    expect(await copy!.text()).toContain('Synthetic backup input');
  });

  it('forgets expired contexts without calling the executor and continues native backup', async () => {
    const isolated = await startHarness();
    try {
      await isolated.models.generate({ model: gemini, input: 'Synthetic independent backup' });
      const name = `conversations/${crypto.randomUUID()}`;
      await isolated.models.createConversation({ name, model: sol, timeoutMs: 1000 });
      const ops = await isolated.mf.getWorker('router-ops-probe');
      await ops.fetch(origin);
      const prefix = newBackup(Date.now()).prefix;
      await expect
        .poll(
          async () => {
            const marker = await isolated.backups.get(`${prefix}complete.json`);
            return marker ? await marker.json() : null;
          },
          { timeout: 10000, interval: 100 },
        )
        .toMatchObject({ requests: 1, bodies: 1 });
      // The gateway owns the SDK lifetime; a later close finds no record and needs no executor call.
      await isolated.models.closeConversation({ name });
      expect(isolated.calls.some((call) => call.path.endsWith(':close'))).toBe(false);
    } finally {
      await isolated.dispose();
    }
  }, 15000);

  it('keeps the newest seven complete daily copies in code once a daily copy completes, and drops an older manual one', async () => {
    const isolated = await startHarness();
    try {
      const day = (offset: number) => new Date(Date.now() - offset * 86400000).toISOString().slice(0, 10);
      // Eight earlier complete daily copies, a failed job's parts, and manual copies before and on the oldest day kept.
      for (const offset of [1, 2, 3, 4, 5, 6, 7, 8]) {
        await isolated.backups.put(`daily/${day(offset)}/complete.json`, '{}');
        await isolated.backups.put(`daily/${day(offset)}/requests/00000.ndjson.gz`, '');
      }
      await isolated.backups.put(`daily/${day(20)}/requests/00000.ndjson.gz`, '');
      await isolated.backups.put(`manual/${day(7)}T120000Z/complete.json`, '{}');
      await isolated.backups.put(`manual/${day(6)}T120000Z/complete.json`, '{}');
      await isolated.models.generate({ model: gemini, input: 'Synthetic retained backup' });
      // The first Ops read starts the first daily copy; once it completes, the Alarm prunes the rest in bounded steps.
      const ops = await isolated.mf.getWorker('router-ops-probe');
      await ops.fetch(origin);
      const prefix = newBackup(Date.now()).prefix;
      const copies = async () =>
        [
          ...new Set(
            (await isolated.backups.list()).objects.map((object) => object.key.split('/').slice(0, 2).join('/')),
          ),
        ].sort();
      await expect
        .poll(copies, { timeout: 15000, interval: 100 })
        .toEqual([
          ...[6, 5, 4, 3, 2, 1].map((offset) => `daily/${day(offset)}`),
          prefix.slice(0, -1),
          `manual/${day(6)}T120000Z`,
        ]);
      expect(await isolated.backups.get(`${prefix}complete.json`)).not.toBeNull();
    } finally {
      await isolated.dispose();
    }
  }, 20000);

  it('keeps Ops content-free, reports backup_stale when backup exceeds 26h, and does not offer quota shedding', async () => {
    await harness.models.generate({ model: sol, input: 'Synthetic private Ops input' });
    const ops = await harness.mf.getWorker('router-ops-probe');
    const status = (await (await ops.fetch(origin)).json()) as { counters: Record<string, number> };
    expect(status.counters.requests_today).toBe(1);
    // Router's own Anthropic estimate is always there; this request was not Claude, so the month is still zero.
    expect(status.counters.anthropic_estimated_month_usd).toBe(0);
    // contracts/model-budget-v1's premises (migration 0009): nothing has broken them.
    expect(status.counters.budget_calls_over_bound_month).toBe(0);
    expect(status.counters.budget_batches_over_reservation_month).toBe(0);
    expect(JSON.stringify(status)).not.toContain('Synthetic private Ops input');
    const guard = await ops.fetch(origin + '/guard', { method: 'POST', body: JSON.stringify({ level: 'shed' }) });
    expect(guard.status).toBe(400);

    await harness.mf.dispatchFetch(origin + '/__test/set-backup-time', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ time: Date.now() - 27 * 3600 * 1000 }),
    });
    const staleStatus = (await (await ops.fetch(origin)).json()) as {
      health: string;
      counters: Record<string, number>;
      signals: { code: string; severity: string; metrics: Record<string, number> }[];
    };
    expect(staleStatus.health).toBe('degraded');
    expect(staleStatus.counters.backup_age_seconds).toBeGreaterThanOrEqual(27 * 3600);
    expect(staleStatus.signals).toContainEqual({
      code: 'backup_stale',
      severity: 'warning',
      metrics: { age_hours: 27 },
    });

    // A call this month above mailsort's $0.05 per_call_usd warns until the bound is raised past it.
    await harness.db
      .prepare(
        `INSERT INTO budget_breaches (month,app,kind,count,max_microusd,bound_microusd,last_ms)
          VALUES (?,'mailsort','call',1,70000,50000,?)`,
      )
      .bind(new Date().toISOString().slice(0, 7), Date.now())
      .run();
    try {
      const broken = (await (await ops.fetch(origin)).json()) as {
        counters: Record<string, number>;
        signals: { code: string; severity: string; metrics: Record<string, number> }[];
      };
      expect(broken.counters.budget_calls_over_bound_month).toBe(1);
      expect(broken.signals).toContainEqual({
        code: 'budget_premise_broken',
        severity: 'warning',
        metrics: { calls_over_bound: 1, batches_over_reservation: 0 },
      });
    } finally {
      await harness.db.prepare('DELETE FROM budget_breaches').run();
    }
  });

  it('limits each caller to its own models and keeps the slowest efforts and largest outputs for the console', async () => {
    const todofy = harness.forCaller('todofy');
    const listed = (await todofy.listModels({})).models;
    expect(listed.map((model) => model.id)).not.toContain('openai/gpt-6-astra');
    expect(listed.map((model) => model.id)).not.toContain(bge);
    expect(listed.flatMap((model) => model.efforts)).not.toContain('xhigh');
    expect(listed.flatMap((model) => model.efforts)).not.toContain('max');
    expect((await harness.newsletter.listModels({})).models.map((model) => model.id)).toEqual([
      sol,
      'claude-opus-5-5',
      'claude-sonnet-5-5',
      'claude-haiku-5-5',
    ]);
    expect((await harness.models.listModels({})).models.find((model) => model.id === sol)?.efforts).toContain('max');
    for (const refused of [
      () => todofy.generate({ model: 'openai/gpt-6-astra', input: 'Synthetic' }),
      () => todofy.generate({ model: sol, input: 'Synthetic', effort: 'xhigh' }),
      () => harness.forCaller('mailsort').generate({ model: gemini, input: 'Synthetic', maxOutputTokens: 32_001 }),
      () => harness.newsletter.generate({ model: sol, input: 'Synthetic', effort: 'max' }),
      () =>
        harness.newsletter.createConversation({
          name: `conversations/${crypto.randomUUID()}`,
          model: 'claude-sonnet-5-5',
          effort: 'max',
        }),
    ])
      await expect(refused()).rejects.toMatchObject({
        status: { status: 'PERMISSION_DENIED', reason: 'MODEL_NOT_ALLOWED' },
      });
    expect(harness.calls).toHaveLength(0);
    expect(await harness.db.prepare('SELECT count(*) AS n FROM requests').first('n')).toBe(0);
    expect(
      (await harness.forCaller('mailsort').generate({ model: gemini, input: 'Synthetic', maxOutputTokens: 32_000 }))
        .error,
    ).toBeUndefined();
    expect((await harness.models.generate({ model: sol, input: 'Synthetic', effort: 'max' })).error).toBeUndefined();
  });

  it('keeps no request or answer body for Mailsort and keeps them for Todofy', async () => {
    const mail = await harness.forCaller('mailsort').generate({ model: gemini, input: 'Synthetic masked mail' });
    expect(await harness.owner.getRequest({ name: mail.name })).toMatchObject({
      app: 'mailsort',
      contentAvailable: false,
    });
    expect((await harness.bucket.list()).objects).toHaveLength(0);
    const task = await harness.forCaller('todofy').generate({ model: gemini, input: 'Synthetic task text' });
    expect(await harness.owner.getRequest({ name: task.name })).toMatchObject({
      app: 'todofy',
      contentAvailable: true,
    });
    expect((await harness.bucket.list()).objects).toHaveLength(1);
  });

  it('raises the spend and key signals from the request ledger', async () => {
    const haiku = 'claude-haiku-5-5';
    const started = Date.now() - 10_000;
    // budget.json: Anthropic stops at $95 (80% is $76), OpenAI at $10; Newsletter's cap is $35, the private jobs' $40
    // and the console's $2, so all three of these callers are at their caps.
    await seedCost(harness, 40_000_000, { model: 'claude-sonnet-5-5', app: 'newsletter', started });
    await seedCost(harness, 40_000_000, { model: haiku, app: 'private-jobs', started });
    await seedCost(harness, 10_000_000, { started });
    // A Gemini key refused once before a success is no longer refused; the Claude key's three refusals stand.
    await seedCost(harness, 0, { model: gemini, state: 'failed', reason: 'MODEL_AUTH', started: started + 1 });
    await seedCost(harness, 0, { model: gemini, started: started + 2 });
    for (const offset of [3, 4, 5])
      await seedCost(harness, 0, { model: haiku, state: 'failed', reason: 'MODEL_AUTH', started: started + offset });
    const ops = await harness.mf.getWorker('router-ops-probe');
    type Status = {
      counters: Record<string, number>;
      signals: { code: string; severity: string; metrics: Record<string, number> }[];
    };
    const status = (await (await ops.fetch(origin)).json()) as Status;
    expect(status.counters).toMatchObject({
      anthropic_estimated_month_usd: 80,
      openai_estimated_month_usd: 10,
      gemini_estimated_month_usd: 0,
    });
    expect(status.signals).toEqual(
      expect.arrayContaining([
        { code: 'anthropic_spend_80', severity: 'warning', metrics: { percent: 84 } },
        { code: 'api_spend_limit', severity: 'warning', metrics: { openai_estimated_month_usd: 10 } },
        { code: 'caller_spend_limit', severity: 'warning', metrics: { count: 3 } },
        { code: 'provider_auth_failed', severity: 'critical', metrics: { anthropic_auth_failures: 3 } },
      ]),
    );
    expect(status.signals.map((signal) => signal.code)).not.toContain('machine_credential_short');
    await seedCost(harness, 0, { model: haiku, started: started + 6 });
    const cleared = (await (await ops.fetch(origin)).json()) as Status;
    expect(cleared.signals.map((signal) => signal.code)).not.toContain('provider_auth_failed');
  });
});

it('accepts the optional previous Newsletter token and flags a short one', async () => {
  const previous = 'synthetic-short-previous';
  const harness = await startHarness({ previousToken: previous });
  try {
    const list = (token: string) =>
      harness.mf.dispatchFetch(origin + '/api/model/v1/models', { headers: { authorization: `Bearer ${token}` } });
    expect((await list(machineToken)).status).toBe(200);
    expect((await list(previous)).status).toBe(200);
    expect((await list('synthetic-other-token')).status).toBe(401);
    const ops = await harness.mf.getWorker('router-ops-probe');
    const status = (await (await ops.fetch(origin)).json()) as { signals: { code: string }[] };
    expect(status.signals).toContainEqual({ code: 'machine_credential_short', severity: 'warning', metrics: {} });
  } finally {
    await harness.dispose();
  }
});

it('authenticates before parsing private bodies and never grants Newsletter owner history access', async () => {
  const harness = await startHarness({ ownerBypass: false });
  try {
    const denied = await harness.mf.dispatchFetch(origin + generatePath, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{ broken synthetic JSON',
    });
    expect(denied.status).toBe(401);
    expect(await denied.json()).toMatchObject({ error: { status: 'UNAUTHENTICATED' } });
    const history = await harness.mf.dispatchFetch(`${origin}/api/model/v1/requests`, {
      headers: { authorization: `Bearer ${machineToken}` },
    });
    expect(history.status).toBe(401);
    expect(history.headers.get('cache-control')).toContain('no-store');
    const catalog = await harness.mf.dispatchFetch(`${origin}/api/model/v1/models`, {
      headers: { authorization: `Bearer ${machineToken}` },
    });
    expect(catalog.status).toBe(200);
    expect(harness.calls).toHaveLength(0);
    const jwt = await harness.ownerToken();
    const ownerHeaders = { 'cf-access-jwt-assertion': jwt };
    const publicOrigin = 'https://models.example.test';
    for (const headers of [
      { 'content-type': 'application/json', 'x-csrf-token': '1' },
      { origin: 'null', 'content-type': 'application/json', 'x-csrf-token': '1' },
      { origin: publicOrigin, 'content-type': 'application/json' },
      { origin: publicOrigin, 'content-type': 'text/plain', 'x-csrf-token': '1' },
    ]) {
      const refused = await harness.mf.dispatchFetch(origin + generatePath, {
        method: 'POST',
        headers: { ...ownerHeaders, ...headers },
        body: '{malformed synthetic JSON',
      });
      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject({ error: { status: 'PERMISSION_DENIED' } });
    }
    expect(harness.calls).toHaveLength(0);
    const accepted = await harness.mf.dispatchFetch(origin + generatePath, {
      method: 'POST',
      headers: {
        ...ownerHeaders,
        origin: publicOrigin,
        'content-type': 'application/json',
        'x-csrf-token': 'cached.opaque.header',
      },
      body: JSON.stringify({ model: gemini, input: 'Synthetic authenticated owner input' }),
    });
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toMatchObject({ model: gemini });
    expect(harness.calls).toHaveLength(1);
  } finally {
    await harness.dispose();
  }
}, 30_000);

it('maintenance returns standard UNAVAILABLE before parsing while history, health and Ops remain readable', async () => {
  const harness = await startHarness({ maintenance: true });
  try {
    for (const [method, path] of [
      ['POST', '/generations:generate'],
      ['POST', '/embeddings:embed'],
      ['POST', '/conversations'],
    ] as const) {
      for (const caller of ['owner', 'newsletter', 'binding']) {
        const headers = {
          'content-type': 'application/json',
          origin,
          'x-csrf-token': '1',
          ...(caller === 'newsletter' ? { authorization: `Bearer ${machineToken}` } : {}),
        };
        const worker = caller === 'binding' ? await harness.mf.getWorker('caller-todofy') : null;
        const init = { method, headers, ...(method === 'POST' ? { body: '{broken synthetic JSON' } : {}) };
        const response = worker
          ? await worker.fetch(`${origin}/api/model/v1${path}`, init)
          : await harness.mf.dispatchFetch(`${origin}/api/model/v1${path}`, init);
        expect(response.status).toBe(503);
        expect(parseStatus(response.status, await response.json())?.reason).toBe('MODEL_MAINTENANCE');
      }
    }
    expect((await harness.owner.listRequests({})).requests).toEqual([]);
    // Newsletter's startup preflight reads this catalog before it can become ready.
    expect((await harness.models.listModels({})).models).toHaveLength(11);
    // Startup recovery must acknowledge names registered before a refused Create.
    const close = await harness.mf.dispatchFetch(`${origin}/api/model/v1/conversations/${crypto.randomUUID()}:close`, {
      method: 'POST',
      headers: { authorization: `Bearer ${machineToken}`, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(close.status).toBe(200);
    expect(await close.json()).toEqual({});
    // A submitted batch turn may still be awaited: it finishes work already under way.
    const awaited = await harness.mf.dispatchFetch(
      `${origin}/api/model/v1/conversations/${crypto.randomUUID()}:awaitTurn`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${machineToken}`, 'content-type': 'application/json' },
        body: '{}',
      },
    );
    expect(parseStatus(awaited.status, await awaited.json())?.reason).toBe('CONVERSATION_CLOSED');
    expect((await harness.owner.getUsage({ days: 1 })).buckets).toEqual([]);
    expect((await harness.mf.dispatchFetch(`${origin}/health`)).status).toBe(200);
    const ops = await harness.mf.getWorker('router-ops-probe');
    expect(await (await ops.fetch(origin)).json()).toMatchObject({ modes: { maintenance: true } });
    expect(harness.calls).toHaveLength(0);
  } finally {
    await harness.dispose();
  }
}, 30000);

it('tolerates D1 write errors on private-app without dropping responses and rolls up bulk calls', async () => {
  const harness = await startHarness();
  try {
    const client = harness.forCaller('private-app');
    const catalog = await client.listModels({});
    expect(catalog.models.some((m) => m.id === 'openai/gpt-6-luna')).toBe(true);
    for (let i = 0; i < 28; i += 1) {
      const ok = await client.generate({
        model: api,
        input: `Synthetic bulk private call ${i}`,
        maxOutputTokens: 128,
        outputSchemaJson: schema,
      });
      expect(ok.error).toBeUndefined();
    }
    const rowCount = await harness.db.prepare('SELECT count(*) AS n FROM requests').first<number>('n');
    const d1Total = await harness.db
      .prepare(
        "SELECT COALESCE(sum(json_extract(generation_json,'$.generation.usage.estimated_cost_microusd')),0) AS c FROM requests",
      )
      .first<number>('c');
    expect(rowCount).toBeLessThanOrEqual(9);
    expect(d1Total).toBe(28 * 662);

    await harness.db.prepare('ALTER TABLE requests RENAME TO requests_bak').run();
    try {
      const resilient = await client.generate({
        model: api,
        input: 'Synthetic private D1 quota test',
        maxOutputTokens: 128,
      });
      expect(resilient.error).toBeUndefined();
      expect(resilient.output).toBe('{"answer":"synthetic API result"}');
      expect((await harness.bucket.list()).objects).toHaveLength(0);
    } finally {
      await harness.db.prepare('ALTER TABLE requests_bak RENAME TO requests').run();
    }
  } finally {
    await harness.dispose();
  }
}, 30000);

describe('Claude research contexts', () => {
  let harness: Awaited<ReturnType<typeof startHarness>>;
  beforeAll(async () => {
    harness = await startHarness({ anthropic: true });
  });
  afterAll(async () => {
    await harness.dispose();
  });

  it('lets the Newsletter keep a Claude context whose history lives in private R2 until close', async () => {
    const sonnet = 'claude-sonnet-5-5';
    const name = `conversations/${crypto.randomUUID()}`;
    await expect(
      harness.newsletter.generate({ model: gemini, input: 'Synthetic API-billed attempt' }),
    ).rejects.toMatchObject({ status: { reason: 'MODEL_NOT_ALLOWED' } });
    await harness.newsletter.createConversation({
      name,
      model: sonnet,
      instructions: [{ text: 'Synthetic instructions', cache: true }],
      webResearch: true,
      outputSchemaJson: schema,
    });
    expect(harness.calls).toHaveLength(0);
    harness.claudeReplies.push({
      content: [
        { type: 'server_tool_use', id: 'srvtoolu_search', name: 'web_search', input: { query: 'synthetic' } },
        {
          type: 'web_search_tool_result',
          tool_use_id: 'srvtoolu_search',
          content: [
            {
              type: 'web_search_result',
              url: 'https://example.test/listed',
              title: 'Synthetic',
              encrypted_content: 'synthetic',
            },
          ],
        },
        {
          type: 'server_tool_use',
          id: 'srvtoolu_fetch',
          name: 'web_fetch',
          input: { url: 'https://example.test/listed' },
        },
        {
          type: 'web_fetch_tool_result',
          tool_use_id: 'srvtoolu_fetch',
          content: {
            type: 'web_fetch_result',
            url: 'https://example.test/listed',
            content: { type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'Synthetic page' } },
          },
        },
        { type: 'text', text: '{"answer":"synthetic first"}' },
      ],
    });
    const first = await harness.newsletter.generate({ conversation: name, input: 'Synthetic first turn' });
    expect(first).toMatchObject({
      output: '{"answer":"synthetic first"}',
      model: sonnet,
      observations: { searched: true, openedUrls: ['https://example.test/listed'] },
      usage: { billingKind: 'api', inputTokens: 1000, outputTokens: 100 },
    });
    const key = `${name}.json`;
    expect(await harness.bucket.head(key)).not.toBeNull();
    const second = await harness.newsletter.generate({ conversation: name, input: 'Synthetic correction' });
    expect(second.output).toBe('{"answer":"synthetic Claude result"}');
    const sent = harness.calls.filter((call) => call.path === '/v1/messages');
    expect(sent).toHaveLength(2);
    expect((sent[1]?.body.messages as { role: string }[]).map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'user',
    ]);
    expect(JSON.stringify(sent[1]?.body.messages)).toContain('Synthetic page');
    expect((sent[1]?.body.tools as { name: string }[]).map((tool) => tool.name)).toEqual(['web_search', 'web_fetch']);
    expect(sent[1]?.caller).toBeNull();
    await harness.newsletter.closeConversation({ name });
    expect(await harness.bucket.head(key)).toBeNull();
    expect(harness.calls.some((call) => call.path.endsWith(':close'))).toBe(false);
    await expect(harness.newsletter.generate({ conversation: name, input: 'After close' })).rejects.toMatchObject({
      status: { reason: 'CONVERSATION_CLOSED' },
    });
  });

  it('runs a batch context: each turn submitted, awaited once ended, readable again, at half the token price', async () => {
    harness.calls.length = 0;
    const sonnet = 'claude-sonnet-5-5';
    await expect(
      harness.newsletter.createConversation({
        name: `conversations/${crypto.randomUUID()}`,
        model: 'gpt-6.1-sol',
        batch: true,
      }),
    ).rejects.toMatchObject({ status: { reason: 'MODEL_CAPABILITY_UNSUPPORTED' } });
    await expect(
      harness.newsletter.createConversation({
        name: `conversations/${crypto.randomUUID()}`,
        model: sonnet,
        batch: true,
        timeoutMs: 21_600_001,
      }),
    ).rejects.toMatchObject({ status: { reason: 'INVALID_DEADLINE' } });
    const name = `conversations/${crypto.randomUUID()}`;
    await harness.newsletter.createConversation({
      name,
      model: sonnet,
      instructions: [{ text: 'Synthetic instructions', cache: true }],
      webResearch: true,
      outputSchemaJson: schema,
      batch: true,
      timeoutMs: 3_600_000,
    });
    harness.claudeBatch.results.push({
      type: 'succeeded',
      message: {
        id: 'msg_synthetic',
        type: 'message',
        role: 'assistant',
        model: sonnet,
        stop_reason: 'end_turn',
        stop_sequence: null,
        content: [
          { type: 'server_tool_use', id: 'srvtoolu_search', name: 'web_search', input: { query: 'synthetic' } },
          {
            type: 'web_search_tool_result',
            tool_use_id: 'srvtoolu_search',
            content: [
              {
                type: 'web_search_result',
                url: 'https://example.test/listed',
                title: 'Synthetic',
                encrypted_content: 'synthetic',
              },
            ],
          },
          { type: 'text', text: '{"answer":"synthetic batch first"}' },
        ],
        usage: {
          input_tokens: 1000,
          output_tokens: 100,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
          server_tool_use: { web_search_requests: 1 },
        },
      },
    });
    const submitted = await harness.newsletter.generate({ conversation: name, input: 'Synthetic batch turn' });
    expect(submitted).toMatchObject({ pending: true, output: '', model: sonnet });
    await expect(
      harness.newsletter.generate({ conversation: name, input: 'Synthetic second submission' }),
    ).rejects.toMatchObject({ status: { reason: 'CONVERSATION_BUSY' } });
    const first = await harness.newsletter.awaitTurn({ name });
    expect(first).toMatchObject({
      name: submitted.name,
      pending: false,
      output: '{"answer":"synthetic batch first"}',
      observations: { searched: true },
      usage: {
        billingKind: 'api',
        inputTokens: 1000,
        outputTokens: 100,
        estimatedCostMicrousd: (2000 + 1000) / 2 + 10_000,
      },
    });
    // A lost answer can be read again until the next turn.
    expect(await harness.newsletter.awaitTurn({ name })).toMatchObject({
      name: submitted.name,
      output: '{"answer":"synthetic batch first"}',
    });
    const record = await harness.owner.getRequest({ name: submitted.name });
    expect(record).toMatchObject({ batch: true, state: 'succeeded', app: 'newsletter' });
    const second = await harness.newsletter.generate({ conversation: name, input: 'Synthetic batch correction' });
    expect(second.pending).toBe(true);
    expect((await harness.newsletter.awaitTurn({ name })).output).toBe('{"answer":"synthetic batch result"}');
    const created = harness.calls.filter((call) => call.path === '/v1/messages/batches');
    expect(created).toHaveLength(2);
    const params = (created[1]?.body.requests as { params: Record<string, unknown> }[])[0]!.params;
    expect((params.messages as { role: string }[]).map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'user',
    ]);
    expect(params.stream).toBeUndefined();
    expect(harness.calls.some((call) => call.path === '/v1/messages')).toBe(false);
    await harness.newsletter.closeConversation({ name });
    expect(harness.claudeBatch.cancelled).toEqual([]);
    expect(await harness.bucket.head(`${name}.json`)).toBeNull();
    await expect(harness.newsletter.awaitTurn({ name })).rejects.toMatchObject({
      status: { reason: 'CONVERSATION_CLOSED' },
    });
  });

  it('cancels a batch still running when its context closes and keeps the record', async () => {
    const name = `conversations/${crypto.randomUUID()}`;
    await harness.newsletter.createConversation({
      name,
      model: 'claude-sonnet-5-5',
      outputSchemaJson: schema,
      batch: true,
    });
    await expect(harness.newsletter.awaitTurn({ name })).rejects.toMatchObject({
      status: { reason: 'TURN_NOT_FOUND' },
    });
    harness.claudeBatch.running = 1;
    const submitted = await harness.newsletter.generate({ conversation: name, input: 'Synthetic long batch turn' });
    expect(await harness.newsletter.awaitTurn({ name })).toMatchObject({ pending: true, name: submitted.name });
    // A quick second poll is answered from storage.
    expect(await harness.newsletter.awaitTurn({ name })).toMatchObject({ pending: true });
    expect(await harness.bucket.head(`${name}.turn.json`)).not.toBeNull();
    await harness.newsletter.closeConversation({ name });
    expect(harness.claudeBatch.cancelled).toHaveLength(1);
    expect(await harness.bucket.head(`${name}.turn.json`)).toBeNull();
    expect(await harness.owner.getRequest({ name: submitted.name })).toMatchObject({
      batch: true,
      state: 'cancelled',
      generation: { error: { reason: 'MODEL_CANCELLED' } },
    });
  });

  it('ends a batch turn as timed out when its context expires', async () => {
    const name = `conversations/${crypto.randomUUID()}`;
    await harness.newsletter.createConversation({ name, model: 'claude-sonnet-5-5', batch: true, timeoutMs: 1500 });
    harness.claudeBatch.running = 100;
    harness.claudeBatch.cancelled.length = 0;
    const submitted = await harness.newsletter.generate({ conversation: name, input: 'Synthetic slow batch turn' });
    expect(submitted.pending).toBe(true);
    let state = 'running';
    for (let attempt = 0; attempt < 40 && state === 'running'; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      state = (await harness.owner.getRequest({ name: submitted.name })).state;
    }
    harness.claudeBatch.running = 0;
    expect(await harness.owner.getRequest({ name: submitted.name })).toMatchObject({
      state: 'failed',
      generation: { error: { reason: 'MODEL_TIMEOUT' } },
    });
    expect(harness.claudeBatch.cancelled).toHaveLength(1);
    await expect(harness.newsletter.awaitTurn({ name })).rejects.toMatchObject({
      status: { reason: 'CONVERSATION_CLOSED' },
    });
  });

  it('stops new Claude calls at the monthly estimated Anthropic limit and leaves OpenAI on its own limit', async () => {
    await harness.db.prepare('DELETE FROM requests').run();
    harness.calls.length = 0;
    const haiku = 'claude-haiku-5-5';
    const now = new Date();
    const stop = PROVIDER_STOP_MICROUSD.anthropic;
    await seedCost(harness, stop, {
      model: haiku,
      started: Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) - 1,
    });
    // The earlier batch turns in this harness ended without usage, so their reserved amounts already count.
    await seedCost(harness, stop - 5_000_000, { model: 'claude-sonnet-5-5', app: 'newsletter' });
    const below = await harness.models.generate({
      model: haiku,
      input: 'Synthetic below-limit Claude request',
      timeoutMs: 300_000,
    });
    expect(below.error, JSON.stringify(below.error)).toBeUndefined();
    // Another caller's spend again, so the console's own cap stays out of the way of its OpenAI call below.
    await seedCost(harness, 5_000_000, { model: haiku, app: 'newsletter' });
    await expect(
      harness.models.generate({ model: haiku, input: 'Synthetic after-limit Claude request' }),
    ).rejects.toMatchObject({
      status: {
        status: 'RESOURCE_EXHAUSTED',
        reason: 'MODEL_SPEND_LIMIT',
        message: 'The Router monthly estimated Anthropic usage limit has been reached.',
      },
    });
    expect(
      (await harness.models.generate({ model: api, input: 'Synthetic OpenAI request under its own limit' })).error,
    ).toBeUndefined();
    expect(harness.calls.map((call) => call.path)).toEqual(['/v1/messages', '/v1/responses']);
  });
});

describe('the second private caller', () => {
  const haiku = 'claude-haiku-5-5';
  const request = { model: haiku, input: 'Synthetic batch job input', maxOutputTokens: 1024, outputSchemaJson: schema };

  it('gets Haiku and the embedding model only, statelessly and without stored content', async () => {
    const harness = await startHarness({ anthropic: true });
    try {
      const app = 'private-jobs';
      const client = harness.forCaller(app);
      expect((await client.listModels({})).models.map((model) => model.id)).toEqual([haiku, bge]);
      for (const model of [api, sol, gemini, 'claude-sonnet-5-5', 'claude-opus-5-5', bge]) {
        await expect(client.generate({ ...request, model })).rejects.toMatchObject({
          status: { reason: 'MODEL_NOT_ALLOWED' },
        });
      }
      for (const override of [
        { maxOutputTokens: 0 },
        { maxOutputTokens: 16_001 },
        { conversation: `conversations/${crypto.randomUUID()}` },
        { allowFallback: true },
      ]) {
        await expect(client.generate({ ...request, ...override })).rejects.toMatchObject({
          status: { reason: 'INVALID_PARAMETER' },
        });
      }
      const conversation = `conversations/${crypto.randomUUID()}`;
      expect(
        (await harness.caller(app, '/api/model/v1/conversations', { name: conversation, model: haiku, batch: true }))
          .status,
      ).toBe(403);
      expect((await harness.caller(app, `/api/model/v1/${conversation}:awaitTurn`, {})).status).toBe(403);
      expect((await harness.caller(app, '/api/model/v1/requests')).status).toBe(403);
      expect(harness.calls).toHaveLength(0);

      const answer = await client.generate(request);
      expect(answer.error, JSON.stringify(answer.error)).toBeUndefined();
      expect(answer.output).toBe('{"answer":"synthetic Claude result"}');
      // A short private call is one unstreamed message.
      expect(harness.calls.map((call) => [call.path, call.body.stream ?? false])).toEqual([['/v1/messages', false]]);
      const trace = await harness.owner.getRequest({ name: answer.name });
      expect(trace).toMatchObject({ app, contentAvailable: false });

      const embedding = await client.embed({ model: bge, inputs: ['Synthetic entity name', 'Synthetic second name'] });
      expect(embedding.error).toBeUndefined();
      expect(embedding.vectors.map((vector) => vector.values.length)).toEqual([1024, 1024]);
      expect(await harness.owner.getRequest({ name: embedding.name })).toMatchObject({ app, contentAvailable: false });
      await expect(client.embed({ model: bge, inputs: [] })).rejects.toMatchObject({
        status: { reason: 'INVALID_EMBEDDING_REQUEST' },
      });
      expect((await harness.bucket.list()).objects).toHaveLength(0);

      // The first private caller still has no embeddings.
      expect(
        (await harness.caller('private-app', '/api/model/v1/embeddings:embed', { model: bge, inputs: ['Synthetic'] }))
          .status,
      ).toBe(403);
    } finally {
      await harness.dispose();
    }
  }, 30000);

  it('stops at its own monthly limit and leaves the first private caller alone', async () => {
    const harness = await startHarness({ anthropic: true });
    try {
      const now = new Date();
      // Last month's spend does not count; this month's does.
      await seedCost(harness, 50_000_000, {
        model: haiku,
        app: 'private-jobs',
        started: Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) - 1,
      });
      await seedCost(harness, 40_000_000, { model: haiku, app: 'private-jobs' });
      await expect(harness.forCaller('private-jobs').generate(request)).rejects.toMatchObject({
        status: { status: 'RESOURCE_EXHAUSTED', reason: 'CALLER_SPEND_LIMIT' },
      });
      expect((await harness.forCaller('private-app').generate(request)).error).toBeUndefined();
      expect(harness.calls).toHaveLength(1);
    } finally {
      await harness.dispose();
    }
  }, 30000);

  it('yields once the account reaches the yield level while the other callers go on', async () => {
    const level = callerBudget('private-jobs').yieldAnthropicMicrousd ?? 0;
    expect(level).toBeGreaterThan(0);
    for (const [account, yielded] of [
      [level - 1, false],
      [level, true],
    ] as const) {
      const harness = await startHarness({ anthropic: true });
      try {
        await seedCost(harness, account - 1_000_000, { model: 'claude-sonnet-5-5', app: 'todofy' });
        await seedCost(harness, 1_000_000, { model: haiku, app: 'private-app' });
        const answer = harness.forCaller('private-jobs').generate(request);
        if (yielded) {
          await expect(answer).rejects.toMatchObject({
            status: { status: 'RESOURCE_EXHAUSTED', reason: 'CALLER_YIELDED' },
          });
        } else {
          expect((await answer).error).toBeUndefined();
        }
        expect((await harness.forCaller('private-app').generate(request)).error).toBeUndefined();
      } finally {
        await harness.dispose();
      }
    }
  }, 60000);
});

describe('private batches', () => {
  const haiku = 'claude-haiku-5-5';
  const entry = (id: string, override: Record<string, unknown> = {}) => ({
    id,
    request: {
      model: haiku,
      input: `Synthetic batch entry ${id}`,
      maxOutputTokens: 1024,
      outputSchemaJson: schema,
      instructions: [{ text: 'Synthetic batch instructions', cache: true }],
      ...override,
    },
  });
  const haikuSuccess = (text: string) => ({
    type: 'succeeded',
    message: {
      id: 'msg_synthetic',
      type: 'message',
      role: 'assistant',
      model: haiku,
      content: [{ type: 'text', text }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 1000, output_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    },
  });
  // Haiku 5.5 at the batch API's half price: (1000 × 0.1 + 100 × 0.5) / 2 microusd.
  const entryCost = 75;

  it('runs standalone generations as one provider batch, reserving their cost until it settles them at half price', async () => {
    const harness = await startHarness({ anthropic: true });
    try {
      const client = harness.forCaller('private-jobs');
      harness.claudeBatch.running = 1;
      const created = await client.createBatch({ entries: [entry('e-1'), entry('e-2'), entry('e-3')] });
      expect(created).toMatchObject({ model: haiku, done: false, entryCount: 3, results: [] });
      expect(created.name).toMatch(/^batches\/[0-9a-f-]{36}$/);
      const reservation = created.usage?.estimatedCostMicrousd ?? 0;
      expect(reservation).toBeGreaterThan(3 * entryCost);
      const submitted = harness.calls.filter((call) => call.path === '/v1/messages/batches');
      expect(submitted).toHaveLength(1);
      const requests = submitted[0]!.body.requests as { custom_id: string; params: Record<string, unknown> }[];
      expect(requests.map((request) => request.custom_id)).toEqual(['e-1', 'e-2', 'e-3']);
      expect(requests[0]!.params).toMatchObject({
        model: haiku,
        max_tokens: 1024,
        messages: [{ role: 'user', content: 'Synthetic batch entry e-1' }],
        system: [
          { type: 'text', text: 'Synthetic batch instructions', cache_control: { type: 'ephemeral', ttl: '5m' } },
        ],
        output_config: { effort: 'low', format: { type: 'json_schema' } },
      });
      expect(requests[0]!.params.stream).toBeUndefined();
      const trace = `requests/${created.name.slice('batches/'.length)}`;
      expect(await harness.owner.getRequest({ name: trace })).toMatchObject({
        app: 'private-jobs',
        state: 'running',
        batch: true,
        contentAvailable: false,
        generation: { usage: { estimatedCostMicrousd: reservation } },
      });

      expect(await client.getBatch({ name: created.name })).toMatchObject({ done: false, entryCount: 3, results: [] });
      harness.claudeBatch.results.push(haikuSuccess('{"answer":"synthetic first"}'), {
        type: 'errored',
        error: { type: 'error', error: { type: 'invalid_request_error', message: 'synthetic' } },
      });
      const done = await client.getBatch({ name: created.name });
      expect(done).toMatchObject({
        done: true,
        entryCount: 3,
        usage: { available: true, inputTokens: 2000, outputTokens: 200, estimatedCostMicrousd: 2 * entryCost },
      });
      expect(
        done.results.map((result) => [result.id, result.generation?.output, result.generation?.error?.reason ?? '']),
      ).toEqual([
        ['e-1', '{"answer":"synthetic first"}', ''],
        ['e-2', '', 'MODEL_INVALID_REQUEST'],
        ['e-3', '{"answer":"synthetic batch result"}', ''],
      ]);
      expect(done.results[1]?.generation?.usage).toMatchObject({ available: true, estimatedCostMicrousd: 0 });
      expect(done.results.every((result) => result.generation?.name === trace)).toBe(true);
      const settled = await harness.owner.getRequest({ name: trace });
      expect(settled).toMatchObject({
        state: 'failed',
        batch: true,
        reportedModel: haiku,
        generation: {
          usage: { estimatedCostMicrousd: 2 * entryCost },
          error: { reason: 'MODEL_INVALID_REQUEST', message: '1 of 3 batch entries failed.' },
        },
      });
      // The results can be read again; the batch is settled once.
      expect((await client.getBatch({ name: created.name })).results.map((result) => result.id)).toEqual([
        'e-1',
        'e-2',
        'e-3',
      ]);
      expect(await harness.owner.getRequest({ name: trace })).toMatchObject({
        state: 'failed',
        completedAt: settled.completedAt,
      });
      // Nothing of the content is stored.
      expect((await harness.bucket.list()).objects).toHaveLength(0);
      expect(harness.calls.some((call) => call.path === '/v1/messages')).toBe(false);
    } finally {
      await harness.dispose();
    }
  }, 30000);

  it("refuses what a batch cannot hold, another caller's batch and callers off the private route", async () => {
    const harness = await startHarness({ anthropic: true });
    try {
      const client = harness.forCaller('private-jobs');
      const refused: [Record<string, unknown>[], string][] = [
        [[], 'INVALID_BATCH'],
        [Array.from({ length: 101 }, (_, index) => entry(`e-${String(index)}`)), 'INVALID_BATCH'],
        [[entry('same'), entry('same')], 'INVALID_BATCH'],
        [[entry('not an id')], 'INVALID_BATCH'],
        [[entry('e-1', { maxOutputTokens: 0 })], 'INVALID_PARAMETER'],
        [[entry('e-1', { timeoutMs: 60000 })], 'INVALID_PARAMETER'],
        [[entry('e-1', { model: 'claude-sonnet-5-5' })], 'MODEL_NOT_ALLOWED'],
        [
          [entry('e-1', { outputSchemaJson: JSON.stringify({ type: 'array', items: { type: 'string' } }) })],
          'INVALID_SCHEMA',
        ],
      ];
      for (const [entries, reason] of refused)
        await expect(client.createBatch({ entries }), reason).rejects.toMatchObject({ status: { reason } });
      const app = harness.forCaller('private-app');
      await expect(app.createBatch({ entries: [entry('e-1', { model: 'openai/gpt-6-luna' })] })).rejects.toMatchObject({
        status: { reason: 'MODEL_CAPABILITY_UNSUPPORTED' },
      });
      await expect(
        app.createBatch({ entries: [entry('e-1'), entry('e-2', { model: 'openai/gpt-6-luna' })] }),
      ).rejects.toMatchObject({ status: { reason: 'INVALID_BATCH' } });
      expect(harness.calls).toHaveLength(0);

      const created = await client.createBatch({ entries: [entry('e-1')] });
      await expect(app.getBatch({ name: created.name })).rejects.toMatchObject({
        status: { status: 'NOT_FOUND', reason: 'BATCH_NOT_FOUND' },
      });
      await expect(app.cancelBatch({ name: created.name })).rejects.toMatchObject({
        status: { reason: 'BATCH_NOT_FOUND' },
      });
      await expect(client.getBatch({ name: `batches/${crypto.randomUUID()}` })).rejects.toMatchObject({
        status: { reason: 'BATCH_NOT_FOUND' },
      });
      // The other callers use batch contexts.
      for (const other of [harness.newsletter, harness.forCaller('todofy')]) {
        await expect(other.createBatch({ entries: [entry('e-1')] })).rejects.toMatchObject({
          status: { status: 'PERMISSION_DENIED', reason: 'METHOD_NOT_ALLOWED' },
        });
        await expect(other.getBatch({ name: created.name })).rejects.toMatchObject({
          status: { reason: 'METHOD_NOT_ALLOWED' },
        });
      }
      expect(harness.calls.filter((call) => call.path === '/v1/messages/batches')).toHaveLength(1);
    } finally {
      await harness.dispose();
    }
  }, 30000);

  it("counts a running batch's reservation against the caller's stops and settles a cancelled batch at what ran", async () => {
    const harness = await startHarness({ anthropic: true });
    try {
      const client = harness.forCaller('private-jobs');
      harness.claudeBatch.running = 1;
      const created = await client.createBatch({ entries: [entry('e-1'), entry('e-2')] });
      const reservation = created.usage?.estimatedCostMicrousd ?? 0;
      // With its own month at its limit less one such reservation, the next batch of the same size no longer fits.
      const fresh = await startHarness({ anthropic: true });
      try {
        await seedCost(fresh, 40_000_000 - reservation, { model: haiku, app: 'private-jobs' });
        await expect(
          fresh.forCaller('private-jobs').createBatch({ entries: [entry('e-1'), entry('e-2')] }),
        ).rejects.toMatchObject({ status: { status: 'RESOURCE_EXHAUSTED', reason: 'CALLER_SPEND_LIMIT' } });
        // A single call still fits: only the batch's reservation does not.
        expect(
          (
            await fresh
              .forCaller('private-jobs')
              .generate({ model: haiku, input: 'Synthetic call', maxOutputTokens: 1024 })
          ).error,
        ).toBeUndefined();
        expect(fresh.calls.map((call) => call.path)).toEqual(['/v1/messages']);
      } finally {
        await fresh.dispose();
      }

      expect(await client.cancelBatch({ name: created.name })).toMatchObject({ done: false });
      expect(harness.claudeBatch.cancelled).toEqual(['msgbatch_1']);
      harness.claudeBatch.results.push(haikuSuccess('{"answer":"synthetic ran"}'), { type: 'canceled' });
      const done = await client.getBatch({ name: created.name });
      expect(done.results.map((result) => [result.id, result.generation?.error?.reason ?? ''])).toEqual([
        ['e-1', ''],
        ['e-2', 'MODEL_CANCELLED'],
      ]);
      expect(done.usage?.estimatedCostMicrousd).toBe(entryCost);
      expect(
        await harness.owner.getRequest({ name: `requests/${created.name.slice('batches/'.length)}` }),
      ).toMatchObject({
        state: 'failed',
        generation: { usage: { estimatedCostMicrousd: entryCost }, error: { reason: 'MODEL_CANCELLED' } },
      });
    } finally {
      await harness.dispose();
    }
  }, 60000);

  it("refuses a batch whose reservation the account's Anthropic limit cannot hold, and stops private calls at each provider limit", async () => {
    const harness = await startHarness({ anthropic: true });
    try {
      const app = harness.forCaller('private-app');
      // Other apps spent this month's Anthropic limit (budget.json, 95 USD) but one microusd; OpenAI's (10 USD) is spent.
      await seedCost(harness, 94_999_999, { model: 'claude-sonnet-5-5', app: 'todofy' });
      await seedCost(harness, 10_000_000, { model: 'openai/gpt-6-luna', app: 'console' });
      await expect(app.createBatch({ entries: [entry('e-1')] })).rejects.toMatchObject({
        status: {
          status: 'RESOURCE_EXHAUSTED',
          reason: 'MODEL_SPEND_LIMIT',
          message: 'The Router monthly estimated Anthropic usage limit leaves no room for this batch.',
        },
      });
      await expect(
        app.generate({ model: 'openai/gpt-6-luna', input: 'Synthetic private call', maxOutputTokens: 1024 }),
      ).rejects.toMatchObject({ status: { status: 'RESOURCE_EXHAUSTED', reason: 'MODEL_SPEND_LIMIT' } });
      expect(harness.calls).toHaveLength(0);
      expect(await harness.db.prepare('SELECT count(*) AS n FROM batches').first('n')).toBe(0);

      // One call still fits under the Anthropic limit; its recorded cost stops the next one on the stateless route.
      const below = await app.generate({ model: haiku, input: 'Synthetic private call', maxOutputTokens: 1024 });
      expect(below.error, JSON.stringify(below.error)).toBeUndefined();
      expect(below.usage?.estimatedCostMicrousd).toBeGreaterThan(0);
      await expect(
        app.generate({ model: haiku, input: 'Synthetic private call after the limit', maxOutputTokens: 1024 }),
      ).rejects.toMatchObject({ status: { status: 'RESOURCE_EXHAUSTED', reason: 'MODEL_SPEND_LIMIT' } });
      await expect(harness.forCaller('private-jobs').createBatch({ entries: [entry('e-1')] })).rejects.toMatchObject({
        status: { reason: 'MODEL_SPEND_LIMIT' },
      });
      expect(harness.calls.map((call) => call.path)).toEqual(['/v1/messages']);
    } finally {
      await harness.dispose();
    }
  }, 30000);

  it('cancels a submitted batch it cannot register, so nobody pays for one nobody can collect', async () => {
    const harness = await startHarness({ anthropic: true });
    try {
      // The registration writes the mapping and the request row in one D1 batch; without the table both fail.
      await harness.db.prepare('DROP TABLE batches').run();
      await expect(
        harness.forCaller('private-jobs').createBatch({ entries: [entry('e-1'), entry('e-2')] }),
      ).rejects.toMatchObject({ status: { status: 'UNAVAILABLE', reason: 'MODEL_STORAGE_UNAVAILABLE' } });
      expect(harness.calls.map((call) => call.path)).toEqual([
        '/v1/messages/batches',
        '/v1/messages/batches/msgbatch_1/cancel',
      ]);
      expect(harness.claudeBatch.cancelled).toEqual(['msgbatch_1']);
      expect(await harness.db.prepare('SELECT count(*) AS n FROM requests').first('n')).toBe(0);
    } finally {
      await harness.dispose();
    }
  }, 30000);

  it('sweeps an uncollected batch after a day and still settles it when its caller collects it', async () => {
    const harness = await startHarness({ anthropic: true });
    try {
      const client = harness.forCaller('private-jobs');
      const created = await client.createBatch({ entries: [entry('e-1')] });
      const id = created.name.slice('batches/'.length);
      const age = async (hours: number) =>
        harness.db
          .prepare('UPDATE requests SET started_ms = ? WHERE id = ?')
          .bind(Date.now() - hours * 3_600_000, id)
          .run();
      const ops = await harness.mf.getWorker('router-ops-probe');
      const status = async () =>
        ((await (await ops.fetch(origin)).json()) as { counters: Record<string, number> }).counters.interrupted;
      // Past a batch context's seven hours but within the provider's day: not lost.
      await age(8);
      expect(await status()).toBe(0);
      await harness.mf.dispatchFetch(origin + '/__test/cleanup');
      expect(await harness.owner.getRequest({ name: `requests/${id}` })).toMatchObject({ state: 'running' });
      await age(26);
      expect(await status()).toBe(1);
      await harness.mf.dispatchFetch(origin + '/__test/cleanup');
      expect(await harness.owner.getRequest({ name: `requests/${id}` })).toMatchObject({ state: 'interrupted' });
      expect((await client.getBatch({ name: created.name })).done).toBe(true);
      expect(await harness.owner.getRequest({ name: `requests/${id}` })).toMatchObject({
        state: 'succeeded',
        generation: { usage: { estimatedCostMicrousd: entryCost } },
      });
    } finally {
      await harness.dispose();
    }
  }, 30000);
});
