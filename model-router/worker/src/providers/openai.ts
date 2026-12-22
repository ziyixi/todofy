/** Stateless, non-streaming OpenAI Responses API and Batch API (half token price, 24h window). */
import type { GenerateRequest } from '@ziyixi/proto/modelrouter/inference/v1/inference_pb';
import type { ProviderContext, ProviderResult } from '../types.ts';
import {
  apiKey,
  callFailure,
  deadlineSignal,
  httpError,
  parseSchema,
  providerStatus,
  readJson,
  readText,
  refusedBeforeGeneration,
  stoppedStatus,
  unsupportedParameters,
  type BatchCallError,
  type BatchEntry,
  type BatchEntryResult,
  type CallFailureMessages,
} from './common.ts';
import { openaiUsage, record, unknownUsage, zeroUsage } from './usage.ts';

const OPENAI_ORIGIN = 'https://api.openai.com';
/** Bounded size for an OpenAI Batch output or error JSONL file (up to 100 entries). */
const BATCH_RESULTS_MAX_BYTES = 24 * 1024 * 1024;
const BATCH_ACTIVE_STATUSES: ReadonlySet<string> = new Set(['validating', 'in_progress', 'finalizing', 'cancelling']);
const BATCH_TERMINAL_STATUSES: ReadonlySet<string> = new Set(['completed', 'failed', 'expired', 'cancelled']);

export type OpenAIBatchTerminalStatus = 'completed' | 'failed' | 'expired' | 'cancelled';

function emptyResult(usage = unknownUsage()): ProviderResult {
  return {
    output: '',
    reportedModel: '',
    usage,
    observations: { searched: false, openedUrls: [] },
  };
}

function responseError(value: unknown, status: number, headers?: Headers): ReturnType<typeof providerStatus> {
  const error = record(value);
  const code = error?.['code'] ?? error?.['type'];
  if (
    typeof code === 'string' &&
    [
      'credit_balance_exhausted',
      'insufficient_quota',
      'organization_spend_limit_exceeded',
      'project_spend_limit_exceeded',
      'organization_usage_limit_exceeded',
      'usage_limit_exceeded',
    ].includes(code)
  )
    return providerStatus(8, 'openai_spend_limit', 'MODEL_SPEND_LIMIT');
  if (code === 'content_filter' || code === 'safety_violation')
    return providerStatus(9, 'openai_refused', 'MODEL_REFUSED');
  if (code === 'rate_limit_exceeded') return httpError('openai', 429, headers);
  return httpError('openai', status, headers);
}

function outputText(value: Record<string, unknown>): { text: string; refused: boolean; valid: boolean } {
  let text = '';
  let refused = false;
  if (!Array.isArray(value['output'])) return { text, refused, valid: false };
  for (const item of value['output']) {
    const message = record(item);
    if (message?.['type'] === 'reasoning') continue;
    if (message?.['type'] !== 'message' || message['role'] !== 'assistant' || !Array.isArray(message['content']))
      return { text, refused, valid: false };
    for (const content of message['content']) {
      const part = record(content);
      if (part?.['type'] === 'refusal') refused = true;
      else if (part?.['type'] === 'output_text' && typeof part['text'] === 'string') text += part['text'];
      else return { text, refused, valid: false };
    }
  }
  return { text, refused, valid: true };
}

const CALL_FAILURES: CallFailureMessages = {
  timeout: 'openai_timeout',
  cancelled: 'openai_cancelled',
  invalid: 'openai_invalid_response',
  connection: 'openai_connection',
};

// No retention override: Responses uses the documented 30-minute cache write default.
const REQUESTED_BILLING = { serviceTier: 'default', cacheWriteTtl: '30m' } as const;

/** The input: the text alone, or one message of the text and the pictures. */
function openaiInput({ input, pictures }: GenerateRequest): unknown {
  if (pictures.length === 0) return input;
  const images = pictures.map(({ mimeType, dataBase64 }) => ({
    type: 'input_image',
    image_url: `data:${mimeType};base64,${dataBase64}`,
    // The most a picture may count for is pictures.ts PICTURE_TOKENS_MAX, whose OpenAI figure holds for this detail only.
    detail: 'high',
  }));
  return [{ role: 'user', content: [{ type: 'input_text', text: input }, ...images] }];
}

