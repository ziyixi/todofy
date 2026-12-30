/** Provider token counts, with each Claude fallback iteration priced before aggregation. */
import type { TokenUsage } from '../types.ts';
import { estimateCostMicrousd } from './pricing.ts';
export type { TokenUsage } from '../types.ts';

export function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function tokenCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 2_147_483_647
    ? value
    : null;
}

export function unknownUsage(billingKind = 'api'): TokenUsage {
  return { available: false, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, billingKind };
}

/** A request the provider refused before generating: reported zero, priced at zero. */
export function zeroUsage(): TokenUsage {
  return { ...unknownUsage(), available: true, estimatedCostMicrousd: 0 };
}

/** The retained text estimate: roughly one token per CJK character, others per 3.5 code units. */
export function estimateTokens(text: string): number {
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if ((code >= 0x3000 && code <= 0x9fff) || (code >= 0xac00 && code <= 0xd7af) || (code >= 0xff00 && code <= 0xffef))
      cjk++;
    else other++;
  }
  return cjk + Math.ceil(other / 3.5);
}

/**
 * The most tokens a text should take, for a reservation its cost must stay within: two UTF-8 bytes a token. Claude's
 * current tokenizer takes about one token per 2.5 characters of ordinary text
 * (https://platform.claude.com/docs/en/models/overview) and more for figures, so estimateTokens falls short of it.
 */
export function mostTokens(text: string): number {
  return Math.ceil(new TextEncoder().encode(text).length / 2);
}

function claudeEntry(value: Record<string, unknown>, model: string): TokenUsage {
  const uncached = tokenCount(value['input_tokens']);
  const output = tokenCount(value['output_tokens']);
  const cacheWrite = tokenCount(value['cache_creation_input_tokens'] ?? 0);
  const cached = tokenCount(value['cache_read_input_tokens'] ?? 0);
  const reasoning = tokenCount(record(value['output_tokens_details'])?.['thinking_tokens'] ?? 0);
  if (
    uncached === null ||
    output === null ||
    cacheWrite === null ||
    cached === null ||
    reasoning === null ||
    reasoning > output
  )
    return unknownUsage();
  const input = tokenCount(uncached + cacheWrite + cached);
  if (input === null) return unknownUsage();
  const total = tokenCount(input + output);
  if (total === null) return unknownUsage();
  const usage: TokenUsage = {
    available: true,
    inputTokens: input,
    outputTokens: output,
    cachedInputTokens: cached,
    cacheWriteTokens: cacheWrite,
    billingKind: 'api',
  };
  const cost = claudeCost(value, model, usage);
  if (cost !== undefined) usage.estimatedCostMicrousd = cost;
  return usage;
}

/** Prices a Claude entry only when its 5-minute and 1-hour cache writes add up to its reported cache writes. */
function claudeCost(value: Record<string, unknown>, model: string, usage: TokenUsage): number | undefined {
  const cacheWrite = usage.cacheWriteTokens;
  const creation = record(value['cache_creation']);
  const cache5m = tokenCount(creation?.['ephemeral_5m_input_tokens'] ?? (creation === null ? cacheWrite : 0));
  const cache1h = tokenCount(creation?.['ephemeral_1h_input_tokens'] ?? 0);
  if (cache5m === null || cache1h === null || cache5m + cache1h !== cacheWrite) return undefined;
  return estimateCostMicrousd(model, usage, { fiveMinuteTokens: cache5m, oneHourTokens: cache1h });
}

export function addUsage(left: TokenUsage, right: TokenUsage): TokenUsage {
  const result = {
    available: left.available && right.available,
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    cachedInputTokens: left.cachedInputTokens + right.cachedInputTokens,
    cacheWriteTokens: left.cacheWriteTokens + right.cacheWriteTokens,
    billingKind: left.billingKind,
  };
  if (Object.values(result).some((value) => typeof value === 'number' && tokenCount(value) === null))
    return unknownUsage(left.billingKind);
  const cost =
    left.estimatedCostMicrousd !== undefined && right.estimatedCostMicrousd !== undefined
      ? tokenCount(left.estimatedCostMicrousd + right.estimatedCostMicrousd)
      : null;
  return cost === null ? result : { ...result, estimatedCostMicrousd: cost };
}

