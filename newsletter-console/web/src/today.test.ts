import { describe, expect, it, vi } from 'vitest';
import type { Edition } from '@ziyixi/proto/newsletter/ui/v1/edition_wire';
import type { Overview } from '@ziyixi/proto/newsletter/ui/v1/overview_wire';
import type { Run, RunNode } from '@ziyixi/proto/newsletter/ui/v1/run_wire';
import type { FlowOptions } from '@ziyixi/ui-charts';
import { time } from './format.ts';
import { fixture } from './test/world.tsx';
import { daysOf, dropped, factsOf, flowOf, flowTotal, lanesOf, minutesOf, sentTime, stepsOf } from './today.ts';

const overview = fixture<Overview>('overview');
const { runs = [] } = fixture<{ runs: Run[] }>('recent-days');
const newest = runs[0]!;
const blocked = runs[1]!;
const edition = overview.latest_edition!;
const open = vi.fn();
const days = daysOf(overview.days ?? [], runs);

const values = (items: readonly { name: string; value: string }[]) =>
  Object.fromEntries(items.map(({ name, value }) => [name, value]));
/** What goes into a stop, or out of it. */
const amount = (flow: FlowOptions, end: 'from' | 'to', id: string): number =>
  flow.links.filter((link) => link[end] === id).reduce((sum, link) => sum + link.value, 0);

describe('the facts line', () => {
  it("says when today's issue left, the days sent, the time it took and the feeds", () => {
    expect(values(factsOf(overview))).toEqual({
      今天: `${time('2026-10-29T14:31:07.500Z')} 发出`,
      '最近 14 天': '发出 4 天',
      用时: '29 分 59 秒',
      订阅源: '2 / 3 正常',
    });
  });

  it('says why nothing left, and never takes yesterday for today', () => {
    const days_ = (overview.days ?? []).slice(1);
    const facts = values(factsOf({ ...overview, latest_run: blocked, days: [{ issue_date: '2026-10-29' }, ...days_] }));
    expect(facts['今天']).toBe('还没有运行');
    expect(facts['10月28日']).toMatch(/^没有发出，选题/);
  });

  it('never says an unconfirmed delivery was sent or was not', () => {
    const run: Run = { ...overview.latest_run, delivery_state: 'unknown' };
    expect(values(factsOf({ ...overview, latest_run: run }))['今天']).toBe('发出了没有还不确定');
  });

  it("does not take a run by hand for the day's own issue", () => {
    const run: Run = { ...overview.latest_run, trigger: 'manual', delivery_state: 'not_requested' };
    expect(values(factsOf({ ...overview, latest_run: run }))['今天']).toBe('手动，写好了，没有发出');
  });

  it('starts empty', () => {
    expect(factsOf({})).toEqual([{ name: '今天', value: '还没有运行过' }]);
  });
});

describe('the steps', () => {
  const steps = (run: Run, of: Edition | undefined = edition) =>
    Object.fromEntries(stepsOf(run, of, open).map(({ name, text, state }) => [name, [text, state]]));

  it('follows the newest run from its leads to the copy', () => {
    expect(steps(newest)).toEqual({
      搜集: ['送来 7 条，1 个源失败', 'warn'],
      选题: ['4 条候选', 'ok'],
      写作: ['入选 2 条', 'ok'],
      核对: ['没有逐条记录', 'ok'],
      发出: [time('2026-10-29T14:31:07.500Z'), 'ok'],
      备份: ['已存', 'ok'],
    });
  });

  it('leaves 线索 to the number the flow counts, and names the feeds where the step has room', () => {
    const well: Run = { ...newest, feeds: { ...newest.feeds, ok_count: 3, failed_count: 0, failures: [] } };
    expect(steps(well)['搜集']).toEqual(['订阅源送来 7 条', 'ok']);
    expect(flowTotal(well)).toBe(11);
  });

  it('shows where a run stopped and leaves what it never reached open', () => {
    const now = steps(blocked);
    expect(now['选题']).toEqual(['超出节点预算', 'danger']);
    expect(now['写作']).toEqual(['没有走到', 'idle']);
    expect(now['发出']).toEqual(['未发出', 'danger']);
    // The newest edition is another run's: its copy says nothing about this one.
    expect(now['备份']?.[1]).toBe('idle');
  });

  it('counts what the review changed', () => {
    const stories = [
      { story_id: 'a', disposition: 'deep', result: 'approved' },
      { story_id: 'b', disposition: 'brief', result: 'repaired' },
      { story_id: 'c', disposition: 'deferred', result: 'withheld' },
    ];
    expect(steps({ ...newest, stories })).toMatchObject({
      写作: ['刊出 2 条', 'ok'],
      核对: ['改了 1 条，撤下 1 条', 'ok'],
    });
  });

  it('opens the window of its part', () => {
    stepsOf(newest, edition, open)
      .find((step) => step.name === '选题')
      ?.pick?.();
    expect(open).toHaveBeenLastCalledWith({ kind: 'candidates', id: '' });
  });
});

