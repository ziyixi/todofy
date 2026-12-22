import { MailEventSchema } from '@ziyixi/proto/todofy/ui/v1/mail_event_pb';
import type { MailEvent } from '@ziyixi/proto/todofy/ui/v1/mail_event_wire';
import { SummarizeMailEventsResponseSchema } from '@ziyixi/proto/todofy/ui/v1/todofy_ui_service_pb';
import { describe, expect, it } from 'vitest';
import { eventDetail, eventSummary, message } from '../test/fixtures';
import {
  choiceOf,
  eventBins,
  eventChoices,
  eventFacts,
  eventFilter,
  eventHours,
  eventSteps,
  eventTook,
} from './events';

const read = (wire: Partial<MailEvent>) => message(MailEventSchema, eventSummary(wire));
/** Noon on 9/28 in the zone the tests run in, and that day. */
const NOW = new Date(2026, 8, 28, 12).getTime();
const TODAY = [new Date(2026, 8, 28).getTime(), new Date(2026, 8, 29).getTime()] as const;
const DAYS = message(SummarizeMailEventsResponseSchema, {
  start_time: new Date(2026, 8, 26, 9).toISOString(),
  days: [
    { day: '2026-09-26', active_counts: { todo_unknown_count: 1 }, complete_count: 3 },
    { day: '2026-09-28', active_counts: { summarizing_count: 1 }, complete_count: 1200, attention_count: 0 },
  ],
});

describe('what the 事件 page counts', () => {
  it('has a column for every day, also for one without mail, and puts every state in one of four parts', () => {
    const { at, series } = eventBins(DAYS, NOW);
    expect(at).toHaveLength(3);
    expect(series.map(({ name, values }) => [name, values])).toEqual([
      ['已完成', [3, 0, 1200]],
      ['还没写好', [1, 0, 1]],
      ['摘要失败', [0, 0, 0]],
      ['已忽略', [0, 0, 0]],
    ]);
  });

  it('says only what the chosen time has, and nothing for a time that begins within a day', () => {
    const bins = eventBins(DAYS, NOW);
    expect(eventFacts(bins, TODAY)).toEqual([
      { name: '这段时间', value: '1,201 封' },
      { name: '已完成', value: '1,200 封' },
      { name: '还没写好', value: '1 封' },
    ]);
    expect(eventFacts(bins, [NOW, TODAY[1]])).toEqual([]);
  });

  it('offers a state only while there is such mail, and keeps the chosen one', () => {
    const labels = (...[span, chosen]: [Parameters<typeof eventChoices>[2], Parameters<typeof eventChoices>[3]]) =>
      eventChoices(DAYS, NOW, span, chosen).map(({ label }) => label);
    expect(labels(TODAY, '')).toEqual(['全部 1,201', '摘要中 1', '已完成 1,200']);
    expect(labels(null, 'attention')).toEqual([
      '全部 1,205',
      '需要关注 0',
      '摘要中 1',
      '（旧版）结果不明 1',
      '已完成 1,203',
    ]);
    // No counts of its own: the choices without numbers.
    expect(labels([NOW, TODAY[1]], '')).toEqual(['全部', '摘要中', '（旧版）结果不明', '已完成']);
  });

  it('has a column for every hour of a short stretch, in the same four parts', () => {
    const answer = message(SummarizeMailEventsResponseSchema, {
      hours: [
        {
          start_time: new Date(2026, 8, 28, 8).toISOString(),
          active_counts: { pending_count: 1, todo_created_count: 1, failed_summary_count: 3 },
          complete_count: 130,
        },
      ],
    });
    const hours = eventHours(answer, TODAY);
    expect(hours.at).toHaveLength(24);
    expect(hours.series.map(({ values }) => values[8])).toEqual([130, 2, 3, 0]);
    expect(hours.series.map(({ values }) => values[9])).toEqual([0, 0, 0, 0]);
  });
});

describe('what the 事件 page asks for and says of one event', () => {
  it('writes the filter of a choice and a time, and drops a choice it does not know', () => {
    expect(eventFilter('', null)).toBe('');
    expect(eventFilter('attention', null)).toBe('attention = true');
    expect(eventFilter('failed_summary', [0, 3_600_000])).toBe(
      'state = FAILED_SUMMARY AND receive_time >= "1970-01-01T00:00:00.000Z" AND receive_time < "1970-01-01T01:00:00.000Z"',
    );
    expect([choiceOf('complete'), choiceOf('attention'), choiceOf('nothing'), choiceOf(null)]).toEqual([
      'complete',
      'attention',
      '',
      '',
    ]);
  });

  it('knows how long a summary took once it is there, never for a row from the old service', () => {
    expect(eventTook(read({ state: 'complete' }))).toBe(130_000);
    expect(eventTook(read({ state: 'complete', imported: true }))).toBeNull();
    expect(eventTook(read({}))).toBeNull();
  });

  it('counts every time it was written, and marks the ones that came to nothing', () => {
    const step = (seconds: number, state: 'pending' | 'summarizing' | 'complete') => ({
      transition_time: new Date(Date.UTC(2026, 8, 28, 8) + seconds * 1000).toISOString(),
      state,
      actor: 'worker' as const,
    });
    const event = message(
      MailEventSchema,
      eventDetail({
        transitions: [
          step(0, 'pending'),
          step(4, 'summarizing'),
          step(34, 'pending'),
          step(94, 'summarizing'),
          step(106, 'complete'),
        ],
      }),
    );
    expect(eventSteps(event).map(({ name, text, colour }) => [name, text, colour])).toEqual([
      ['等着写', '4.0 秒', 'neutral'],
      ['写第 1 次', '30 秒', 'danger'],
      ['等着写', '1 分', 'neutral'],
      ['写第 2 次', '12 秒', 1],
    ]);
  });
});
