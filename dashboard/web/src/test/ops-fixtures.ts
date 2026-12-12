/**
 * Synthetic owner-API responses beside the four views (dashboard.ui.v1) for the UI tests: the incident inbox, the
 * passkeys, 用量's history, an app's record and the backups. No real account data, as in fixtures.ts.
 */
import type { BackupStatus } from '@ziyixi/proto/common/backup/v1/backup_wire';
import type {
  AppBackup,
  AppRecord,
  BackupOverview,
  OpsInbox,
  OpsItem,
  OpsItemSummary,
  OpsPlanOption,
  OpsSwitch,
  PasskeyStatus,
  UsageHistory,
} from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import type { UsageDay } from '../../../worker/src/api-types.ts';
import { REGISTRY } from '../../../worker/src/registry.ts';
import { NOW, TICK } from './fixtures';

// ---- the incident inbox and the passkeys (dashboard.ui.v1 OpsInbox, OpsItem, PasskeyStatus) ---------------

/** A synthetic plan option of a synthetic item. */
export function planOption(patch: Partial<OpsPlanOption> = {}): OpsPlanOption {
  return {
    plan_id: 'plan-synthetic-1',
    fingerprint: '0123456789abcdef',
    version: 1,
    type: 'runtime_op',
    op: 'shed',
    target: 'mail-hero',
    params: { hours: 3 },
    scope: [],
    summary: '合成：延后后台任务 3 小时，等用量回落。',
    approvable: true,
    home_only: false,
    op_title: '延后后台任务',
    ...patch,
  };
}

/** A synthetic item that needs the owner, as a list shows it. */
export function itemSummary(patch: Partial<OpsItemSummary> = {}): OpsItemSummary {
  return {
    name: 'opsItems/M-17',
    etag: 'i1-synthetic',
    app: 'mail-hero',
    code: 'pending_stale',
    severity: 'warning',
    state: 'needs_owner',
    active: true,
    security: false,
    opened_at: '2026-09-29T14:00:00.000Z',
    state_at: '2026-09-29T15:00:00.000Z',
    shelved_until: null,
    conclusion: '合成：投递积压超过一小时，影响任务及时创建。',
    recommendation: planOption(),
    ...patch,
  };
}

export function opsSwitch(name: 'agent_mode' | 'mcp_command', patch: Partial<OpsSwitch> = {}): OpsSwitch {
  return {
    name: `opsSwitches/${name}`,
    value: name === 'agent_mode' ? 'allow_t1' : 'allow',
    stored: name === 'agent_mode' ? 'allow_t1' : 'allow',
    changed_at: '2026-09-20T08:00:00.000Z',
    changed_via: 'home',
    reason: 'owner',
    blocked_by: [],
    ...patch,
  };
}

/** The inbox: nothing needs the owner unless `patch` says so. */
export function opsInbox(patch: Partial<OpsInbox> = {}): OpsInbox {
  return {
    name: 'opsInbox',
    generated_at: NOW.toISOString(),
    policy: 'active',
    needs_owner: [],
    needs_owner_omitted: 0,
    activity: [],
    changes: [],
    switches: [opsSwitch('agent_mode'), opsSwitch('mcp_command')],
    incidents: [],
    health: {
      last_round_result: 'ok',
      last_round_at: '2026-09-29T13:35:00.000Z',
      round_running: false,
      agent_stopped: false,
      agent_missing: false,
      brief_read_at: '2026-09-29T14:00:00.000Z',
      last_tick_at: TICK,
    },
    states: {},
    ...patch,
  };
}

