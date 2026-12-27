import type { OpsStatus } from '../../../worker/src/api-types.ts';
import { LOSS } from '../lib/labels';
import type { Reg } from '../lib/registry';
import { lossOf, signalName } from '../lib/signals';
import { httpsUrl } from '../lib/url';
import { Fact, Facts, Pill, Section, Time } from './ui';

const GUIDANCE: Readonly<Record<string, string>> = {
  newsletter_config_current: '设置由 Flux 投递到 ConfigMap；后续更新随下一次投递生效。',
  newsletter_config_failed: '到服务器查看错误码与 settings-newsletter 投递状态；此状态不代表每日投递失败。',
  newsletter_config_unobserved: '尚未取得完整配置观测，请等待下一次观察器报告。',
};

/** Configuration clocks come from Newsletter, independently of Home's successful status() poll. */
export function NewsletterConfigDetails({ reg, status, now }: { reg: Reg; status: OpsStatus; now: Date }) {
  const signal = status.signals.find((item) => item.code.startsWith('newsletter_config_'));
  const code = signal?.code ?? 'newsletter_config_unobserved';
  const url = httpsUrl(status.ui_url);
  const observedAt = (name: string) => {
    const value = status.counters[name];
    const at = value !== undefined ? new Date(value * 1000) : null;
    return at !== null && Number.isFinite(at.getTime()) ? <Time iso={at.toISOString()} now={now} /> : '暂无观测';
  };
  return (
    <Section
      id="newsletter-config"
      level={3}
      title="内容配置"
      aside={<Pill tone={LOSS[lossOf(reg, status.app, code)].tone}>{signalName(reg, status.app, code)}</Pill>}
    >
      <p className="small muted">{GUIDANCE[code]}</p>
      <Facts>
        <Fact label="最近配置检查">{observedAt('newsletter_config_last_attempt_at')}</Fact>
        <Fact label="最近成功检查">{observedAt('newsletter_config_last_success_at')}</Fact>
      </Facts>
      {url ? (
        <a href={url} target="_blank" rel="noreferrer noopener">
          在服务器查看配置详情<span className="visually-hidden">（新标签页）</span>
        </a>
      ) : null}
    </Section>
  );
}
