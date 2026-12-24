/** 来源: where a run's leads come from, all directions at once and one at a time. Pure functions. */
import type { BarsOptions, ColumnsOptions, Fact, HeatOptions, RecordGroup, Share, State } from '@ziyixi/ui-charts';
import type { RailGroup } from '@ziyixi/ui-charts/react';
import type { Run, SourceOutcome } from '@ziyixi/proto/newsletter/ui/v1/run_wire';
import type {
  ConfigRevision,
  Direction,
  FeedSource,
  NodeBudget,
  SourceCatalog,
} from '@ziyixi/proto/newsletter/ui/v1/source_catalog_wire';
import {
  budgetSeconds,
  count,
  directionName,
  issueDate,
  nodeNameById,
  nodeState,
  short,
  shortDate,
  sourceCode,
  time,
  wholeSeconds,
} from './format.ts';
import { sourcesHref } from './route.ts';
import { dayLabels, stateOf, type Day } from './today.ts';

/** The part of the page about the settings, and the sources no direction reads, beside the directions' IDs. */
export const SETTINGS = 'config';
export const OTHERS = 'others';

/** Whether a run came to its pool. While it searches, or when it stopped before, its 0 of every direction says nothing. */
const hasPool = (run: Run | undefined): boolean =>
  (run?.funnel ?? []).some((row) => (row.pooled_count ?? 0) > 0 || row.dropped_count !== undefined);

/** 候选, as on the first screen: how many of a direction's leads a run took into the pool; nothing without a pool. */
export function pooledOf(run: Run | undefined, direction: string | undefined): number | undefined {
  const row = hasPool(run) ? run?.funnel?.find((each) => each.direction === direction) : undefined;
  return row && (row.pooled_count ?? 0);
}

/** The newest day's run, when it was read: the one the directions' own states are of. */
export const newestRun = (days: readonly Day[]): Run | undefined => days.findLast(({ status }) => status.run)?.run;

/** The run whose counts the page shows, and what to call it: an earlier one, by its day, until the newest has a pool. */
export interface Counted {
  readonly run: Run;
  readonly when: string;
}
export function countedOf(days: readonly Day[]): Counted | undefined {
  const run = days.findLast((day) => hasPool(day.run))?.run;
  return run && { run, when: run === newestRun(days) ? '最近一次' : issueDate(run.issue_date) };
}

/** A source a run only checks itself against: it gives no leads, and the run does not count it among its feeds. */
const isReference = (source: FeedSource): boolean => source.kind === 'current_events';

/** What a source's newest run made of it; nothing for one that is switched off or was never read. */
const latestOf = (source: FeedSource): SourceOutcome | undefined => (source.enabled ? source.recent?.[0] : undefined);
const failing = (source: FeedSource): boolean => (latestOf(source)?.code ?? 'ok') !== 'ok';

export const directionTitle = (direction: Direction): string => direction.title || directionName(direction.id);

export function sourcesOf(catalog: SourceCatalog, id: string): FeedSource[] {
  const known = new Set((catalog.directions ?? []).map((direction) => direction.id));
  return (catalog.sources ?? []).filter((source) =>
    id === OTHERS ? !known.has(source.direction_id) : source.direction_id === id,
  );
}

/** How a direction stands: its own last run, then whether each of its sources could be read. */
export function directionState(direction: Direction, sources: readonly FeedSource[]): State {
  const own = direction.latest_state ? stateOf(nodeState(direction.latest_state).tone) : 'idle';
  return own === 'ok' && sources.some(failing) ? 'warn' : own;
}

/** The list beside the page: every direction with how it stands and what `run` took from it, then the settings. */
export function sourceRail(catalog: SourceCatalog, run: Run | undefined): RailGroup[] {
  const directions = (catalog.directions ?? []).map((direction) => {
    const pooled = pooledOf(run, direction.id);
    return {
      id: direction.id ?? '',
      name: directionName(direction.id),
      href: sourcesHref({ show: direction.id ?? '' }),
      state: directionState(direction, sourcesOf(catalog, direction.id ?? '')),
      ...(pooled === undefined ? {} : { text: `${pooled} 条` }),
    };
  });
  const others = sourcesOf(catalog, OTHERS);
  const rest = others.length === 0 ? [] : [{ id: OTHERS, name: '不属于方向的', href: sourcesHref({ show: OTHERS }) }];
  return [
    { name: '搜集的方向', items: [...directions, ...rest] },
    { name: '怎么跑', items: [{ id: SETTINGS, name: '时限和规则', href: sourcesHref({ show: SETTINGS }) }] },
  ];
}

/** The line over the page about all of them; `counted` is the run the bars under it show. */
export function sourceFacts(catalog: SourceCatalog, counted: Counted | undefined): Fact[] {
  const feeds = (catalog.sources ?? []).filter((source) => source.enabled && !isReference(source));
  const failed = feeds.filter(failing).length;
  const pooled = (counted?.run.funnel ?? []).reduce((sum, { pooled_count: many }) => sum + (many ?? 0), 0);
  const personal = catalog.personal_input;
  const read = personal?.last_fetch_time ? `最近读于 ${time(personal.last_fetch_time, true)}` : '还没有读过';
  const personalWords = personal?.last_error_code ? `没读到（${personal.last_error_code}）` : read;
  return [
    { name: '订阅源', value: `${feeds.length} 个${failed > 0 ? `，${failed} 个没读到` : '，都读到了'}` },
    { name: '方向', value: `${catalog.directions?.length ?? 0} 个` },
    ...(counted === undefined ? [] : [{ name: counted.when, value: `${count(pooled)} 条候选` }]),
    { name: '个人事项', value: personal?.enabled ? personalWords : '没有启用' },
    { name: '记住不再写的', value: `${count(catalog.history_candidate_count ?? 0)} 条` },
  ];
}

