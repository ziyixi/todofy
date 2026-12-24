import { describe, expect, it, vi } from 'vitest';
import type { Overview } from '@ziyixi/proto/newsletter/ui/v1/overview_wire';
import type { SourceCatalog } from '@ziyixi/proto/newsletter/ui/v1/source_catalog_wire';
import type { Run } from '@ziyixi/proto/newsletter/ui/v1/run_wire';
import {
  budgetBars,
  countedOf,
  directionHeat,
  directionState,
  failedSources,
  OTHERS,
  outcomeText,
  pooledOf,
  revisionRows,
  SETTINGS,
  sourceColumns,
  sourceFacts,
  sourceRail,
  sourcesOf,
} from './sources.ts';
import { fixture } from './test/world.tsx';
import { daysOf } from './today.ts';

const catalog = fixture<SourceCatalog>('source-catalog');
const overview = fixture<Overview>('overview');
const { runs } = fixture<{ runs: Run[] }>('recent-days');
const days = daysOf(overview.days ?? [], runs);
const counted = countedOf(days);
const newest = counted?.run;
const source = (id: string) => catalog.sources!.find((each) => each.id === id)!;

describe('the directions beside the page', () => {
  it('lists every direction with how it stands, then the settings', () => {
    const [directions, settings] = sourceRail(catalog, newest);
    // The world direction ran, but its one source could not be read.
    expect(directions?.items.map(({ id, state }) => [id, state])).toEqual([
      ['01-ai-ml', 'ok'],
      ['03-world', 'warn'],
    ]);
    expect(settings?.items.map(({ id }) => id)).toEqual([SETTINGS]);
  });

  it('counts the candidates the newest run took into its pool, as the charts and the first screen do', () => {
    // It handed over 3 and 1; the pool, which 候选 means everywhere, took 2 and 2.
    expect(sourceRail(catalog, newest)[0]?.items.map(({ text }) => text)).toEqual(['2 条', '2 条']);
    const none = { ...newest, funnel: [{ direction: '03-world', dropped_count: 0 }] };
    expect(sourceRail(catalog, none)[0]?.items.map(({ text }) => text)).toEqual([undefined, '0 条']);
    expect(sourceRail(catalog, undefined)[0]?.items.map(({ text }) => text)).toEqual([undefined, undefined]);
  });

  it('adds the sources no direction reads, only when there are any', () => {
    const stray = { ...source('synthetic-arxiv'), direction_id: 'gone' };
    const more = { ...catalog, sources: [...catalog.sources!, stray] };
    expect(sourcesOf(more, OTHERS)).toEqual([stray]);
    expect(sourceRail(more, newest)[0]?.items.at(-1)?.id).toBe(OTHERS);
  });

  it('takes a direction that never ran as neither well nor in trouble', () => {
    expect(directionState({ id: 'new' }, [])).toBe('idle');
    expect(directionState({ id: 'new', latest_state: 'failed' }, [])).toBe('danger');
  });
});

