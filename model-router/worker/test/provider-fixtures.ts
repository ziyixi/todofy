/** Synthetic requests, contexts and Claude messages shared by the provider adapter tests. */
import { create } from '@ziyixi/proto/protobuf';
import { GenerateRequestSchema, type GenerateRequest } from '@ziyixi/proto/modelrouter/inference/v1/inference_pb';
import { vi } from 'vitest';
import type { ProviderContext } from '../src/types.ts';
import { routeFor } from '../src/catalog.ts';

export const schema = {
  type: 'array',
  items: {
    type: 'object',
    properties: { value: { type: 'string' } },
    required: ['value'],
    additionalProperties: false,
  },
};

export function config(value: Partial<Omit<GenerateRequest, '$typeName'>> = {}): GenerateRequest {
  return create(GenerateRequestSchema, { model: 'claude-opus-5-5', ...value });
}

export function context(
  provider: 'anthropic' | 'gemini' | 'workers_ai',
  fetcher: typeof fetch = vi.fn(),
): ProviderContext {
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

export function claudeMessage(stop = 'end_turn') {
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

export function event(type: string, value: unknown): string {
  return `event: ${type}\ndata: ${JSON.stringify(value)}\n\n`;
}

export function createInstruction(text: string, cache = false): GenerateRequest['instructions'][number] {
  return { $typeName: 'modelrouter.inference.v1.Instruction', text, cache };
}