function openaiPayload(
  request: GenerateRequest,
  model: string,
  schema: Record<string, unknown> | null,
  batch: boolean,
): Record<string, unknown> {
  return {
    model,
    input: openaiInput(request),
    store: false,
    ...(batch ? {} : { stream: false, service_tier: REQUESTED_BILLING.serviceTier }),
    ...(request.instructions.length
      ? { instructions: request.instructions.map((block) => block.text).join('\n\n') }
      : {}),
    ...(request.effort ? { reasoning: { effort: request.effort } } : {}),
    ...(request.maxOutputTokens ? { max_output_tokens: request.maxOutputTokens } : {}),
    ...(schema === null
      ? {}
      : { text: { format: { type: 'json_schema', name: 'router_output', strict: true, schema } } }),
  };
}

function openaiBody(request: GenerateRequest, model: string, schema: Record<string, unknown> | null): string {
  return JSON.stringify(openaiPayload(request, model, schema, false));
}

/** A non-2xx answer keeps any usage OpenAI reports; a refusal before generation without usage bills nothing. */
async function httpFailure(response: Response, base: ProviderResult): Promise<ProviderResult> {
  const value = record(await readJson(response, 65_536).catch(() => null));
  const reportedModel = typeof value?.['model'] === 'string' ? value['model'] : '';
  const usage = value?.['usage']
    ? openaiUsage(value['usage'], reportedModel, value['service_tier'], REQUESTED_BILLING)
    : refusedBeforeGeneration(response.status)
      ? zeroUsage()
      : unknownUsage();
  return { ...base, reportedModel, usage, error: responseError(value?.['error'], response.status, response.headers) };
}

/** Reads the model, usage, status and output text of a parsed Responses answer. */
function answerResult(value: Record<string, unknown>, base: ProviderResult, batch = false): ProviderResult {
  const reportedModel = typeof value['model'] === 'string' ? value['model'] : '';
  const answered: ProviderResult = {
    ...base,
    reportedModel,
    usage: openaiUsage(value['usage'], reportedModel, value['service_tier'], REQUESTED_BILLING, batch),
  };
  const output = outputText(value);
  const incomplete = record(value['incomplete_details'])?.['reason'];
  if (output.refused || incomplete === 'content_filter')
    return { ...answered, error: providerStatus(9, 'openai_refused', 'MODEL_REFUSED') };
  if (value['error']) return { ...answered, error: responseError(value['error'], 500) };
  if (value['status'] === 'incomplete' && incomplete === 'max_output_tokens')
    return { ...answered, error: providerStatus(13, 'openai_output_limit', 'MODEL_OUTPUT_LIMIT') };
  if (value['status'] !== 'completed') return { ...answered, error: providerStatus(13, 'openai_incomplete') };
  if (!output.valid || !output.text.trim())
    return { ...answered, error: providerStatus(13, 'openai_invalid_response') };
  return { ...answered, output: output.text, contributingModels: reportedModel ? [reportedModel] : [] };
}

