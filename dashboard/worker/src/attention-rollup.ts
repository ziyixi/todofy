/**
 * The attention strip's order and overall level, in one place for the three that compute them: the evaluation
 * (evaluate.ts), the owner's dispositions (AttentionState.project) and the UI's cache after a dismiss or restore
 * (web/src/api/attention-cache.ts), so the level never changes on a page reload. Pure: the UI bundles it.
 */
import { attentionLevel, type Attention, type AttentionItem } from './api-types.ts';

type Ranked = Pick<AttentionItem, 'loss' | 'observed'>;

/** Strip order: critical, then unknown, then warning. */
const STRIP_RANK = { critical: 0, unknown: 1, warning: 2, ok: 3 } as const;

/** Sorts `items` in place into strip order (stable within a level) and returns them. */
export function sortAttention<T extends Ranked>(items: T[]): T[] {
  return items.sort((a, b) => STRIP_RANK[attentionLevel(a)] - STRIP_RANK[attentionLevel(b)]);
}

/**
 * The strip's level over its open items: unknown before anything ran; else critical (something is missed now) beats an
 * observed unknown (a view that cannot tell), which beats a warning (it will be missed); an empty strip is ok.
 */
export function rollupAttention(items: readonly Ranked[], neverRan = false): Attention['level'] {
  if (neverRan) return 'unknown';
  const levels = items.map(attentionLevel);
  return (['critical', 'unknown', 'warning'] as const).find((level) => levels.includes(level)) ?? 'ok';
}
