import { describe, expect, it } from 'vitest';
import type { Run } from '@ziyixi/proto/newsletter/ui/v1/run_wire';
import { dayMark, stopSentence } from './outcome.ts';

describe('how a run ended', () => {
  it('names the step that stopped it, with the budget the run froze', () => {
    const run: Run = {
      failure: { node_id: 'selection', kind: 'node_budget', elapsed_seconds: 161, budget_seconds: 150 },
    };
    expect(stopSentence(run)).toBe('选题超出节点预算（用时 161 秒 / 预算 150 秒）');
    expect(stopSentence({ failure: { node_id: 'deep', kind: 'model_error' } })).toBe('深读模型服务出错');
  });

  it('shows an unknown stop code as it is', () => {
    expect(stopSentence({ stop_reason: 'no_publishable_content' })).toBe('没有可发布内容');
    expect(stopSentence({ stop_reason: 'brand_new_code' })).toBe('brand_new_code');
  });

  it('reads a day by its run and its delivery', () => {
    expect(dayMark({ issue_date: '2026-10-01' })).toEqual({ label: '尚未运行', tone: 'none' });
    expect(dayMark({ run: 'runs/a', run_state: 'running' })).toEqual({ label: '运行中', tone: 'unknown' });
    expect(dayMark({ run: 'runs/a', run_state: 'ready', delivery_state: 'unknown' })).toEqual({
      label: '结果未确认',
      tone: 'unknown',
    });
    expect(dayMark({ run: 'runs/a', run_state: 'ready', delivery_state: 'rejected' })).toEqual({
      label: '未发出',
      tone: 'bad',
    });
    expect(dayMark({ run: 'runs/a', run_state: 'failed' })).toEqual({ label: '未发出', tone: 'bad' });
  });
});