export async function generateOpenAI(request: GenerateRequest, context: ProviderContext): Promise<ProviderResult> {
  const base = emptyResult();
  const fail = (code: number, message: string): ProviderResult => ({ ...base, error: providerStatus(code, message) });
  if (unsupportedParameters(request, context.route.efforts, 64_000)) return fail(3, 'openai_unsupported_parameters');
  const key = apiKey(context, 'OPENAI');
  if (key === null) return fail(9, 'openai_not_configured');
  let schema: Record<string, unknown> | null;
  try {
    schema = parseSchema(request.outputSchemaJson);
  } catch {
    return fail(3, 'output_schema_invalid');
  }
  const stopped = stoppedStatus(context.signal, 'openai_deadline', 'openai_cancelled');
  if (stopped !== null) return fail(stopped.code, stopped.message);
  if (context.deadlineMs <= Date.now()) return fail(4, 'openai_deadline');
  const deadline = deadlineSignal(context);
  try {
    const response = await context.fetcher(`${OPENAI_ORIGIN}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      signal: deadline.signal,
      redirect: 'manual',
      body: openaiBody(request, context.route.upstreamModel, schema),
    });
    if (!response.ok) return await httpFailure(response, base);
    const value = record(await readJson(response));
    if (value === null) return fail(13, 'openai_invalid_response');
    return answerResult(value, base);
  } catch (error) {
    const failure = callFailure(error, { caller: context.signal, deadline: deadline.signal }, CALL_FAILURES);
    return fail(failure.code, failure.message);
  } finally {
    deadline.clear();
  }
}

function batchPreflight(context: ProviderContext): { key: string } | { error: BatchCallError } {
  const key = apiKey(context, 'OPENAI');
  if (key === null) return { error: providerStatus(9, 'openai_not_configured') };
  const stopped = stoppedStatus(context.signal, 'openai_deadline', 'openai_cancelled');
  if (stopped !== null) return { error: providerStatus(stopped.code, stopped.message) };
  if (context.deadlineMs <= Date.now()) return { error: providerStatus(4, 'openai_deadline') };
  return { key };
}

async function batchHttpError(response: Response): Promise<BatchCallError> {
  const value = record(await readJson(response, 65_536).catch(() => null));
  return responseError(value?.['error'], response.status, response.headers);
}

function batchCallFailure(error: unknown, context: ProviderContext, deadline: AbortSignal): BatchCallError {
  const failure = callFailure(error, { caller: context.signal, deadline }, CALL_FAILURES);
  return providerStatus(failure.code, failure.message);
}

async function fetchOpenAIJson(
  context: ProviderContext,
  signal: AbortSignal,
  path: string,
  init: RequestInit,
): Promise<{ data: Record<string, unknown> } | { error: BatchCallError }> {
  try {
    const response = await context.fetcher(`${OPENAI_ORIGIN}${path}`, { ...init, signal, redirect: 'manual' });
    if (!response.ok) return { error: await batchHttpError(response) };
    const data = record(await readJson(response));
    if (data === null) return { error: providerStatus(13, 'openai_invalid_response') };
    return { data };
  } catch (error) {
    return { error: batchCallFailure(error, context, signal) };
  }
}

function encodeBatchEntry(entry: BatchEntry, context: ProviderContext): { line: string } | { error: BatchCallError } {
  if (unsupportedParameters(entry.request, context.route.efforts, 64_000))
    return { error: providerStatus(3, 'openai_unsupported_parameters') };
  let schema: Record<string, unknown> | null;
  try {
    schema = parseSchema(entry.request.outputSchemaJson);
  } catch {
    return { error: providerStatus(3, 'output_schema_invalid') };
  }
  const body = openaiPayload(entry.request, context.route.upstreamModel, schema, true);
  return { line: JSON.stringify({ custom_id: entry.id, method: 'POST', url: '/v1/responses', body }) };
}

/**
 * Submits a private caller's standalone OpenAI Responses requests as one Batch API job: uploads the JSONL input file
 * (`purpose=batch`) and creates a 24-hour `/v1/responses` batch, returning its provider batch ID or failure.
 */
export async function submitOpenAIEntries(
  entries: BatchEntry[],
  context: ProviderContext,
): Promise<{ batchId: string } | { error: BatchCallError }> {
  const preflight = batchPreflight(context);
  if ('error' in preflight) return preflight;
  const lines: string[] = [];
  for (const entry of entries) {
    const encoded = encodeBatchEntry(entry, context);
    if ('error' in encoded) return encoded;
    lines.push(encoded.line);
  }
  const form = new FormData();
  form.set('purpose', 'batch');
  form.set('file', new Blob([lines.join('\n')], { type: 'application/jsonl' }), 'batch.jsonl');
  const deadline = deadlineSignal(context);
  try {
    const uploaded = await fetchOpenAIJson(context, deadline.signal, '/v1/files', {
      method: 'POST',
      headers: { authorization: `Bearer ${preflight.key}` },
      body: form,
    });
    if ('error' in uploaded) return uploaded;
    const fileId = uploaded.data['id'];
    if (typeof fileId !== 'string' || !fileId) return { error: providerStatus(13, 'openai_invalid_response') };
    const created = await fetchOpenAIJson(context, deadline.signal, '/v1/batches', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${preflight.key}` },
      body: JSON.stringify({ input_file_id: fileId, endpoint: '/v1/responses', completion_window: '24h' }),
    });
    if ('error' in created) return created;
    const batchId = created.data['id'];
    if (typeof batchId !== 'string' || !batchId) return { error: providerStatus(13, 'openai_invalid_response') };
    return { batchId };
  } finally {
    deadline.clear();
  }
}

