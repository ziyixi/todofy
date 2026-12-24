import type { DescMessage, MessageShape } from '@ziyixi/proto/protobuf';
import { MetricDaySchema } from '@ziyixi/proto/todofy/ui/v1/history_pb';
import { LatestReportsSchema } from '@ziyixi/proto/todofy/ui/v1/reports_pb';
import { ServiceStatusSchema } from '@ziyixi/proto/todofy/ui/v1/status_pb';
import { describe, expect, it } from 'vitest';
import { dailyMetrics, message, metricsDay, overview, recommendationReport, summaryReport } from '../test/fixtures';
import { digestFacts, digestSteps, lastCounted, modelSeries, tokensOf } from './digest';

const read = <Desc extends DescMessage>(schema: Desc, wire: object): MessageShape<Desc> => message(schema, wire);
const DAYS = (dailyMetrics().metric_days ?? []).toReversed().map((day) => read(MetricDaySchema, day));
const REPORTS = read(LatestReportsSchema, {
  name: 'latestReports',
  summary: summaryReport(),
  recommendations: [recommendationReport()],
});
const MADE = Date.parse('2026-09-28T13:30:00Z');

describe('what the 日报 page draws', () => {
  it('leaves a day nobody counted out, instead of a zero', () => {
    const [series] = modelSeries(DAYS);
    expect(series?.name).toBe('gemini-3.8-flash');
    expect(series?.values.slice(0, 27)).toEqual(Array.from({ length: 27 }, () => null));
    expect(series?.values.slice(27)).toEqual([402_113, 402_113, 402_113]);
    expect(lastCounted(DAYS)?.name).toBe('metricDays/2026-09-27');
    expect(tokensOf(DAYS.at(-1)!)).toBe(410_233);
  });

  it('puts the models beyond the colours in one series', () => {
    const tokens = Object.fromEntries([1, 2, 3, 4, 5, 6].map((n) => [`model-${n}`, n * 1000]));
    const series = modelSeries([read(MetricDaySchema, metricsDay('2026-09-27', { gemini_tokens: tokens }))]);
    expect(series.map(({ name, values }) => [name, values[0]])).toEqual([
      ['model-6', 6000],
      ['model-5', 5000],
      ['model-4', 4000],
      ['model-3', 3000],
      ['其他', 3000],
    ]);
    expect(new Set(series.map(({ colour }) => colour)).size).toBe(5);
  });
});

describe('what the 日报 page says', () => {
  it('names the report by when, from how much and with what it was made', () => {
    expect(digestFacts(REPORTS).map(({ name, value }) => (name === '生成于' ? name : `${name} ${value}`))).toEqual([
      '生成于',
      '写进 3 封',
      '推荐 2 件',
      '模型 gemini-3.8-flash',
    ]);
    expect(digestFacts(undefined)).toEqual([]);
  });

  it('says how each step stands', () => {
    const status = read(ServiceStatusSchema, overview({ active_counts: {} }));
    const now = MADE + 3_600_000;
    const steps = digestSteps({ status, days: DAYS, reports: REPORTS }, now);
    expect(steps.map(({ name, state = 'ok' }) => [name, state])).toEqual([
      ['收到', 'ok'],
      ['摘要', 'ok'],
      ['日报', 'ok'],
      ['推荐', 'ok'],
    ]);
    expect(steps[1]?.text).toBe('中位 18 秒');
  });

  it('marks failed summaries, a report that missed its morning and what is not known yet', () => {
    const failing = read(ServiceStatusSchema, overview({ active_counts: { failed_summary_count: 2 } }));
    const late = digestSteps({ status: failing, days: DAYS, reports: REPORTS }, MADE + 27 * 3_600_000);
    expect(late[1]).toEqual({
      name: '摘要',
      text: '2 封没写成',
      state: 'warn',
      href: '/events?state=attention&range=all',
    });
    expect(late[2]?.state).toBe('warn');
    expect(late[3]?.state).toBe('warn');
    const waiting = read(ServiceStatusSchema, overview({ active_counts: { pending_count: 1, summarizing_count: 2 } }));
    expect(digestSteps({ status: waiting, days: [], reports: undefined }, MADE)[1]?.text).toBe('3 封正在写');
    const unknown = digestSteps({ status: undefined, days: [], reports: undefined }, MADE);
    expect(unknown.map(({ state }) => state)).toEqual(['unknown', 'unknown', 'idle', 'idle']);
  });

  it('uses the age of each result independently and keeps the 26-hour boundary', () => {
    const now = MADE + 26 * 3_600_000;
    const reports = read(LatestReportsSchema, {
      name: 'latestReports',
      summary: summaryReport(),
      recommendations: [recommendationReport({ computed_at: '2026-09-28T13:29:59Z' })],
    });
    const steps = digestSteps({ status: undefined, days: [], reports }, now);
    expect(steps[2]?.state).toBe('ok');
    expect(steps[3]?.state).toBe('warn');
  });
});