describe('the way of the leads', () => {
  const stories = [
    { story_id: 'a', disposition: 'deep' },
    { story_id: 'b', disposition: 'deferred' },
  ];

  it('keeps every lead: what a direction found is what the pool took and dropped', () => {
    const flow = flowOf({ ...newest, stories }, open)!;
    const leads = flowTotal(newest);
    expect(leads).toBe(11);
    const first = flow.stops.filter((stop) => stop.column === 0);
    // No least width: a phone draws the whole way, its last column included, instead of scrolling it out of sight.
    expect(flow.minWidth).toBeUndefined();
    expect(first.reduce((sum, stop) => sum + amount(flow, 'from', stop.id), 0)).toBe(leads);
    expect(amount(flow, 'to', 'pool')).toBeCloseTo(amount(flow, 'from', 'pool'));
  });

  it('prints the real counts beside the enlarged part, and none for the rest', () => {
    const flow = flowOf({ ...newest, stories }, open)!;
    expect(flow.stops.filter((stop) => stop.column === 2).map(({ name, text }) => [name, text])).toEqual([
      ['深读', '1 条'],
      ['暂缓', '1 条'],
      ['没选上', '其余的'],
    ]);
  });

  it('opens a direction, a reason or the stories', () => {
    const flow = flowOf({ ...newest, stories }, open)!;
    flow.pickStop?.('direction-03-world');
    expect(open).toHaveBeenLastCalledWith({ kind: 'direction', id: '03-world' });
    flow.pickLink?.('pool', 'form-deep');
    expect(open).toHaveBeenLastCalledWith({ kind: 'stories', id: '' });
    flow.pickLink?.('direction-01-ai-ml', 'drop-history');
    expect(open).toHaveBeenLastCalledWith({ kind: 'direction', id: '01-ai-ml' });
    flow.pickStop?.('drop-research_cap');
    expect(open).toHaveBeenLastCalledWith({ kind: 'drop', id: 'research_cap' });
  });

  it('has nothing to draw for a run without a record of it, and no zero for an unrecorded reason', () => {
    expect(flowOf({ name: 'runs/a' }, open)).toBeNull();
    expect(dropped({ direction: '03-world', pooled_count: 2 }, 'history')).toBeNull();
    expect(dropped({ direction: '03-world', dropped_count: 1 }, 'history')).toBe(0);
  });
});