/** A synthetic item in full. */
export function opsItem(patch: Partial<OpsItem> = {}): OpsItem {
  const option = planOption();
  return {
    name: 'opsItems/M-17',
    etag: 'i1-synthetic',
    app: 'mail-hero',
    code: 'pending_stale',
    object: '',
    severity: 'warning',
    state: 'needs_owner',
    active: true,
    security: false,
    first_seen: '2026-09-29T12:00:00.000Z',
    opened_at: '2026-09-29T14:00:00.000Z',
    critical_at: null,
    last_seen: '2026-09-29T16:30:00.000Z',
    state_at: '2026-09-29T15:00:00.000Z',
    attempts: 1,
    harmless_until: null,
    shelved_until: null,
    reason: null,
    evidence: { codes: ['pending_stale'], metrics: { waiting_deliveries: 12 }, times: {}, ids: {} },
    plan: {
      conclusion: '合成：投递积压超过一小时，影响任务及时创建。',
      root_cause: '合成：消费者答 503，重试按退避等待。',
      consequence: '合成：积压继续增长。',
      options: [
        option,
        planOption({
          plan_id: 'plan-synthetic-2',
          fingerprint: 'fedcba9876543210',
          type: 'code_change',
          op: '',
          target: 'mail-hero',
          params: {},
          scope: ['mail-hero/cloudflare/src/native/pipeline.ts'],
          summary: '合成：把重试上限改为可配置。',
          op_title: null,
        }),
      ],
    },
    approved: null,
    owner_note: null,
    runs: [],
    history: [
      {
        at: '2026-09-29T15:00:00.000Z',
        via: 'ops',
        item: 'opsItems/M-17',
        app: 'mail-hero',
        code: 'pending_stale',
        op: 'escalate',
        result: 'ok',
        verify: null,
        op_title: null,
      },
      {
        at: '2026-09-29T14:30:00.000Z',
        via: 'ops',
        item: 'opsItems/M-17',
        app: 'mail-hero',
        code: 'pending_stale',
        op: 'start',
        result: 'ok',
        verify: null,
        op_title: null,
      },
    ],
    decisions: ['approve', 'reject', 'shelve', 'close', 'owner_done'],
    shelve_until_max: '2026-10-13T17:00:00.000Z',
    incidents: [],
    ...patch,
  };
}

export function passkeyStatus(patch: Partial<PasskeyStatus> = {}): PasskeyStatus {
  return {
    name: 'passkeyStatus',
    registration_open_until: null,
    max_passkeys: 4,
    passkeys: [
      {
        name: 'passkeys/c3ludGhldGlj',
        label: 'phone',
        created_at: '2026-09-20T08:00:00.000Z',
        last_used_at: '2026-09-28T09:00:00.000Z',
      },
    ],
    ...patch,
  };
}

/**
 * 用量's history of Durable Object requests: 30 complete UTC days before NOW (about 3,000 a day, a Monday at 9,600 that a
 * window explains, yesterday at 12,000 that none does) and today so far; one forecast that runs out, one that lasts;
 * an open window of the owner's and an ended one of the agent's.
 */
