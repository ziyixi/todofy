import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ServiceStatusSchema } from '@ziyixi/proto/todofy/ui/v1/status_pb';
import { message, overview } from '../test/fixtures';
import { bannerNotices, StatusBanner } from './StatusBanner';

describe('StatusBanner', () => {
  it('stays hidden while everything is normal', () => {
    const { container } = render(<StatusBanner overview={message(ServiceStatusSchema, overview())} />);
    expect(container).toBeEmptyDOMElement();
  });

  it.each([
    ['maintenance', overview({ switches: { ...overview().switches, maintenance_mode: true } }), '维护模式'],
    ['processing_paused', overview({ switches: { ...overview().switches, processing_paused: true } }), '处理已暂停'],
    [
      'gemini_budget',
      overview({ gemini: { ...overview().gemini, used_tokens: 2_391_000, held_summary_count: 135 } }),
      '今日摘要的模型预算已用完135 封邮件的摘要推迟到 UTC 次日预算恢复后继续，事件不会丢弃，日报照常。',
    ],
  ] as const)('explains %s', (kind, wire, title) => {
    const data = message(ServiceStatusSchema, wire);
    expect(bannerNotices(data).map((notice) => notice.kind)).toEqual([kind]);
    render(<StatusBanner overview={data} />);
    expect(screen.getByRole('status')).toHaveTextContent(title);
  });

  it('says nothing of the reports’ share: the last of the budget is theirs, and no mail waits for it', () => {
    const wire = overview({ gemini: { ...overview().gemini, used_tokens: 2_999_000, reserved_tokens: 1000 } });
    expect(bannerNotices(message(ServiceStatusSchema, wire))).toEqual([]);
  });

  it('ignores a Todoist block and the task-write switches an older core still reports', () => {
    const wire = overview({ todoist: { ...overview().todoist, block_expire_time: '2026-09-28T18:00:00Z' } });
    expect(bannerNotices(message(ServiceStatusSchema, wire))).toEqual([]);
    const paused = overview({
      switches: { ...overview().switches, force_pause_todoist: true, reminder_enabled: true },
    });
    expect(bannerNotices(message(ServiceStatusSchema, paused))).toEqual([]);
  });
});
