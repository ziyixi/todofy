import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { parseStatus } from '@ziyixi/proto/rpc-status';
import { gunzipSync } from 'node:zlib';
import {
  startHarness,
  machineToken,
  origin,
  present,
  generatePath,
  sol,
  api,
  gemini,
  bge,
  schema,
  seedCost,
} from './runtime-harness.ts';
import { newBackup, type BackupStep, type BackupComplete } from '../src/backup.ts';
import { callerBudget, PROVIDER_STOP_MICROUSD } from '../src/budget.ts';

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
    const row = present((await harness.owner.listRequests({})).requests[0]);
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
      { maxOutputTokens: 8193 },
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
    expect((await client.generate({ ...request, maxOutputTokens: 8192 })).error).toBeUndefined();
    expect(harness.calls.map((call) => call.body.max_output_tokens)).toEqual([128, 8192]);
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
      maxOutputTokens: 8192,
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
    expect(JSON.parse(present(detail.generation).output)).toHaveLength(2);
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
    expect(JSON.parse(present(detail.request).outputSchemaJson)).toEqual(arraySchema);
    expect(JSON.parse(present(detail.generation).output)).toEqual(items);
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
    const raw = JSON.parse(present(original).generation_json) as { provider: string };
    raw.provider = 'openai';
    const historical = JSON.stringify(raw);
    await harness.db.prepare('UPDATE requests SET generation_json = ? WHERE id = ?').bind(historical, id).run();
    const body = await harness.bucket.get(present(original).body_key);
    const bodyBefore = await present(body).text();
    expect((await harness.owner.getRequest({ name: answer.name })).provider).toBe('codex');
    expect((await harness.owner.listRequests({})).requests[0]?.provider).toBe('codex');
    expect((await harness.owner.getUsage({ days: 1 })).buckets[0]?.provider).toBe('codex');
    // Older catalog aliases also carry an explicit subscription billing identity.
    await harness.db.prepare('UPDATE requests SET model = ? WHERE id = ?').bind('models/sol-6-1', id).run();
    expect((await harness.owner.getRequest({ name: answer.name })).provider).toBe('codex');
    expect(
      await harness.db.prepare('SELECT generation_json FROM requests WHERE id = ?').bind(id).first('generation_json'),
    ).toBe(historical);
    expect(await present(await harness.bucket.get(present(original).body_key)).text()).toBe(bodyBefore);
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
    const record = JSON.parse(present(row).generation_json) as { generation: { usage: object } };
    record.generation.usage = { available: false, billing_kind: 'subscription' };
    await harness.db
      .prepare('UPDATE requests SET generation_json = ? WHERE id = ?')
      .bind(JSON.stringify(record), answer.name.slice(9))
      .run();
    const point = present((await harness.owner.getUsage({ days: 1 })).buckets[0]);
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
      const id = present(answers[index]).name.slice(9);
      const row = await harness.db
        .prepare('SELECT generation_json FROM requests WHERE id = ?')
        .bind(id)
        .first<{ generation_json: string }>();
      const record = JSON.parse(present(row).generation_json) as { state: string; generation: { usage: object } };
      record.state = 'failed';
      record.generation.usage = usage;
      await harness.db
        .prepare("UPDATE requests SET generation_json = ?,state = 'failed' WHERE id = ?")
        .bind(JSON.stringify(record), id)
        .run();
    }
    const point = present((await harness.owner.getUsage({ days: 1 })).buckets[0]);
    expect(point).toMatchObject({
      requestCount: 4,
      successCount: 1,
      failureCount: 3,
      usageAvailableCount: 3,
      costAvailableCount: 3,
      estimatedCostMicrousd: 156,
    });
    // Reported zero is priced; an unpriced failure is still distinguishable from zero.
    await harness.db.prepare('DELETE FROM requests WHERE id != ?').bind(present(answers[2]).name.slice(9)).run();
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
      const record = JSON.parse(present(row).generation_json) as Record<string, unknown>;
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
      [present(ids[0])]: 'interrupted',
      [present(ids[1])]: 'running',
      [present(ids[2])]: 'succeeded',
      [present(ids[3])]: 'running',
    });
    const detail = await harness.owner.getRequest({ name: present(answers[0]).name });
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
    const rows = new TextDecoder().decode(gunzipSync(new Uint8Array(await present(page).arrayBuffer())));
    expect(rows).toContain(answer.name.slice(9));
    const copy = await harness.backups.get(`${cursor.prefix}bodies/requests/console/${answer.name.slice(9)}.json`);
    expect(await present(copy).text()).toContain('Synthetic backup input');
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
    // budget.json: Anthropic stops at $95 (80% is $76), OpenAI at $10; Newsletter's cap is $45, the private jobs' $30
    // and the console's $2, so all three of these callers are at their caps.
    await seedCost(harness, 50_000_000, { model: 'claude-sonnet-5-5', app: 'newsletter', started });
    await seedCost(harness, 30_000_000, { model: haiku, app: 'private-jobs', started });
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
