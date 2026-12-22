import { describe, expect, it } from 'vitest';
import type { UsageDay } from '../../../worker/src/api-types.ts';
import { healthy } from '../test/fixtures';
import { usageHistory } from '../test/ops-fixtures';
import { coloursOf, consumerName, OTHERS, requestsBy, seriesByConsumer, seriesByKind, UNGROUPED } from './usage';

const { registry, cloudflare } = healthy();
const day = (patch: Partial<UsageDay>): UsageDay => ({
  day: '2026-09-28',
  used: 100,
  baseline: null,
  high: false,
  explained: false,
  partial: false,
  top: [],
  ...patch,
});
const top = (name: string, value: number) => ({ app: null, name, value });

describe('today’s requests', () => {
  it('are summed by app, the most first; an unregistered Worker stands for itself', () => {
    const apps = requestsBy(registry, [
      ...cloudflare.workers,
      { ...cloudflare.workers[0]!, script: 'stray', entry: null, requests: 9_999 },
    ]);
    expect(apps[0]).toMatchObject({ name: 'stray', entry: null, requests: 9_999 });
    // todofy has two Workers (todofy, todofy-core): one row.
    expect(apps.filter((app) => app.entry === 'todofy')).toHaveLength(1);
    expect(apps.find((app) => app.entry === 'todofy')?.workers.length).toBeGreaterThan(1);
    expect(
      requestsBy(
        registry,
        cloudflare.workers.map((worker) => ({ ...worker, requests: 0 })),
      ),
    ).toEqual([]);
  });

  it('are summed by group too, each group’s over its apps’, what the registry does not know apart', () => {
    const groups = requestsBy(
      registry,
      [...cloudflare.workers, { ...cloudflare.workers[0]!, script: 'stray', entry: null, requests: 7 }],
      'domain',
    );
    expect(groups.find((group) => group.name === UNGROUPED)?.requests).toBe(7);
    const mail = groups.find((group) => group.name === '邮件');
    expect(new Set(mail?.workers.map((worker) => worker.entry))).toEqual(new Set(['mail-hero', 'todofy']));
    expect(mail?.entry).toBeNull();
    const total = (rows: readonly { requests: number }[]) => rows.reduce((sum, row) => sum + row.requests, 0);
    expect(total(groups)).toBe(total(cloudflare.workers) + 7);
  });
});

describe('the colours of the names', () => {
  it('go to the names that used the most over the days, then to today’s, six in all', () => {
    const days = [day({ top: [top('b', 5), top('a', 9)] }), day({ top: [top('b', 6)] })];
    const today = ['c', 'd', 'e', 'f', 'g'].map((name) => ({ name, entry: null, requests: 1, workers: [] }));
    const colours = coloursOf(registry, days, today);
    expect([...colours.keys()]).toEqual(['b', 'a', 'c', 'd', 'e', 'f']);
    expect(new Set(colours.values()).size).toBe(6);
  });

  it('name an app by the registry and anything else as it is', () => {
    expect(consumerName(registry, { app: 'mail-hero', name: null })).toBe('邮件 › 收件');
    expect(consumerName(registry, { app: null, name: 'retired-worker' })).toBe('retired-worker');
    expect(consumerName(registry, { app: 'mail-hero', name: null }, 'domain')).toBe('邮件');
    expect(consumerName(registry, { app: null, name: 'retired-worker' }, 'domain')).toBe(UNGROUPED);
  });
});

describe('the days’ series', () => {
  it('stack the named consumers and the rest of the day as 其他; a day that does not name one leaves it out', () => {
    const days = [day({ used: 100, top: [top('a', 60)] }), day({ used: 50, top: [top('b', 20)] }), day({ used: null })];
    const series = seriesByConsumer(registry, days, coloursOf(registry, days, []));
    expect(series.map(({ name, values }) => [name, values])).toEqual([
      ['a', [60, null, null]],
      ['b', [null, 20, null]],
      [OTHERS, [40, 30, null]],
    ]);
  });

  it('add a group’s apps up', () => {
    const app = (id: string, value: number) => ({ app: id, name: null, value });
    const days = [day({ used: 100, top: [app('mail-hero', 50), app('todofy', 20), app('tasks', 10)] })];
    const series = seriesByConsumer(registry, days, coloursOf(registry, days, [], 'domain'), 'domain');
    expect(series.map(({ name, values }) => [name, values])).toEqual([
      ['邮件', [70]],
      ['做事', [10]],
      [OTHERS, [20]],
    ]);
  });

  it('tell an ordinary day, one far over its baseline, and one a window explains apart', () => {
    const { days } = usageHistory();
    const series = seriesByKind(days);
    expect(series.map(({ name }) => name)).toEqual(['当天用量', '偏高', '有预期窗口']);
    expect(series.map(({ values }) => values.filter((value) => value !== null).length)).toEqual([29, 1, 1]);
    // Today is not over yet: it is never called high.
    expect(seriesByKind([day({ high: true, partial: true })]).map(({ name }) => name)).toEqual(['当天用量']);
  });
});
