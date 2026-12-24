import { QuotaResource, QuotaResourceSchema } from '@ziyixi/proto/dashboard/ui/v1/usage_pb';
import { wireEnum } from '@ziyixi/proto/wire-json';
import {
  COPY_STATUS,
  QUOTA,
  canaryCodeLabel,
  copyFailureLabel,
  counterInfo,
  counterShort,
  counterValue,
  deferredJobLabel,
  guardReasonLabel,
  heldLabel,
  isKnownCounter,
  modeInfo,
  reasonLabel,
  signalLabel,
  usageErrorLabel,
} from './labels';
import { runCodeLabel } from './ops-labels';
import { alertGuidance } from './alert-guidance';
import mailHeroDegraded from '../../../../contracts/ops-v1/fixtures/OpsStatus/mail-hero-degraded.json';
import todofyDegraded from '../../../../contracts/ops-v1/fixtures/OpsStatus/todofy-degraded.json';
import mailHeroOk from '../../../../contracts/ops-v1/fixtures/OpsStatus/mail-hero-ok.json';
import todofyOk from '../../../../contracts/ops-v1/fixtures/OpsStatus/todofy-ok.json';
import watchDegraded from '../../../../contracts/ops-v1/fixtures/OpsStatus/watch-degraded.json';
import watchOk from '../../../../contracts/ops-v1/fixtures/OpsStatus/watch-ok.json';
import recallDegraded from '../../../../contracts/ops-v1/fixtures/OpsStatus/recall-degraded.json';
import recallOk from '../../../../contracts/ops-v1/fixtures/OpsStatus/recall-ok.json';
import tasksOk from '../../../../contracts/ops-v1/fixtures/OpsStatus/tasks-ok.json';
import shedWatch from '../../../../contracts/ops-v1/fixtures/GuardState/shed-watch.json';
import actionsWorkflows from '../../../worker/src/actions-workflows.json';
import itemCodes from '../../../worker/src/item-codes.json';
import { REGISTRY } from '../../../worker/src/registry.ts';

/** Every quota of the IDL (Usage.rows), read from the descriptors. */
const QUOTA_RESOURCES = wireEnum(QuotaResourceSchema, QuotaResource).names;

/** A code's own guidance, which must exist. */
function guide(code: string, source?: string) {
  const guidance = alertGuidance(code, source);
  if (guidance === null) throw new Error(`no guidance for ${code}`);
  return guidance;
}

