import { describe, expect, it, vi } from 'vitest';
import type { Overview } from '@ziyixi/proto/newsletter/ui/v1/overview_wire';
import type { Run, RunNode } from '@ziyixi/proto/newsletter/ui/v1/run_wire';
import type { SourceCatalog } from '@ziyixi/proto/newsletter/ui/v1/source_catalog_wire';
import type { ColumnsOptions } from '@ziyixi/ui-charts';
import { fixture } from './test/world.tsx';
import { daysOf } from './today.ts';
import {
  candidateDays,
  deliveryGrid,
  directionBars,
  directionDays,
  dropDays,
  feedDays,
  formDays,
  itemBars,
  nodeDays,
  nodeOf,
  reviewDays,
  sourceGrid,
} from './windows.ts';

const overview = fixture<Overview>('overview');
const { runs = [] } = fixture<{ runs: Run[] }>('recent-days');
const days = daysOf(overview.days ?? [], runs);
const newest = runs[0]!;
const open = vi.fn();
/** Each series' value on the newest day, then on a day without a run. */
const ends = (chart: ColumnsOptions) =>
  Object.fromEntries(chart.series.map(({ name, values }) => [name, [values.at(-1), values.at(0)]]));

describe('one part over the 14 days', () => {
  it('splits what a direction found by what became of it', () => {
    expect(ends(directionDays(days, '01-ai-ml', open))).toEqual({
      进候选: [2, null],
      已见过: [1, null],
      重复: [1, null],
      研究名额已满: [4, null],
      候选池已满: [1, null],
    });
    expect(ends(directionDays(days, '09-unknown', open))['进候选']).toEqual([null, null]);
  });

  it('counts one drop reason, the candidates, the feeds, the forms and the reviews', () => {
    expect(ends(dropDays(days, 'research_cap', open))).toEqual({ 研究名额已满: [4, null] });
    expect(ends(candidateDays(days, open))).toEqual({ 入选: [2, null], 没选上: [2, null] });
    expect(ends(feedDays(days, open))).toEqual({ 正常: [2, null], 失败: [1, null] });
    // The newest run kept no story outcomes; the one of 10-27 did.
    expect(ends(formDays(days, open))['深读']).toEqual([null, null]);
    const told = formDays(days, open).series.map(({ values }) => values.at(-3));
    expect(told.reduce<number>((sum, value) => sum + (value ?? 0), 0)).toBe(runs[2]?.stories?.length);
    expect(ends(reviewDays(days, open))['通过']).toEqual([null, null]);
  });

  it("holds a mapped step's longest item to the budget, and a failed step in red", () => {
    const discovery = nodeDays(days, 'discovery', open);
    expect(discovery.series[0]?.values.at(-1)).toBe(110);
    expect(discovery.reference).toEqual({ value: 240, name: '预算 240 秒' });
    const [took, failed] = nodeDays(days, 'selection', open).series;
    expect(took?.values.at(-2)).toBeNull();
    expect(failed?.values.at(-2)).toBeGreaterThan(150);
  });

  it('opens a day from its column', () => {
    feedDays(days, open).pick?.(13);
    expect(open).toHaveBeenLastCalledWith({ kind: 'day', id: '2026-10-29' });
  });

  it('tells a written issue from a sent one', () => {
    const grid = deliveryGrid(days, open);
    const [written, sent] = grid.rows;
    expect(written?.cells.slice(-4).map(({ state }) => state)).toEqual(['ok', 'ok', 'danger', 'ok']);
    // 10-26 was only simulated: written, never sent.
    expect(sent?.cells.slice(-4).map(({ state }) => state)).toEqual(['warn', 'ok', 'danger', 'ok']);
    expect(sent?.cells[0]).toEqual({ state: 'unknown', text: '尚未运行' });
  });

  it('does not say that an issue was not written while its run is waiting or at work', () => {
    const written = (['queued', 'running', 'blocked'] as const).map((run_state) => {
      const day = { date: '2026-10-29', status: { run: 'runs/a', run_state }, run: undefined };
      return deliveryGrid([day], open).rows[0]?.cells[0];
    });
    expect(written).toEqual([
      { state: 'unknown', text: '排队中' },
      { state: 'unknown', text: '运行中' },
      { state: 'danger', text: '没有写成' },
    ]);
  });
});

describe('one part of the newest run', () => {
  it('ranks the directions, leaves out the empty ones and opens one', () => {
    const { parts } = directionBars(
      newest,
      '',
      (row) => row.dropped_count ?? 0,
      () => undefined,
      open,
    );
    expect(parts.map(({ name, text }) => [name, text])).toEqual([['AI', '7']]);
    parts[0]?.pick?.();
    expect(open).toHaveBeenLastCalledWith({ kind: 'direction', id: '01-ai-ml' });
  });

  it('ranks the items of a step against the budget each of them has', () => {
    const node = nodeOf(newest, 'discovery')!;
    const { parts } = itemBars(node, open);
    expect(parts.map(({ name, text }) => [name, text])).toEqual([
      ['AI', '1 分 50 秒'],
      ['世界', '1 分 30 秒'],
    ]);
    expect(parts[0]?.fill).toBeCloseTo(110 / 240);
    const failed: RunNode = { ...node, items: [{ item_id: '03-world', state: 'failed', error_code: 'timeout' }] };
    expect(itemBars(failed, open).parts[0]).toMatchObject({ text: '失败', colour: 'danger' });
  });

  it("lays out a direction's sources by the runs that read them", () => {
    const { sources = [] } = fixture<SourceCatalog>('source-catalog');
    const grid = sourceGrid(sources.filter((source) => source.direction_id === '01-ai-ml'))!;
    expect(grid.at).toEqual(['10/24', '10/25', '10/27', '10/28', '10/29']);
    const arxiv = grid.rows.find((row) => row.name === 'arXiv');
    expect(arxiv?.cells[3]).toEqual({ state: 'danger', text: '超时' });
    expect(arxiv?.cells[4]).toEqual({ state: 'ok', text: '正常，30 条里收了 9 条' });
    expect(sourceGrid([{ id: 'new' }])).toBeNull();
    // In a window that shows one thing already, a source opens nothing.
    expect(grid.pick).toBeUndefined();
    const opened = vi.fn();
    const linked = sourceGrid([{ id: 'a', recent: [{ issue_date: '2026-10-29', code: 'ok' }] }], opened)!;
    linked.pick?.(0, 0);
    linked.rows[0]?.pickName?.();
    expect(opened.mock.calls).toEqual([['a'], ['a']]);
  });
});
