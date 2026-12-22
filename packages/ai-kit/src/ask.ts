/** One question to a declared AI feature: its request, and its answer read and checked. */
import {
  createModelClient,
  instructions,
  modelRequest,
  picture,
  type GenerateRequest,
  type Generation,
  type Model,
  type ModelBinding,
  type Usage,
} from '@ziyixi/model-router-client';
import { HttpResponseError, RpcStatusError } from '@ziyixi/proto/http-client';
import { Code } from '@ziyixi/proto/rpc-status';
import { AiError, type AiUsage } from './failure.ts';
import {
  matches,
  outputSchema,
  render,
  type Feature,
  type OutputOf,
  type Replacements,
  type VarsOf,
} from './feature.ts';

/** A picture for the model to look at. */
export interface Picture {
  readonly mimeType: string;
  readonly bytes: Uint8Array;
}

export interface Question<F extends Feature> {
  readonly vars: VarsOf<F>;
  /** What the prompt speaks of, at most four JPEG, PNG or WebP files of 1.5 MB together; the Router keeps none. */
  readonly pictures?: readonly Picture[];
  /** Texts used instead of the declared partials: a prompt the owner saved. */
  readonly replace?: Replacements<F>;
  /** The owner's choice instead of the declared model and effort. */
  readonly model?: string;
  readonly effort?: string;
  /** What is left of the caller's own time, when that is less than the declared limit. */
  readonly timeoutMs?: number;
  /** What the declared output format cannot say, e.g. that every item was answered once. */
  readonly accept?: (output: OutputOf<F>) => boolean;
}

export interface Answer<F extends Feature> {
  readonly model: string;
  readonly output: OutputOf<F>;
  /** Absent when the provider reported no tokens. */
  readonly usage: AiUsage | undefined;
}

/**
 * How much longer than the model the caller waits. The Router ends the model at the request's own limit and says so,
 * which counts against the item; a caller that gave up first would take it for an outage.
 */
const ANSWER_GRACE_MS = 10_000;

const isText = (feature: Feature): boolean => feature.output.type === 'string';

export function requestFor<F extends Feature>(feature: F, question: Question<F>): GenerateRequest {
  const { system, input } = render(feature, question.vars, question.replace);
  return modelRequest(
    input,
    {
      model: question.model ?? feature.model,
      effort: question.effort ?? feature.effort,
      maxOutputTokens: feature.maxOutputTokens,
      outputSchemaJson: isText(feature) ? '' : JSON.stringify(outputSchema(feature, question.vars)),
      instructions: instructions(...system),
      feature: feature.name,
      pictures: (question.pictures ?? []).map(({ mimeType, bytes }) => picture(mimeType, bytes)),
    },
    Math.max(1000, Math.min(feature.timeoutMs, question.timeoutMs ?? Infinity)),
  );
}

function usageOf(usage: Usage | undefined): AiUsage | undefined {
  if (!usage?.available) return undefined;
  // A subscription's estimate is no bill; any other cost counts, also one without a billing kind.
  const costMicros = usage.billingKind === 'subscription' ? 0 : usage.estimatedCostMicrousd;
  const { inputTokens, outputTokens, cacheWriteTokens, cachedInputTokens: cacheReadTokens } = usage;
  return { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, costMicros };
}

/** Reads one generation, an ordinary call's or a batch entry's; throws an AiError that keeps the usage. */
export function readAnswer<F extends Feature>(
  feature: F,
  generation: Generation,
  { vars, accept = () => true }: Pick<Question<F>, 'vars' | 'accept'>,
): Answer<F> {
  const usage = usageOf(generation.usage);
  const { error } = generation;
  if (error) throw new AiError(error.reason, error.code, { usage, retryAfterSeconds: error.retryAfterSeconds });
  let output: unknown;
  try {
    output = isText(feature) ? generation.output : JSON.parse(generation.output);
  } catch {
    output = undefined;
  }
  // A blank text is no answer, for the Router either.
  const blank = isText(feature) && generation.output.trim() === '';
  if (blank || !matches(outputSchema(feature, vars), output) || !accept(output as OutputOf<F>))
    throw new AiError('MODEL_INVALID_ANSWER', Code.UNKNOWN, { usage });
  return { model: generation.model, output: output as OutputOf<F>, usage };
}

/** One call of the Router. Its own refusal (auth, maintenance) carries a reason; any other failure is an outage. */
async function call<Result>(
  binding: ModelBinding | undefined,
  waitMs: number,
  send: (client: ReturnType<typeof createModelClient>) => Promise<Result>,
): Promise<Result> {
  if (binding === undefined) throw new AiError('MODEL_NOT_CONFIGURED', Code.UNKNOWN);
  try {
    const signal = AbortSignal.timeout(waitMs);
    return await send(createModelClient({ fetch: (request) => binding.fetch(new Request(request, { signal })) }));
  } catch (error) {
    if (error instanceof RpcStatusError) {
      const { status, reason, httpStatus } = error.status;
      throw new AiError(reason ?? '', status === undefined ? Code.UNKNOWN : Code[status], { httpStatus });
    }
    throw new AiError(
      'MODEL_UNAVAILABLE',
      Code.UNAVAILABLE,
      error instanceof HttpResponseError ? { httpStatus: error.httpStatus } : {},
    );
  }
}

/** The models the Router offers this application; a failure is an AiError. */
export async function listModels(binding: ModelBinding | undefined): Promise<readonly Model[]> {
  return (await call(binding, ANSWER_GRACE_MS, (client) => client.listModels({}))).models;
}

/** Asks the Router; every failure is an AiError, whose kind says what to do next. */
export async function ask<F extends Feature>(
  binding: ModelBinding | undefined,
  feature: F,
  question: Question<F>,
): Promise<Answer<F>> {
  const request = requestFor(feature, question);
  const generation = await call(binding, request.timeoutMs + ANSWER_GRACE_MS, (client) => client.generate(request));
  return readAnswer(feature, generation, question);
}
