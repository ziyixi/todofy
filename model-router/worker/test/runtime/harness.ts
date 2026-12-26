import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { createHttpClient, type HttpCall } from '@ziyixi/proto/http-client';
import { ModelService } from '@ziyixi/proto/modelrouter/inference/v1/inference_pb';
import { ConsoleService } from '@ziyixi/proto/modelrouter/inference/v1/console_pb';
import { accessClaims, testIssuer } from '../../../../tools/worker-test/jwt.mts';
import { applyMigrations, readAtOnce, workerBundler } from '../../../../tools/worker-test/worker-test.mts';
import { parseBudget } from '../../src/budget.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const origin = 'http://127.0.0.1';
/** The value a test expects to be there; a missing one fails the test here. */
export function present<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error('expected a value');
  return value;
}
export const machineToken = 'synthetic-newsletter-model-token';

/** The synthetic budget every harness runs under: it reaches the Worker as a settings row, like the owner's. */
const declaredBudget = {
  cycle: { total_usd: 120, day: 23, time: '16:00', utc_offset: '-08:00' },
  providers: { anthropic: 100, openai: 60, gemini: 5 },
  callers: {
    newsletter: { cap_usd: 15, inflight: 24, per_call_usd: 0.25 },
    'private-jobs': { cap_usd: 60, inflight: 2, per_call_usd: 0.5, yield_anthropic_usd: 80 },
    'private-app': { cap_usd: 8, inflight: 2, per_call_usd: 1 },
    todofy: { cap_usd: 5, inflight: 4, per_call_usd: 0.1 },
    mailsort: { cap_usd: 5, inflight: 4, per_call_usd: 0.05 },
    flows: { cap_usd: 1, inflight: 2, per_call_usd: 0.02 },
    books: { cap_usd: 5, inflight: 8, per_call_usd: 0.02 },
    console: { cap_usd: 2, inflight: 2, per_call_usd: 0.5 },
  },
};
export const testBudget = parseBudget(declaredBudget);

/** Synthetic model names, an output schema and a cost seeder that the runtime tests share. */
export const generatePath = '/api/model/v1/generations:generate';
export const sol = 'gpt-6.1-sol';
export const api = 'openai/gpt-6.1-sol';
export const gemini = 'gemini-3.5-flash-lite';
export const bge = '@cf/baai/bge-m3';
export const schema = JSON.stringify({
  type: 'object',
  properties: { answer: { type: 'string' } },
  required: ['answer'],
  additionalProperties: false,
});

