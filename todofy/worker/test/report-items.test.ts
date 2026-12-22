/** What a recommended item carries besides its words: its kind, its day and the mails it comes from. */
import { RecommendedTaskKind } from '@ziyixi/proto/todofy/report/v1/report_pb';
import { describe, expect, it } from 'vitest';
import { recommendPrompt } from '../src/core/prompts.ts';
import { ownerDay, recommendInput, type ReportMail } from '../src/core/report-mail.ts';
import {
  parseRecommendations,
  recommendationFromAnswer,
  recommendationResponseSchema,
} from '../src/core/report-schema.ts';

const mail = (event_id: string, age_days: number): ReportMail => ({
  event_id,
  age_days,
  summary: '摘要',
  created_at: Date.UTC(2031, 2, 12, 16) / 1000 - age_days * 86_400,
});

describe('recommended items', () => {
  it('numbers the mails for the recommendation, dated where the owner lives', () => {
    // 06:30 UTC on the 13th is still the 12th in Los Angeles.
    const now = Date.UTC(2031, 2, 13, 6, 30) / 1000;
    expect(ownerDay(now)).toBe('2031-03-12 周三');
    const input = recommendInput([mail('new', 0), mail('old', 6)], now).split('\n');
    expect(input[0]).toBe('今天是 2031-03-12 周三。');
    expect(input[2]).toBe('#1 [2031-03-12 周三 收到] 摘要');
    expect(input[4]).toBe('#2 [2031-03-06 周四 收到，6 天前] 摘要');
  });

  it('reads what an item is, when it falls and which mails it comes from', () => {
    const mails = [mail('e1', 0), mail('e2', 0), mail('old', 6)];
    const item = { rank: 1, title: '午餐', reason: '已确认。' };
    const read = (details: object) => parseRecommendations(JSON.stringify([{ ...item, ...details }]), 3, mails)?.[0];
    expect(
      read({ kind: 'event', label: ' 示例餐厅午餐 ', day: '2031-03-14', time: '12:30', mails: [3, 1, 1, 9] }),
    ).toEqual({
      ...item,
      kind: RecommendedTaskKind.EVENT,
      label: '示例餐厅午餐',
      day: '2031-03-14',
      startTime: '12:30',
      eventIds: ['e1', 'old'],
      ageDays: 0,
    });
    expect(read({ kind: 'todo', mails: [3] })?.ageDays).toBe(6);
    // A wrong detail is left out; the item stays.
    const plain = { ...item, kind: RecommendedTaskKind.UNSPECIFIED, eventIds: [] };
    expect(read({})).toEqual(plain);
    expect(read({ kind: 'other', label: '', day: '2031-02-30', time: '12:30', mails: 'e1' })).toEqual(plain);
    expect(read({ label: 'a'.repeat(41), day: '3月14日', time: '9:00', mails: [0, '1'] })).toEqual(plain);
  });

  it('sends the details an item has and leaves out the ones it lacks', () => {
    const stamps = {
      computed_at: '2031-03-12T13:30:00Z',
      window_start: '2031-03-11T13:30:00Z',
      window_end: '2031-03-12T13:30:00Z',
    };
    const report = recommendationFromAnswer({
      text: JSON.stringify([
        {
          rank: 1,
          kind: 'account',
          title: '新令牌',
          label: '代码托管 新令牌',
          reason: '看一眼。',
          day: '',
          time: '',
          mails: [1],
        },
        { rank: 2, title: '付款', reason: '账单到期。' },
      ]),
      mails: [mail('e1', 0), mail('not an id', 1)],
      model: 'm1',
      topN: 3,
      stamps,
      counts: { new_count: 1, carryover_count: 1 },
    });
    expect(report['task_count']).toBe(2);
    expect(report['tasks']).toEqual([
      {
        rank: 1,
        title: '新令牌',
        reason: '看一眼。',
        kind: 'account',
        label: '代码托管 新令牌',
        event_ids: ['e1'],
        age_days: 0,
      },
      { rank: 2, title: '付款', reason: '账单到期。' },
    ]);
    const properties = recommendationResponseSchema(3)['items'] as { properties: object; required: string[] };
    expect(properties.required).toEqual(Object.keys(properties.properties));
  });

  it('shows the model examples its own parser accepts', () => {
    const prompt = recommendPrompt(10, true);
    const answers = [...prompt.matchAll(/^输出：\n(\[.*\])$/gm)].map((match) => match[1] ?? '');
    expect(answers).toHaveLength(7);
    for (const answer of answers) {
      const items = JSON.parse(answer) as Record<string, unknown>[];
      const shown = Array.from({ length: 4 }, (_, index) => mail(`e${String(index)}`, 0));
      const read = parseRecommendations(answer, 10, shown);
      expect(read).toHaveLength(items.length);
      items.forEach((item, index) => {
        expect(read?.[index]?.label).toBe(item['label']);
        expect(read?.[index]?.day ?? '').toBe(item['day']);
        expect(read?.[index]?.startTime ?? '').toBe(item['time']);
        expect(read?.[index]?.eventIds).toHaveLength((item['mails'] as unknown[]).length);
        expect(read?.[index]?.kind).not.toBe(RecommendedTaskKind.UNSPECIFIED);
      });
    }
  });
});