/** How many leads of each direction went into the pool, day by day; a row opens its direction. */
export function directionHeat(
  directions: readonly Direction[],
  days: readonly Day[],
  open: (direction: string) => void,
): HeatOptions {
  return {
    label: '每个方向每天进候选的条数',
    rows: directions.map((direction) => directionName(direction.id)),
    columns: dayLabels(days),
    values: directions.map(({ id }) => days.map(({ run }) => pooledOf(run, id) ?? null)),
    height: directions.length * 30 + 22,
    unit: ' 条',
    every: 2,
    pick: (row) => open(directions[row]?.id ?? ''),
  };
}

/** A source's name where only its ID was recorded; the ID until the names are read, and for a source since removed. */
export const sourceName = (catalog: SourceCatalog | undefined, id: string | undefined): string =>
  catalog?.sources?.find((source) => source.id === id)?.display_name ?? id ?? '未命名来源';

/**
 * A source's outcome in one run, in words: 4 条线索（14 条中 6 条可用）, or why it failed. A reference source gives no
 * leads, only the events the run is checked against.
 */
export function outcomeText(outcome: SourceOutcome | undefined, reference = false): string {
  if (outcome === undefined) return '还没有读过';
  const word = sourceCode(outcome.code);
  if (outcome.code !== 'ok') return `${word.label}${word.label === outcome.code ? '' : `（${outcome.code ?? ''}）`}`;
  if (reference) return `正常，参照 ${outcome.entry_count ?? 0} 条事件，不产生线索`;
  if (outcome.seed_count === undefined) return '正常，那时还不记线索数';
  if (outcome.seed_count === 0) return '正常，没有新线索';
  const found =
    outcome.entry_count === undefined ? '' : `（${outcome.entry_count} 条中 ${outcome.accepted_count ?? 0} 条可用）`;
  return `${outcome.seed_count} 条线索${found}`;
}

/** The sources the newest run could not read, in a word why; each opens its window, which has the code and the rest. */
export function failedSources(catalog: SourceCatalog, open: (source: FeedSource) => void): RecordGroup[] {
  const rows = (catalog.sources ?? []).filter(failing).map((source) => ({
    id: source.id ?? '',
    state: 'danger' as const,
    name: source.display_name || (source.id ?? ''),
    text: `${sourceCode(latestOf(source)?.code).label}${isReference(source) ? '，只用来核对' : ''}`,
    figures: [shortDate(latestOf(source)?.issue_date)],
    pick: () => open(source),
  }));
  return rows.length === 0 ? [] : [{ title: '最近一次运行', note: `${rows.length} 个`, rows }];
}

/** What one source sent in its newest runs: what could be used, and the rest. */
export function sourceColumns(source: FeedSource): ColumnsOptions | null {
  const recent = (source.recent ?? []).filter(({ entry_count: entries }) => entries !== undefined).toReversed();
  if (recent.length === 0) return null;
  return {
    label: '最近几次送来的条数',
    at: recent.map(({ issue_date: date }) => shortDate(date)),
    series: [
      { name: '可用', colour: 1, values: recent.map(({ accepted_count: used }) => used ?? 0) },
      {
        name: '没有收',
        colour: 'neutral',
        values: recent.map(({ entry_count: all, accepted_count: used }) => Math.max(0, (all ?? 0) - (used ?? 0))),
      },
    ],
    height: 150,
    every: 1,
  };
}

/** Each run's outcome of one source, the newest first. */
export const outcomeRows = (source: FeedSource): RecordGroup[] => [
  {
    title: '每一次',
    rows: (source.recent ?? []).map((outcome) => ({
      id: outcome.issue_date ?? '',
      state: stateOf(sourceCode(outcome.code).tone),
      name: issueDate(outcome.issue_date, true),
      text: outcomeText(outcome, isReference(source)),
    })),
  },
];

/**
 * How near its limit each step's slowest run came, over at most seven daily runs. An overrun is counted against the
 * limit its run began with, so a step can have one and stand under today's.
 */
export function budgetBars(budgets: readonly NodeBudget[]): BarsOptions {
  const parts = budgets.flatMap((budget): Share[] => {
    const { budget_seconds: limit, recent_max_seconds: most, recent_median_seconds: usual } = budget;
    if (!limit || most === undefined) return [];
    const over = budget.overrun_count ? `，超过 ${budget.overrun_count} 次` : '';
    return [
      {
        name: nodeNameById(budget.node_id),
        value: most,
        text: budgetSeconds(most),
        sub: `限 ${wholeSeconds(limit)}${over}`,
        fill: most / limit,
        colour: budget.overrun_count ? 'danger' : most > limit * 0.8 ? 'warn' : 1,
        rows: [{ name: '一般', value: budgetSeconds(usual ?? most) }],
      },
    ];
  });
  return { label: '每一步最慢的一次离时限多远', parts };
}

const revisionDays = ({ first_issue_date: first, last_issue_date: last }: ConfigRevision): string =>
  first === last ? issueDate(first) : `${issueDate(first)}到${issueDate(last)}`;

/** The versions of the settings the newest runs used. */
export const revisionRows = (history: readonly ConfigRevision[], active: string | undefined): RecordGroup[] => [
  {
    title: '最近用过的版本',
    rows: history.map((revision) => ({
      id: revision.revision ?? '',
      name: short(revision.revision),
      text: revision.revision === active ? `${revisionDays(revision)}，现在用的` : revisionDays(revision),
      figures: [`${revision.run_count ?? 0} 次运行`],
    })),
  },
];
