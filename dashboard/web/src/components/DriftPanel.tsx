/**
 * 用量's 配置漂移 panel (design-v2.md §10): the drift check's state, the configuration differences it found and the
 * account's recent changes it read. Names, types and flags only; the Worker never sends a value.
 */
import { DriftCategory, DriftCategorySchema } from '@ziyixi/proto/dashboard/ui/v1/cloudflare_view_pb';
import { wireEnum } from '@ziyixi/proto/wire-json';
import { DRIFT_UTC_HOUR, type Drift, type DriftFinding, type DriftState } from '../../../worker/src/api-types.ts';
import { DRIFT_CATEGORY, DRIFT_COMPARING, DRIFT_STATUS, driftErrorLabel, driftFindingText } from '../lib/labels';
import { LevelMark } from './status';
import { More, Notice, Time } from './ui';

/** Configuration categories in the IDL's order; account history is displayed separately. */
const DRIFT_CATEGORIES = wireEnum(DriftCategorySchema, DriftCategory).names.filter(
  (category) => category !== 'account_changes',
);

/** The drift check's state and when it last completed, and why it is incomplete or failing, if it is. */
function DriftChecks({ drift, state, total, now }: { drift: Drift; state: DriftState; total: number; now: Date }) {
  // A result from before Home's last release says nothing about today's configuration, unless comparing again fails.
  const comparing = drift.outdated === true && !drift.last_error;
  const status = comparing ? DRIFT_COMPARING : DRIFT_STATUS[state];
  return (
    <>
      <p className="drift-status">
        <LevelMark
          level={status.level}
          word={state === 'drift' && !comparing ? `${status.label}：${total} 处` : status.label}
        />
        {drift.checked_at ? (
          <span className="small muted">
            {' '}
            · 上次完成检查 <Time iso={drift.checked_at} now={now} />
          </span>
        ) : null}
        {comparing ? (
          <span className="small muted"> · 首页换了版本，下方是换版本之前的结果</span>
        ) : drift.in_progress ? (
          <span className="small muted"> · 配置核验进行中{drift.checked_at ? '，下方为上次完成的结果' : ''}</span>
        ) : null}
      </p>
      {drift.status === 'not_configured' ? (
        <Notice tone="warn">未配置 Cloudflare API 令牌（CF_ANALYTICS_TOKEN），无法检查配置漂移。</Notice>
      ) : null}
      {drift.last_error ? (
        <Notice tone={drift.consecutive_failed_days > 0 ? 'danger' : 'info'}>
          {drift.consecutive_failed_days > 0 ? '检查失败：' : '今天的检查遇到错误，会在之后的定时任务中重试：'}
          {driftErrorLabel(drift.last_error)}
          {drift.consecutive_failed_days > 0 ? `（连续 ${drift.consecutive_failed_days} 天）` : null}
          {drift.last_error_at ? (
            <>
              ，<Time iso={drift.last_error_at} now={now} />
            </>
          ) : null}
          。{drift.checked_at ? '下方为上次完成的检查结果。' : ''}
        </Notice>
      ) : null}
      {drift.zones_unchecked > 0 ? (
        <Notice tone="info">
          有 {drift.zones_unchecked} 个区域的路由无法读取（该区域没有任何自定义域名可确定它）。
        </Notice>
      ) : null}
      {drift.truncated ? <Notice tone="info">线上列表超过检查上限，结果只覆盖了一部分。</Notice> : null}
    </>
  );
}

