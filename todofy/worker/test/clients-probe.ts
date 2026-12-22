/**
 * Test-only Worker that calls the upstream clients and the body reader directly (never shipped).
 */
import { readCapped } from '@ziyixi/proto/read-capped';
import { WorkerEntrypoint } from 'cloudflare:workers';
import type { Env } from '../src/env.ts';
import { generate } from '../src/runtime/model.ts';
import { nowMs } from '../src/runtime/util.ts';

function overlayEnv(env: Env, overrides: Record<string, unknown>): Env {
  return new Proxy(env, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && Object.hasOwn(overrides, prop)) return overrides[prop];
      return Reflect.get(target, prop, receiver) as unknown;
    },
  });
}

async function readFromStub(chunk: number, chunks: number, limit: number): Promise<Record<string, unknown>> {
  let pulled = 0;
  let cancelled = false;
  const piece = new Uint8Array(chunk).fill(0x78);
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (pulled === chunks) {
          controller.close();
          return;
        }
        pulled += 1;
        controller.enqueue(piece);
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  const body = await readCapped(stream, limit);
  return { size: body === null ? null : body.byteLength, pulled, cancelled };
}

interface ProbeArgs {
  readonly vars?: Record<string, unknown>;
  readonly system?: string;
  readonly user?: string;
  readonly budget_ms?: number;
  readonly response_schema?: Record<string, unknown> | null;
  readonly preface?: string;
  readonly model?: string;
  readonly fallback_models?: readonly string[];
  readonly chunk?: number;
  readonly chunks?: number;
  readonly limit?: number;
}

export default class Default extends WorkerEntrypoint<Env> {
  override async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === '/health') return new Response('ok');
    const args = await request.json<ProbeArgs>();
    const env = overlayEnv(this.env, args.vars ?? {});
    const started = nowMs();
    let data: Record<string, unknown>;
    if (path === '/model') {
      const result = await generate(env, {
        system: args.system ?? '',
        user: args.user ?? '',
        deadlineMs: started + (args.budget_ms ?? 0),
        responseSchema: args.response_schema ?? null,
        preface: args.preface ?? '',
        model: args.model ?? 'gemini-3.5-flash-lite',
        fallbackModels: args.fallback_models ?? [],
      });
      data = {
        ok: result.verdict.ok,
        code: result.verdict.code,
        retry_after: result.verdict.retryAfter,
        text: result.text,
        model: result.model,
        tokens: result.tokens,
        prompt_tokens: result.promptTokens,
        attempts: result.attempts,
        usage_available: result.usageAvailable,
      };
    } else if (path === '/read-capped') {
      data = await readFromStub(args.chunk ?? 0, args.chunks ?? 0, args.limit ?? 0);
    } else {
      return new Response('not found', { status: 404 });
    }
    data['elapsed_ms'] = nowMs() - started;
    return new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json' } });
  }
}