describe('labels', () => {
  it('gives no guidance to a code without its own: no sentence that fits every code', () => {
    expect(alertGuidance('synthetic_unknown_code', 'mail-hero')).toBeNull();
    expect(guide('daemon_ssh_failed', 'fleet').next).toContain('打开服务器');
  });

  it('names unconfirmed model execution and points to its request record', () => {
    expect(signalLabel('model_execution_unknown')).toBe('推理结果待核对');
    const guidance = guide('model_execution_unknown', 'model-router');
    expect(guidance.explanation).toContain('15 分钟');
    expect(guidance.next).toContain('模型路由');
    expect(guidance.next).toContain('对应请求');
  });
  it("names the Router's model budget premise warning, its counters and metrics, and how it clears", () => {
    expect(signalLabel('budget_premise_broken')).toBe('模型预算的前提被打破');
    const guidance = guide('budget_premise_broken', 'model-router');
    expect(guidance.explanation).toContain('单次上限');
    expect(guidance.next).toContain('per_call_usd');
    expect(guidance.next).toContain('7 天');
    for (const name of [
      'budget_calls_over_bound_month',
      'budget_batches_over_reservation_month',
      'calls_over_bound',
      'batches_over_reservation',
    ])
      expect(isKnownCounter(name), name).toBe(true);
    expect(counterShort('budget_calls_over_bound_month', 2)).toBe('本月超过单次上限的调用 2');
  });
  it("guides Home's own backup alerts to its automatic retries, an app's to its next try, Mail Hero's to a requested one", () => {
    for (const code of ['backup_stale', 'backup_failed']) {
      const home = guide(code, 'dashboard');
      expect(home.next, code).toContain('每小时自动重试，直到第二天的备份接替它');
      expect(home.next, code).toContain('/api/v1/backupStatus');
      expect(home.next, code).not.toContain('请求一次备份');
      expect(guide(code, 'mail-hero').next, code).toContain('请求一次备份');
      // No page asks for a backup of any other app: its job goes on by itself.
      for (const { id } of REGISTRY.entries.filter(({ id }) => id !== 'mail-hero'))
        expect(guide(code, id).next, `${id} ${code}`).not.toContain('请求一次备份');
      expect(guide(code, 'books').next, code).toContain('会自己再试');
    }
  });
  it("names Storage's, the Newsletter console's and GitHub Actions' codes, and guides the Actions ones", () => {
    for (const code of [
      'provider_not_connected',
      'provider_connection_invalid',
      'provider_insufficient_space',
      'provider_unavailable',
      'provider_error',
      'quota_warning',
      'quota_exceeded',
      'scan_stale',
      'access_not_configured',
      'ui_unavailable',
      'upstream_not_configured',
      'actions_ci_failed',
      'actions_reconcile_failed',
      'actions_content_config_failed',
      'actions_vps_drill_failed',
      'actions_account_drill_failed',
      'actions_code_backup_failed',
      'actions_infra_auto_apply_failed',
      'actions_deploy_state_failed',
      'actions_secrets_sync_failed',
      'actions_settings_failed',
      'actions_no_runner',
      'actions_schedule_missed',
      'code_backup_stale',
      'code_drill_stale',
      'actions_workflow_disabled',
      'actions_unavailable',
    ]) {
      expect(signalLabel(code), code).not.toBe(code);
    }
    expect(alertGuidance('actions_workflow_disabled', 'dashboard')?.next).toContain('重新启用');
    expect(alertGuidance('actions_ci_failed', 'dashboard')?.next).toContain('GitHub Actions');
    expect(alertGuidance('actions_unavailable', 'dashboard')?.next).toContain('401');
    // The metric by its Chinese name, as the item shows it, never its key.
    expect(alertGuidance('actions_unavailable', 'dashboard')?.next).toContain('「被限流」为 0 的 403');
    expect(alertGuidance('actions_unavailable', 'dashboard')?.next).not.toContain('rate_limited');
    // Every metric the Actions items carry (worker github-actions.ts actionsConditions) has its name.
    for (const name of [
      'failure',
      'timed_out',
      'startup_failure',
      'run_id',
      'workflow_id',
      'consecutive_failures',
      'http_status',
      'rate_limited',
      'workflows_disabled',
      'workflows_overdue',
      'private_branch_cleanup_hours',
      'workflows_waiting',
      'waiting_hours',
      'jobs_failed',
      // The failed jobs and steps an item names (worker run-jobs.ts failedJobIds), shown beside its metrics.
      'failed_job',
      'failed_step',
      'failed_job_2',
      'failed_step_2',
      'failed_job_3',
      'failed_step_3',
    ]) {
      expect(isKnownCounter(name), name).toBe(true);
    }
    // Every workflow Home reads (config/github-workflows.toml): its failure has a name and guidance, and its hours since
    // the last run and without a machine have names.
    for (const { code, name } of actionsWorkflows.workflows) {
      expect(signalLabel(code), code).not.toBe(code);
      expect(alertGuidance(code, 'dashboard'), code).toBeDefined();
      for (const metric of [`${name}_hours`, `${name}_waiting_hours`]) expect(isKnownCounter(metric)).toBe(true);
    }
    expect(signalLabel('actions_ci_failed')).toBe('main 上的 CI 与发布失败');
    expect(counterInfo('tasks_mac_waiting_hours').label).toBe('「任务」的 Mac 应用发布等机器（小时）');
    expect(alertGuidance('actions_no_runner', 'dashboard')?.next).toContain('自动重跑');
    // The settings packages/edge-auth's owner-app names, for whichever app reports them.
    for (const name of [
      'access_issuer',
      'access_audience',
      'access_owner',
      'access_owner_aliases',
      'dev_auth_bypass',
    ] as const) {
      expect(counterInfo(name).label).toContain(name.toUpperCase());
      expect(alertGuidance('access_not_configured', 'money')?.next).toContain(name.toUpperCase());
    }
    expect(alertGuidance('actions_schedule_missed', 'dashboard')?.explanation).toContain('手动运行不算');
    expect(counterInfo('workflow_id')).toEqual({ label: '工作流编号', kind: 'id' });
    expect(alertGuidance('actions_ci_failed', 'dashboard')?.explanation).toContain('手动触发的运行不计入');
  });
  it("names a probed app's own runtime and unlock warnings (its status read from the probe's answer)", () => {
    expect(signalLabel('runtime_unreachable')).toBe('服务运行时无法连接');
    expect(signalLabel('encrypted_unlocked_long')).toBe('加密内容解锁过久');
  });
  it("names Mail Hero's intake warnings and Mailsort's prompt change", () => {
    expect(signalLabel('inbound_silent')).toBe('36 小时没有收件');
    expect(signalLabel('ingest_rejecting')).toBe('今日有拒收');
    expect(signalLabel('prompt_changed')).toBe('分级提示词近期改过');
  });

  it('names the second copy warnings and says the backup in R2 stands', () => {
    expect(signalLabel('second_copy_failed')).toBe('第二副本复制失败');
    expect(signalLabel('second_copy_stale')).toBe('第二副本过旧');
    for (const source of ['dashboard', 'tasks'])
      expect(alertGuidance('second_copy_failed', source)?.explanation).toContain('R2 里的备份不受影响');
    // Mail Hero's rolling retention holding another lineage's snapshots, and its metrics.
    expect(signalLabel('second_copy_retention_held')).toBe('第二副本暂停滚动保留');
    expect(alertGuidance('second_copy_retention_held', 'mail-hero')?.explanation).toContain('暂停 60 天');
    for (const metric of ['lineage_changed', 'lineage_unchecked', 'hold_days_left'])
      expect(isKnownCounter(metric), metric).toBe(true);
    // A copy job's check of the last complete copy, before it copies the next backup.
    expect(signalLabel('second_copy_missing')).toBe('第二副本缺文件');
    expect(alertGuidance('second_copy_missing', 'tasks')?.explanation).toContain('R2 里的备份不受影响');
    expect(isKnownCounter('copy_missing')).toBe(true);
  });
  it("names Storage's refused application keys and says a refusal never reaches the data", () => {
    expect(signalLabel('machine_auth_refused')).toBe('存储拒绝了大量未知密钥');
    expect(alertGuidance('machine_auth_refused', 'storage')?.next).toContain('不会触达数据');
    for (const name of ['machine_refused_today', 'refused']) expect(isKnownCounter(name), name).toBe(true);
  });
  it('names the offline copy warnings and their metrics, and says only fingerprints are compared', () => {
    expect(signalLabel('vault_copy_stale')).toBe('离线副本与在用凭据不一致');
    expect(signalLabel('vault_copy_unchecked')).toBe('离线副本无法核对');
    expect(alertGuidance('vault_copy_stale', 'model-router')?.explanation).toContain('只比较指纹');
    expect(alertGuidance('vault_copy_unchecked', 'dashboard')?.next).toContain('刷新 Home 的指纹');
    for (const metric of ['credentials_unmatched', 'credentials_reported', 'fingerprints_invalid'])
      expect(isKnownCounter(metric), metric).toBe(true);
  });
  it('names a declared capability that is not reported, its metrics, and its deadlines', () => {
    expect(signalLabel('capability_unreported')).toBe('声明的能力没有上报');
    expect(alertGuidance('capability_unreported', 'tasks')?.explanation).toContain('恢复演练 35 天');
    for (const metric of ['backup_unreported_hours', 'second_copy_unreported_hours', 'restore_drill_unreported_days'])
      expect(isKnownCounter(metric), metric).toBe(true);
  });
  it("names every code a second copy's job fails with, its states and its warnings' metrics", () => {
    // @ziyixi/backup-copy COPY_FAILURES and COPY_STATUSES (but `ok`, which 备份 shows as the copy's time).
    for (const code of [
      'storage_error',
      'caller_not_allowed',
      'quota_exceeded',
      'object_too_large',
      'bad_request',
      'key_invalid',
      'copy_conflict',
      'part_missing',
      'part_mismatch',
      'manifest_missing',
      'manifest_invalid',
      'too_many_objects',
      'storage_not_connected',
      'storage_restoring',
      'list_failed',
    ]) {
      expect(copyFailureLabel(code), code).not.toBe(code);
      // second_copy_failed's metric is the same code.
      expect(isKnownCounter(code), code).toBe(true);
    }
    expect(Object.keys(COPY_STATUS)).toEqual(['not_configured', 'waiting', 'copying', 'failed']);
    expect(copyFailureLabel('quota_exceeded')).toBe('Dropbox 配额已满');
    // An outage of Storage or Dropbox does not end with the third try (packages/backup-copy copy.ts OUTAGES).
    for (const code of ['second_copy_failed', 'second_copy_stale'])
      expect(guide(code, 'watch').next, code).toContain('每 3 小时接着试');
    expect(copyFailureLabel('something_new')).toBe('something_new');
    for (const metric of ['age_seconds', 'has_copy']) expect(isKnownCounter(metric), metric).toBe(true);
  });
  it('names every quota resource', () => {
    for (const id of QUOTA_RESOURCES) expect(QUOTA[id]).toBeTruthy();
    expect(signalLabel('d1_rows_read_high')).toBe('D1 读取行数用量高');
    expect(signalLabel('workers_cpu_ms_projected_high')).toBe('Workers CPU 时间预计本账期将超出上限');
    expect(signalLabel('ai_neurons_high')).toBe('Workers AI neurons 用量高');
    expect(signalLabel('do_requests_anomaly')).toBe('Durable Objects 请求昨天用量异常偏高');
    expect(signalLabel('ai_neurons_exhaustion')).toBe('Workers AI neurons 预计账期内用完');
    expect(guide('do_requests_exhaustion', 'cloudflare').next).toContain('「用量」');
    expect(guide('workers_cpu_ms_projected_high', 'cloudflare').explanation).toContain(
      'Workers / Durable Objects 会被消费上限全部拦截到账期结束',
    );
    expect(guide('r2_storage_high', 'cloudflare').explanation).toContain('套餐含量的 80%');
    for (const code of ['d1_store_over_limit', 'r2_store_over_limit']) {
      expect(signalLabel(code)).toContain('超过登记的上限');
      expect(guide(code, 'cloudflare').explanation).toContain('app.toml 登记的上限');
    }
    expect(isKnownCounter('stores_over_limit')).toBe(true);
    expect(signalLabel('do_namespace_duration_high')).toBe('单个 Durable Object 命名空间时长偏高');
    expect(signalLabel('collector_off_track')).toBe('collector off track');
    expect(signalLabel('collector_off_track_low_rate')).toBe('collector off track (low_rate)');
    expect(guardReasonLabel('quota_r2_class_a')).toBe('配额：R2 A 类操作');
  });

  it("labels every signal an app's catalog entry reports (app.toml app_only_signals, through the generated registry)", () => {
    expect(REGISTRY.entries.some((entry) => entry.app_only_signals.length > 0)).toBe(true);
    for (const entry of REGISTRY.entries) {
      for (const code of entry.app_only_signals) expect(signalLabel(code), `${entry.id} ${code}`).not.toBe(code);
    }
  });

  it("labels every code Home opens an item with by itself, and every one it holds an app's work by", () => {
    for (const code of Object.values(itemCodes).flat()) expect(reasonLabel(code), code).not.toBe(code);
    const holds = REGISTRY.flows.flatMap((flow) => flow.stages.flatMap((stage) => stage.hold_signals ?? []));
    expect(holds.length).toBeGreaterThan(0);
    // worker evaluate.ts holds a stage by its signals, and a whole app by the owner's shed.
    for (const code of ['owner_shed', ...holds]) expect(heldLabel(code), code).not.toBe(code);
    expect(heldLabel('owner_shed')).toBe('手动降载');
  });

  it('labels every code in the contract fixtures', () => {
    const signals = [
      ...mailHeroDegraded.signals,
      ...todofyDegraded.signals,
      ...watchDegraded.signals,
      ...recallDegraded.signals,
    ].map((signal) => signal.code);
    for (const code of signals) expect(signalLabel(code)).not.toBe(code);
    // Every metric of their signals has a Chinese name too (the page shows none raw: components/ui.tsx Metrics).
    const metrics = [
      ...mailHeroDegraded.signals,
      ...todofyDegraded.signals,
      ...watchDegraded.signals,
      ...recallDegraded.signals,
    ].flatMap((signal) => Object.keys(signal.metrics));
    for (const name of metrics) expect(isKnownCounter(name), name).toBe(true);
    const counters = [mailHeroOk, todofyOk, watchOk, watchDegraded, recallOk, tasksOk].flatMap((status) =>
      Object.keys(status.counters),
    );
    for (const name of counters) expect(counterInfo(name).label).not.toBe(name);
    const modes = [mailHeroOk, todofyOk, watchOk].flatMap((status) => Object.keys(status.modes));
    for (const name of modes) expect(modeInfo(name, false).label).not.toBe(name);
    // Every mode of an ok status is in its usual position (an unusual one is marked for attention).
    for (const status of [mailHeroOk, todofyOk, watchOk]) {
      for (const [name, value] of Object.entries(status.modes))
        expect(modeInfo(name, value).usual, `${status.app} ${name}`).toBe(true);
    }
    for (const job of shedWatch.deferred) expect(deferredJobLabel(job)).not.toBe(job);
  });

  it("names the jobs Personal MCP's shed defers (personal-mcp guard.ts DEFERRED_JOBS)", () => {
    expect(deferredJobLabel('source_checks')).toBe('事件来源检查');
    expect(deferredJobLabel('work_watch_checks')).toBe('网页监视的动态检查');
    expect(signalLabel('guard_shed')).toBe('降载中');
  });

  it("names Todofy's model budget metrics in their units, and knows which keys it has no name for", () => {
    expect(counterShort('used_tokens', 2_460_000)).toBe('已用 token 2,460,000');
    expect(counterShort('budget_tokens', 3_000_000)).toBe('token 预算 3,000,000');
    expect(counterShort('percent', 82.4)).toBe('比例 82.4%');
    expect(isKnownCounter('reserved_tokens')).toBe(true);
    expect(isKnownCounter('synthetic_new_metric')).toBe(false);
    expect(counterInfo('synthetic_new_metric').label).toBe('synthetic_new_metric');
  });

  it("names every metric Home's own conditions carry and the live apps' signals the fixtures lack", () => {
    // Home: dashboard/worker/src/digest.ts (usage, quotas, history, tick, drift, guard, canary, apps), backup.ts,
    // guardrails/conditions.ts and selftest.ts, ops-policy.ts. canary_skipped's one key is its reason (ItemsView).
    const home = [
      'minutes_since',
      'total',
      'scripts',
      'custom_domains',
      'routes',
      'crons',
      'bindings',
      'workers_dev',
      'personal',
      'consecutive_failures',
      'http_status',
      'used',
      'percent',
      'limit',
      'namespaces',
      'projected',
      'projected_percent',
      'baseline',
      'ratio',
      'days_left',
      'period_days_left',
      'rate',
      'rate_days',
      'remaining_at_period_end',
      'window_extra',
      'windows',
      'remaining_after_window',
      'consecutive_failed_days',
      'age_seconds',
      'has_backup',
      'has_drill',
      'hours_left',
      'manual',
      'attempts',
      'timed_out',
      'last_http_status',
      'calls',
      'agent',
      'owner',
      'missing',
      'selftest_case',
    ];
    // Mail Hero's pending_stale and Todofy's due_backlog, Personal MCP's subscription_rejected, the website sync's run.
    const apps = ['oldest_age_seconds', 'rpc_code', 'run_id'];
    for (const name of [...home, ...apps]) expect(isKnownCounter(name), name).toBe(true);
    expect(counterShort('oldest_age_seconds', 5400)).toBe('最久待处理 1 小时 30 分钟');
    expect(counterValue('http_status', 0)).toBe('无');
    expect(counterValue('run_id', 12_345_678_901)).toBe('12345678901');
    expect(counterShort('scripts', 2)).toBe('Worker 2');
  });

  it("names the newer apps' own counters, which no contract fixture has", () => {
    const counters = {
      books: ['books', 'waiting_books'],
      piano: ['pieces'],
      api: ['programs', 'calls_24h'],
      traces: ['requests_24h', 'failed_requests_24h', 'archived_days'],
      flows: ['flows', 'active_runs', 'failed_runs', 'stuck_flows'],
    };
    for (const [app, names] of Object.entries(counters))
      for (const name of names) expect(isKnownCounter(name), `${app} ${name}`).toBe(true);
    expect(counterShort('waiting_books', 2)).toBe('等待转换的书 2');
  });

  it('names the Newsletter outcome warnings', () => {
    expect(signalLabel('newsletter_side_effect_unknown')).toBe('每日简报有可能已产生结果的待核对记录');
    expect(signalLabel('newsletter_delivery_overdue')).toBe('每日简报投递逾期');
  });

  it('sends a run or delivery question to 每日简报, and the host and release to 服务器', () => {
    // The console reads Newsletter's own record (the failed node, its reason, the delivery); Fleet only counts.
    for (const code of [
      'newsletter_delivery_overdue',
      'newsletter_delivery_rejected',
      'newsletter_side_effect_unknown',
      'newsletter_unknown',
    ]) {
      expect(guide(code, 'newsletter').next, code).toContain('每日简报');
    }
    expect(guide('newsletter_delivery_overdue', 'newsletter').next).toContain('运行页');
    // A run shows its delivery's state only; the provider's error code is on that issue's delivery record.
    expect(guide('newsletter_delivery_rejected', 'newsletter').next).toContain('这一期的投递记录中查看错误码');
    for (const code of ['newsletter_unavailable', 'newsletter_paused']) {
      expect(guide(code, 'newsletter').next, code).toContain('打开服务器');
    }
    expect(counterInfo('delivery').label).toBe('投递相关');
  });

  it('names configuration states and gives warning actions without claiming a failed daily delivery', () => {
    for (const state of ['current', 'pending', 'failed', 'stale', 'pinned', 'unobserved']) {
      const code = `newsletter_config_${state}`;
      expect(signalLabel(code)).not.toBe(code);
    }
    expect(signalLabel('newsletter_config_current')).toBe('与上次检查目标一致');
    for (const state of ['failed', 'stale']) {
      expect(guide(`newsletter_config_${state}`, 'newsletter').next).toContain('打开服务器');
    }
  });

  it('shows the GTD counters in their units', () => {
    expect(counterInfo('inbox_oldest_days')).toEqual({ label: '收件箱最老', kind: 'days' });
    expect(counterValue('review_age_days', 12)).toBe('12 天');
    expect(counterShort('inbox_open', 23)).toBe('收件箱开放 23');
    expect(signalLabel('review_overdue')).toBe('每周回顾已超过 10 天');
    expect(signalLabel('gtd_stale')).toBe('GTD 统计超过 48 小时未更新');
  });

  it("labels the watch app's hand-over to Tasks", () => {
    expect(counterInfo('intents_sent_today').label).toBe('今日交给「任务」');
    expect(signalLabel('notify_unsettled')).toBe('提醒交给「任务」未完成');
  });

  it('labels Mailsort Claude usage in dollars and tokens, with safe failure reasons', () => {
    expect(counterValue('claude_spent_usd', 3.514105)).toBe('US$ 3.51');
    expect(counterValue('claude_monthly_limit_usd', 20)).toBe('US$ 20.00');
    expect(counterInfo('claude_spent_usd').label).toBe('Claude 本月估算费用');
    expect(counterInfo('claude_output_tokens')).toEqual({ label: 'Claude 本月输出 token（含思考）', kind: 'tokens' });
    expect(counterInfo('claude_input_tokens')).toEqual({
      label: 'Claude 本月输入总计 token（含缓存）',
      kind: 'tokens',
    });
    expect(counterInfo('claude_cache_read_tokens')).toEqual({ label: 'Claude 本月缓存读取 token', kind: 'tokens' });
    expect(counterInfo('claude_cache_write_tokens')).toEqual({ label: 'Claude 本月缓存写入 token', kind: 'tokens' });
    for (const name of ['claude_input_tokens', 'claude_thinking_tokens'])
      expect(counterInfo(name).label).not.toBe(name);
    for (const code of [
      'claude_not_configured',
      'claude_auth',
      'claude_spend_limit',
      'claude_budget_exhausted',
      'claude_unavailable',
      'claude_bad_answer',
    ])
      expect(signalLabel(code)).not.toBe(code);
    expect(signalLabel('claude_spend_limit')).toBe('邮件 › 分拣的 Claude 工作区已达到月度消费上限');
  });

  it('keeps unknown codes raw', () => {
    expect(signalLabel('brand_new')).toBe('brand_new');
    expect(signalLabel('toString')).toBe('toString');
    expect(guardReasonLabel('d1_reads_high')).toBe('d1_reads_high');
    expect(canaryCodeLabel('llm_new_code')).toBe('llm_new_code');
    expect(counterInfo('__proto__')).toEqual({ label: '__proto__', kind: 'count' });
  });

  it('marks unusual modes', () => {
    expect(modeInfo('forwarding', false).usual).toBe(false);
    expect(modeInfo('forwarding', true).usual).toBe(true);
    expect(modeInfo('maintenance', true).usual).toBe(false);
    expect(modeInfo('unknown_flag', true).usual).toBe(false);
  });

  it('explains usage and canary errors', () => {
    expect(usageErrorLabel('http_401')).toBe('HTTP 401：令牌无效或权限不足');
    expect(usageErrorLabel('http_500')).toBe('HTTP 500');
    expect(usageErrorLabel('graphql_error')).toBe('GraphQL 返回错误');
    expect(canaryCodeLabel('http_503')).toBe('HTTP 503');
    expect(canaryCodeLabel('canary_consumer_missing')).toBe('邮件 › 摘要未提供金丝雀功能');
    expect(canaryCodeLabel('canary_disabled')).toBe('金丝雀已关闭，未再尝试启动');
  });

  it("words a run's code: the queue's own, a refusal without its full stop, a call failure, an HTTP status", () => {
    expect(runCodeLabel('daily_cap')).toBe('今天的次数已用完');
    expect(runCodeLabel('agent_off')).toBe('Agent 模式是关闭的，Agent 不能做这个操作');
    expect(runCodeLabel('busy')).toBe('繁忙');
    expect(runCodeLabel('http_503')).toBe('HTTP 503');
    expect(runCodeLabel('endpoint_synthetic')).toBe('endpoint_synthetic');
  });

  it('words the codes any app may end a run with, naming no app', () => {
    // Home's own refresh, switch_quota_plan, usage_window and canary_run end lost (`interrupted`,
    // worker/src/state-tick.ts), and a Storage cleanup run fails with `internal` (storage/worker/src/cleanup.ts).
    expect(runCodeLabel('interrupted')).toBe('运行中断，不会再执行');
    expect(runCodeLabel('internal')).toBe('内部出错');
    expect(runCodeLabel('unauthorized')).toBe('令牌被拒绝');
  });

  it("words every code a backup verification's run ends with, and every problem its warning counts", () => {
    // worker/src/backup-verify.ts, and Tasks' and Personal MCP's: refusals, and the first problem found.
    for (const code of [
      'busy',
      'daily_cap',
      'backup_unconfigured',
      'backup_missing',
      'run_lost',
      'manifest_missing',
      'manifest_invalid',
      'too_many_parts',
      'part_missing',
      'sha256_mismatch',
      'rows_mismatch',
      'storage_error',
    ])
      expect(runCodeLabel(code), code).not.toBe(code);
    // backup_verify_failed's metrics.
    for (const metric of [
      'manifest_missing',
      'manifest_invalid',
      'too_many_parts',
      'part_missing',
      'sha256_mismatch',
      'rows_mismatch',
      'storage_error',
    ]) {
      expect(isKnownCounter(metric), metric).toBe(true);
    }
    expect(runCodeLabel('sha256_mismatch')).toBe('SHA-256 与清单不符');
    expect(counterInfo('part_missing').label).toBe('缺失的分片');
  });

  it("names the restore drill's warnings, every code a drill ends with and their metrics", () => {
    for (const code of ['restore_drill_failed', 'restore_drill_stale']) {
      expect(signalLabel(code), code).not.toBe(code);
      expect(guide(code).explanation).toMatch(/恢复演练/);
    }
    // @ziyixi/backup-kit drill.ts: a start's refusals, a restore step's failures, its verification and the drill's own.
    for (const metric of [
      'invalid_backup',
      'backup_not_found',
      'backup_unreadable',
      'backup_unsupported',
      'store_not_empty',
      'restore_running',
      'part_missing',
      'part_hash_mismatch',
      'part_unreadable',
      'part_rows_mismatch',
      'row_mismatch',
      'insert_failed',
      'storage_error',
      'backups_not_bound',
      'verification_failed',
      'drill_timeout',
      'restore_failed',
      'age_hours',
      'has_passed',
    ])
      expect(isKnownCounter(metric), metric).toBe(true);
    expect(counterInfo('drill_timeout').label).toBe('演练超时');
  });
});
