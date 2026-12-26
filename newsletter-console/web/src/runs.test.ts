import { describe, expect, it, vi } from 'vitest';
import type { Overview } from '@ziyixi/proto/newsletter/ui/v1/overview_wire';
import type { Run } from '@ziyixi/proto/newsletter/ui/v1/run_wire';
import { historyWords, interfaceRows, onlyRun, runFacts, runHistory, runRows, runsIn, serviceRows } from './runs.ts';
import { BLOCKED_RUN, fixture } from './test/world.tsx';
import { dayStart } from './times.ts';

const { runs } = fixture<{ runs: Run[] }>('runs');
const overview = fixture<Overview>('overview');
const day = (date: string) => [dayStart(date), dayStart(date) + 1] as const;

describe('the runs over time', () => {
  it('draws the minutes of every day by how its runs ended, a day without a run too', () => {
    const { at, series } = runHistory(runs, '2026-10-30');
    expect(at).toHaveLength(7);
    expect(series.map(({ name, colour }) => [name, colour])).toEqual([
      ['发出了', 1],
      ['写好了，没有发出', 'neutral'],
      ['没有写成', 'danger'],
    ]);
    const [sent, unsent, stopped] = series.map(({ values }) => values.map((value) => Math.round(value ?? 0)));
    expect(sent).toEqual([30, 30, 0, 18, 0, 30, 0]);
    // A test beside the day's run is a part of the same column.
    expect(unsent).toEqual([0, 0, 5, 0, 0, 20, 0]);
    expect(stopped).toEqual([0, 0, 0, 0, 8, 0, 0]);
  });

  it('promises a day and a run only while a column is one', () => {
    expect(historyWords(1)).toEqual({
      title: '每天的运行用了多久',
      note: '点一根柱子看那次运行；拖下面的窄带换时间',
    });
    expect(historyWords(28)).toEqual({
      title: '每 28 天的运行一共用了多久',
      note: '点一根柱子看那几天；拖下面的窄带换时间',
    });
  });

  it('opens the run of a day that had one, and none of a day that had several or nothing', () => {
    expect(onlyRun(runs, day('2026-10-28'))?.name).toBe(BLOCKED_RUN);
    expect(onlyRun(runs, day('2026-10-29'))).toBeUndefined();
    expect(onlyRun(runs, day('2026-10-30'))).toBeUndefined();
    expect(runsIn(runs, null)).toHaveLength(7);
  });
});

describe('one line a run', () => {
  it('says how it ended, how long it took and what it used, under its month', () => {
    const open = vi.fn();
    const [october, ...rest] = runRows(runs, open);
    expect(rest).toEqual([]);
    expect(october).toMatchObject({ title: '2026年10月', note: '7 次' });
    const [test, daily, blocked] = october!.rows;
    // Nothing called and nothing used is left empty, not written as zero.
    expect(test).toMatchObject({ text: '手动，写好了，没有发出', figures: ['20 分', '', ''] });
    expect(daily).toMatchObject({ state: 'ok', name: '10月29日 周四', text: '已发出', size: 1 });
    expect(daily?.figures).toEqual(['29 分 59 秒', '5 次', '6.6 万']);
    expect(blocked).toMatchObject({ state: 'danger' });
    expect(blocked?.text).toContain('选题超出节点预算');
    blocked?.pick?.();
    expect(open).toHaveBeenCalledWith(runs[2]);
  });

  it('has no time for a run that has not ended', () => {
    const [group] = runRows([{ name: 'runs/a', issue_date: '2026-10-30', state: 'running' }], () => undefined);
    expect(group?.rows[0]).not.toHaveProperty('size');
    expect(group?.rows[0]?.figures).toEqual(['', '', '']);
  });

  it('starts a group with every month', () => {
    const older = { ...runs[1]!, issue_date: '2026-09-30' };
    expect(runRows([runs[1]!, older], () => undefined).map(({ title }) => title)).toEqual(['2026年10月', '2026年9月']);
  });
});

describe('the engine and what it calls', () => {
  it('names what waits and what did not say how it ended, and leaves out a zero', () => {
    const facts = runFacts(overview, runs).map(({ name, value }) => `${name} ${value}`);
    expect(facts.join()).not.toContain('结果没有确认');
    const unknown = { unknown_count: 1, unknown_category_counts: { delivery: 1, workflow_attempts: 0 } };
    expect(runFacts({ service: unknown }, [])).toContainEqual({ name: '结果没有确认', value: '邮件投递 1 条' });
    expect(facts.join()).not.toMatch(/排队|进行中/);
    const service = { queued_count: 1, inflight_count: 2, unknown_count: 3, unknown_category_counts: {} };
    const busy = runFacts({ service }, []).map(({ name, value }) => `${name} ${value}`);
    expect(busy).toEqual(['排队 1 次', '进行中 2 次', '结果没有确认 3 条']);
  });

  it('names a newest run by hand as one', () => {
    const newest = (trigger: Run['trigger']) =>
      runFacts({ ...overview, latest_run: { ...overview.latest_run, trigger } }, runs)[0];
    expect(newest('scheduled')).toEqual({ name: '10月29日', value: '已发出' });
    expect(newest('manual')).toEqual({ name: '10月29日', value: '手动，已发出' });
  });

  it('never calls an engine it has not heard from healthy', () => {
    const states = ({ rows }: { rows: readonly { state?: string }[] }) => rows.map(({ state }) => state);
    expect(states(serviceRows(overview))).toEqual(['ok', 'ok']);
    expect(states(serviceRows({}))[0]).toBe('unknown');
    expect(states(serviceRows({ service: { worker_healthy: false } }))[0]).toBe('danger');
  });

  it('says of an interface that was not called just that, and why one failed', () => {
    const { rows } = interfaceRows(overview.dependencies ?? [], '外部接口', true);
    expect(rows.map(({ name, state, text }) => [name, state, text])).toEqual([
      ['订阅源 HTTP', 'warn', '失败 1 次（http_error）'],
      ['模型路由', 'ok', '正常'],
      ['邮件 › 摘要的个人事项', 'idle', '没有调用'],
      ['邮件服务', 'ok', '正常'],
      ['思源笔记', 'warn', '失败 2 次（notes_archive_unavailable）'],
    ]);
    expect(rows[2]?.figures).toEqual(['', '']);
    const short = interfaceRows(overview.dependencies ?? [], '外部接口', false);
    expect(short.rows[0]?.text).toBe('失败 1 次');
  });
});

it.each([
  ['rejected', '写好了，没有发出'],
  ['unknown', '发出了没有还不确定'],
  ['submitting', '发出了没有还不确定'],
] as const)('classifies a written edition with delivery %s from its receipt', (delivery_state, label) => {
  const run: Run = {
    name: 'runs/one',
    issue_date: '2026-10-29',
    start_time: '2026-10-29T11:00:00Z',
    end_time: '2026-10-29T11:03:00Z',
    state: 'ready',
    edition: 'editions/one',
    delivery_state,
  };
  const { series } = runHistory([run], '2026-10-29');
  expect(series.filter((s) => s.values[0]).map((s) => [s.name, s.colour])).toEqual([[label, 'neutral']]);
});