describe('a run on a clock', () => {
  const at = (minute: number, second = 0) => new Date(Date.UTC(2026, 9, 29, 14, minute, second)).toISOString();
  const briefs = (...spans: [number, number][]): RunNode => ({
    node_id: 'briefs',
    type: 'story_brief',
    state: 'succeeded',
    budget_seconds: 120,
    item_count: spans.length,
    start_time: at(0),
    end_time: at(9),
    items: spans.map(([from, to], index) => ({
      item_id: `story-${index}`,
      label: `合成 ${index}`,
      state: 'succeeded',
      start_time: at(from),
      end_time: at(to),
    })),
  });
  const run = (nodes: RunNode[]): Run => ({ ...newest, nodes, start_time: at(0), end_time: at(10) });
  const lanes = (of: Run, sent?: string) => lanesOf(of, sent, 0, open)?.lanes ?? [];

  it('gives a lane to each step that took time and to the delivery', () => {
    const drawn = lanes(newest, sentTime(newest, edition));
    expect(drawn.map((lane) => lane.name)).toEqual(['订阅源', '搜集', '选题', '简讯', '深读', '发出']);
    expect(drawn[1]?.runs.map((each) => each.tip.title)).toEqual(['搜集：AI', '搜集：世界']);
    expect(drawn.at(-1)?.runs[0]).toMatchObject({ colour: 'ok', from: Date.parse('2026-10-29T14:31:07.500Z') });
  });

  it('puts items that ran one after another on one lane, and those that overlapped side by side', () => {
    expect(lanes(run([briefs([0, 2], [2, 4])]))).toHaveLength(2);
    const parallel = lanes(run([briefs([0, 3], [1, 4], [3, 5])]));
    expect(parallel.map((lane) => [lane.name, lane.runs.length])).toEqual([
      ['简讯', 2],
      ['', 1],
      ['发出', 0],
    ]);
    // However many ran at once, a step takes four lanes at most.
    const many = briefs([0, 9], [0, 9], [0, 9], [0, 9], [0, 9], [0, 9]);
    expect(lanes(run([many]))).toHaveLength(5);
  });

  it('marks an item over the budget the run froze for each of them', () => {
    const [first, second] = lanes(run([briefs([0, 2], [2, 6])]))[0]?.runs ?? [];
    expect(first?.colour).toBe(1);
    expect(second?.colour).toBe('warn');
    expect(second?.tip.rows).toContainEqual({ name: '结果', value: '完成，超出预算' });
  });

  it('draws a diamond where nothing left, and no dot for a delivery whose time it does not know', () => {
    expect(lanes(blocked).at(-1)?.runs[0]).toMatchObject({ colour: 'danger', shape: 'diamond' });
    expect(lanes(runs[2]!).at(-1)).toMatchObject({ note: '已投递', runs: [] });
    expect(lanesOf({ name: 'runs/a', state: 'queued' }, undefined, 0, open)).toBeNull();
  });
});

describe('the last 14 days', () => {
  it('draws the minutes of each run, red without an issue, and a gap for a day without a run', () => {
    const chart = minutesOf(days, open);
    expect(chart.at.at(0)).toBe('10/16');
    expect(chart.at.at(-1)).toBe('10/29');
    const [sent, failed] = chart.series;
    expect(sent?.values.slice(-4)).toEqual([null, 18, null, 30]);
    expect(failed?.values.at(-2)).toBeCloseTo(7.7);
    expect([sent?.values[0], failed?.values[0]]).toEqual([null, null]);
    expect(chart.reference).toEqual({ value: 90, name: '期限 90 分钟' });
    expect(chart.note?.(12)).toMatch(/^没有发出/);
    chart.pick?.(12);
    expect(open).toHaveBeenLastCalledWith({ kind: 'day', id: '2026-10-28' });
    const byHand = runs.map((run) => (run === blocked ? { ...run, trigger: 'manual' as const } : run));
    expect(minutesOf(daysOf(overview.days ?? [], byHand), open).note?.(12)).toMatch(/^手动，没有发出/);
  });
});

it('uses a neutral series for written and unconfirmed issues', () => {
  const drawn = minutesOf(
    (['not_requested', 'unknown', 'rejected'] as const).map((delivery_state) => ({
      date: '2026-10-29',
      run: newest,
      status: { run: newest.name, run_state: 'ready', delivery_state, edition: newest.edition },
    })),
    open,
  );
  expect(drawn.series.find((s) => s.colour === 1)?.values).toEqual([null, null, null]);
  expect(drawn.series.find((s) => s.colour === 'danger')?.values).toEqual([null, null, null]);
  expect(drawn.series.find((s) => s.colour === 'neutral')?.values).toEqual([30, 30, 30]);
});
it('keeps pending writing and delivery distinct from a stopped edition', () => {
  for (const state of ['running', 'queued'] as const) {
    const ongoing: Run = { ...blocked, state, nodes: [{ node_id: 'write', type: 'story_brief', state: 'pending' }] };
    const steps = stepsOf(ongoing, undefined, open);
    expect(steps.find((s) => s.name === '写作')?.text).toBe(state === 'queued' ? '等待开始' : '还没到这一步');
    expect(steps.find((s) => s.name === '发出')?.text).toBe(state === 'queued' ? '排队中' : '运行中');
  }
});