export function usageHistory(patch: Partial<UsageHistory> = {}): UsageHistory {
  const days: UsageDay[] = Array.from({ length: 30 }, (_, k) => {
    const day = new Date(Date.UTC(2026, 8, 29 - 30 + k)).toISOString().slice(0, 10);
    const used = k === 29 ? 12_000 : k === 22 ? 9600 : 3000 + (k % 7) * 100;
    const baseline = k >= 28 ? 3000 + (k % 7) * 100 : null;
    return {
      day,
      used,
      baseline,
      high: k === 29 || k === 22,
      explained: k === 22,
      partial: false,
      top: [
        { app: 'mail-hero', name: null, value: Math.round(used * 0.6) },
        { app: null, name: 'retired-worker', value: Math.round(used * 0.1) },
      ],
    };
  });
  return {
    name: 'usageHistory',
    generated_at: NOW.toISOString(),
    quota: 'do_requests',
    first_day: '2026-08-30',
    plan: 'paid',
    forecast_at: '2026-09-29T16:30:00.000Z',
    days: [
      ...days,
      { day: '2026-09-29', used: 2100, baseline: null, high: false, explained: false, partial: true, top: [] },
    ],
    windows: [
      {
        name: 'usageWindows/w-synthetic-open',
        quota: 'do_requests',
        starts_at: '2026-09-29T12:00:00.000Z',
        ends_at: '2026-10-01T12:00:00.000Z',
        expected_extra: 40_000,
        via: 'owner_home',
        created_at: '2026-09-29T11:00:00.000Z',
        open: true,
      },
      {
        name: 'usageWindows/op-synthetic',
        quota: null,
        starts_at: '2026-09-21T00:00:00.000Z',
        ends_at: '2026-09-22T00:00:00.000Z',
        expected_extra: null,
        via: 'agent',
        created_at: '2026-09-21T00:00:00.000Z',
        open: false,
      },
    ],
    forecasts: [
      {
        quota: 'do_requests',
        used: 700_000,
        limit: 1_000_000,
        period_end: '2026-10-23',
        period_days_left: 24,
        rate: 25_000,
        rate_days: 7,
        window_extra: 40_000,
        days_left: 10.4,
        runs_out: true,
        remaining_at_period_end: -340_000,
        window_ends_at: '2026-10-01T12:00:00.000Z',
        remaining_after_window: 165_000,
        windows: 1,
      },
      {
        quota: 'workers_requests',
        used: 1_000_000,
        limit: 10_000_000,
        period_end: '2026-10-23',
        period_days_left: 24,
        rate: 50_000,
        rate_days: 7,
        window_extra: 0,
        days_left: null,
        runs_out: false,
        remaining_at_period_end: 7_800_000,
        window_ends_at: null,
        remaining_after_window: null,
        windows: 0,
      },
    ],
    anomalies: [{ quota: 'do_requests', day: '2026-09-28', used: 12_000, baseline: 3100, ratio: 3.9 }],
    ...patch,
  };
}

// ---- an app's page and the backups (dashboard.ui.v1 AppRecord, common.backup.v1 BackupStatus) ---------------------

/**
 * An app's record: the operations its app.toml declares (the Worker's own registry, as GetAppRecord answers them), none
 * of them run yet, and no items, unless `patch` says otherwise.
 */
export function appRecord(entry: string, patch: Partial<AppRecord> = {}): AppRecord {
  return {
    name: `appRecords/${entry}`,
    generated_at: NOW.toISOString(),
    operations: REGISTRY.operations
      .filter((operation) => operation.entry === entry)
      .map((operation) => ({
        id: operation.id,
        title: operation.title,
        description: operation.description,
        tier: operation.tier,
        undo: operation.undo,
        until_max_hours: operation.until_max_hours,
        per_utc_day: operation.per_utc_day,
        home_only: operation.via !== null && operation.via.every((via) => via === 'owner_home'),
        runs: [],
      })),
    items: [],
    items_omitted: 0,
    ...patch,
  };
}

/** Home's own daily backup: the last one complete an hour before NOW, its second copy made, no verification yet. */
export function backupStatus(patch: Partial<BackupStatus> = {}): BackupStatus {
  return {
    name: 'backupStatus',
    state: 'succeeded',
    last_backup_time: '2026-09-29T16:00:00Z',
    last_backup: 'backups/2026-09-29T155800Z/',
    second_copy: { state: 'succeeded', copy_time: '2026-09-29T16:00:20Z', backup_time: '2026-09-29T16:00:00Z' },
    ...patch,
  };
}

/**
 * GetBackupOverview: Home's own entry as backupStatus() has it (its copy made, no verification), then `apps` (an app
 * that reports neither its copy nor a verification has an entry with neither on Home's real answer; leaving it out here
 * shows the same).
 */
export function backupOverview(apps: readonly AppBackup[] = []): BackupOverview {
  return { name: 'backupOverview', apps: [...apps, { entry: 'home', status_at: null, backup: backupStatus() }] };
}
