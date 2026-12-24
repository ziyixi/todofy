/**
 * The first screen's data, shaped into facts, steps and chart options: the newest run's way from leads to an issue, its
 * steps on a clock, and the last 14 days. Pure functions over the API's wire messages; what a mark opens is a
 * parameter (`open`), so a window can draw the same charts.
 */
import type {
  Colour,
  ColumnsOptions,
  Fact,
  FlowLink,
  FlowOptions,
  FlowStop,
  State,
  Step,
  TimelineLane,
  TimelineOptions,
  TimelineRun,
} from '@ziyixi/ui-charts';
import type { Edition, StoryOutcome } from '@ziyixi/proto/newsletter/ui/v1/edition_wire';
import type { DayStatus, Overview } from '@ziyixi/proto/newsletter/ui/v1/overview_wire';
import type { DirectionFunnel, Run, RunNode, RunNodeItem } from '@ziyixi/proto/newsletter/ui/v1/run_wire';
import {
  count,
  directionName,
  disposition,
  dropReason,
  duration,
  failureKind,
  issueDate,
  nodeName,
  nodeState,
  archiveState,
  seconds,
  shortDate,
  time,
  trigger,
  wholeSeconds,
  type Tone,
} from './format.ts';
import { dayMark, deliveryOutcome, stopSentence } from './outcome.ts';
import type { Opened } from './route.ts';

export type Open = (what: Opened) => void;

/** One day of the 14: what the overview says of it, and its run when it had one. */
export interface Day {
  readonly date: string;
  readonly status: DayStatus;
  readonly run: Run | undefined;
}

/** The overview's 14 days, the oldest first as the charts read. */
export function daysOf(statuses: readonly DayStatus[], runs: readonly Run[]): readonly Day[] {
  const byDate = new Map(runs.map((run) => [run.issue_date, run]));
  return statuses
    .map((status) => ({ date: status.issue_date ?? '', status, run: byDate.get(status.issue_date) }))
    .toReversed();
}

/** The names under a chart's 14 columns. */
export const dayLabels = (days: readonly Day[]): string[] => days.map((day) => shortDate(day.date));

const STATES: Readonly<Record<Tone, State>> = {
  ok: 'ok',
  warn: 'warn',
  bad: 'danger',
  unknown: 'unknown',
  none: 'idle',
};
export const stateOf = (tone: Tone): State => STATES[tone];

/** When the mail service took the run's own issue; the overview knows it for the newest issue only. */
export function sentTime(run: Run | undefined, edition: Edition | undefined): string | undefined {
  if (run === undefined || edition === undefined || edition.run !== run.name) return undefined;
  return edition.delivery?.state === 'provider_accepted' ? edition.delivery.update_time : undefined;
}

/** How a run's delivery stands, in a few words: 06:29 发出, 没有发出. */
function deliveryWords(run: Run, sent: string | undefined): string {
  switch (run.delivery_state) {
    case 'provider_accepted':
      return sent === undefined ? '已发出' : `${time(sent)} 发出`;
    case 'unknown':
      return '发出了没有还不确定';
    case 'submitting':
      return '正在发出';
    case 'rejected':
      return '邮件服务拒绝了';
    case 'simulated':
      return '只模拟发出';
    default:
      return '写好了，没有发出';
  }
}

/** How a run ended, beside words that say which run it was. */
export function endingOf(run: Run, sent?: string): string {
  switch (run.state) {
    case 'queued':
      return '排队中';
    case 'running':
      return '正在运行';
    case 'blocked':
    case 'failed':
      return `没有发出，${stopSentence(run)}`;
    default:
      return deliveryWords(run, sent);
  }
}

/** 手动，写好了，没有发出: a run that was not the day's own says so first, or a test looks like a failed issue. */
export function runWords(run: Run, sent?: string): string {
  const { trigger: begun = 'scheduled' } = run;
  return begun === 'scheduled' ? endingOf(run, sent) : `${trigger(begun)}，${endingOf(run, sent)}`;
}