/** Claude web search: USD 10 per 1,000 searches, billed on top of tokens; web fetch has no fee of its own. */
export const CLAUDE_WEB_SEARCH_MICROUSD = 10_000;

/**
 * `completedSearches`, when given, is the number of successful `web_search_tool_result` blocks in the message's own
 * content. The API bills only searches that return results, and on long research turns `web_search_requests` came out
 * at about twice the searches the Console billed (2026-12-08), so the smaller of the two is priced. A `batch` response
 * pays half of every token price, cache writes and reads included; the search fee stays whole
 * (https://platform.claude.com/docs/en/build-with-claude/batch-processing#pricing).
 */
export function claudeUsage(
  value: unknown,
  requestedModel: string,
  servedModel: string,
  completedSearches?: number,
  batch = false,
): TokenUsage {
  const usage = record(value);
  if (usage === null) return unknownUsage();
  const iterations = Array.isArray(usage['iterations'])
    ? usage['iterations']
        .map(record)
        .filter(
          (entry): entry is Record<string, unknown> =>
            entry !== null &&
            (entry['type'] === undefined || entry['type'] === 'message' || entry['type'] === 'fallback_message'),
        )
    : [];
  const tokens =
    iterations.length === 0
      ? claudeEntry(usage, servedModel)
      : iterations
          .map((entry) =>
            claudeEntry(
              entry,
              typeof entry['model'] === 'string' && entry['model'] !== ''
                ? entry['model']
                : entry['type'] === 'fallback_message'
                  ? ''
                  : requestedModel,
            ),
          )
          .reduce(addUsage);
  if (batch && tokens.estimatedCostMicrousd !== undefined)
    tokens.estimatedCostMicrousd = Math.ceil(tokens.estimatedCostMicrousd / 2);
  const reported = tokenCount(record(usage['server_tool_use'])?.['web_search_requests'] ?? 0);
  const searches =
    reported === null || completedSearches === undefined ? reported : Math.min(reported, completedSearches);
  if (searches === 0 || tokens.estimatedCostMicrousd === undefined) return tokens;
  const cost =
    searches === null ? null : tokenCount(tokens.estimatedCostMicrousd + searches * CLAUDE_WEB_SEARCH_MICROUSD);
  if (cost !== null) return { ...tokens, estimatedCostMicrousd: cost };
  const withoutCost = { ...tokens };
  delete withoutCost.estimatedCostMicrousd;
  return withoutCost;
}

export function geminiUsage(value: unknown, reportedModel = ''): TokenUsage {
  const usage = record(value);
  if (usage === null) return unknownUsage();
  const prompt = tokenCount(usage['promptTokenCount']);
  const candidates = tokenCount(usage['candidatesTokenCount'] ?? 0);
  const reasoning = tokenCount(usage['thoughtsTokenCount'] ?? 0);
  const tools = tokenCount(usage['toolUsePromptTokenCount'] ?? 0);
  const cached = tokenCount(usage['cachedContentTokenCount'] ?? 0);
  if (
    prompt === null ||
    candidates === null ||
    reasoning === null ||
    tools === null ||
    cached === null ||
    cached > prompt
  )
    return unknownUsage();
  const input = tokenCount(prompt + tools);
  const output = tokenCount(candidates + reasoning);
  if (input === null || output === null) return unknownUsage();
  const total = tokenCount(usage['totalTokenCount'] ?? input + output);
  if (total === null || total < input + output) return unknownUsage();
  const result: TokenUsage = {
    available: total === input + output,
    inputTokens: input,
    outputTokens: output,
    cachedInputTokens: cached,
    cacheWriteTokens: 0,
    billingKind: 'api',
  };
  const cost = estimateCostMicrousd(reportedModel, result);
  return cost === undefined ? result : { ...result, estimatedCostMicrousd: cost };
}