/** The configuration differences the check listed. */
function DriftFindings({ findings }: { findings: readonly DriftFinding[] }) {
  return (
    <div className="table-wrap">
      <table className="res-table drift-findings" aria-label="配置差异">
        <thead>
          <tr>
            <th scope="col">类别</th>
            <th scope="col">Worker</th>
            <th scope="col">名称</th>
            <th scope="col">差异</th>
          </tr>
        </thead>
        <tbody>
          {findings.map((finding) => (
            <tr key={`${finding.category}:${finding.script}:${finding.name}:${finding.kind}`}>
              <td>{DRIFT_CATEGORY[finding.category]}</td>
              <td>{finding.category === 'scripts' ? '—' : <code>{finding.script}</code>}</td>
              <th scope="row">
                <code>{finding.name}</code>
              </th>
              <td>{driftFindingText(finding)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The account's recent changes the completed check read: history, not a difference of the configuration. */
function AccountChanges({
  drift,
  changes,
  omitted,
  now,
}: {
  drift: Drift;
  changes: readonly DriftFinding[];
  omitted: number;
  now: Date;
}) {
  return (
    <section className="subsection" aria-labelledby="account-changes-title">
      <h4 id="account-changes-title">最近账户操作</h4>
      <p className="small muted">
        已完成检查读取的历史账户操作，不表示当前配置差异。
        {drift.checked_at ? (
          <>
            {' '}
            读取于 <Time iso={drift.checked_at} now={now} />。
          </>
        ) : null}
      </p>
      {drift.audit_unchecked ? (
        <Notice tone="warn">令牌读不了账号审计日志（需要 Account Settings Read），这次没有读取账户操作历史。</Notice>
      ) : null}
      {changes.length > 0 ? (
        <div className="table-wrap">
          <table className="res-table drift-findings" aria-label="账户操作历史">
            <thead>
              <tr>
                <th scope="col">资源</th>
                <th scope="col">操作</th>
              </tr>
            </thead>
            <tbody>
              {changes.map((finding) => (
                <tr key={`${finding.script}:${finding.name}`}>
                  <th scope="row">
                    <code>{finding.name}</code>
                  </th>
                  <td>{driftFindingText(finding)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {changes.length === 0 && !drift.audit_unchecked ? (
        <p className="small muted">
          {drift.checked_at ? '此历史窗口内没有账户操作记录。' : '完成检查后显示账户操作历史。'}
        </p>
      ) : null}
      {omitted > 0 ? <p className="small muted">另有 {omitted} 组账户操作未列出。</p> : null}
    </section>
  );
}

/**
 * 配置漂移 (design-v2.md §10): the live account against the state generated from the committed
 * configs, once a day and again while they differ. Names, types and flags only; the Worker never sends a value.
 */
export function DriftPanel({ drift, now }: { drift: Drift; now: Date }) {
  const count = (category: (typeof DRIFT_CATEGORIES)[number]): number => drift.counts[category] ?? 0;
  const total = DRIFT_CATEGORIES.reduce((sum, category) => sum + count(category), 0);
  // Older completed snapshots used `drift` for account history alone.
  const state = drift.status === 'ok' || drift.status === 'drift' ? (total > 0 ? 'drift' : 'ok') : drift.status;
  const findings = drift.findings.filter((finding) => finding.category !== 'account_changes');
  const accountChanges = drift.findings.filter((finding) => finding.category === 'account_changes');
  const configOmitted = total - findings.length;
  const accountOmitted = (drift.counts.account_changes ?? 0) - accountChanges.length;
  return (
    <section className="cf-section" aria-labelledby="drift-title">
      <h3 id="drift-title">配置漂移</h3>
      <div className="panel drift">
        <DriftChecks drift={drift} state={state} total={total} now={now} />
        {drift.checked_at ? (
          <ul className="drift-counts" aria-label="各类差异">
            {DRIFT_CATEGORIES.map((category) => (
              <li key={category} className={count(category) > 0 ? 'strong' : 'muted'}>
                {DRIFT_CATEGORY[category]} {count(category)}
              </li>
            ))}
          </ul>
        ) : null}
        {findings.length > 0 ? <DriftFindings findings={findings} /> : null}
        {configOmitted > 0 ? <p className="small muted">另有 {configOmitted} 处配置差异未列出。</p> : null}
        <AccountChanges drift={drift} changes={accountChanges} omitted={accountOmitted} now={now} />
      </div>
      <More>
        <p className="small muted">
          每天 {String(DRIFT_UTC_HOUR).padStart(2, '0')}:00 UTC 起检查一次 {drift.desired_workers} 个
          Worker；首页换了版本或还有差异时，每半小时再比一次，一次约一分钟。比较的是 Worker
          列表、自定义域名、区域路由、定时触发、绑定与密钥名称、workers.dev
          与预览开关，以及个人值是否都是密钥。期望状态由各应用提交的 wrangler.toml
          与部署脚本生成；只比较名称、类型与开关，不读取、不显示任何值。账户操作历史来自审计日志，包含通过控制台、wrangler
          登录等方式进行的写操作，按来源和资源汇总，不含查询操作。具体操作者和地址请到 Cloudflare
          的审计日志里查看。「刷新用量与配置」会马上开始一次核验，约一分钟后有结果。
        </p>
      </More>
    </section>
  );
}