/** The line under the bar: today, the last 14 days, how long it took, the feeds. */
export function factsOf(overview: Overview): Fact[] {
  const days = overview.days ?? [];
  const run = overview.latest_run;
  const today = days[0]?.issue_date;
  const facts: Fact[] = [];
  if (run === undefined) return [{ name: '今天', value: '还没有运行过' }];
  if (run.issue_date !== today) facts.push({ name: '今天', value: '还没有运行' });
  facts.push({
    name: run.issue_date === today ? '今天' : issueDate(run.issue_date),
    value: runWords(run, sentTime(run, overview.latest_edition)),
  });
  const sent = days.filter((day) => day.delivery_state === 'provider_accepted').length;
  facts.push({ name: `最近 ${days.length} 天`, value: `发出 ${sent} 天` });
  const elapsed = seconds(run.start_time, run.end_time);
  if (elapsed !== undefined) facts.push({ name: '用时', value: duration(elapsed) });
  if (run.feeds)
    facts.push({ name: '订阅源', value: `${run.feeds.ok_count ?? 0} / ${run.feeds.source_count ?? 0} 正常` });
  return facts;
}

// ---- The steps ----------------------------------------------------------------------------------------------------

export const PUBLISHED = ['deep', 'brief', 'watch'] as const;
/** The stories the run printed. */
export const publishedOf = (run: Run | undefined): StoryOutcome[] =>
  (run?.stories ?? []).filter((story) => PUBLISHED.some((form) => form === story.disposition));

const WRITING = ['story_brief', 'story_deep'];

/** One feed in ten failing is an ordinary day. */
function feedsAreThin(run: Run): boolean {
  return (run.feeds?.failed_count ?? 0) * 10 > (run.feeds?.source_count ?? 0);
}

/** How a step stands from its nodes: stopped the run, went on in part, not reached, or fine. */
function nodesState(run: Run, types: readonly string[]): State {
  const nodes = (run.nodes ?? []).filter((node) => types.includes(node.type ?? ''));
  if (nodes.some((node) => node.state === 'failed' && !node.continue_on_error)) return 'danger';
  if (nodes.some((node) => node.state === 'running')) return 'unknown';
  if (nodes.length === 0 || nodes.every((node) => node.state === 'pending')) return 'idle';
  if (nodes.some((node) => node.state === 'failed' || node.state === 'unknown' || (node.failed_item_count ?? 0) > 0))
    return 'warn';
  return types.includes('api_feed') && feedsAreThin(run) ? 'warn' : 'ok';
}

function pendingStep(run: Run): string {
  if (run.state === 'queued') return '等待开始';
  return run.state === 'running' ? '还没到这一步' : '没有走到';
}

/** A step's words: its result, unless it has none yet or the run stopped in it. */
function stepText(run: Run, state: State, result: string): string {
  if (state === 'danger') return failureKind(run.failure?.kind, run.failure?.error_code ?? run.stop_reason);
  if (state === 'idle') return pendingStep(run);
  return state === 'unknown' ? '正在进行' : result;
}

/** What went wrong in a step that went on: 1 个方向失败. */
function troubles(run: Run, types: readonly string[], unit: string): string {
  const failed = (run.nodes ?? [])
    .filter((node) => types.includes(node.type ?? ''))
    .reduce((sum, node) => sum + (node.failed_item_count ?? 0), 0);
  return failed === 0 ? '' : `，${failed} ${unit}失败`;
}

/**
 * 订阅源送来 203 条, or 送来 203 条，5 个源失败: a step has no room for more, and what failed must not be cut off. 线索 is
 * the flow's word: its total also has what the directions found by searching.
 */
function collectedWords(run: Run): string {
  const sent = run.feeds?.seed_count;
  const feeds = feedsAreThin(run) ? `，${run.feeds?.failed_count ?? 0} 个源失败` : '';
  const failed = `${feeds}${troubles(run, ['discovery'], '个方向')}`;
  if (sent === undefined) return `${run.feeds?.ok_count ?? 0} 个来源${failed}`;
  return `${failed === '' ? '订阅源' : ''}送来 ${count(sent)} 条${failed}`;
}

/** 刊出 6 条, or how many were chosen where the run kept no story outcomes. */
function publishedWords(run: Run): string {
  if (run.stories !== undefined) return `刊出 ${publishedOf(run).length} 条`;
  return run.selected_count === undefined ? '没有逐条记录' : `入选 ${run.selected_count} 条`;
}

