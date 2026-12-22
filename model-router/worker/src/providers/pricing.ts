/** Standard text-token rates, checked against the linked official pages on 2026-10-28 (Gemini on 2026-12-22). */
import type { TokenUsage } from '../types.ts';

type CostUsage = Pick<
  TokenUsage,
  'available' | 'inputTokens' | 'outputTokens' | 'cachedInputTokens' | 'cacheWriteTokens'
>;
interface TokenPrice {
  input: number;
  output: number;
  cachedInput?: number;
  cacheWrite5m?: number;
  cacheWrite1h?: number;
  cacheWrite30m?: number;
  cacheWrite12h?: number;
}
interface CacheCreation {
  fiveMinuteTokens: number;
  oneHourTokens: number;
}
interface OpenAICacheCreation {
  thirtyMinuteTokens: number;
  twelveHourTokens: number;
}
// https://developers.openai.com/api/docs/models/{gpt-6-astra,gpt-6.2-sol,gpt-6.1-sol,gpt-6.1-terra,gpt-6-luna}
const openaiPrices: Record<string, readonly [number, number, number]> = {
  'openai/gpt-6-astra': [10, 50, 1],
  'openai/gpt-6.2-sol': [2, 10, 0.1],
  'openai/gpt-6.1-sol': [2, 10, 0.1],
  'openai/gpt-6.1-terra': [1, 5, 0.05],
  'openai/gpt-6-luna': [0.1, 0.5, 0.01],
};

// Gemini 3.8 Flash's introductory Standard rates end with 2026; the page names both. Google does not say in which zone,
// so the change is taken at 00:00 UTC, where the Router's budget month also turns.
const GEMINI_FLASH_FULL_RATES_FROM = Date.UTC(2027, 0, 1);

// USD per million tokens equals micro-USD per token. No tool, storage or service-tier charges.
function openaiTokenPrice(model: string, longContext: boolean) {
  const rates = openaiPrices[model];
  if (!rates) return undefined;
  const [input, output, cachedInput] = rates;
  const inputRate = input * (longContext ? 2 : 1);
  return {
    input: inputRate,
    output: output * (longContext ? 1.5 : 1),
    cachedInput: cachedInput * (longContext ? 2 : 1),
    cacheWrite30m: inputRate * 1.25,
    cacheWrite12h: inputRate * 2.5,
  };
}

export function reservationRates(model: string) {
  const openai = openaiTokenPrice(model, true);
  if (openai) {
    return {
      reservationInputMicrousdPerToken: Math.max(
        openai.input,
        openai.cachedInput,
        openai.cacheWrite30m,
        openai.cacheWrite12h,
      ),
      reservationOutputMicrousdPerToken: openai.output,
    };
  }
  if (model === 'claude-opus-5-5' || model === 'claude-sonnet-5-5' || model === 'claude-haiku-5-5') {
    const anthropic = tokenPrice(model, 100_001);
    if (anthropic) {
      return {
        reservationInputMicrousdPerToken: Math.max(
          anthropic.input,
          anthropic.cachedInput ?? 0,
          anthropic.cacheWrite5m ?? 0,
          anthropic.cacheWrite1h ?? 0,
        ),
        reservationOutputMicrousdPerToken: anthropic.output,
      };
    }
  }
  return {};
}

/**
 * The most one Claude or OpenAI API batch request of this size should cost, for reserving it against the spend limits
 * before it runs: its input at the higher of the input and default cache-write rates (5-minute for Claude, 30-minute
 * for OpenAI), its whole output cap at the output rate, at the batch API's half price. Undefined for any other model.
 */
export function batchReservationMicrousd(
  model: string,
  inputTokens: number,
  maxOutputTokens: number,
): number | undefined {
  const price = tokenPrice(model, inputTokens);
  if (!price || (!model.startsWith('claude-') && !model.startsWith('openai/'))) return undefined;
  const input = Math.max(price.input, price.cacheWrite5m ?? 0, price.cacheWrite30m ?? 0);
  return Math.ceil((inputTokens * input + maxOutputTokens * price.output) / 2);
}

/**
 * The most one streamed request of this size should cost: its input at the highest input rate the model has (the
 * reservation rates, else the input rate), its whole output cap at the output rate. Undefined for a model without a
 * price. The engine counts it against the month for a call that ended without a known estimate.
 */
export function reservedCostMicrousd(model: string, inputTokens: number, maxOutputTokens: number): number | undefined {
  const price = tokenPrice(model, inputTokens);
  if (!price) return undefined;
  const rates = reservationRates(model);
  const input = rates.reservationInputMicrousdPerToken ?? price.input;
  const output = rates.reservationOutputMicrousdPerToken ?? price.output;
  return Math.ceil(inputTokens * input + maxOutputTokens * output);
}

