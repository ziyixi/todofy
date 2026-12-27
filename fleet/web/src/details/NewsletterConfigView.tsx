import type { NewsletterConfigSync } from '@ziyixi/proto/fleet/telemetry/v1/host_report_wire';
import type { State } from '@ziyixi/ui-charts';
import { configState, type ConfigState } from '../../../worker/src/limits.ts';
import { time } from '../format.ts';
import { Rows, type Row } from './shared.tsx';

/**
 * The Newsletter console (newsletter-console/web/src/format.ts) and Home (the names of `newsletter_config_*` in
 * newsletter/app.toml) say the same words: change all three together.
 */
const STATES: Readonly<Record<ConfigState, { text: string; state: State; guidance: string }>> = {
  current: { text: '已加载当前设置', state: 'ok', guidance: '由 Flux 投递到 ConfigMap；更新会随下次投递生效。' },
  failed: {
    text: '读取失败',
    state: 'warn',
    guidance: '按错误码排查 ConfigMap 投递（回退时仍按上次运行设置）；这不代表今天的简报没发出去。',
  },
  unobserved: { text: '没有完整的记录', state: 'unknown', guidance: '等待下一次观察器上报。' },
};
const short = (value: string | null | undefined): string => value?.slice(0, 12) ?? '没有记录';

export function NewsletterConfigView({
  config,
  now,
}: {
  config: NewsletterConfigSync | null | undefined;
  now: number;
}) {
  const { text, state, guidance } = STATES[configState(config, now)];
  const rows: Row[] = [
    { key: 'state', name: '内容配置', state, values: [text] },
    {
      key: 'active',
      name: '生效的',
      values: [`版本 ${short(config?.active_revision)}`, `摘要 ${short(config?.active_digest)}`],
    },
    ...(config?.error ? [{ key: 'error', name: '错误码', values: [config.error] }] : []),
    {
      key: 'checked',
      name: '观测',
      values: [`上次 ${time(config?.last_attempt_time)}`, `上次成功 ${time(config?.last_success_time)}`],
    },
  ];
  return (
    <>
      <h3>配置</h3>
      <Rows label="每日简报的配置" rows={rows} />
      <p className="muted">{guidance}</p>
    </>
  );
}