/** What the review changed: 改了 1 条，撤下 1 条. */
function reviewWords(stories: readonly StoryOutcome[]): string {
  const of = (result: string) => stories.filter((story) => story.result === result).length;
  const parts = [
    of('repaired') > 0 ? `改了 ${of('repaired')} 条` : '',
    of('withheld') > 0 ? `撤下 ${of('withheld')} 条` : '',
  ].filter(Boolean);
  if (parts.length > 0) return parts.join('，');
  const read = stories.filter((story) => story.result).length;
  return read === 0 ? '没有逐条记录' : `${read} 条都通过`;
}

function reviewState(run: Run): State {
  const written = nodesState(run, WRITING);
  const broken = (run.stories ?? []).some(
    ({ result }) => result === 'invalid_output' || result === 'editor_unavailable',
  );
  return written === 'ok' && broken ? 'warn' : written;
}

function deliveryStep(run: Run, sent: string | undefined): Pick<Step, 'text' | 'state'> {
  const mark = dayMark({ run: run.name, run_state: run.state, delivery_state: run.delivery_state });
  const state = stateOf(mark.tone);
  if (run.state !== 'ready') return { text: mark.label, state };
  return { text: sent === undefined ? deliveryWords(run, sent) : time(sent), state };
}

export const STEP_NAMES = ['搜集', '选题', '写作', '核对', '发出', '备份'] as const;

/** The way of the newest run from leads to the issue in the owner's hands and its copy. */
export function stepsOf(run: Run, edition: Edition | undefined, open: Open): Step[] {
  const collected = nodesState(run, ['api_feed', 'discovery']);
  const chosen = nodesState(run, ['deduplicate', 'selection']);
  const written = nodesState(run, WRITING);
  const reviewed = reviewState(run);
  const copy = archiveState(edition?.run === run.name ? edition?.archive?.state : undefined);
  const step = (name: string, text: string, state: State, kind: Opened['kind']): Step => ({
    name,
    text,
    state,
    pick: () => open({ kind, id: '' }),
  });
  const { text, state } = deliveryStep(run, sentTime(run, edition));
  return [
    step('搜集', stepText(run, collected, collectedWords(run)), collected, 'feeds'),
    step('选题', stepText(run, chosen, `${run.candidate_count ?? 0} 条候选`), chosen, 'candidates'),
    step('写作', stepText(run, written, publishedWords(run) + troubles(run, WRITING, '条')), written, 'stories'),
    step('核对', stepText(run, reviewed, reviewWords(run.stories ?? [])), reviewed, 'review'),
    step('发出', text, state ?? 'ok', 'delivery'),
    { name: '备份', text: copy.label, state: stateOf(copy.tone), href: '#/backup' },
  ];
}

// ---- From leads to stories ----------------------------------------------------------------------------------------

export const DROPS = ['history', 'duplicate', 'research_cap', 'pool_cap'] as const;
/** The forms a chosen story can end in, in the order the charts stack them. */
export const FORMS = [
  { id: 'deep', colour: 4 },
  { id: 'brief', colour: 1 },
  { id: 'watch', colour: 3 },
  { id: 'deferred', colour: 7 },
] as const satisfies readonly { id: string; colour: Colour }[];

/** How many of a direction's candidates the pool left out for `reason`; null where that was not recorded. */
export function dropped(row: DirectionFunnel, reason: string): number | null {
  if (row.dropped_count === undefined) return null;
  return (row.drops ?? []).find((drop) => drop.reason === reason)?.count ?? 0;
}

const total = (values: readonly (number | null | undefined)[]): number =>
  values.reduce<number>((sum, value) => sum + (value ?? 0), 0);

/** The chosen stories take this share of the pool's height: at the true scale a handful of thirty is a hairline. */
const CHOSEN_SHARE = 0.72;