describe('the page about all of them', () => {
  it('says how many sources and directions there are, and what the personal input did', () => {
    const facts = (given: SourceCatalog) => sourceFacts(given, counted).map(({ name, value }) => `${name} ${value}`);
    expect(facts(catalog).slice(0, 3)).toEqual(['订阅源 3 个，1 个没读到', '方向 2 个', '最近一次 4 条候选']);
    const personal = (given: NonNullable<SourceCatalog['personal_input']>) =>
      facts({ ...catalog, personal_input: given })[3];
    expect(personal({ enabled: true })).toBe('个人事项 还没有读过');
    expect(personal({ enabled: true, last_error_code: 'timeout' })).toBe('个人事项 没读到（timeout）');
    expect(personal({})).toBe('个人事项 没有启用');
  });

  it("says the newest run's own numbers of feeds and candidates, and none before it is read", () => {
    const reference = { id: 'events', kind: 'current_events' as const, enabled: true, direction_id: '03-world' };
    const more = { ...catalog, sources: [...catalog.sources!, reference] };
    const facts = Object.fromEntries(sourceFacts(more, counted).map(({ name, value }) => [name, value]));
    expect(facts['订阅源']).toBe(`${newest?.feeds?.source_count} 个，${newest?.feeds?.failed_count} 个没读到`);
    expect(facts['最近一次']).toBe(`${newest?.candidate_count} 条候选`);
    expect(sourceFacts(more, undefined).map(({ name }) => name)).not.toContain('最近一次');
    // A reference that failed is still named, as what it is.
    const failed = { ...reference, recent: [{ issue_date: '2026-10-29', code: 'timeout' }] };
    expect(failedSources({ sources: [failed] }, vi.fn())[0]?.rows[0]?.text).toBe('超时，只用来核对');
  });

  it('shows the last run with a pool, by its day, while the newest has none to count', () => {
    // As the engine answers a run that still searches: every direction is there, and nothing is counted yet.
    const going = {
      ...newest,
      state: 'running' as const,
      funnel: [{ direction: '01-ai-ml' }, { direction: '03-world' }],
    };
    const [, ...before] = runs;
    const now = countedOf(daysOf(overview.days ?? [], [going, ...before]));
    expect(now).toMatchObject({ run: { issue_date: '2026-10-27' }, when: '10月27日' });
    expect(sourceFacts(catalog, now)[2]).toEqual({ name: '10月27日', value: '4 条候选' });
    expect(pooledOf(going, '01-ai-ml')).toBeUndefined();
    expect(counted?.when).toBe('最近一次');
  });

  it("counts a direction's leads day by day, a day without a record or a pool as nothing rather than zero", () => {
    const open = vi.fn();
    const heat = directionHeat(catalog.directions!, days, open);
    const [ai] = heat.values;
    expect(ai?.at(-1)).toBe(2);
    expect(ai?.[0]).toBeNull();
    // 10/28 stopped before it had a pool.
    expect(ai?.at(-2)).toBeNull();
    heat.pick?.(1, 0);
    expect(open).toHaveBeenCalledWith('03-world');
  });

  it('names the sources the newest run could not read; one that is switched off is not one of them', () => {
    const open = vi.fn();
    const [group] = failedSources(catalog, open);
    expect(group?.rows.map(({ name, text }) => [name, text])).toEqual([['Synthetic World Wire', '无法访问']]);
    group?.rows[0]?.pick?.();
    expect(open).toHaveBeenCalledWith(source('synthetic-world-feed'));
    expect(failedSources({ sources: [source('synthetic-arxiv')] }, open)).toEqual([]);
  });
});

describe('one source', () => {
  it('shows an outcome code it does not know as it is, never as normal; and a count not recorded as such', () => {
    expect(outcomeText({ code: 'brand_new' })).toBe('brand_new');
    expect(outcomeText({ code: 'timeout' })).toBe('超时（timeout）');
    expect(outcomeText({ code: 'ok' })).toBe('正常，那时还不记线索数');
    expect(outcomeText({ code: 'ok', seed_count: 0 })).toBe('正常，没有新线索');
    expect(outcomeText({ code: 'ok', entry_count: 14, accepted_count: 6, seed_count: 4 })).toBe(
      '4 条线索（14 条中 6 条可用）',
    );
    expect(outcomeText({ code: 'ok', entry_count: 8, seed_count: 0 }, true)).toBe('正常，参照 8 条事件，不产生线索');
    expect(outcomeText({ code: 'parse_error' }, true)).toBe('无法解析（parse_error）');
    expect(outcomeText(undefined)).toBe('还没有读过');
  });

  it('draws what it sent, the oldest first, and only the runs that counted it', () => {
    const columns = sourceColumns(source('synthetic-ml-feed'));
    expect(columns?.at).toEqual(['10/27', '10/29']);
    expect(columns?.series.map(({ values }) => values)).toEqual([
      [6, 6],
      [8, 8],
    ]);
    expect(sourceColumns(source('synthetic-paused-feed'))).toBeNull();
  });
});

describe('the settings', () => {
  it("holds each step's slowest run to its limit: an overrun first of all", () => {
    const { parts } = budgetBars([
      { node_id: 'history' },
      {
        node_id: 'selection',
        budget_seconds: 420,
        recent_median_seconds: 59,
        recent_max_seconds: 161,
        overrun_count: 1,
      },
      { node_id: 'briefs', budget_seconds: 150, recent_max_seconds: 121 },
      { node_id: 'feeds', budget_seconds: 150, recent_max_seconds: 120 },
      { node_id: 'deep', budget_seconds: 420 },
    ]);
    expect(parts.map(({ name, colour, sub }) => [name, colour, sub])).toEqual([
      ['选题', 'danger', '限 420 秒，超过 1 次'],
      ['简讯', 'warn', '限 150 秒'],
      ['订阅源', 1, '限 150 秒'],
    ]);
  });

  it('marks the version in use among the ones recent runs froze', () => {
    const [group] = revisionRows(catalog.config_history ?? [], catalog.config?.active_revision);
    expect(group?.rows.map(({ name, text }) => [name, text])).toEqual([
      ['89abcde', '10月29日，现在用的'],
      ['0123456', '10月24日到10月28日'],
    ]);
  });
});