type OpenAIBilling = { serviceTier: 'default'; cacheWriteTtl: '30m' };

/** The token counts of a Responses usage block, available only when every count is present and consistent. */
function openaiTokens(
  usage: Record<string, unknown>,
  details: Record<string, unknown> | null,
  batch: boolean,
): { result: TokenUsage; writes: number | null } {
  const input = tokenCount(usage['input_tokens']);
  const output = tokenCount(usage['output_tokens']);
  const cached = tokenCount(details?.['cached_tokens']);
  const writes = tokenCount(batch ? (details?.['cache_write_tokens'] ?? 0) : details?.['cache_write_tokens']);
  const total = tokenCount(usage['total_tokens']);
  const reasoning = tokenCount(record(usage['output_tokens_details'])?.['reasoning_tokens'] ?? 0);
  const result: TokenUsage = {
    available:
      input !== null &&
      output !== null &&
      cached !== null &&
      writes !== null &&
      total === input + output &&
      cached + writes <= input &&
      reasoning !== null &&
      reasoning <= output,
    inputTokens: input ?? 0,
    outputTokens: output ?? 0,
    cachedInputTokens: cached ?? 0,
    cacheWriteTokens: writes ?? 0,
    billingKind: 'api',
  };
  return { result, writes };
}

/** Splits cache writes into 30-minute and 12-hour lifetimes, filling a missing side from the reported total. */
function openaiCacheCreation(
  details: Record<string, unknown> | null,
  writes: number | null,
  requestedBilling?: OpenAIBilling,
): { thirtyMinuteTokens: number; twelveHourTokens: number } | undefined {
  const lifetimeDetails = details?.['cache_write_tokens_details'];
  const lifetimes = record(lifetimeDetails);
  let thirtyMinuteTokens = tokenCount(lifetimes?.['ttl_30m_tokens']);
  let twelveHourTokens = tokenCount(lifetimes?.['ttl_12h_tokens']);
  if (writes !== null) {
    if (lifetimes?.['ttl_30m_tokens'] === undefined && twelveHourTokens !== null)
      thirtyMinuteTokens = tokenCount(writes - twelveHourTokens);
    if (lifetimes?.['ttl_12h_tokens'] === undefined && thirtyMinuteTokens !== null)
      twelveHourTokens = tokenCount(writes - thirtyMinuteTokens);
    if (lifetimeDetails == null && requestedBilling?.cacheWriteTtl === '30m') {
      thirtyMinuteTokens = writes;
      twelveHourTokens = 0;
    }
  }
  return thirtyMinuteTokens !== null && twelveHourTokens !== null
    ? { thirtyMinuteTokens, twelveHourTokens }
    : undefined;
}

/** Responses totals already include cached input, cache writes and output reasoning; batch pays half token prices. */
export function openaiUsage(
  value: unknown,
  reportedModel: string,
  serviceTier: unknown,
  requestedBilling?: OpenAIBilling,
  batch = false,
): TokenUsage {
  const usage = record(value);
  if (usage === null) return unknownUsage();
  const details = record(usage['input_tokens_details']);
  const { result, writes } = openaiTokens(usage, details, batch);
  const cacheCreation = openaiCacheCreation(details, writes, requestedBilling);
  // Missing billing metadata can use this call's known defaults; explicit provider values take precedence.
  const tier = serviceTier ?? requestedBilling?.serviceTier;
  const standardTier = tier === 'default' || (batch && (tier === 'auto' || tier === 'batch'));
  const rawCost = standardTier ? estimateCostMicrousd(`openai/${reportedModel}`, result, cacheCreation) : undefined;
  const cost = rawCost === undefined ? undefined : batch ? Math.ceil(rawCost / 2) : rawCost;
  return cost === undefined ? result : { ...result, estimatedCostMicrousd: cost };
}