/** The pool's part: one ribbon per form of story, and the rest. */
function storyFlow(run: Run, pooled: number): { stops: FlowStop[]; links: FlowLink[] } {
  const stories = run.stories ?? [];
  const forms = FORMS.map((form) => ({
    ...form,
    name: disposition(form.id) ?? form.id,
    stories: stories.filter((story) => story.disposition === form.id).length,
  })).filter((form) => form.stories > 0);
  const chosen = total(forms.map((form) => form.stories));
  const all = (run.candidate_count ?? 0) <= chosen;
  const share = chosen === 0 ? 0 : all ? 1 : CHOSEN_SHARE;
  const stops: FlowStop[] = forms.map(({ id, name, colour, stories: many }) => ({
    id: `form-${id}`,
    name,
    column: 2,
    colour,
    text: `${many} 条`,
  }));
  const links: FlowLink[] = forms.map(({ id, stories: many }) => ({
    from: 'pool',
    to: `form-${id}`,
    value: (pooled * share * many) / chosen,
    text: `${many} 条`,
  }));
  if (share < 1) {
    stops.push({ id: 'left', name: '没选上', column: 2, colour: 'quiet', text: '其余的' });
    links.push({ from: 'pool', to: 'left', value: pooled * (1 - share), text: '其余的' });
  }
  return { stops, links };
}

const OPENS: Readonly<Record<string, Opened['kind']>> = { pool: 'candidates', left: 'candidates' };
/** What a stop opens: `drop-history` and `direction-03-world` name themselves, a form opens the stories. */
function stopOpens(id: string): Opened {
  const at = id.indexOf('-');
  if (at < 0) return { kind: OPENS[id] ?? 'candidates', id: '' };
  if (id.startsWith('form-')) return { kind: 'stories', id: '' };
  return { kind: id.startsWith('drop-') ? 'drop' : 'direction', id: id.slice(at + 1) };
}

/** The leads of every direction, what the pool kept and why it dropped the rest, and what became of the kept ones. */
export function flowOf(run: Run, open: Open, height = 262): FlowOptions | null {
  const rows = (run.funnel ?? []).filter((row) => (row.pooled_count ?? 0) + (row.dropped_count ?? 0) > 0);
  if (rows.length === 0) return null;
  const pooled = total(rows.map((row) => row.pooled_count));
  const directions = rows.map((row) => ({
    id: `direction-${row.direction ?? ''}`,
    name: directionName(row.direction),
    column: 0,
    rows: [
      { name: '进候选', value: `${row.pooled_count ?? 0}` },
      { name: '入选', value: `${row.selected_count ?? 0}` },
      { name: '刊出', value: `${row.published_count ?? 0}` },
    ],
  }));
  const reasons = DROPS.filter((reason) => rows.some((row) => (dropped(row, reason) ?? 0) > 0));
  const after = storyFlow(run, pooled);
  return {
    label: '每个方向的线索走到了哪一步',
    height,
    unit: '',
    stops: [
      ...directions,
      { id: 'pool', name: '候选', column: 1, colour: 1, text: `${run.candidate_count ?? pooled} 条` },
      ...reasons.map((reason) => ({ id: `drop-${reason}`, name: dropReason(reason), column: 1 }) as const),
      ...after.stops,
    ],
    links: [
      ...rows.flatMap((row) => [
        { from: `direction-${row.direction ?? ''}`, to: 'pool', value: row.pooled_count ?? 0 },
        ...reasons.map((reason) => ({
          from: `direction-${row.direction ?? ''}`,
          to: `drop-${reason}`,
          value: dropped(row, reason) ?? 0,
        })),
      ]),
      ...after.links,
    ],
    pickStop: (id) => open(stopOpens(id)),
    pickLink: (from, to) => open(stopOpens(from === 'pool' ? to : from)),
  };
}

/** How many leads and finds the flow starts with. */
export const flowTotal = (run: Run): number =>
  total((run.funnel ?? []).map((row) => (row.pooled_count ?? 0) + (row.dropped_count ?? 0)));

// ---- One run on a clock ---------------------------------------------------------------------------------------------

/** A step this short took no time worth a lane. */
const SHORTEST = 5;

function worthALane(node: RunNode): boolean {
  if ((node.budget_seconds ?? 0) > 0 || node.state === 'failed' || node.state === 'unknown') return true;
  return (seconds(node.start_time, node.end_time) ?? 0) >= SHORTEST;
}

/** The name of a node's item: a direction's name, or a story's title. */
export const itemName = (node: RunNode, item: RunNodeItem): string =>
  node.type === 'discovery' ? directionName(item.item_id) : (item.label ?? item.item_id ?? '');

