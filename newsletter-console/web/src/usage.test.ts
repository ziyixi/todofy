import { describe, expect, it, vi } from 'vitest';
import type { SummarizeModelUsageResponse } from '@ziyixi/proto/newsletter/ui/v1/newsletter_ui_service_wire';
import { fixture } from './test/world.tsx';
import {
  cachedShare,
  limitBars,
  modelsOf,
  OTHER,
  spanText,
  stepBars,
  stepUsage,
  usageFacts,
  usageHistory,
} from './usage.ts';

const usage = fixture<SummarizeModelUsageResponse>('model-usage');
const steps = stepUsage(usage.nodes ?? []);

describe("Newsletter's ledger of its model calls", () => {
  it('adds up the time that is read, and says which numbers are a lower bound', () => {
    expect(usageFacts(usage)).toEqual([
      { name: '调用', value: '16 次，失败 1 次' },
      { name: '读入', value: '18.2 万 tokens' },
      { name: '其中缓存命中', value: '33%' },
      { name: '写出', value: '1.5 万 tokens' },
      { name: '按 API 价估算', value: '$0.01' },
      { name: '用量没有记全', value: '1 次，数字是下限' },
    ]);
    expect(spanText(usage)).toBe('10月25日到10月29日');
  });

  it('says nothing of a cache or a cost where nothing was read', () => {
    expect(usageFacts({}).map(({ name }) => name)).toEqual(['调用', '读入', '写出']);
    expect(cachedShare({ input_tokens: 0, cached_input_tokens: 0 })).toBeNull();
  });

  it('draws every day since the first, an empty one too, the most used model first', () => {
    const { at, series } = usageHistory(usage.days ?? [], '2026-10-29');
    expect(at).toHaveLength(6);
    expect(series.map(({ name, values }) => [name, values])).toEqual([
      ['gpt-6.1-sol-2026-10-01', [0, 0, 0, 66_400, 0, 66_400]],
      ['gpt-6.1-sol', [38_700, 38_700, 0, 0, 25_800, 0]],
    ]);
  });

  it('gives the most used models a colour of their own and adds up the rest', () => {
    const days = ['a', 'b', 'c', 'd', 'e', 'f'].map((model, index) => ({
      issue_date: '2026-10-29',
      model,
      usage: { input_tokens: 100 - index },
    }));
    expect(modelsOf(days)).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
    const { series } = usageHistory(days, '2026-10-29');
    expect(series.map(({ name }) => name)).toEqual(['a', 'b', 'c', 'd', OTHER]);
    expect(series.at(-1)).toMatchObject({ colour: 'neutral', values: [191] });
    // Five have a colour each: nothing is left to add up.
    expect(usageHistory(days.slice(1), '2026-10-29').series.map(({ name }) => name)).not.toContain(OTHER);
  });

  it('adds the purposes of a step up, and opens the step from its bar', () => {
    expect(steps.map(({ id, calls, failed, tokens }) => [id, calls, failed, tokens])).toEqual([
      ['discovery', 8, 0, 103_200],
      ['selection', 4, 1, 66_500],
      ['briefs', 4, 0, 27_600],
    ]);
    const open = vi.fn();
    const { parts } = stepBars(steps, open);
    expect(parts.map(({ name, sub }) => [name, sub])).toEqual([
      ['搜集', '8 次'],
      ['选题', '4 次，失败 1'],
      ['简讯', '4 次'],
    ]);
    parts[1]?.pick?.();
    expect(open).toHaveBeenCalledWith('selection');
  });

  it('puts the step nearest its limit first, and marks one near it and one past it', () => {
    const step = (id: string, longest: number | undefined, budget: number | undefined) => ({
      id,
      purposes: [],
      tokens: 0,
      calls: 1,
      failed: 0,
      longest,
      budget,
    });
    const bars = limitBars(
      [
        step('briefs', 100, 300),
        step('selection', 161, 150),
        step('discovery', 200, 240),
        step('deep', undefined, 420),
        step('history', 3, undefined),
      ],
      () => undefined,
    );
    expect(bars.parts.map(({ name, colour }) => [name, colour])).toEqual([
      ['选题', 'danger'],
      ['搜集', 'warn'],
      ['简讯', 1],
    ]);
  });
});
