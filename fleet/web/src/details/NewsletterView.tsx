import type { Newsletter } from '@ziyixi/proto/fleet/telemetry/v1/host_report_wire';
import { label, time } from '../format.ts';
import { NewsletterConfigView } from './NewsletterConfigView.tsx';
import { Rows, type Row } from './shared.tsx';

const CATEGORY_NAMES: Record<string, string> = {
  interrupted_activities: '运行中断',
  packets: '采编记录',
  workflow_attempts: '工作流步骤',
  delivery: '邮件投递',
};
const DELIVERY_NAMES: Record<string, string> = {
  provider_accepted: '邮件服务已接收',
  rejected: '邮件服务拒绝',
  unknown: '结果尚未确认',
};

/** What the engine reports of itself: counts and its last delivery, never a letter. */
export function NewsletterView({ newsletter, now }: { newsletter: Newsletter; now: number }) {
  const { worker_healthy: healthy, latest_delivery_state: delivery } = newsletter;
  const count = (value: number | null | undefined): string => (value == null ? '未知' : String(value));
  const rows: Row[] = [
    {
      key: 'worker',
      name: '后台进程',
      state: healthy === true ? 'ok' : healthy === false ? 'danger' : 'unknown',
      values: [healthy === true ? '健康' : healthy === false ? '异常' : '未知'],
    },
    {
      key: 'gate',
      name: '接收新任务',
      values: [newsletter.drain_state === 'active' ? '可接收' : label(newsletter.drain_state)],
    },
    {
      key: 'queued',
      name: '排队 / 进行中',
      values: [`${count(newsletter.queued_count)} / ${count(newsletter.inflight_count)}`],
    },
    { key: 'unknown', name: '没有确认完成的记录', values: [count(newsletter.unknown_count)] },
    ...Object.entries(newsletter.unknown_by_kind ?? {})
      .filter(([, value]) => value > 0)
      .map(([kind, value]) => ({ key: kind, name: `其中 ${CATEGORY_NAMES[kind] ?? kind}`, values: [String(value)] })),
    {
      key: 'delivery',
      name: '最近一次投递',
      values: delivery ? [DELIVERY_NAMES[delivery] ?? delivery, time(newsletter.latest_delivery_time)] : ['还没有记录'],
    },
  ];
  return (
    <>
      <h3>引擎</h3>
      <Rows label="引擎" rows={rows} />
      <p className="muted">
        几类记录可能重复计入，合计并非失败邮件数。
        {/* Fleet only counts; the console reads Newsletter's own record (runs, issues, their copies in the notes). */}
        <a href={import.meta.env.VITE_NEWSLETTER_URL}>运行、期刊与备份详情 →</a>
      </p>
      <NewsletterConfigView config={newsletter.config_sync} now={now} />
    </>
  );
}