/** The name of an item that a failure or a model call has only as its ID, as the run's own step names it. */
export function itemNamed(run: Run, nodeId: string | undefined, itemId: string): string {
  const node = run.nodes?.find((each) => each.node_id === nodeId);
  const item = node?.items?.find((each) => each.item_id === itemId) ?? { item_id: itemId };
  return node === undefined ? itemId : itemName(node, item);
}

const RUN_COLOURS: Readonly<Record<string, Colour>> = { failed: 'danger', unknown: 'warn', running: 'neutral' };

const SEAM = 4000;

interface Attempt {
  readonly name: string;
  readonly state: string | undefined;
  readonly error: string | undefined;
  readonly start: string | undefined;
  readonly end: string | undefined;
}

/** One attempt as a bar, red when it failed, ochre when it ran past the budget its run froze. */
function attemptRun(attempt: Attempt, budget: number, now: number, pick: () => void): TimelineRun[] {
  if (!attempt.start) return [];
  const from = Date.parse(attempt.start);
  const to = attempt.end ? Date.parse(attempt.end) : now;
  const over = budget > 0 && to - from > budget * 1000;
  const word = nodeState(attempt.state).label;
  return [
    {
      from,
      // A seam: the next one often starts the moment this one ends.
      to: Math.max(to - (to - from > 4 * SEAM ? SEAM : 0), from + 1),
      colour: RUN_COLOURS[attempt.state ?? ''] ?? (over ? 'warn' : 1),
      tip: {
        title: attempt.name,
        rows: [
          { name: '用时', value: duration((to - from) / 1000) },
          ...(budget > 0 ? [{ name: '预算', value: wholeSeconds(budget) }] : []),
          { name: '结果', value: over && attempt.state === 'succeeded' ? `${word}，超出预算` : word },
        ],
        ...(attempt.error ? { note: attempt.error } : {}),
      },
      pick,
    },
  ];
}

/** The word at the end of a node's lane: how long it took, or what went wrong. */
function laneNote(node: RunNode, pending: string): string {
  if (node.failed_item_count && node.state === 'succeeded') return `${node.failed_item_count} 项失败`;
  if (node.state !== 'succeeded') return node.state === 'pending' ? pending : nodeState(node.state).label;
  return duration(seconds(node.start_time, node.end_time));
}

/** The most lanes one step takes, when many of its items ran at the same time. */
const MOST_TRACKS = 4;

/** The items side by side: each on the first track that is free when it starts. */
function tracksOf(items: readonly RunNodeItem[]): RunNodeItem[][] {
  const tracks: { items: RunNodeItem[]; free: number }[] = [];
  for (const item of items.toSorted((a, b) => (a.start_time ?? '').localeCompare(b.start_time ?? ''))) {
    const start = Date.parse(item.start_time ?? '');
    const end = item.end_time ? Date.parse(item.end_time) : Infinity;
    let track = tracks.find(({ free }) => free <= start);
    if (track === undefined && tracks.length < MOST_TRACKS) tracks.push((track = { items: [], free: 0 }));
    track ??= tracks.reduce((soonest, each) => (each.free < soonest.free ? each : soonest));
    track.items.push(item);
    track.free = end;
  }
  return tracks.map((track) => track.items);
}

/** A step's lane, or a lane for each of the items that ran at the same time; the first one carries the name. */
function nodeLanes(node: RunNode, now: number, open: Open, pending: string): TimelineLane[] {
  const pick = () => open({ kind: 'node', id: node.node_id ?? '' });
  const budget = node.budget_seconds ?? 0;
  const name = nodeName(node);
  const bar = (part: string, of: RunNode | RunNodeItem, limit: number) =>
    attemptRun(
      { name: part, state: of.state, error: of.error_code, start: of.start_time, end: of.end_time },
      limit,
      now,
      pick,
    );
  const items = (node.items ?? []).filter((item) => item.start_time);
  // A mapped step's budget is each item's, never the whole step's.
  if (items.length === 0)
    return [{ name, runs: bar(name, node, node.item_count ? 0 : budget), note: laneNote(node, pending), pick }];
  return tracksOf(items).map((track, index) => ({
    name: index === 0 ? name : '',
    runs: track.flatMap((item) => bar(`${name}：${itemName(node, item)}`, item, budget)),
    ...(index === 0 ? { note: laneNote(node, pending), pick } : {}),
  }));
}

