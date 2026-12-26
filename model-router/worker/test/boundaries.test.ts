/** Routing and context boundaries before any provider is contacted. */
import { afterEach, expect, it, vi } from 'vitest';
import { create } from '@ziyixi/proto/protobuf';
import {
  CreateConversationRequestSchema,
  GenerateRequestSchema,
} from '@ziyixi/proto/modelrouter/inference/v1/inference_pb';
import { callerModels, keepsContent, PRIVATE_CALLER_APPS, PRIVATE_INFERENCE_APP } from '../src/catalog.ts';
import { RouterEngine, handlePrivateInference } from '../src/engine.ts';
import { forward, handleRequest, newsletterToken } from '../src/http.ts';
import { ModelsApi } from '../src/index.ts';
import type { Env } from '../src/types.ts';

vi.mock('cloudflare:workers', () => {
  class Host {
    readonly ctx: DurableObjectState;
    readonly env: Env;
    constructor(ctx: DurableObjectState, env: Env) {
      this.ctx = ctx;
      this.env = env;
    }
  }
  return { WorkerEntrypoint: Host, DurableObject: Host, waitUntil: () => undefined, tracing: undefined };
});

const origin = 'https://models.example.test/api/model/v1/';
const name = 'conversations/8c5859ae-bab5-4b88-a859-a8c08735bdec';
afterEach(() => vi.restoreAllMocks());

function fixture() {
  const received = vi
    .fn<(request: Request) => Promise<Response>>()
    .mockResolvedValue(new Response(null, { status: 204 }));
  const env = {
    DB: {},
    REQUEST_BODIES: {},
    MODEL_ROUTER_NEWSLETTER_TOKEN: 'synthetic',
    ENGINE: { idFromName: () => 0, get: () => ({ fetch: received }) },
  } as unknown as Env;
  return { env, received };
}

it('derives routing metadata from the entry point for each request', async () => {
  const { env, received } = fixture();
  const request = new Request(origin + 'models', {
    headers: { 'x-router-app': 'other', 'x-router-owner': 'true', authorization: 'Bearer synthetic' },
  });
  await forward(request, env, 'books');
  await handleRequest(request, env);
  const api = new ModelsApi({ props: { access: 'read' } } as unknown as ExecutionContext, env);
  await api.fetch(request);
  expect(
    received.mock.calls.map(([sent]) => [sent.headers.get('x-router-app'), sent.headers.get('x-router-owner')]),
  ).toEqual([
    ['books', 'false'],
    ['newsletter', 'false'],
    ['console', 'true'],
  ]);
  expect(newsletterToken('undefined', env)).toBe(false);
});

it('reports a generic error if the engine rejects', async () => {
  const { env, received } = fixture();
  received.mockRejectedValueOnce(new Error('synthetic internal details'));
  const response = await handleRequest(
    new Request(origin + 'models', { headers: { authorization: 'Bearer synthetic' } }),
    env,
  );
  expect(response.status).toBe(500);
  expect(await response.text()).not.toContain('synthetic internal details');
});

it('grants no models to an unlisted caller and keeps only metadata for private callers', async () => {
  expect(callerModels('unlisted')?.size).toBe(0);
  for (const app of PRIVATE_CALLER_APPS) expect(keepsContent(app)).toBe(false);
  const response = await handlePrivateInference(
    new Request(origin + 'embeddings:embed', { method: 'POST' }),
    fixture().env,
    PRIVATE_INFERENCE_APP,
  );
  expect(response.status).toBe(403);
});

it('refuses an unlisted caller, a duplicate context, a turn by another caller and a turn at expiry', async () => {
  const now = Date.parse('2026-12-01T00:00:00Z');
  vi.spyOn(Date, 'now').mockReturnValue(now);
  const request = create(CreateConversationRequestSchema, { name, model: 'claude-sonnet-5-5' });
  const context = { app: 'newsletter', request, expireMs: now + 10_000 };
  const storage = {
    kv: new Map(),
    sql: { exec: () => ({ toArray: () => [] }) },
    get: () => Promise.resolve(context),
    put: vi.fn(),
    getAlarm: () => Promise.resolve(null),
    setAlarm: vi.fn(),
  };
  const engine = new RouterEngine({ storage } as unknown as DurableObjectState, fixture().env);
  expect((await engine.fetch(new Request(origin + 'models', { headers: { 'x-router-app': 'unlisted' } }))).status).toBe(
    403,
  );
  await expect(engine.createConversation(request, 'newsletter')).rejects.toMatchObject({
    reason: 'CONVERSATION_EXISTS',
  });
  expect(storage.put).not.toHaveBeenCalled();
  const turn = create(GenerateRequestSchema, { conversation: name, input: 'synthetic' });
  await expect(engine.generate(turn, 'todofy')).rejects.toMatchObject({ reason: 'CONVERSATION_CLOSED' });
  context.expireMs = now;
  await expect(engine.generate(turn, 'newsletter')).rejects.toMatchObject({ reason: 'CONVERSATION_CLOSED' });
});
