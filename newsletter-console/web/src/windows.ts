/**
 * The charts inside the first screen's window: one part of the page over the last 14 days, and the same part of one
 * run. Pure functions like today.ts; a day's column opens that day.
 */
import type {
  BarsOptions,
  Colour,
  ColumnSeries,
  ColumnsOptions,
  MatrixCell,
  MatrixOptions,
  Share,
} from '@ziyixi/ui-charts';
import type { FeedSource } from '@ziyixi/proto/newsletter/ui/v1/source_catalog_wire';
import type { DirectionFunnel, Run, RunNode, SourceOutcome } from '@ziyixi/proto/newsletter/ui/v1/run_wire';
import {
  count,
  directionName,
  disposition,
  dropReason,
  duration,
  nodeState,
  seconds,
  shortDate,
  sourceCode,
  storyResult,
  wholeSeconds,
  type Tone,
} from './format.ts';
import { dayMark } from './outcome.ts';
import { dayLabels, dropped, DROPS, FORMS, itemName, stateOf, type Day, type Open } from './today.ts';
import { budgetedSeconds } from './Timeline.tsx';

const HEIGHT = 190;

/** One column a day; a day whose run kept no such record stays empty rather than zero. */
function byDay(
  days: readonly Day[],
  open: Open,
  label: string,
  series: readonly { name: string; colour: Colour; of: (run: Run) => number | null | undefined }[],
): ColumnsOptions {
  return {
    label,
    at: dayLabels(days),
    series: series.map(({ name, colour, of }): ColumnSeries => ({
      name,
      colour,
      values: days.map(({ run }) => (run === undefined ? null : (of(run) ?? null))),
    })),
    height: HEIGHT,
    pick: (index) => open({ kind: 'day', id: days[index]?.date ?? '' }),
  };
}

const rowOf = (run: Run, direction: string): DirectionFunnel | undefined =>
  run.funnel?.find((row) => row.direction === direction);

const DROP_COLOURS: Readonly<Record<(typeof DROPS)[number], Colour>> = {
  history: 3,
  duplicate: 4,
  research_cap: 2,
  pool_cap: 7,
};

/** What one direction found each day: what went into the pool, and why the rest did not. */
export function directionDays(days: readonly Day[], direction: string, open: Open): ColumnsOptions {
  return byDay(days, open, `${directionName(direction)}方向每天的线索`, [
    { name: '进候选', colour: 1, of: (run) => rowOf(run, direction)?.pooled_count },
    ...DROPS.map((reason) => ({
      name: dropReason(reason),
      colour: DROP_COLOURS[reason],
      of: (run: Run) => {
        const row = rowOf(run, direction);
        return row === undefined ? null : dropped(row, reason);
      },
    })),
  ]);
}

/** How many leads the pool left out for one reason, each day. */
export function dropDays(days: readonly Day[], reason: string, open: Open): ColumnsOptions {
  return byDay(days, open, `每天因为${dropReason(reason)}没进候选的线索`, [
    { name: dropReason(reason), colour: 1, of: (run) => sumOf(run, (row) => dropped(row, reason)) },
  ]);
}

/** The sum over a run's directions, or null when none of them recorded the value. */
function sumOf(run: Run, value: (row: DirectionFunnel) => number | null | undefined): number | null {
  const known = (run.funnel ?? []).map(value).filter((each) => each !== null && each !== undefined);
  return known.length === 0 ? null : known.reduce((sum, each) => sum + each, 0);
}

/** One run's directions by a count of their own, the largest first; a row opens its direction. */
export function directionBars(
  run: Run,
  label: string,
  value: (row: DirectionFunnel) => number,
  sub: (row: DirectionFunnel) => string | undefined,
  open: Open,
): BarsOptions {
  const parts = (run.funnel ?? [])
    .map((row): Share => {
      const extra = sub(row);
      return {
        name: directionName(row.direction),
        value: value(row),
        text: count(value(row)),
        pick: () => open({ kind: 'direction', id: row.direction ?? '' }),
        ...(extra === undefined ? {} : { sub: extra }),
      };
    })
    .filter((part) => part.value > 0)
    .toSorted((a, b) => b.value - a.value);
  return { label, parts, columns: 2 };
}

/** The candidate pool each day: the chosen ones and the rest. */
export function candidateDays(days: readonly Day[], open: Open): ColumnsOptions {
  return byDay(days, open, '每天的候选', [
    { name: '入选', colour: 1, of: (run) => run.selected_count },
    {
      name: '没选上',
      colour: 'neutral',
      of: (run) =>
        run.candidate_count === undefined ? null : Math.max(0, run.candidate_count - (run.selected_count ?? 0)),
    },
  ]);
}

/** The feeds each day: those that answered and those that failed. */
export function feedDays(days: readonly Day[], open: Open): ColumnsOptions {
  return byDay(days, open, '每天的订阅源', [
    { name: '正常', colour: 1, of: (run) => run.feeds && (run.feeds.ok_count ?? 0) },
    { name: '失败', colour: 'danger', of: (run) => run.feeds && (run.feeds.failed_count ?? 0) },
  ]);
}

/** The chosen stories each day by the form they ended in. */
export function formDays(days: readonly Day[], open: Open): ColumnsOptions {
  return byDay(
    days,
    open,
    '每天入选的条目最后写成了什么',
    FORMS.map(({ id, colour }) => ({
      name: disposition(id) ?? id,
      colour,
      of: (run) => run.stories?.filter((story) => story.disposition === id).length,
    })),
  );
}