function batchLineResult(line: Record<string, unknown>): ProviderResult {
  const response = record(line['response']);
  if (response !== null) {
    const status = response['status_code'];
    const body = record(response['body']);
    if (typeof status === 'number' && status >= 200 && status < 300 && body !== null)
      return answerResult(body, emptyResult(), true);
    const reportedModel = typeof body?.['model'] === 'string' ? body['model'] : '';
    const usage = body?.['usage']
      ? openaiUsage(body['usage'], reportedModel, body['service_tier'], REQUESTED_BILLING, true)
      : zeroUsage();
    const httpStatus = typeof status === 'number' && status >= 400 && status < 600 ? status : 500;
    return { ...emptyResult(usage), reportedModel, error: responseError(body?.['error'], httpStatus) };
  }
  const err = record(line['error']);
  if (err !== null) {
    const error = err['code'] === 'batch_expired' ? providerStatus(4, 'openai_batch_expired') : responseError(err, 500);
    return { ...emptyResult(zeroUsage()), error };
  }
  return { ...emptyResult(), error: providerStatus(13, 'openai_invalid_response') };
}

async function readBatchFile(
  context: ProviderContext,
  signal: AbortSignal,
  key: string,
  fileId: string,
): Promise<{ entries: BatchEntryResult[] } | { error: BatchCallError }> {
  try {
    const response = await context.fetcher(`${OPENAI_ORIGIN}/v1/files/${encodeURIComponent(fileId)}/content`, {
      method: 'GET',
      headers: { authorization: `Bearer ${key}` },
      signal,
      redirect: 'manual',
    });
    if (!response.ok) return { error: await batchHttpError(response) };
    const text = await readText(response, BATCH_RESULTS_MAX_BYTES);
    const entries: BatchEntryResult[] = [];
    for (const raw of text.split('\n')) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const parsed = record(JSON.parse(trimmed));
      const id = parsed?.['custom_id'];
      if (parsed === null || typeof id !== 'string' || !id)
        return { error: providerStatus(13, 'openai_invalid_response') };
      entries.push({ id, result: batchLineResult(parsed) });
    }
    return { entries };
  } catch (error) {
    return { error: batchCallFailure(error, context, signal) };
  }
}

/**
 * Reads a private caller's OpenAI Batch once: `running` while still active, else every output/error line normalized to
 * standard half-price results plus the terminal batch status.
 */
export async function readOpenAIEntries(
  context: ProviderContext,
  batchId: string,
): Promise<
  { running: true } | { results: BatchEntryResult[]; status: OpenAIBatchTerminalStatus } | { error: BatchCallError }
> {
  const preflight = batchPreflight(context);
  if ('error' in preflight) return preflight;
  const deadline = deadlineSignal(context);
  try {
    const fetched = await fetchOpenAIJson(context, deadline.signal, `/v1/batches/${encodeURIComponent(batchId)}`, {
      method: 'GET',
      headers: { authorization: `Bearer ${preflight.key}` },
    });
    if ('error' in fetched) return fetched;
    const status = fetched.data['status'];
    if (typeof status !== 'string') return { error: providerStatus(13, 'openai_invalid_response') };
    if (BATCH_ACTIVE_STATUSES.has(status)) return { running: true };
    if (!BATCH_TERMINAL_STATUSES.has(status)) return { error: providerStatus(13, 'openai_invalid_response') };
    const byId = new Map<string, BatchEntryResult>();
    for (const field of ['output_file_id', 'error_file_id'] as const) {
      const fileId = fetched.data[field];
      if (typeof fileId !== 'string' || !fileId) continue;
      const file = await readBatchFile(context, deadline.signal, preflight.key, fileId);
      if ('error' in file) return file;
      for (const entry of file.entries) if (!byId.has(entry.id)) byId.set(entry.id, entry);
    }
    return { results: [...byId.values()], status: status as OpenAIBatchTerminalStatus };
  } finally {
    deadline.clear();
  }
}

/** Asks OpenAI to cancel a submitted batch; one that already ended, or a failed call, is left as it is. */
export async function cancelOpenAIBatch(context: ProviderContext, batchId: string): Promise<void> {
  const key = apiKey(context, 'OPENAI');
  if (key === null) return;
  const deadline = deadlineSignal(context);
  try {
    await context.fetcher(`${OPENAI_ORIGIN}/v1/batches/${encodeURIComponent(batchId)}/cancel`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}` },
      signal: deadline.signal,
      redirect: 'manual',
    });
  } catch {
    // The batch ends by itself; the caller can still read its final state.
  } finally {
    deadline.clear();
  }
}
