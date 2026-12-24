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
  current: { text: '已是上次检查到的版本', state: 'ok', guidance: '上次检查之后有没有新发布，这里还不知道。' },
  pending: { text: '等着启用', state: 'unknown', guidance: '生效的配置和要用的不同，等下一次检查。' },
  failed: { text: '检查失败', state: 'warn', guidance: '按错误码查配置同步；这不代表今天的简报没发出去。' },
  stale: { text: '超过 30 分钟没有检查', state: 'warn', guidance: '要看看配置同步还在不在跑。' },
  pinned: { text: '固定在一个版本', state: 'unknown', guidance: '符合固定的版本，不跟着新发布走。' },
  unobserved: { text: '没有完整的记录', state: 'unknown', guidance: '等配置同步和下一次上报。' },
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
    {
      key: 'wanted',
      name: '上次检查到的',
      values: [`版本 ${short(config?.wanted_revision)}`, `摘要 ${short(config?.wanted_digest)}`],
    },
    ...(config?.pinned_digest
      ? [{ key: 'pinned', name: '固定的', values: [`摘要 ${short(config.pinned_digest)}`] }]
      : []),
    ...(config?.error ? [{ key: 'error', name: '错误码', values: [config.error] }] : []),
    {
      key: 'checked',
      name: '检查',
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
