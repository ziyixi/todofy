/**
 * The registry's flows (registry.ts): what passes from app to app, as ordered stages, in the groups Home shows them by.
 */
import type { FlowGroup } from './api-types.ts';
import type { FlowDef } from './registry-types.ts';

export const FLOW_GROUPS: readonly FlowGroup[] = [
  { id: 'mail', name: '邮件与任务', order: 1 },
  { id: 'content', name: '内容与发布', order: 2 },
];

export const FLOWS: readonly FlowDef[] = [
  {
    id: 'mail-to-task',
    name: '邮件 → 任务',
    group: 'mail',
    description: '来源邮箱转发的邮件经 Mail Hero 保存、解析、投递给 Todofy，生成摘要，出现在 Tasks 的 Mail 页。',
    order: 1,
    stages: [
      { id: 'forward', name: '来源转发', entry: null, signals: [], note: '来源邮箱的转发在面板之外' },
      {
        id: 'ingest',
        name: '收件与保存',
        entry: 'mail-hero',
        analytics: true,
        signals: [
          'maintenance_mode',
          'inbound_silent',
          'ingest_rejecting',
          'ingest_quota_80',
          'capacity_70',
          'capacity_85',
          'capacity_95',
        ],
        counters: ['ingest_today_messages', 'capacity_used_bytes'],
      },
      {
        id: 'parse',
        name: '解析',
        entry: 'mail-hero',
        signals: ['parse_failed', 'pending_stale'],
        counters: ['jobs_pending', 'oldest_pending_age_seconds'],
      },
      {
        id: 'deliver',
        name: 'Webhook 投递',
        entry: 'mail-hero',
        signals: [
          'endpoint_blocked',
          'endpoint_paused',
          'delivery_failed',
          'policy_error',
          'force_send_paused',
          'send_paused',
          'forwarding_off',
        ],
        hold_signals: ['endpoint_paused', 'force_send_paused', 'send_paused', 'forwarding_off'],
        counters: ['delivery_failed', 'blocked_waiting'],
      },
      {
        id: 'consume',
        name: 'Todofy 摘要',
        entry: 'todofy',
        workers: ['todofy', 'todofy-core'],
        analytics: true,
        signals: ['maintenance_mode', 'processing_paused', 'gemini_budget_80', 'gemini_budget_95', 'due_backlog'],
        hold_signals: ['processing_paused'],
        counters: ['received_24h', 'gemini_calls', 'active_events'],
      },
      {
        id: 'tasks',
        name: '待处理邮件',
        entry: 'todofy',
        workers: ['todofy-core'],
        signals: ['attention'],
        counters: ['attention_events'],
        note: '在 Tasks 的 Mail 页转成任务',
      },
    ],
    canary: {
      id: 'mail-todofy',
      runner: 'mail_todofy_v1',
      stage_map: { delivery: 'deliver', consumer: 'consume' },
      fresh_hours: 30,
      scope_note: '由 Mail Hero 直接创建合成邮件，验证投递与 Todofy 处理；不经过来源转发、收件和解析，也不创建任务。',
    },
  },
  {
    // docs: tasks/docs/design.md (GTD). The GTD loop: mail arrives and waits in Todofy (收集), Tasks
    // counts its Inbox, overdue work and completions once a day, and its Sunday review task closes the
    // week. 理清 and 组织 stay manual in Tasks.
    id: 'gtd',
    name: 'GTD 循环',
    group: 'mail',
    description:
      '邮件在 Tasks 的 Mail 页转成任务后，Tasks 每日计数、每周日生成回顾任务；理清与组织在 Tasks 中手动完成。',
    order: 2,
    stages: [
      {
        id: 'capture',
        name: '收集',
        entry: 'todofy',
        workers: ['todofy-core'],
        signals: [],
        counters: ['received_24h', 'carryover_open'],
      },
      {
        id: 'clarify',
        name: '理清',
        entry: 'tasks',
        workers: ['tasks'],
        signals: [],
        counters: ['inbox_open', 'inbox_oldest_days'],
        note: '标题仍是邮件主题；理清靠人工',
      },
      {
        id: 'organize',
        name: '组织',
        entry: 'tasks',
        workers: ['tasks'],
        signals: [],
        counters: ['overdue'],
        note: '在 Tasks 中手动整理',
      },
      {
        id: 'reflect',
        name: '回顾',
        entry: 'tasks',
        workers: ['tasks'],
        signals: ['review_overdue', 'gtd_stale'],
        counters: ['review_age_days', 'completed_7d'],
      },
      { id: 'engage', name: '执行', entry: null, signals: [], note: '在 Tasks 中完成，面板之外' },
    ],
    canary: null,
  },
  {
    id: 'site-publish',
    name: '网站发布',
    group: 'content',
    description: 'Notion 内容经发布 Worker 上线到个人网站。',
    order: 1,
    stages: [
      { id: 'source', name: 'Notion', entry: null, signals: [], note: '内容源在面板之外' },
      {
        id: 'publish',
        name: '内容同步',
        entry: 'notion-publish',
        signals: [
          'website_sync_stale',
          'website_sync_failed',
          'website_sync_blocked',
          'website_sync_unconfirmed',
          'website_sync_provider_unavailable',
          'website_sync_unobserved',
        ],
      },
      { id: 'serve', name: '网站可用', entry: 'website', signals: [] },
    ],
    canary: null,
  },
  {
    // Newsletter's own SQLite record is the authority (its runs, issues and deliveries are read in the Newsletter
    // console); the notes keep copies, so they are no stage of this flow. Stage ids stay stable for reminders already
    // targeted at them.
    id: 'daily-newsletter',
    name: '每日 Newsletter',
    group: 'content',
    // No hour here: 后台任务 has it from the job itself.
    description: '每天采编并投递一次，可选读取 Todofy 个人事项；思源笔记里有存档，详情见 Newsletter 控制台。',
    order: 2,
    stages: [
      { id: 'report', name: 'Todofy 个人事项', entry: 'todofy', workers: ['todofy'], signals: [] },
      {
        id: 'fetch',
        name: '采编与投递',
        entry: 'newsletter',
        signals: [
          'host_never_seen',
          'host_stale',
          'host_missing',
          'newsletter_unavailable',
          'newsletter_side_effect_unknown',
          'newsletter_unknown',
          'newsletter_delivery_rejected',
          'newsletter_delivery_overdue',
          'newsletter_delivery_accepted',
          'newsletter_paused',
          'deployment_pending',
        ],
        hold_signals: ['newsletter_paused'],
        counters: ['queued_count', 'inflight_count', 'unknown_count'],
        note: '监督进程与发布排空，不证明采编或模型成功',
      },
    ],
    canary: null,
  },
  {
    id: 'web-watch',
    name: '网页监视',
    group: 'content',
    description: '网页、订阅与接口按计划检查，确认的变化进收件箱，再由自动化在 Tasks 创建任务。',
    order: 3,
    stages: [
      { id: 'source', name: '网站', entry: null, signals: [], note: '被监视的网站在面板之外' },
      {
        id: 'check',
        name: '检查',
        entry: 'watch',
        signals: ['scheduler_stale', 'watches_broken'],
        counters: ['fetches_today', 'watches_failing'],
      },
      { id: 'inbox', name: '变化收件箱', entry: 'watch', signals: [], counters: ['changes_new'] },
      {
        id: 'send',
        name: '交给 Tasks',
        entry: 'flows',
        signals: ['run_failed', 'start_stuck'],
        counters: ['active_runs', 'failed_runs'],
        note: '自动化的每条流程都算在内，不只网页监视的两条',
      },
    ],
    canary: null,
  },
];