/** The last lane: the moment the issue left, or that it did not. */
function deliveryLane(run: Run, sent: string | undefined, end: number, open: Open): TimelineLane {
  const pick = () => open({ kind: 'delivery', id: '' });
  const mark = dayMark({ run: run.name, run_state: run.state, delivery_state: run.delivery_state });
  const at = sent === undefined ? end : Date.parse(sent);
  const tip = { title: '发出', rows: [{ name: '', value: endingOf(run, sent) }] };
  const lane = { name: '发出', note: sent === undefined ? mark.label : time(sent), pick };
  // An issue the overview has no time for was sent some time after the run: no dot rather than a wrong one.
  if (mark.tone === 'none' || run.state === 'running' || run.state === 'queued') return { ...lane, runs: [] };
  if (mark.tone === 'ok')
    return { ...lane, runs: sent === undefined ? [] : [{ from: at, to: at, colour: 'ok', tip, pick }] };
  const colour = mark.tone === 'bad' ? 'danger' : 'warn';
  return { ...lane, runs: [{ from: at, to: at, colour, shape: 'diamond', tip, pick }] };
}

/** The room the lanes share, so the first screen ends where the window does. */
const LANES_HEIGHT = 180;

/** One run's steps on a clock, each direction and story its own bar, with the moment the issue left. */
export function lanesOf(run: Run, sent: string | undefined, now: number, open: Open): TimelineOptions | null {
  if (!run.start_time) return null;
  const from = Date.parse(run.start_time);
  const end = run.end_time ? Date.parse(run.end_time) : now;
  const lanes = [
    ...(run.nodes ?? []).filter(worthALane).flatMap((node) => nodeLanes(node, end, open, pendingStep(run))),
    deliveryLane(run, sent, end, open),
  ];
  return {
    label: `${issueDate(run.issue_date)}这次运行的每一步`,
    from,
    to: Math.max(end, sent === undefined ? 0 : Date.parse(sent)) + 20_000,
    lanes,
    laneHeight: Math.min(27, Math.max(15, Math.floor(LANES_HEIGHT / lanes.length))),
  };
}

// ---- The last 14 days -----------------------------------------------------------------------------------------------

const minutes = (value: number | undefined): number | null => (value === undefined ? null : Math.round(value / 6) / 10);

/** What happened on a day, under its column's number. */
export function dayWords(day: Day): string {
  const mark = dayMark(day.status);
  return day.run === undefined || mark.tone === 'ok' ? mark.label : runWords(day.run);
}

/** How long each day's run took, red on the days without an issue, against the whole run's deadline. */
export function minutesOf(days: readonly Day[], open: Open, height = 196): ColumnsOptions {
  const took = days.map(({ run }) => minutes(seconds(run?.start_time, run?.end_time)));
  const outcomes = days.map(({ status }) => deliveryOutcome(status));
  const deadline = days.findLast((day) => day.run?.deadline_seconds)?.run?.deadline_seconds ?? 0;
  return {
    label: '最近 14 天每次运行的用时',
    at: dayLabels(days),
    series: [
      { name: '已投递', values: took.map((value, index) => (outcomes[index] === 'sent' ? value : null)), colour: 1 },
      {
        name: '没有写成',
        values: took.map((value, index) => (outcomes[index] === 'stopped' ? value : null)),
        colour: 'danger',
      },
      {
        name: '写好了，未确认发出',
        values: took.map((value, index) =>
          outcomes[index] === 'written' || outcomes[index] === 'unconfirmed' ? value : null,
        ),
        colour: 'neutral',
      },
    ],
    height,
    every: 2,
    format: (value) => `${count(value)} 分`,
    ...(deadline > 0
      ? { reference: { value: deadline / 60, name: `期限 ${count(deadline / 60)} 分钟` }, max: (deadline / 60) * 1.1 }
      : {}),
    note: (index) => (days[index] === undefined ? undefined : dayWords(days[index])),
    pick: (index) => open({ kind: 'day', id: days[index]?.date ?? '' }),
  };
}
