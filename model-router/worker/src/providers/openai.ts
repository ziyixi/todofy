/** Stateless, non-streaming OpenAI Responses API. */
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
  refusedBeforeGeneration,
  stoppedStatus,
  unsupportedParameters,
} from './common.ts';
import type { CallFailureMessages } from './common.ts';
import { openaiUsage, record, unknownUsage, zeroUsage } from './usage.ts';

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

function openaiBody(request: GenerateRequest, model: string, schema: Record<string, unknown> | null): string {
  return JSON.stringify({
    model,
    input: request.input,
    stream: false,
    store: false,
    service_tier: REQUESTED_BILLING.serviceTier,
    ...(request.instructions.length
      ? { instructions: request.instructions.map((block) => block.text).join('\n\n') }
      : {}),
    ...(request.effort ? { reasoning: { effort: request.effort } } : {}),
    ...(request.maxOutputTokens ? { max_output_tokens: request.maxOutputTokens } : {}),
    ...(schema === null
      ? {}
      : { text: { format: { type: 'json_schema', name: 'router_output', strict: true, schema } } }),
  });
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
function answerResult(value: Record<string, unknown>, base: ProviderResult): ProviderResult {
  const reportedModel = typeof value['model'] === 'string' ? value['model'] : '';
  const answered: ProviderResult = {
    ...base,
    reportedModel,
    usage: openaiUsage(value['usage'], reportedModel, value['service_tier'], REQUESTED_BILLING),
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
  const base: ProviderResult = {
    output: '',
    reportedModel: '',
    usage: unknownUsage(),
    observations: { searched: false, openedUrls: [] },
  };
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
    const response = await context.fetcher('https://api.openai.com/v1/responses', {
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
