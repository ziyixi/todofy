/** Chart values more than one window draws. Pure: data in, a drawing or its series out. */
import { clock, columns, monthDay, type ColumnSeries, type Drawing } from '@ziyixi/ui-charts';
import { bytes } from './format.ts';
import { MINUTE, type Run } from './server.ts';

const GB = 1024 ** 3;

/** Minutes per run, the failed ones in their own series; a run without an end has no length, unless it is going on. */
const OPEN: ReadonlySet<Run['state']> = new Set(['unseen', 'retrying']);
export function runColumns(runs: readonly Run[], now: number): ColumnSeries[] {
  const of = (failed: boolean): (number | null)[] =>
    runs.map((run) =>
      OPEN.has(run.state) || (run.state === 'failed') !== failed ? null : ((run.to ?? now) - run.from) / MINUTE,
    );
  const failures = { name: '失败', values: of(true), colour: 'danger' } as const;
  return [{ name: '用时', values: of(false) }, ...(runs.some((run) => run.state === 'failed') ? [failures] : [])];
}

/** A day's first run is labelled by the day, its later ones by their hour. */
export function runLabels(starts: readonly number[]): string[] {
  return starts.map((start, index) => {
    const before = starts[index - 1];
    return before !== undefined && monthDay(before) === monthDay(start) ? clock(start) : monthDay(start);
  });
}

/** Bytes per local day from a rate series; a day without any step stays unknown. */
export function dailyTotals(
  at: readonly number[],
  values: readonly (number | null)[],
  stepSeconds: number,
): { readonly days: string[]; readonly totals: (number | null)[] } {
  const byDay = new Map<string, number | null>();
  at.forEach((moment, index) => {
    const day = monthDay(moment);
    const value = values[index] ?? null;
    const before = byDay.get(day) ?? null;
    byDay.set(day, value === null ? before : (before ?? 0) + value * stepSeconds);
  });
  return { days: [...byDay.keys()], totals: [...byDay.values()] };
}

export function trafficColumns(
  days: readonly string[],
  received: readonly (number | null)[],
  sent: readonly (number | null)[],
): Drawing {
  const inGb = (values: readonly (number | null)[]) => values.map((value) => (value === null ? null : value / GB));
  return columns({
    label: '每天的流量',
    at: days,
    height: 180,
    format: (value) => bytes(value * GB),
    series: [
      { name: '收', values: inGb(received) },
      { name: '发', values: inGb(sent) },
    ],
  });
}