function tokenPrice(model: string, inputTokens: number): TokenPrice | undefined {
  // API calls have one known context size; Codex's cumulative reference totals do not.
  const openai = openaiTokenPrice(model, inputTokens > 272_000);
  if (openai) return openai;
  switch (model) {
    // Subscription usage totals can span several model calls. Value them at the Standard
    // reference rate; the aggregate does not reveal each call's context length or tool fees.
    // https://developers.openai.com/api/docs/models/{gpt-6.2-sol,gpt-6.1-sol}
    case 'gpt-6.2-sol':
    case 'gpt-6.1-sol':
      return { input: 2, output: 10, cachedInput: 0.1 };

    // https://platform.claude.com/docs/en/about-claude/pricing
    case 'claude-opus-5-5':
      return { input: 4, output: 20, cachedInput: 0.2, cacheWrite5m: 5, cacheWrite1h: 8 };
    case 'claude-sonnet-5-5':
      return { input: 2, output: 10, cachedInput: 0.1, cacheWrite5m: 2.5, cacheWrite1h: 4 };
    case 'claude-haiku-5-5':
      return inputTokens > 100_000
        ? { input: 0.5, output: 2.5, cachedInput: 0.05, cacheWrite5m: 0.625, cacheWrite1h: 1 }
        : { input: 0.1, output: 0.5, cachedInput: 0.01, cacheWrite5m: 0.125, cacheWrite1h: 0.2 };
    // Existing Claude server-fallback writers. These are prices, not additional catalog routes.
    case 'claude-sonnet-5':
      return { input: 2, output: 10, cachedInput: 0.2, cacheWrite5m: 2.5, cacheWrite1h: 4 };
    case 'claude-opus-5':
    case 'claude-opus-4-8':
      return { input: 5, output: 25, cachedInput: 0.5, cacheWrite5m: 6.25, cacheWrite1h: 10 };

    // https://ai.google.dev/gemini-api/docs/pricing
    case 'gemini-3.8-flash':
      return Date.now() < GEMINI_FLASH_FULL_RATES_FROM
        ? { input: 0.75, output: 3.75, cachedInput: 0.075 }
        : { input: 1.5, output: 7.5, cachedInput: 0.15 };
    case 'gemini-3.5-flash-lite':
      return { input: 0.3, output: 2.5, cachedInput: 0.03 };
    // gemini-3.7-flash is deprecated and automatically routed to 3.8. Price the reported model.
    // https://ai.google.dev/gemini-api/docs/whats-new-gemini-3.7

    // The model page gives 0.0118; the platform table rounds it to 0.012.
    // https://developers.cloudflare.com/workers-ai/models/bge-m3/
    case '@cf/baai/bge-m3':
      return { input: 0.0118, output: 0 };
    default:
      return undefined;
  }
}

/** Prices complete normalized counts; cache/read/reasoning subsets are never charged twice. */
export function estimateCostMicrousd(
  model: string,
  usage: CostUsage,
  cacheCreation?: CacheCreation | OpenAICacheCreation,
): number | undefined {
  if (!usage.available) return undefined;
  const price = tokenPrice(model, usage.inputTokens);
  if (!price) return undefined;
  const uncached = usage.inputTokens - usage.cachedInputTokens - usage.cacheWriteTokens;
  if (uncached < 0 || (usage.cachedInputTokens > 0 && price.cachedInput === undefined)) return undefined;
  let writes = 0;
  if (usage.cacheWriteTokens > 0) {
    if (!cacheCreation) return undefined;
    if ('thirtyMinuteTokens' in cacheCreation) {
      if (
        cacheCreation.thirtyMinuteTokens + cacheCreation.twelveHourTokens !== usage.cacheWriteTokens ||
        price.cacheWrite30m === undefined ||
        price.cacheWrite12h === undefined
      )
        return undefined;
      writes =
        cacheCreation.thirtyMinuteTokens * price.cacheWrite30m + cacheCreation.twelveHourTokens * price.cacheWrite12h;
    } else {
      if (
        cacheCreation.fiveMinuteTokens + cacheCreation.oneHourTokens !== usage.cacheWriteTokens ||
        price.cacheWrite5m === undefined ||
        price.cacheWrite1h === undefined
      )
        return undefined;
      writes = cacheCreation.fiveMinuteTokens * price.cacheWrite5m + cacheCreation.oneHourTokens * price.cacheWrite1h;
    }
  }
  const cost = Math.ceil(
    uncached * price.input +
      usage.cachedInputTokens * (price.cachedInput ?? 0) +
      writes +
      usage.outputTokens * price.output,
  );
  return Number.isSafeInteger(cost) && cost >= 0 && cost <= 2_147_483_647 ? cost : undefined;
}
