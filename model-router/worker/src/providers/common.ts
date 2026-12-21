import type { GenerateRequest } from '@ziyixi/proto/modelrouter/inference/v1/inference_pb';
import type { ProviderContext, ProviderResult } from '../types.ts';
import { secretFor } from '../catalog.ts';
import { record } from './usage.ts';

/** One standalone generation of a private caller's batch: the caller's ID for it (custom_id) and its request. */
export interface BatchEntry {
  id: string;
  request: GenerateRequest;
}
/** An ended entry of a private caller's batch: its ID and its result. */
export interface BatchEntryResult {
  id: string;
  result: ProviderResult;
}
/** A provider error carried by a failed batch control call or batch entry. */
export type BatchCallError = NonNullable<ProviderResult['error']>;

export function apiKey(context: ProviderContext, provider: 'OPENAI' | 'ANTHROPIC' | 'GEMINI'): string | null {
  const providers = { OPENAI: 'openai', ANTHROPIC: 'anthropic', GEMINI: 'gemini' } as const;
  return secretFor(context.env, providers[provider]) || null;
}

export function providerStatus(
  code: number,
  message: string,
  reason?: string,
  retryAfterSeconds = 0,
): { code: number; message: string; reason: string; retryAfterSeconds: number } {
  const reasons: Record<number, string> = {
    1: 'MODEL_CANCELLED',
    3: 'MODEL_INVALID_REQUEST',
    4: 'MODEL_TIMEOUT',
    7: 'MODEL_AUTH',
    8: 'MODEL_QUOTA',
    9: 'MODEL_NOT_CONFIGURED',
    13: 'MODEL_INVALID_ANSWER',
    14: 'MODEL_UNAVAILABLE',
  };
  return { code, message, reason: reason ?? reasons[code] ?? 'MODEL_UNAVAILABLE', retryAfterSeconds };
}

/** The engine deadline and AbortSignal.timeout abort with a TimeoutError; any other abort is a caller cancellation. */
export function timedOut(signal: AbortSignal): boolean {
  const reason: unknown = signal.reason;
  return typeof reason === 'object' && reason !== null && (reason as { name?: unknown }).name === 'TimeoutError';
}

/** A provider status code and message before they become a full provider status. */
export interface StatusCode {
  code: number;
  message: string;
}

/** Code 4 when the deadline stopped the caller's signal, code 1 when the caller cancelled it, and null while it runs. */
export function stoppedStatus(signal: AbortSignal, timeout: string, cancelled: string): StatusCode | null {
  if (!signal.aborted) return null;
  return timedOut(signal) ? { code: 4, message: timeout } : { code: 1, message: cancelled };
}

/** True when a model request asks for an effort the route lacks or an output token limit outside 0 to max. */
export function unsupportedParameters(
  request: { effort: string; maxOutputTokens: number },
  efforts: readonly string[],
  maxOutputTokens: number,
): boolean {
  return (
    (request.effort !== '' && !efforts.includes(request.effort)) ||
    !Number.isInteger(request.maxOutputTokens) ||
    request.maxOutputTokens < 0 ||
    request.maxOutputTokens > maxOutputTokens
  );
}

/** The messages a provider reports when its fetch or response read throws. */
export interface CallFailureMessages {
  timeout: string;
  cancelled: string;
  invalid: string;
  connection: string;
}

/** Sorts an error thrown by a provider's fetch or response read into a stop, a timeout, a bad answer or a lost connection. */
export function callFailure(
  error: unknown,
  signals: { caller: AbortSignal; deadline: AbortSignal },
  messages: CallFailureMessages,
): StatusCode {
  const stopped = stoppedStatus(signals.caller, messages.timeout, messages.cancelled);
  if (stopped !== null) return stopped;
  if (signals.deadline.aborted) return { code: 4, message: messages.timeout };
  const invalid =
    error instanceof SyntaxError ||
    (error instanceof Error && ['provider_empty_response', 'provider_response_too_large'].includes(error.message));
  return invalid ? { code: 13, message: messages.invalid } : { code: 14, message: messages.connection };
}

/** Providers bill nothing for a request they refuse with a 4xx before generating; 408 and 5xx stay unknown. */
export function refusedBeforeGeneration(status: number): boolean {
  return status >= 400 && status < 500 && status !== 408;
}

/** Delta seconds or HTTP-date, with the caller's existing one-day backoff ceiling. */
export function parseRetryAfter(value: string | null, nowMs = Date.now()): number {
  const text = (value ?? '').trim();
  const seconds = /^[+-]?\d+$/.test(text) ? Number(text) : (Date.parse(text) - nowMs) / 1000;
  return Number.isNaN(seconds) ? 0 : Math.max(0, Math.min(86_400, Math.ceil(seconds)));
}

export function httpError(provider: string, status: number, headers?: Headers): ReturnType<typeof providerStatus> {
  const code =
    status === 401 || status === 403
      ? 7
      : status === 429
        ? 8
        : status === 408
          ? 4
          : status >= 500 || status === 409
            ? 14
            : [400, 413, 422].includes(status)
              ? 3
              : 9;
  return providerStatus(
    code,
    `${provider}_http_${String(status)}`,
    status === 429 ? 'MODEL_RATE_LIMIT' : undefined,
    parseRetryAfter(headers?.get('retry-after') ?? null),
  );
}

export function parseSchema(value: string): Record<string, unknown> | null {
  if (value === '') return null;
  const parsed = record(JSON.parse(value));
  if (parsed === null) throw new Error('output_schema_invalid');
  return parsed;
}

export function deadlineSignal(context: ProviderContext, capMs = 840_000): { signal: AbortSignal; clear: () => void } {
  const controller = new AbortController();
  const abort = (): void => {
    controller.abort(context.signal.reason);
  };
  if (context.signal.aborted) abort();
  else context.signal.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(
    () => {
      controller.abort(new Error('provider_deadline'));
    },
    Math.max(0, Math.min(capMs, context.deadlineMs - Date.now())),
  );
  return {
    signal: controller.signal,
    clear: () => {
      clearTimeout(timer);
      context.signal.removeEventListener('abort', abort);
    },
  };
}

/** Cap responses before decoding; provider error bodies are never retained or logged. */
export async function readText(response: Response, maxBytes = 4 * 1024 * 1024): Promise<string> {
  const reader = response.body?.getReader() as ReadableStreamDefaultReader<Uint8Array> | undefined;
  if (reader === undefined) throw new Error('provider_empty_response');
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (let part = await reader.read(); !part.done; part = await reader.read()) {
      size += part.value.byteLength;
      if (size > maxBytes) throw new Error('provider_response_too_large');
      chunks.push(part.value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

/** Cap responses before JSON parsing; provider error bodies are never retained or logged. */
export async function readJson(response: Response, maxBytes = 4 * 1024 * 1024): Promise<unknown> {
  return JSON.parse(await readText(response, maxBytes)) as unknown;
}
