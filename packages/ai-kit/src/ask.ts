/** One question to a declared AI feature: its request, and its answer read and checked. */
import {
  createModelClient,
  instructions,
  modelRequest,
  type GenerateRequest,
  type Generation,
  type ModelBinding,
  type Usage,
} from '@ziyixi/model-router-client';
import { HttpResponseError, RpcStatusError } from '@ziyixi/proto/http-client';
import { Code } from '@ziyixi/proto/rpc-status';
import { AiError, type AiUsage } from './failure.ts';
import { matches, render, type Feature, type OutputOf, type Replacements, type VarsOf } from './feature.ts';

export interface Question<F extends Feature> {
  readonly vars: VarsOf<F>;
  /** Texts used instead of the declared partials: a prompt the owner saved. */
  readonly replace?: Replacements<F>;
  /** The owner's choice instead of the declared model and effort. */
  readonly model?: string;
  readonly effort?: string;
  /** What the declared output format cannot say, e.g. that every item was answered once. */
  readonly accept?: (output: OutputOf<F>) => boolean;
}

export interface Answer<F extends Feature> {
  readonly model: string;
  readonly output: OutputOf<F>;
  /** Absent when the provider reported no tokens, or an API call has no price. */
  readonly usage: AiUsage | undefined;
}

export function requestFor<F extends Feature>(feature: F, question: Question<F>): GenerateRequest {
  const { system, input } = render(feature, question.vars, question.replace);
  return modelRequest(
    input,
    {
      model: question.model ?? feature.model,
      effort: question.effort ?? feature.effort,
      maxOutputTokens: feature.maxOutputTokens,
      outputSchemaJson: JSON.stringify(feature.output),
      instructions: instructions(...system),
    },
    feature.timeoutMs,
  );
}

function usageOf(usage: Usage | undefined): AiUsage | undefined {
  if (!usage?.available) return undefined;
  const costMicros = usage.billingKind === 'api' ? usage.estimatedCostMicrousd : 0;
  if (costMicros === undefined) return undefined;
  const { inputTokens, outputTokens, cacheWriteTokens, cachedInputTokens: cacheReadTokens } = usage;
  return { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, costMicros };
}

/** Reads one generation, an ordinary call's or a batch entry's; throws an AiError that keeps the usage. */
export function readAnswer<F extends Feature>(
  feature: F,
  generation: Generation,
  accept: (output: OutputOf<F>) => boolean = () => true,
): Answer<F> {
  const usage = usageOf(generation.usage);
  const { error } = generation;
  if (error) throw new AiError(error.reason, error.code, { usage, retryAfterSeconds: error.retryAfterSeconds });
  let output: unknown;
  try {
    output = JSON.parse(generation.output);
  } catch {
    output = undefined;
  }
  if (!matches(feature.output, output) || !accept(output as OutputOf<F>))
    throw new AiError('MODEL_INVALID_ANSWER', Code.UNKNOWN, { usage });
  return { model: generation.model, output: output as OutputOf<F>, usage };
}

/** Asks the Router; every failure is an AiError, whose kind says what to do next. */
export async function ask<F extends Feature>(
  binding: ModelBinding | undefined,
  feature: F,
  question: Question<F>,
): Promise<Answer<F>> {
  if (binding === undefined) throw new AiError('MODEL_NOT_CONFIGURED', Code.UNKNOWN);
  let generation;
  try {
    generation = await createModelClient(binding).generate(requestFor(feature, question));
  } catch (error) {
    // The Router's own refusal (auth, maintenance) carries a reason; any other transport failure is an outage.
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
  return readAnswer(feature, generation, question.accept);
}
