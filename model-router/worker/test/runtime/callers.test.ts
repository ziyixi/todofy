import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseStatus } from '@ziyixi/proto/rpc-status';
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
  testBudget,
} from './harness.ts';
import { budgetCycle, callerBudget, providerStop } from '../../src/budget.ts';

it('authenticates before parsing private bodies and never grants Newsletter owner history access', async () => {
  const harness = await startHarness({ ownerBypass: false });
  try {
    expect((await harness.mf.dispatchFetch(origin + '/')).status).toBe(401);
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
      for (const caller of ['owner', 'newsletter', 'binding', 'private-app']) {
        const headers = {
          'content-type': 'application/json',
          origin,
          'x-csrf-token': '1',
          ...(caller === 'newsletter' ? { authorization: `Bearer ${machineToken}` } : {}),
        };
        const worker =
          caller === 'binding'
            ? await harness.mf.getWorker('caller-todofy')
            : caller === 'private-app'
              ? await harness.mf.getWorker('caller-private-app')
              : null;
        const init = { method, headers, body: '{broken synthetic JSON' };
        const response = worker
          ? await worker.fetch(`${origin}/api/model/v1${path}`, init)
          : await harness.mf.dispatchFetch(`${origin}/api/model/v1${path}`, init);
        expect(response.status).toBe(503);
        expect(parseStatus(response.status, await response.json())?.reason).toBe('MODEL_MAINTENANCE');
      }
    }
    expect((await harness.owner.listRequests({})).requests).toEqual([]);
    // Newsletter's startup preflight reads this catalog before it can become ready.
    expect((await harness.models.listModels({})).models).toHaveLength(13);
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
    // Every name the console's list answers can be read, the hourly row's too.
    const { requests } = await harness.owner.listRequests({ pageSize: 100 });
    const read = await Promise.all(
      requests.map((row) => harness.owner.getRequest({ name: row.generation?.name ?? '' })),
    );
    expect(read.map((row) => [row.generation?.name, row.callCount])).toEqual(
      requests.map((row) => [row.generation?.name, row.callCount]),
    );
    expect(read.some((row) => row.callCount === 20)).toBe(true);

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
    const submitted = await harness.newsletter.generate({
      conversation: name,
      input: 'Synthetic batch turn',
      feature: 'newsletter.writer',
    });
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
    expect(record).toMatchObject({
      batch: true,
      state: 'succeeded',
      app: 'newsletter',
      feature: 'newsletter.writer',
    });
    const second = await harness.newsletter.generate({ conversation: name, input: 'Synthetic batch correction' });
    expect(second.pending).toBe(true);
    expect((await harness.newsletter.awaitTurn({ name })).output).toBe('{"answer":"synthetic batch result"}');
    const created = harness.calls.filter((call) => call.path === '/v1/messages/batches');
    expect(created).toHaveLength(2);
    const params = present((created[1]?.body.requests as { params: Record<string, unknown> }[])[0]).params;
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

  it('cancels a submitted turn if it could not record the pending batch', async () => {
    const isolated = await startHarness({ anthropic: true });
    try {
      const name = `conversations/${crypto.randomUUID()}`;
      await isolated.newsletter.createConversation({ name, model: 'claude-sonnet-5-5', batch: true });
      const refused = await isolated.mf.dispatchFetch(origin + '/__test/refuse-pending', {
        method: 'POST',
        body: '{}',
      });
      expect(refused.status).toBe(204);
      const answer = await isolated.newsletter.generate({ conversation: name, input: 'Synthetic batch' });
      expect(answer.error).toBeDefined();
      expect(isolated.claudeBatch.cancelled).toHaveLength(1);
      await isolated.newsletter.closeConversation({ name });
    } finally {
      await isolated.dispose();
    }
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

  it('stops new Claude calls at the estimated Anthropic limit of the cycle and leaves OpenAI on its own limit', async () => {
    await harness.db.prepare('DELETE FROM requests').run();
    harness.calls.length = 0;
    const haiku = 'claude-haiku-5-5';
    const now = Date.now();
    const stop = providerStop(testBudget, 'anthropic', now);
    await seedCost(harness, stop, { model: haiku, started: budgetCycle(testBudget, now).startMs - 1 });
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
        message: "The Router's estimated Anthropic usage limit for the budget cycle has been reached.",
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

  it('gets OpenAI Luna/Terra, Haiku and the embedding model only, statelessly and without stored content', async () => {
    const harness = await startHarness({ anthropic: true });
    try {
      const app = 'private-jobs';
      const client = harness.forCaller(app);
      expect((await client.listModels({})).models.map((model) => model.id)).toEqual([
        'openai/gpt-6.1-terra',
        'openai/gpt-6-luna',
        haiku,
        bge,
      ]);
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

  it('stops at its own limit and leaves the first private caller alone', async () => {
    const harness = await startHarness({ anthropic: true });
    try {
      // The last cycle's spend does not count; this one's does.
      await seedCost(harness, 50_000_000, {
        model: haiku,
        app: 'private-jobs',
        started: budgetCycle(testBudget, Date.now()).startMs - 1,
      });
      await seedCost(harness, callerBudget(testBudget, 'private-jobs', Date.now()).capMicrousd, {
        model: haiku,
        app: 'private-jobs',
      });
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
    const level = callerBudget(testBudget, 'private-jobs', Date.now()).yieldAnthropicMicrousd ?? 0;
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
      feature: 'private-jobs.synthetic',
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

  it('reserves every entry and keeps the full estimate when only one cost is known', async () => {
    const harness = await startHarness({ anthropic: true });
    try {
      const client = harness.forCaller('private-jobs');
      const single = await client.createBatch({ entries: [entry('a')] });
      const pair = await client.createBatch({ entries: [entry('a'), entry('b')] });
      const reserved = present(single.usage?.estimatedCostMicrousd) * 2;
      expect(pair.usage?.estimatedCostMicrousd).toBe(reserved);
      const known = haikuSuccess('{"answer":"synthetic"}');
      harness.claudeBatch.results.push(known, { ...known, message: { ...known.message, usage: {} } });
      const done = await client.getBatch({ name: pair.name });
      expect(done).toMatchObject({ done: true, usage: { available: false, estimatedCostMicrousd: reserved } });
    } finally {
      await harness.dispose();
    }
  });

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
      const requests = present(submitted[0]).body.requests as { custom_id: string; params: Record<string, unknown> }[];
      expect(requests.map((request) => request.custom_id)).toEqual(['e-1', 'e-2', 'e-3']);
      expect(present(requests[0]).params).toMatchObject({
        model: haiku,
        max_tokens: 1024,
        messages: [{ role: 'user', content: 'Synthetic batch entry e-1' }],
        system: [
          { type: 'text', text: 'Synthetic batch instructions', cache_control: { type: 'ephemeral', ttl: '5m' } },
        ],
        output_config: { effort: 'low', format: { type: 'json_schema' } },
      });
      expect(present(requests[0]).params.stream).toBeUndefined();
      const trace = `requests/${created.name.slice('batches/'.length)}`;
      expect(await harness.owner.getRequest({ name: trace })).toMatchObject({
        app: 'private-jobs',
        state: 'running',
        batch: true,
        feature: 'private-jobs.synthetic',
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
        feature: 'private-jobs.synthetic',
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

  it('answers a repeated submission under one batch ID with the first batch, submitted and reserved once', async () => {
    const harness = await startHarness({ anthropic: true });
    try {
      const client = harness.forCaller('private-jobs');
      const batchId = crypto.randomUUID();
      const name = `batches/${batchId}`;
      const entries = [entry('e-1'), entry('e-2')];
      await expect(client.getBatch({ name })).rejects.toMatchObject({ status: { reason: 'BATCH_NOT_FOUND' } });
      const created = await client.createBatch({ entries, batchId });
      expect(created.name).toBe(name);
      expect(await client.createBatch({ entries, batchId })).toEqual(created);
      expect(harness.calls.map((call) => call.path)).toEqual(['/v1/messages/batches']);
      expect(await harness.db.prepare('SELECT count(*) AS n FROM requests').first('n')).toBe(1);

      const refused = { status: { status: 'ALREADY_EXISTS', reason: 'BATCH_EXISTS' } };
      await expect(client.createBatch({ entries: [entry('e-1')], batchId })).rejects.toMatchObject(refused);
      await expect(harness.forCaller('private-app').createBatch({ entries, batchId })).rejects.toMatchObject(refused);
      await expect(client.createBatch({ entries, batchId: 'not-a-uuid' })).rejects.toMatchObject({
        status: { reason: 'INVALID_RESOURCE' },
      });
      expect((await client.getBatch({ name })).done).toBe(true);
    } finally {
      await harness.dispose();
    }
  }, 30000);

  it('stops the second of two submissions under one batch ID that ran at the same time', async () => {
    const harness = await startHarness({ anthropic: true });
    try {
      const client = harness.forCaller('private-jobs');
      const request = { entries: [entry('e-1')], batchId: crypto.randomUUID() };
      const answers = await Promise.allSettled([client.createBatch(request), client.createBatch(request)]);
      expect(answers.some(({ status }) => status === 'fulfilled')).toBe(true);
      const submitted = harness.calls.filter((call) => call.path === '/v1/messages/batches').length;
      expect(harness.claudeBatch.cancelled).toHaveLength(submitted - 1);
      expect(await harness.db.prepare('SELECT count(*) AS n FROM batches').first('n')).toBe(1);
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
      // With its own spend at its limit less one such reservation, the next batch of the same size no longer fits.
      const fresh = await startHarness({ anthropic: true });
      try {
        const cap = callerBudget(testBudget, 'private-jobs', Date.now()).capMicrousd;
        await seedCost(fresh, cap - reservation, { model: haiku, app: 'private-jobs' });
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
      // Other apps spent the cycle's Anthropic limit (testBudget) but one microusd; OpenAI's is spent.
      await seedCost(harness, providerStop(testBudget, 'anthropic', Date.now()) - 1, {
        model: 'claude-sonnet-5-5',
        app: 'todofy',
      });
      await seedCost(harness, providerStop(testBudget, 'openai', Date.now()), {
        model: 'openai/gpt-6-luna',
        app: 'console',
      });
      await expect(app.createBatch({ entries: [entry('e-1')] })).rejects.toMatchObject({
        status: {
          status: 'RESOURCE_EXHAUSTED',
          reason: 'MODEL_SPEND_LIMIT',
          message: "The Router's estimated Anthropic usage limit for the budget cycle leaves no room for this batch.",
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

  it('runs OpenAI API private batches end to end, settles at half price, enforces OpenAI stop, and handles cancel', async () => {
    const harness = await startHarness();
    try {
      const luna = 'openai/gpt-6-luna';
      const client = harness.forCaller('private-jobs');
      const lunaEntry = (id: string) => ({
        id,
        request: {
          model: luna,
          input: `Synthetic OpenAI batch entry ${id}`,
          maxOutputTokens: 1024,
          outputSchemaJson: schema,
          instructions: [{ text: 'Synthetic batch instructions' }],
        },
      });
      harness.openaiBatch.running = 1;
      const created = await client.createBatch({ entries: [lunaEntry('o-1'), lunaEntry('o-2')] });
      expect(created).toMatchObject({ model: luna, done: false, entryCount: 2, results: [] });
      const reservation = created.usage?.estimatedCostMicrousd ?? 0;
      expect(reservation).toBeGreaterThan(2 * entryCost);
      expect(harness.calls.map((call) => call.path)).toEqual(['/v1/files', '/v1/batches']);

      const trace = `requests/${created.name.slice('batches/'.length)}`;
      expect(await harness.owner.getRequest({ name: trace })).toMatchObject({
        app: 'private-jobs',
        provider: 'openai',
        state: 'running',
        batch: true,
        contentAvailable: false,
        generation: { usage: { estimatedCostMicrousd: reservation } },
      });

      expect(await client.getBatch({ name: created.name })).toMatchObject({ done: false, entryCount: 2, results: [] });
      const done = await client.getBatch({ name: created.name });
      expect(done).toMatchObject({
        done: true,
        entryCount: 2,
        usage: { available: true, inputTokens: 2000, outputTokens: 200, estimatedCostMicrousd: 2 * entryCost },
      });
      expect(done.results.map((r) => [r.id, r.generation?.model, r.generation?.output])).toEqual([
        ['o-1', luna, '{"answer":"synthetic openai batch result"}'],
        ['o-2', luna, '{"answer":"synthetic openai batch result"}'],
      ]);
      expect(await harness.owner.getRequest({ name: trace })).toMatchObject({
        state: 'succeeded',
        provider: 'openai',
        reportedModel: 'gpt-6-luna',
        generation: { usage: { estimatedCostMicrousd: 2 * entryCost } },
      });

      // Cancel before any entry ran settles OpenAI batch to cancelled with zero cost.
      harness.openaiBatch.running = 1;
      const toCancel = await client.createBatch({ entries: [lunaEntry('c-1'), lunaEntry('c-2')] });
      expect(await client.cancelBatch({ name: toCancel.name })).toMatchObject({ done: false });
      expect(harness.openaiBatch.cancelled).toEqual(['batch_openai_2']);
      harness.openaiBatch.terminalStatus = 'cancelled';
      const cancelled = await client.getBatch({ name: toCancel.name });
      expect(cancelled).toMatchObject({ done: true, results: [], usage: { estimatedCostMicrousd: 0 } });
      expect(
        await harness.owner.getRequest({ name: `requests/${toCancel.name.slice('batches/'.length)}` }),
      ).toMatchObject({
        state: 'cancelled',
        generation: { usage: { estimatedCostMicrousd: 0 }, error: { reason: 'MODEL_CANCELLED' } },
      });

      // The OpenAI spend stop refuses new OpenAI batches before touching OpenAI API.
      const callsBefore = harness.calls.length;
      const isolated = await startHarness();
      try {
        await seedCost(isolated, providerStop(testBudget, 'openai', Date.now()) - 1, { model: luna, app: 'todofy' });
        await expect(
          isolated.forCaller('private-jobs').createBatch({ entries: [lunaEntry('s-1')] }),
        ).rejects.toMatchObject({
          status: {
            status: 'RESOURCE_EXHAUSTED',
            reason: 'MODEL_SPEND_LIMIT',
            message: "The Router's estimated OpenAI usage limit for the budget cycle leaves no room for this batch.",
          },
        });
        expect(isolated.calls).toHaveLength(0);
      } finally {
        await isolated.dispose();
      }
      expect(harness.calls.length).toBe(callsBefore);
    } finally {
      await harness.dispose();
    }
  }, 60000);
});
