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
  isKnownCounter,
  modeInfo,
  usageErrorLabel,
} from './labels';
import { runCodeLabel } from './ops-labels';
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

/** Every quota of the IDL (Usage.rows), read from the descriptors. */
const QUOTA_RESOURCES = wireEnum(QuotaResourceSchema, QuotaResource).names;

describe('labels', () => {
  it("names the counters and metrics of the Router's model budget premise", () => {
    for (const name of [
      'budget_calls_over_bound_cycle',
      'budget_batches_over_reservation_cycle',
      'budget_cycle_days',
      'budget_cycle_days_left',
      'calls_over_bound',
      'batches_over_reservation',
    ])
      expect(isKnownCounter(name), name).toBe(true);
    expect(counterShort('budget_calls_over_bound_cycle', 2)).toBe('本期超过单次上限的调用 2');
  });
  it("names every metric of Home's findings about GitHub Actions", () => {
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
    // Every workflow Home reads (config/github-workflows.toml): its hours since the last run and without a machine.
    for (const { name } of actionsWorkflows.workflows) {
      for (const metric of [`${name}_hours`, `${name}_waiting_hours`]) expect(isKnownCounter(metric)).toBe(true);
    }
    expect(counterInfo('tasks_mac_waiting_hours').label).toBe('「任务」的 Mac 应用发布等机器（小时）');
    // The settings packages/edge-auth's owner-app names, for whichever app reports them.
    for (const name of [
      'access_issuer',
      'access_audience',
      'access_owner',
      'access_owner_aliases',
      'dev_auth_bypass',
    ] as const) {
      expect(counterInfo(name).label).toContain(name.toUpperCase());
    }
    expect(counterInfo('workflow_id')).toEqual({ label: '工作流编号', kind: 'id' });
  });
  it("names the metrics of the second copy's warnings", () => {
    // Mail Hero's rolling retention holding another lineage's snapshots, and its metrics.
    for (const metric of ['lineage_changed', 'lineage_unchecked', 'hold_days_left'])
      expect(isKnownCounter(metric), metric).toBe(true);
    // A copy job's check of the last complete copy, before it copies the next backup.
    expect(isKnownCounter('copy_missing')).toBe(true);
  });
  it('names the count of refused application keys', () => {
    for (const name of ['machine_refused_today', 'refused']) expect(isKnownCounter(name), name).toBe(true);
  });
  it('names the metrics of a declared capability that is not reported', () => {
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
    expect(copyFailureLabel('something_new')).toBe('something_new');
    for (const metric of ['age_seconds', 'has_copy']) expect(isKnownCounter(metric), metric).toBe(true);
  });
  it('names every quota resource', () => {
    for (const id of QUOTA_RESOURCES) expect(QUOTA[id]).toBeTruthy();
    expect(isKnownCounter('stores_over_limit')).toBe(true);
    expect(guardReasonLabel('quota_r2_class_a')).toBe('配额：R2 A 类操作');
  });

  it('labels every metric, counter and mode in the contract fixtures', () => {
    // Every non-cause metric of their signals has a Chinese name (the page shows none raw: components/ui.tsx Metrics);
    // cause_* metrics are app error codes for repair runs and may or may not have Chinese labels.
    const metrics = [
      ...mailHeroDegraded.signals,
      ...todofyDegraded.signals,
      ...watchDegraded.signals,
      ...recallDegraded.signals,
    ].flatMap((signal) => Object.keys(signal.metrics));
    for (const name of metrics) {
      if (!name.startsWith('cause_')) expect(isKnownCounter(name), name).toBe(true);
    }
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
    // Mail Hero's pending_stale and Todofy's due_backlog, Personal MCP's subscription_rejected, the website sync's run,
    // and Money's account_balance_stale.
    const apps = ['oldest_age_seconds', 'rpc_code', 'run_id', 'stale_accounts', 'oldest_stale_days'];
    for (const name of [...home, ...apps]) expect(isKnownCounter(name), name).toBe(true);
    expect(counterShort('oldest_age_seconds', 5400)).toBe('最久待处理 1 小时 30 分钟');
    expect(counterShort('stale_accounts', 2)).toBe('停更账户 2');
    expect(counterShort('oldest_stale_days', 24)).toBe('最长停更 24 天');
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
      watch: ['cause_http_error', 'cause_selector_miss', 'cause_internal_error'],
    };
    for (const [app, names] of Object.entries(counters))
      for (const name of names) expect(isKnownCounter(name), `${app} ${name}`).toBe(true);
    expect(counterShort('waiting_books', 2)).toBe('等待转换的书 2');
  });

  it("names the count of a run's deliveries", () => {
    expect(counterInfo('delivery').label).toBe('投递相关');
  });

  it('shows the GTD counters in their units', () => {
    expect(counterInfo('inbox_oldest_days')).toEqual({ label: '收件箱最老', kind: 'days' });
    expect(counterValue('review_age_days', 12)).toBe('12 天');
    expect(counterShort('inbox_open', 23)).toBe('收件箱开放 23');
  });

  it('labels Mailsort Claude usage in dollars and tokens', () => {
    expect(counterValue('claude_spent_usd', 3.514105)).toBe('US$ 3.51');
    expect(counterInfo('claude_spent_usd').label).toBe('Claude 近 30 天估算费用');
    expect(counterInfo('claude_output_tokens')).toEqual({
      label: 'Claude 近 30 天输出 token（含思考）',
      kind: 'tokens',
    });
    expect(counterInfo('claude_input_tokens')).toEqual({
      label: 'Claude 近 30 天输入总计 token（含缓存）',
      kind: 'tokens',
    });
    expect(counterInfo('claude_cache_read_tokens')).toEqual({ label: 'Claude 近 30 天缓存读取 token', kind: 'tokens' });
    expect(counterInfo('claude_cache_write_tokens')).toEqual({
      label: 'Claude 近 30 天缓存写入 token',
      kind: 'tokens',
    });
    for (const name of ['claude_input_tokens', 'claude_thinking_tokens'])
      expect(counterInfo(name).label).not.toBe(name);
  });

  it('keeps unknown codes raw', () => {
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
    expect(runCodeLabel('agent_off')).toBe('自动修复是关闭的，现在不能做这个操作');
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

  it("names every code a restore drill ends with and its warnings' metrics", () => {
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
