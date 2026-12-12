import type { EmbeddingResult, ProviderContext } from '../types.ts';
import { providerStatus, stoppedStatus } from './common.ts';
import type { StatusCode } from './common.ts';
import { estimateTokens, record, unknownUsage } from './usage.ts';

const DIMENSIONS = 1024;

function invalidInput(inputs: readonly string[], context: ProviderContext): boolean {
  return (
    context.route.upstreamModel !== '@cf/baai/bge-m3' ||
    inputs.length < 1 ||
    inputs.length > 50 ||
    inputs.some((text) => text.trim() === '')
  );
}

/** A cancelled or expired request, checked before the binding runs and again after it answers. */
function stoppedOrExpired(context: ProviderContext): StatusCode | null {
  const stopped = stoppedStatus(context.signal, 'embedding_deadline', 'embedding_cancelled');
  if (stopped !== null) return stopped;
  return context.deadlineMs <= Date.now() ? { code: 4, message: 'embedding_deadline' } : null;
}

/** The binding's rows when there is one finite vector of the right size for each input, otherwise null. */
function vectorsOf(value: unknown, count: number): number[][] | null {
  const data = record(value)?.['data'];
  if (!Array.isArray(data) || data.length !== count) return null;
  const vectors: number[][] = [];
  for (const row of data) {
    if (
      !Array.isArray(row) ||
      row.length !== DIMENSIONS ||
      !row.every((item): item is number => typeof item === 'number' && Number.isFinite(item))
    )
      return null;
    vectors.push([...row]);
  }
  return vectors;
}

/** The binding returns vectors in the same order as the text batch. */
export async function embedWorkersAI(inputs: readonly string[], context: ProviderContext): Promise<EmbeddingResult> {
  const base: EmbeddingResult = { vectors: [], usage: unknownUsage('platform_quota') };
  const fail = (code: number, message: string) => ({ ...base, error: providerStatus(code, message) });
  if (invalidInput(inputs, context)) return fail(3, 'embedding_invalid_input');
  if (context.env.AI === undefined) return fail(9, 'embedding_not_configured');
  const before = stoppedOrExpired(context);
  if (before !== null) return fail(before.code, before.message);
  let value: unknown;
  try {
    // Workers AI bindings do not expose a cancellation signal. Await completion before releasing execution.
    value = await context.env.AI.run(context.route.upstreamModel, { text: [...inputs] });
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    return /\b4006\b|daily free allocation|neurons|quota/i.test(message)
      ? fail(8, 'embedding_quota')
      : fail(14, 'embedding_unavailable');
  }
  base.usage.estimatedQuotaUnits =
    inputs.reduce((sum, text) => sum + estimateTokens(text), 0) * (context.route.quotaUnitsPerToken ?? 0);
  const after = stoppedOrExpired(context);
  if (after !== null) return fail(after.code, after.message);
  const vectors = vectorsOf(value, inputs.length);
  if (vectors === null) return fail(13, 'embedding_invalid_response');
  return { ...base, vectors };
}