export async function seedCost(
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

/** What the runtime tests read of a status. */
export interface OpsAnswer {
  capabilities: string[];
  health: string;
  modes: Record<string, boolean>;
  last_backup_at: string | null;
  counters: Record<string, number>;
  signals: { code: string; metrics: Record<string, number> }[];
}
export type Harness = Awaited<ReturnType<typeof startHarness>>;

export interface UpstreamCall {
  path: string;
  body: Record<string, unknown>;
  caller: string | null;
  bearer: string | null;
  userAgent: string | null;
}

const issuer = 'https://synthetic.cloudflareaccess.com';
const audience = 'b'.repeat(64);
const ownerEmail = 'owner@example.test';
const signingKeys = testIssuer('synthetic-owner-key');

const script = workerBundler(build, root, {
  platform: 'browser',
  mainFields: [],
  conditions: ['workerd', 'worker', 'browser'],
}).bind(null, 'test/runtime/entry.ts');

export async function startHarness({
  ownerBypass = true,
  maintenance = false,
  anthropic = false,
  previousToken = '',
}: { ownerBypass?: boolean; maintenance?: boolean; anthropic?: boolean; previousToken?: string } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'model-router-runtime-'));
  const calls: UpstreamCall[] = [];
  const geminiOutputs: string[] = [];
  const executorOutputs: string[] = [];
  const openaiOutputs: string[] = [];
  const openaiReplies: { body: unknown; status?: number; headers?: Record<string, string> }[] = [];
  // Each entry is one streamed Claude response: its content blocks, sent whole the way server tool turns arrive.
  const claudeReplies: { content: Record<string, unknown>[]; stop?: string }[] = [];
  // Message Batches: each request of an ended batch answers the next queued result (a default success of its model when
  // none is queued), and a batch's results stay the same on every later read; a check answers in progress while
  // claudeBatch.running is above zero, counting it down. No call is answered before claudeBatch.held resolves.
  const claudeBatch = {
    results: [] as Record<string, unknown>[],
    running: 0,
    created: 0,
    cancelled: [] as string[],
    held: null as Promise<void> | null,
  };
  const openaiBatch = {
    outputLines: [] as Record<string, unknown>[],
    errorLines: [] as Record<string, unknown>[],
    running: 0,
    created: 0,
    files: 0,
    cancelled: [] as string[],
    terminalStatus: '' as '' | 'completed' | 'cancelled' | 'expired' | 'failed',
  };
  const openaiFiles = new Map<string, string>();
  const openaiBatchInputs = new Map<string, { id: string; model: string }[]>();
  const openaiBatchResolved = new Map<
    string,
    { status: string; outputFileId: string | null; errorFileId: string | null }
  >();
  const batchRequests = new Map<string, { id: string; model: string }[]>();
  const batchResults = new Map<string, string>();
  const conversations = new Map<string, string>();
  let generationFailureReason = '';
  let geminiDelayMs = 0;
  let executorDelayMs = 0;
  /** While set, the OpenAI API answers nothing until it settles. */
  let openaiHeld: Promise<void> | null = null;
  /** Ends the callers' requests that carry x-synthetic-cut, as a client that stops waiting does. */
  const cuts: (() => void)[] = [];
  /** Parses a synthetic upstream request's JSON object body (or records multipart upload metadata) and records the call. */
  async function recordCall(request: Request, url: URL): Promise<Record<string, unknown>> {
    const contentType = request.headers.get('content-type') ?? '';
    let data: Record<string, unknown> = {};
    if (request.method === 'POST' && contentType.includes('multipart/form-data')) {
      const form = await request.formData();
      const file = form.get('file');
      const content = typeof file === 'string' ? file : file instanceof Blob ? await file.text() : '';
      data = { purpose: form.get('purpose'), content };
    } else if (request.method === 'POST') {
      const text = await request.text();
      const body: unknown = text ? JSON.parse(text) : {};
      if (body === null || typeof body !== 'object' || Array.isArray(body))
        throw new Error('Synthetic body is not an object');
      data = body as Record<string, unknown>;
    }
    calls.push({
      path: url.pathname,
      body: data,
      caller: request.headers.get('x-inference-caller'),
      bearer: request.headers.get('authorization'),
      userAgent: request.headers.get('user-agent'),
    });
    return data;
  }
  function defaultOpenAIBatchLines(batchId: string): string {
    return (openaiBatchInputs.get(batchId) ?? [])
      .map((entry) =>
        JSON.stringify({
          id: `batch_req_${entry.id}`,
          custom_id: entry.id,
          response: {
            status_code: 200,
            body: {
              model: entry.model,
              status: 'completed',
              service_tier: 'batch',
              output: [
                {
                  type: 'message',
                  role: 'assistant',
                  content: [{ type: 'output_text', text: '{"answer":"synthetic openai batch result"}' }],
                },
              ],
              usage: {
                input_tokens: 1000,
                output_tokens: 100,
                total_tokens: 1100,
                input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
              },
            },
          },
          error: null,
        }),
      )
      .join('\n');
  }
  function resolveOpenAIBatch(batchId: string): {
    status: string;
    outputFileId: string | null;
    errorFileId: string | null;
  } {
    const existing = openaiBatchResolved.get(batchId);
    if (existing) return existing;
    const status = openaiBatch.terminalStatus || 'completed';
    openaiBatch.terminalStatus = '';
    const storeFile = (prefix: string, content: string) => {
      const id = `${prefix}_${String(++openaiBatch.files)}`;
      openaiFiles.set(id, content);
      return id;
    };
    const hasCustom = openaiBatch.outputLines.length > 0 || openaiBatch.errorLines.length > 0;
    const outputFileId =
      openaiBatch.outputLines.length > 0
        ? storeFile(
            'file_out',
            openaiBatch.outputLines
              .splice(0)
              .map((line) => JSON.stringify(line))
              .join('\n'),
          )
        : !hasCustom && status === 'completed'
          ? storeFile('file_out', defaultOpenAIBatchLines(batchId))
          : null;
    const errorFileId =
      openaiBatch.errorLines.length > 0
        ? storeFile(
            'file_err',
            openaiBatch.errorLines
              .splice(0)
              .map((line) => JSON.stringify(line))
              .join('\n'),
          )
        : null;
    const resolved = { status, outputFileId, errorFileId };
    openaiBatchResolved.set(batchId, resolved);
    return resolved;
  }
  function openaiBatches(url: URL, request: Request, data: Record<string, unknown>): Response | null {
    if (request.headers.get('authorization') !== 'Bearer synthetic-openai-key')
      return Response.json({ error: { code: 'invalid_api_key' } }, { status: 401 });
    if (url.pathname === '/v1/files' && request.method === 'POST') {
      const id = `file_in_${String(++openaiBatch.files)}`;
      openaiFiles.set(id, typeof data.content === 'string' ? data.content : '');
      return Response.json({ id, purpose: data.purpose });
    }
    const [, fileId] = /^\/v1\/files\/([^/]+)\/content$/.exec(url.pathname) ?? [];
    if (fileId && request.method === 'GET') {
      const content = openaiFiles.get(fileId);
      return content === undefined
        ? Response.json({ error: { code: 'not_found' } }, { status: 404 })
        : new Response(content, { headers: { 'content-type': 'application/jsonl' } });
    }
    const [, batchId, action] = /^\/v1\/batches(?:\/([^/]+))?(?:\/(cancel))?$/.exec(url.pathname) ?? [];
    if (url.pathname === '/v1/batches' && request.method === 'POST') {
      const created = `batch_openai_${String(++openaiBatch.created)}`;
      const inputId = typeof data.input_file_id === 'string' ? data.input_file_id : '';
      const input = openaiFiles.get(inputId) ?? '';
      const parsed = input
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { custom_id: string; body: { model: string } })
        .map((item) => ({ id: item.custom_id, model: item.body.model }));
      openaiBatchInputs.set(created, parsed);
      return Response.json({ id: created, status: 'validating', output_file_id: null, error_file_id: null });
    }
    if (batchId && action === 'cancel' && request.method === 'POST') {
      openaiBatch.cancelled.push(batchId);
      return Response.json({ id: batchId, status: 'cancelling', output_file_id: null, error_file_id: null });
    }
    if (batchId && request.method === 'GET') {
      if (openaiBatch.running > 0) {
        openaiBatch.running -= 1;
        return Response.json({ id: batchId, status: 'in_progress', output_file_id: null, error_file_id: null });
      }
      const resolved = resolveOpenAIBatch(batchId);
      return Response.json({
        id: batchId,
        status: resolved.status,
        output_file_id: resolved.outputFileId,
        error_file_id: resolved.errorFileId,
      });
    }
    return null;
  }
  function openai(url: URL, request: Request, data: Record<string, unknown>): Response {
    const batch = openaiBatches(url, request, data);
    if (batch !== null) return batch;
    if (
      url.pathname !== '/v1/responses' ||
      !['gpt-6-astra', 'gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-luna'].includes(String(data.model))
    )
      return Response.json({ error: { code: 'model_not_found' } }, { status: 404 });
    if (
      request.headers.get('authorization') !== 'Bearer synthetic-openai-key' ||
      data.store !== false ||
      data.stream !== false
    )
      return Response.json({ error: { code: 'invalid_request' } }, { status: 400 });
    const reply = openaiReplies.shift();
    if (reply)
      return Response.json(reply.body, {
        status: reply.status ?? 200,
        ...(reply.headers ? { headers: reply.headers } : {}),
      });
    return Response.json({
      model: data.model,
      status: 'completed',
      service_tier: 'default',
      output: [
        {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: openaiOutputs.shift() ?? '{"answer":"synthetic API result"}' }],
        },
      ],
      usage: {
        input_tokens: 100,
        output_tokens: 50,
        total_tokens: 150,
        input_tokens_details: { cached_tokens: 20, cache_write_tokens: 0 },
        output_tokens_details: { reasoning_tokens: 30 },
      },
    });
  }
  /** Message Batches calls, or null for a path the batch API does not answer. */
  function claudeBatches(url: URL, request: Request, data: Record<string, unknown>): Response | null {
    if (request.headers.get('authorization') !== 'Bearer synthetic-claude-key')
      return Response.json(
        { type: 'error', error: { type: 'authentication_error', message: 'synthetic' } },
        { status: 401 },
      );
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
    const [, id, action] = /^\/v1\/messages\/batches(?:\/([^/]+))?(?:\/(results|cancel))?$/.exec(url.pathname) ?? [];
    if (!id && request.method === 'POST') {
      const created = `msgbatch_${String(++claudeBatch.created)}`;
      batchRequests.set(
        created,
        (data.requests as { custom_id: string; params: { model: string } }[]).map((entry) => ({
          id: entry.custom_id,
          model: entry.params.model,
        })),
      );
      return Response.json(batch(created, 'in_progress'));
    }
    if (id && action === 'cancel') {
      claudeBatch.cancelled.push(id);
      return Response.json(batch(id, 'canceling'));
    }
    if (id && action === 'results') {
      const lines =
        batchResults.get(id) ??
        (batchRequests.get(id) ?? [])
          .map(
            (entry) =>
              `${JSON.stringify({
                custom_id: entry.id,
                result: claudeBatch.results.shift() ?? {
                  type: 'succeeded',
                  message: {
                    id: 'msg_synthetic',
                    type: 'message',
                    role: 'assistant',
                    model: entry.model,
                    content: [{ type: 'text', text: '{"answer":"synthetic batch result"}' }],
                    stop_reason: 'end_turn',
                    stop_sequence: null,
                    usage: {
                      input_tokens: 1000,
                      output_tokens: 100,
                      cache_creation_input_tokens: 0,
                      cache_read_input_tokens: 0,
                    },
                  },
                },
              })}\n`,
          )
          .join('');
      batchResults.set(id, lines);
      return new Response(lines, { headers: { 'content-type': 'application/binary' } });
    }
    if (id) {
      if (claudeBatch.running > 0) {
        claudeBatch.running -= 1;
        return Response.json(batch(id, 'in_progress'));
      }
      return Response.json(batch(id, 'ended'));
    }
    return null;
  }
  function claude(url: URL, request: Request, data: Record<string, unknown>): Response {
    if (url.pathname !== '/v1/messages' || request.headers.get('authorization') !== 'Bearer synthetic-claude-key')
      return Response.json(
        { type: 'error', error: { type: 'invalid_request_error', message: 'synthetic' } },
        { status: 400 },
      );
    const reply = claudeReplies.shift() ?? {
      content: [{ type: 'text', text: '{"answer":"synthetic Claude result"}' }],
    };
    // The private callers' short calls are not streamed: one whole message.
    if (data.stream !== true)
      return Response.json({
        id: 'msg_synthetic',
        type: 'message',
        role: 'assistant',
        model: data.model,
        content: reply.content,
        stop_reason: reply.stop ?? 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 1000, output_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      });
    const sse = (type: string, value: unknown) =>
      `event: ${type}\ndata: ${JSON.stringify({ type, ...(value as object) })}\n\n`;
    const chunks = [
      sse('message_start', {
        message: {
          id: 'msg_synthetic',
          type: 'message',
          role: 'assistant',
          model: data.model,
          content: [],
          stop_reason: null,
          usage: { input_tokens: 1000, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
        },
      }),
    ];
    reply.content.forEach((block, index) => {
      chunks.push(sse('content_block_start', { index, content_block: block }), sse('content_block_stop', { index }));
    });
    chunks.push(
      sse('message_delta', {
        delta: { stop_reason: reply.stop ?? 'end_turn', stop_sequence: null },
        usage: { output_tokens: 100 },
      }),
      sse('message_stop', {}),
    );
    return new Response(chunks.join(''), { headers: { 'content-type': 'text/event-stream' } });
  }
  async function gemini(): Promise<Response> {
    const delay = geminiDelayMs;
    geminiDelayMs = 0;
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    return Response.json({
      modelVersion: 'gemini-3.5-flash-lite',
      candidates: [
        { finishReason: 'STOP', content: { parts: [{ text: geminiOutputs.shift() ?? '{"answer":"synthetic"}' }] } },
      ],
      usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 4, totalTokenCount: 16 },
    });
  }
  async function executor(url: URL, request: Request, data: Record<string, unknown>): Promise<Response> {
    if (url.pathname.endsWith('generations:generate')) {
      const delay = executorDelayMs;
      executorDelayMs = 0;
      if (delay) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, delay);
          request.signal.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
      }
      if (generationFailureReason) {
        const reason = generationFailureReason;
        generationFailureReason = '';
        return Response.json(
          {
            error: {
              code: 503,
              status: 'UNAVAILABLE',
              message: 'Synthetic unavailable',
              details: [
                { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason, domain: 'modelrouter.inference.v1' },
              ],
            },
          },
          { status: 503 },
        );
      }
      const output = {
        name: `requests/${crypto.randomUUID()}`,
        model: 'gpt-6.1-sol',
        output: executorOutputs.shift() ?? '{"answer":"synthetic executor result"}',
        usage: { available: true, input_tokens: 14, output_tokens: 5, billing_kind: 'subscription' },
        ...(data.conversation
          ? { observations: { searched: true, opened_urls: ['https://example.test/synthetic-research-evidence'] } }
          : {}),
      };
      return new Response(
        `event: ready\ndata: {}\n\nevent: heartbeat\ndata: {}\n\nevent: result\ndata: ${JSON.stringify(output)}\n\n`,
        { headers: { 'content-type': 'text/event-stream' } },
      );
    }
    if (url.pathname.endsWith('/conversations')) {
      const conversation = data;
      const name = String(conversation.name);
      conversations.set(name, 'open');
      return Response.json({});
    }
    const name = url.pathname.replace('/api/codex/v1/model/', '').replace(/:close$/, '');
    if (url.pathname.endsWith(':close')) conversations.set(name, 'closed');
    return Response.json({});
  }
  async function outbound(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.href === `${issuer}/cdn-cgi/access/certs`) return Response.json((await signingKeys).jwks);
    const data = await recordCall(request, url);
    if (url.hostname === 'api.openai.com') {
      await openaiHeld;
      return openai(url, request, data);
    }
    if (url.hostname === 'api.anthropic.com' && url.pathname.startsWith('/v1/messages/batches')) {
      await claudeBatch.held;
      const answer = claudeBatches(url, request, data);
      if (answer !== null) return answer;
    }
    if (url.hostname === 'api.anthropic.com') return claude(url, request, data);
    if (url.hostname === 'generativelanguage.googleapis.com') return await gemini();
    if (url.hostname !== 'executor.example.test')
      return new Response('Synthetic external request denied', { status: 599 });
    return await executor(url, request, data);
  }
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      host: '127.0.0.1',
      port: 0,
      resourcePersistencePath: directory,
      workers: [
        {
          name: 'model-router',
          script: await script(),
          modules: true,
          compatibilityDate: '2026-12-16',
          d1Databases: { DB: 'model-router-synthetic' },
          r2Buckets: { REQUEST_BODIES: 'router-synthetic-bodies', BACKUPS: 'router-synthetic-backups' },
          durableObjects: { ENGINE: { className: 'RouterEngine', useSQLite: true } },
          bindings: {
            DEV_AUTH_BYPASS: ownerBypass ? 'true' : 'false',
            MAINTENANCE_MODE: String(maintenance),
            ACCESS_OWNER: ownerEmail,
            ACCESS_ISSUER: issuer,
            ACCESS_AUDIENCE: audience,
            PUBLIC_HOST: 'models.example.test',
            CODEX_EXECUTOR_ORIGIN: 'https://executor.example.test',
            CODEX_ACCESS_CLIENT_ID: 'synthetic-access-id',
            CODEX_ACCESS_CLIENT_SECRET: 'synthetic-access-secret',
            GEMINI_API_KEY: 'synthetic-gemini-key',
            ...(anthropic ? { ANTHROPIC_API_KEY: 'synthetic-claude-key' } : {}),
            OPENAI_API_KEY: 'synthetic-openai-key',
            MODEL_ROUTER_NEWSLETTER_TOKEN: machineToken,
            ...(previousToken ? { MODEL_ROUTER_NEWSLETTER_TOKEN_PREVIOUS: previousToken } : {}),
          },
          serviceBindings: {
            ASSETS: () => new Response('Synthetic private assets'),
            AI: { name: 'workers-ai-fixture', entrypoint: 'AiBinding' },
          },
          outboundService: outbound,
        },
        {
          name: 'workers-ai-fixture',
          modules: true,
          compatibilityDate: '2026-12-16',
          script: `import { WorkerEntrypoint } from 'cloudflare:workers'; export class AiBinding extends WorkerEntrypoint { async run(_model, input) { return { data: (input.text ?? []).map((_, index) => Array(1024).fill(index + 1)) }; } } export default { fetch() { return new Response(null, { status: 404 }); } };`,
        },
        {
          name: 'router-ops-probe',
          modules: true,
          compatibilityDate: '2026-12-16',
          // Home's view: status, setGuard, runOp/getOpRun and listSettings through the real Ops service binding.
          script: `export default {async fetch(request,env){try{const path=new URL(request.url).pathname;const body=request.method==='POST'?await request.json():null;return Response.json(path==='/guard'?await env.OPS.setGuard(body):path==='/run-op'?await env.OPS.runOp(body):path==='/op-run'?await env.OPS.getOpRun(body.run_id):path==='/settings'?await env.OPS.listSettings({}):await env.OPS.status())}catch(error){return Response.json({error:error.message},{status:400})}}}`,
          serviceBindings: { OPS: { name: 'model-router', entrypoint: 'Ops' } },
        },
        ...['todofy', 'mailsort', 'books', 'flows', 'private-app', 'private-jobs', 'unknown'].map((app) => ({
          name: `caller-${app}`,
          modules: true,
          compatibilityDate: '2026-12-16',
          script: `export default {async fetch(request,env){if(!request.headers.has('x-synthetic-cut'))return env.MODEL.fetch(request);const caller=new AbortController();const cut=env.CUT.fetch('http://cut.test/').then(()=>caller.abort());try{return await env.MODEL.fetch(request,{signal:caller.signal})}catch{await cut;return new Response(null,{status:499})}}}`,
          serviceBindings: {
            MODEL: { name: 'model-router', entrypoint: 'Inference', props: { app } },
            CUT: () =>
              new Promise<Response>((resolve) => {
                cuts.push(() => {
                  resolve(new Response(null));
                });
              }),
          },
        })),
      ],
    }),
  );
  await mf.ready;
  const db = await mf.getD1Database('DB', 'model-router');
  const bucket = await mf.getR2Bucket('REQUEST_BODIES', 'model-router');
  const backups = await mf.getR2Bucket('BACKUPS', 'model-router');
  await applyMigrations(db, join(root, '../migrations'));
  await db.prepare("UPDATE settings SET body = ? WHERE name = 'budget'").bind(JSON.stringify(declaredBudget)).run();
  async function send(call: HttpCall) {
    return readAtOnce(
      mf.dispatchFetch(origin + call.url, {
        method: call.httpMethod,
        headers: { 'content-type': 'application/json', origin, 'x-csrf-token': '1' },
        ...(call.body === undefined ? {} : { body: call.body }),
      }),
    );
  }
  const owner = createHttpClient(ConsoleService, send);
  const models = createHttpClient(ModelService, send);
  const newsletter = createHttpClient(ModelService, (call) =>
    readAtOnce(
      mf.dispatchFetch(origin + call.url, {
        method: call.httpMethod,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${machineToken}` },
        ...(call.body === undefined ? {} : { body: call.body }),
      }),
    ),
  );
  const forCaller = (app: string) =>
    createHttpClient(ModelService, async (call) => {
      const worker = await mf.getWorker(`caller-${app}`);
      return readAtOnce(
        worker.fetch(origin + call.url, {
          method: call.httpMethod,
          headers: { 'content-type': 'application/json' },
          ...(call.body === undefined ? {} : { body: call.body }),
        }),
      );
    });
  async function caller(app: string, path: string, body?: unknown, extraHeaders?: Record<string, string>) {
    const worker = await mf.getWorker(`caller-${app}`);
    return readAtOnce(
      worker.fetch(origin + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { 'content-type': 'application/json', ...extraHeaders },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  }
  /** One of entry.ts's hooks: its answer, or null when it gives none. */
  async function hook(name: string, body: Record<string, number> = {}): Promise<unknown> {
    const response = await mf.dispatchFetch(`${origin}/__test/${name}`, { method: 'POST', body: JSON.stringify(body) });
    if (!response.ok) throw new Error(`synthetic_hook_${name}_${String(response.status)}`);
    return response.status === 204 ? null : await response.json();
  }
  /** Home's calls through the probe's Ops binding: the HTTP status and the decoded answer. */
  async function ops(path: string, body?: unknown): Promise<{ status: number; body: unknown }> {
    const probe = await mf.getWorker('router-ops-probe');
    const response = await probe.fetch(
      origin + path,
      body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) },
    );
    return { status: response.status, body: await response.json() };
  }
  const status = async () => (await ops('/')).body as OpsAnswer;
  async function ownerToken() {
    return (await signingKeys).sign(accessClaims(issuer, audience, ownerEmail));
  }
  return {
    ownerToken,
    mf,
    db,
    bucket,
    backups,
    owner,
    models,
    newsletter,
    forCaller,
    calls,
    geminiOutputs,
    executorOutputs,
    openaiOutputs,
    openaiReplies,
    claudeReplies,
    claudeBatch,
    openaiBatch,
    failNextGeneration(reason: string) {
      generationFailureReason = reason;
    },
    delayNextGemini(ms: number) {
      geminiDelayMs = ms;
    },
    delayNextExecutor(ms: number) {
      executorDelayMs = ms;
    },
    /** Holds every OpenAI API answer until the returned function is called. */
    holdOpenAI(): () => void {
      let release = (): void => undefined;
      openaiHeld = new Promise((resolve) => {
        release = () => {
          openaiHeld = null;
          resolve();
        };
      });
      return release;
    },
    /** Ends every request sent with the x-synthetic-cut header and not answered yet; its caller gets a 499. */
    cutCallers(): void {
      for (const cut of cuts.splice(0)) cut();
    },
    caller,
    hook,
    ops,
    status,
    async dispose() {
      await mf.dispose();
      await rm(directory, { recursive: true, force: true });
    },
  };
}
