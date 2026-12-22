/** What Todofy adds around its AI features (worker/ai): backup models, one deadline for all tries, the ledger's codes. */
import {
  AiError,
  ask,
  listModels,
  render,
  type Feature,
  type ModelBinding,
  type OutputOf,
  type VarsOf,
} from '@ziyixi/ai-kit';
import { Code } from '../core/vocab.ts';
import { integer, type Env } from '../env.ts';
import { nowMs } from './util.ts';

const LIST_MODELS_TIMEOUT_MS = 30_000;
/** Tokens set aside for an answer whose length nobody knows yet. */
export const OUTPUT_TOKEN_ALLOWANCE = 4096;
/** The kit's safe words that mean a limit was reached, and those only a change here or in the Router helps with. */
const LIMITS = new Set(['quota', 'rate_limit', 'spend_limit']);
const REJECTIONS = new Set(['auth', 'not_configured', 'not_allowed', 'bad_input']);

const encoder = new TextEncoder();

/** The Router, given up on after `ms`. */
function routerWithin({ MODEL_ROUTER: router }: Env, ms: number): ModelBinding | undefined {
  return router && { fetch: (request) => router.fetch(new Request(request, { signal: AbortSignal.timeout(ms) })) };
}

export const modelCatalog = (env: Env): ReturnType<typeof listModels> =>
  listModels(routerWithin(env, LIST_MODELS_TIMEOUT_MS));

/** The tokens to set aside before a question is asked: half its bytes, and the allowance for the answer. */
export function reservation<F extends Feature>(feature: F, vars: VarsOf<F>): number {
  const { system, input } = render(feature, vars);
  const text = system.map((message) => message.text).join('') + input;
  return Math.ceil(encoder.encode(text).byteLength / 2) + OUTPUT_TOKEN_ALLOWANCE;
}

/** What all tries of one question took. */
interface Spent {
  tokens: number;
  promptTokens: number;
  attempts: number;
  /** Whether every try said what it used. */
  usageAvailable: boolean;
  /** Null when a try did not say. */
  costMicrousd: number | null;
  /** Seconds. */
  retryAfter: number;
}

export interface ModelResult<Output = unknown> extends Readonly<Spent> {
  /** Null: there is an answer. */
  readonly code: Code | null;
  readonly output: Output | null;
  readonly model: string;
}

function codeOf(failure: AiError): Code {
  if (LIMITS.has(failure.code)) return Code.LLM_QUOTA;
  return REJECTIONS.has(failure.code) ? Code.LLM_REQUEST_REJECTED : Code.SUMMARY_FAILED;
}

function charge(spent: Spent, { usage }: Pick<AiError, 'usage'>): void {
  if (usage === undefined) {
    spent.usageAvailable = false;
    spent.costMicrousd = null;
    return;
  }
  spent.tokens += usage.inputTokens + usage.outputTokens;
  spent.promptTokens += usage.inputTokens;
  // One call without a price leaves the sum unknown.
  if (spent.costMicrousd !== null)
    spent.costMicrousd = usage.costMicros === undefined ? null : spent.costMicrousd + usage.costMicros;
}

/** Asks the chosen model, then each backup model while time is left. A refusal every model would give ends it. */
export async function generate<F extends Feature>(
  env: Env,
  feature: F,
  question: {
    readonly vars: VarsOf<F>;
    readonly model: string;
    readonly fallbackModels?: readonly string[];
    readonly budgetMs?: number;
  },
): Promise<ModelResult<OutputOf<F>>> {
  const { vars, fallbackModels = [], budgetMs = feature.timeoutMs } = question;
  const deadlineMs = nowMs() + Math.min(budgetMs, integer(env, 'MODEL_TIMEOUT_MS', feature.timeoutMs));
  const spent: Spent = {
    tokens: 0,
    promptTokens: 0,
    attempts: 0,
    usageAvailable: true,
    costMicrousd: 0,
    retryAfter: 0,
  };
  let failed: { readonly code: Code; readonly model: string } = { code: Code.SUMMARY_FAILED, model: question.model };
  for (const model of new Set([question.model, ...fallbackModels])) {
    const timeoutMs = deadlineMs - nowMs();
    if (timeoutMs <= 0) break;
    spent.attempts += 1;
    try {
      const answer = await ask(routerWithin(env, timeoutMs), feature, { vars, model, timeoutMs });
      charge(spent, answer);
      return { ...spent, code: null, output: answer.output, model: answer.model || model };
    } catch (error) {
      if (!(error instanceof AiError)) throw error;
      failed = { code: codeOf(error), model };
      spent.retryAfter = Math.max(spent.retryAfter, error.retryAfterMs / 1000);
      const refused = failed.code === Code.LLM_REQUEST_REJECTED;
      // A refused request used nothing.
      if (!refused || error.usage !== undefined) charge(spent, error);
      if (refused) break;
    }
  }
  return { ...spent, ...failed, output: null };
}