const REVIEWS = [
  { results: ['approved', 'confirmed_signal'], name: '通过', colour: 1 },
  { results: ['repaired'], name: storyResult('repaired'), colour: 3 },
  { results: ['withheld'], name: storyResult('withheld'), colour: 7 },
  { results: ['invalid_output', 'editor_unavailable'], name: '没能核对', colour: 'danger' },
] as const satisfies readonly { results: readonly string[]; name: string; colour: Colour }[];

/** What the review made of the written stories, each day. */
export function reviewDays(days: readonly Day[], open: Open): ColumnsOptions {
  return byDay(
    days,
    open,
    '每天核对的结果',
    REVIEWS.map(({ results, name, colour }) => ({
      name,
      colour,
      of: (run) => run.stories?.filter(({ result }) => results.some((each) => each === result)).length,
    })),
  );
}

/** A run's node by its ID. */
export const nodeOf = (run: Run | undefined, id: string): RunNode | undefined =>
  run?.nodes?.find((node) => node.node_id === id);

/** How long one step took each day against its budget; for a step of many items, the longest of them. */
export function nodeDays(days: readonly Day[], id: string, open: Open): ColumnsOptions {
  const took = (run: Run): number | undefined => {
    const node = nodeOf(run, id);
    return node && (budgetedSeconds(node) ?? seconds(node.start_time, node.end_time));
  };
  const failed = (run: Run): boolean => nodeOf(run, id)?.state === 'failed';
  const budget = days.findLast(({ run }) => nodeOf(run, id)?.budget_seconds)?.run;
  const limit = nodeOf(budget, id)?.budget_seconds ?? 0;
  // Room for the limit's name over its line, and for a day that went past it.
  const top = Math.max(limit, ...days.map(({ run }) => (run === undefined ? 0 : (took(run) ?? 0))));
  return {
    ...byDay(days, open, '每天用了多久', [
      { name: '用时', colour: 1, of: (run) => (failed(run) ? null : took(run)) },
      { name: '失败', colour: 'danger', of: (run) => (failed(run) ? took(run) : null) },
    ]),
    format: wholeSeconds,
    ...(limit > 0 ? { reference: { value: limit, name: `预算 ${wholeSeconds(limit)}` }, max: top * 1.1 } : {}),
  };
}

/** The items of one step of one run, the slowest first, against the budget each of them has; a direction opens. */
export function itemBars(node: RunNode, open: Open): BarsOptions {
  const budget = node.budget_seconds ?? 0;
  const parts = (node.items ?? [])
    .map((item): Share => {
      const took = seconds(item.start_time, item.end_time) ?? 0;
      const word = nodeState(item.state);
      return {
        name: itemName(node, item),
        value: took,
        text: took > 0 ? duration(took) : word.label,
        colour: item.state === 'failed' ? 'danger' : 1,
        rows: [{ name: '结果', value: item.error_code ? `${word.label}（${item.error_code}）` : word.label }],
        ...(item.state === 'succeeded' ? {} : { sub: word.label }),
        ...(budget > 0 ? { fill: took / budget } : {}),
        ...(node.type === 'discovery' ? { pick: () => open({ kind: 'direction', id: item.item_id ?? '' }) } : {}),
      };
    })
    .toSorted((a, b) => b.value - a.value);
  return { label: '每一项用了多久', parts, columns: 2 };
}

const cell = (tone: Tone, text: string): MatrixCell => ({ state: stateOf(tone), text });

/** Whether each day's issue was written, and whether it left. */
export function deliveryGrid(days: readonly Day[], open: Open): MatrixOptions {
  return {
    label: '最近 14 天有没有写好、有没有发出',
    at: dayLabels(days),
    rows: [
      {
        name: '写好',
        cells: days.map(({ status }) => {
          if (!status.run) return cell('unknown', '没有运行');
          if (status.edition) return cell('ok', '写好了');
          // A run that is queued or at work has not failed to write its issue: it keeps the day's own word.
          const { tone, label } = dayMark(status);
          return cell(tone, tone === 'unknown' ? label : '没有写成');
        }),
      },
      {
        name: '发出',
        cells: days.map(({ status }) => {
          const mark = dayMark(status);
          return cell(mark.tone === 'none' ? 'unknown' : mark.tone, mark.label);
        }),
      },
    ],
    rowHeight: 34,
    every: 2,
    pick: (_, column) => open({ kind: 'day', id: days[column]?.date ?? '' }),
  };
}

/** What a source's day was like: 正常，14 条里收了 6 条. */
function outcomeCell(outcome: SourceOutcome | undefined): MatrixCell {
  if (outcome === undefined) return { state: 'unknown', text: '没有记录' };
  const word = sourceCode(outcome.code);
  const read =
    outcome.entry_count === undefined ? '' : `，${outcome.entry_count} 条里收了 ${outcome.accepted_count ?? 0} 条`;
  return cell(word.tone, `${word.label}${word.tone === 'ok' ? read : ''}`);
}

/** One direction's sources over the newest runs that read them; a source opens when the page has a window for it. */
export function sourceGrid(sources: readonly FeedSource[], open?: (source: string) => void): MatrixOptions | null {
  const dates = [...new Set(sources.flatMap((source) => (source.recent ?? []).map((each) => each.issue_date ?? '')))]
    .filter(Boolean)
    .toSorted();
  if (dates.length === 0) return null;
  const rows = sources.map((source) => ({
    name: source.display_name || (source.id ?? ''),
    cells: dates.map((date) => outcomeCell(source.recent?.find((each) => each.issue_date === date))),
    ...(open === undefined ? {} : { pickName: () => open(source.id ?? '') }),
  }));
  return {
    label: '来源最近几次的情况',
    at: dates.map(shortDate),
    rows,
    ...(open === undefined ? {} : { pick: (row) => open(sources[row]?.id ?? '') }),
  };
}
