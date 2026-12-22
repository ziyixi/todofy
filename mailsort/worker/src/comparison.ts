/**
 * The comparison run (docs/design.md "Comparison model"): with the deployment var COMPARISON_MODEL set, every batch the
 * selected Claude model answered is also sent to that model, and only how the two answers compare is kept. The
 * comparison answer never labels mail, never fails or delays the batch, and its cost counts toward Mailsort's own Claude
 * spend like any request. Nothing about a message is stored: per UTC day, counts only, in the meta key `comparison`,
 * for COMPARISON_DAYS days, which Ops reports over the last seven (`comparison_7d_*`).
 */
import { utcDay, type Store } from './store.ts';

export const COMPARISON_KEY = 'comparison';
/** Days of counts kept. */
export const COMPARISON_DAYS = 14;
const DAY_MS = 86_400_000;

/** An answered mail, as the two models' answers are compared. */
interface Answered {
  readonly id: string;
  readonly bucket: string;
}

/** One UTC day's counts. `failed` counts mail whose comparison request failed or left it unanswered. */
export interface ComparisonDay {
  readonly total: number;
  readonly agree: number;
  /** The selected model said P1 and the comparison model did not: mail the switch would have archived. */
  readonly p1_missed: number;
  /** The comparison model said P1 and the selected model did not. */
  readonly p1_extra: number;
  readonly failed: number;
}

export interface ComparisonDoc {
  readonly model: string;
  readonly days: Readonly<Record<string, ComparisonDay>>;
}

const EMPTY: ComparisonDay = { total: 0, agree: 0, p1_missed: 0, p1_extra: 0, failed: 0 };

/** The comparison model the deployment names, or '' when the comparison run is off. */
export function comparisonModel(value: string | undefined): string {
  const model = value?.trim() ?? '';
  return /^[a-z0-9][a-z0-9./-]{0,79}$/.test(model) ? model : '';
}

export function readComparison(store: Pick<Store, 'getMeta'>): ComparisonDoc {
  try {
    const value: unknown = JSON.parse(store.getMeta(COMPARISON_KEY) ?? 'null');
    if (
      typeof value === 'object' &&
      value !== null &&
      'model' in value &&
      typeof value.model === 'string' &&
      'days' in value &&
      typeof value.days === 'object' &&
      value.days !== null
    )
      return value as ComparisonDoc;
  } catch {
    /* an unreadable record starts over */
  }
  return { model: '', days: {} };
}

/**
 * Adds one batch: `primary` is what labelled the mail, `other` the comparison answer, null when its request failed.
 * A change of comparison model starts the counts over, so a week's numbers always describe one model.
 */
export function recordComparison(
  store: Pick<Store, 'getMeta' | 'setMeta'>,
  at: number,
  model: string,
  primary: readonly Answered[],
  other: readonly Answered[] | null,
): void {
  const current = readComparison(store);
  const days: Record<string, ComparisonDay> = current.model === model ? { ...current.days } : {};
  const day = utcDay(at);
  const answers = new Map(other?.map((item) => [item.id, item.bucket]));
  let { total, agree, p1_missed, p1_extra, failed } = days[day] ?? EMPTY;
  for (const item of primary) {
    total++;
    const bucket = answers.get(item.id);
    if (bucket === undefined) {
      failed++;
      continue;
    }
    if (bucket === item.bucket) agree++;
    else if (item.bucket === 'P1') p1_missed++;
    else if (bucket === 'P1') p1_extra++;
  }
  days[day] = { total, agree, p1_missed, p1_extra, failed };
  const oldest = utcDay(at - (COMPARISON_DAYS - 1) * DAY_MS);
  const kept = Object.fromEntries(Object.entries(days).filter(([key]) => key >= oldest));
  store.setMeta(COMPARISON_KEY, JSON.stringify({ model, days: kept }));
}

/** Ops counters over the last seven UTC days, today included; none while the run is off and nothing was kept. */
export function comparisonCounters(store: Pick<Store, 'getMeta'>, now: number): Record<string, number> {
  const doc = readComparison(store);
  if (doc.model === '') return {};
  const oldest = utcDay(now - 6 * DAY_MS);
  const sum = { ...EMPTY } as Record<keyof ComparisonDay, number>;
  for (const [day, counts] of Object.entries(doc.days)) {
    if (day < oldest) continue;
    for (const key of Object.keys(sum) as (keyof ComparisonDay)[]) sum[key] += counts[key];
  }
  return Object.fromEntries(Object.entries(sum).map(([key, value]) => [`comparison_7d_${key}`, value]));
}
