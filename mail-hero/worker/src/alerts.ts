import { causeMetrics } from '@ziyixi/ops-kit';
import type { Env } from './types.ts';
import { capacitySnapshot } from './capacity.ts';
import { SIGNALS } from './signals.ts';

interface Signal {
  code: keyof typeof SIGNALS;
  active: boolean;
  metrics: Record<string, number>;
}

/** What alertSignals reads: alertSnapshot's answer, with the capacity ledger's counts once they were read. */
export type AlertSnapshot = {
  logical_bytes: number;
  logical_limit_bytes: number;
  last_backup_at: string | null;
  created_at: string;
  oldest_pending_at: string | null;
  parse_failed: number;
  delivery_failed: number;
  policy_error: number;
  current_blocked: number;
  current_auto_recheck: number;
  current_paused: number;
  blocked_waiting: number;
  blocked_permanent_waiting: number;
  paused_waiting: number;
  send_paused: number;
  forwarding: number;
  capacity_used_bytes?: number;
  capacity_limit_bytes?: number;
  /** Why, by signal: Mail Hero's own error codes, each with the number of mails. */
  causes?: Partial<Record<keyof typeof SIGNALS, Causes>>;
};
type Causes = readonly (readonly [code: string | null, count: number])[];
/** What `json_group_object(code, count)` answers. */
const causesOf = (json: string | null | undefined): Causes =>
  Object.entries(JSON.parse(json ?? '{}') as Record<string, number>);

export function alertSignals(value: AlertSnapshot, time = Date.now()): Signal[] {
  const capacityUsed = value.capacity_used_bytes,
    capacityLimit = value.capacity_limit_bytes ?? 0;
  const capacityAvailable = capacityUsed !== undefined && Number.isSafeInteger(capacityUsed) && capacityUsed >= 0;
  const used = Math.max(value.logical_bytes, capacityAvailable ? capacityUsed : 0);
  const limit = capacityAvailable && capacityLimit > 0 ? capacityLimit : value.logical_limit_bytes;
  const percent = limit > 0 ? Math.round((used / limit) * 1000) / 10 : 0;
  const level = percent >= 95 ? 95 : percent >= 85 ? 85 : percent >= 70 ? 70 : 0;
  const backupAge = Math.max(0, time - Date.parse(value.last_backup_at || value.created_at));
  const pendingAge = value.oldest_pending_at ? Math.max(0, time - Date.parse(value.oldest_pending_at)) : 0;
  const count = (name: keyof AlertSnapshot) => Number(value[name]) || 0;
  const why = (code: keyof typeof SIGNALS) => causeMetrics(value.causes?.[code] ?? []);
  const currentBlocked = count('current_blocked') > 0,
    blockedWaiting = count('blocked_waiting');
  // Auto recheck only when every block in view has a cooldown; any permanent
  // block needs the owner (rotate credentials or unblock).
  const autoRecheck = currentBlocked
    ? count('current_auto_recheck') > 0
    : blockedWaiting > 0 && count('blocked_permanent_waiting') === 0;
  return [
    ...([70, 85, 95] as const).map((threshold) => ({
      code: `capacity_${threshold}` as const,
      active: level === threshold,
      metrics: {
        used_bytes: used,
        logical_bytes: value.logical_bytes,
        limit_bytes: limit,
        percent,
        capacity_accounting_available: +capacityAvailable,
      },
    })),
    {
      code: 'backup_stale',
      active: backupAge >= 36 * 3_600_000,
      metrics: { age_seconds: Math.floor(backupAge / 1000), has_backup: value.last_backup_at ? 1 : 0 },
    },
    {
      code: 'pending_stale',
      active: pendingAge >= 3_600_000,
      metrics: { oldest_age_seconds: Math.floor(pendingAge / 1000), ...why('pending_stale') },
    },
    {
      code: 'parse_failed',
      active: value.parse_failed > 0,
      metrics: { count: count('parse_failed'), ...why('parse_failed') },
    },
    {
      code: 'endpoint_blocked',
      active: currentBlocked || blockedWaiting > 0,
      metrics: {
        waiting_deliveries: blockedWaiting,
        current_blocked: +currentBlocked,
        auto_recheck: +autoRecheck,
        ...why('endpoint_blocked'),
      },
    },
    {
      code: 'endpoint_paused',
      active: count('current_paused') > 0,
      metrics: { waiting_deliveries: count('paused_waiting') },
    },
    {
      code: 'delivery_failed',
      active: count('delivery_failed') > 0,
      metrics: { count: count('delivery_failed'), ...why('delivery_failed') },
    },
    {
      code: 'policy_error',
      active: count('policy_error') > 0,
      metrics: { count: count('policy_error') },
    },
  ];
}

/** Live parse backlog and failures. The partial index excludes tombstones. */
export async function parseStatus(env: Env): Promise<{ oldest_at: string | null; failed: number; causes: Causes }> {
  const row = await env.DB.prepare(
    `SELECT min(CASE WHEN parse_state IN('pending','parsing') THEN received_at END) oldest_at,
    COALESCE(sum(parse_state='failed'),0) failed,
    (SELECT json_group_object(code,n) FROM (SELECT COALESCE(parse_error,'') code,count(*) n
      FROM messages INDEXED BY messages_live_lifecycle_idx
      WHERE origin='cloudflare' AND content_deleted_at IS NULL AND parse_state='failed' GROUP BY parse_error)) causes
    FROM messages INDEXED BY messages_live_lifecycle_idx
    WHERE origin='cloudflare' AND content_deleted_at IS NULL AND parse_state IN('pending','parsing','failed')`,
  ).first<{ oldest_at: string | null; failed: number; causes: string | null }>();
  return { oldest_at: row?.oldest_at ?? null, failed: Number(row?.failed) || 0, causes: causesOf(row?.causes) };
}
/** Unsettled live mail: forward-ready mail with no event, stopped deliveries and archive-only policy errors. Settled
 * mail has left this partial index. */
export async function unsettledMail(
  env: Env,
): Promise<{ oldest_unsent_at: string | null; delivery_failed: number; policy_error: number; causes: Causes }> {
  const stopped = `EXISTS(SELECT 1 FROM deliveries d WHERE d.message_id=m.id AND d.state='failed')
      AND NOT EXISTS(SELECT 1 FROM deliveries d WHERE d.message_id=m.id AND d.state IN('delivered','pending','retry_wait','sending'))`;
  const live = `messages m INDEXED BY messages_unsettled_idx
    WHERE m.origin='cloudflare' AND m.content_deleted_at IS NULL AND m.retention_started_at IS NULL`;
  const unsettled = await env.DB.prepare(
    `SELECT
    min(CASE WHEN m.parse_state='ready' AND m.receive_mode='forward' AND NOT EXISTS(SELECT 1 FROM deliveries d WHERE d.message_id=m.id) THEN m.received_at END) oldest_unsent_at,
    COALESCE(sum(${stopped}),0) delivery_failed,
    (SELECT json_group_object(code,n) FROM (SELECT COALESCE((SELECT d.last_error FROM deliveries d
        WHERE d.message_id=m.id AND d.state='failed' ORDER BY d.created_at DESC LIMIT 1),'') code,count(*) n
      FROM ${live} AND ${stopped} GROUP BY code)) causes,
    COALESCE(sum(m.policy_error IS NOT NULL AND NOT EXISTS(SELECT 1 FROM deliveries d WHERE d.message_id=m.id AND d.state='delivered')),0) policy_error
    FROM ${live}`,
  ).first<{ oldest_unsent_at: string | null; delivery_failed: number; policy_error: number; causes: string | null }>();
  return {
    oldest_unsent_at: unsettled?.oldest_unsent_at ?? null,
    delivery_failed: Number(unsettled?.delivery_failed) || 0,
    policy_error: Number(unsettled?.policy_error) || 0,
    causes: causesOf(unsettled?.causes),
  };
}
/** Deliveries waiting on an effective block, a permanent block, or a paused or archived target. */
async function waitingDeliveries(
  env: Env,
  timestamp: string,
): Promise<
  Record<'blocked_waiting' | 'blocked_permanent_waiting' | 'paused_waiting', number> & { blocked_reason: string | null }
> {
  const effective = '(r.blocked_reason IS NOT NULL AND (r.blocked_until IS NULL OR r.blocked_until>?))';
  const waiting = await env.DB.prepare(
    `SELECT min(CASE WHEN ${effective} THEN r.blocked_reason END) blocked_reason,COALESCE(sum(${effective}),0) blocked_waiting,
    COALESCE(sum(r.blocked_reason IS NOT NULL AND r.blocked_until IS NULL),0) blocked_permanent_waiting,
    COALESCE(sum(e.paused=1 OR e.archived_at IS NOT NULL),0) paused_waiting
    FROM deliveries d INDEXED BY deliveries_due_idx JOIN endpoint_revisions r ON r.id=d.endpoint_revision_id JOIN webhook_endpoints e ON e.id=r.endpoint_id
    WHERE d.state IN('pending','retry_wait') AND (${effective} OR e.paused=1 OR e.archived_at IS NOT NULL)`,
  )
    .bind(timestamp, timestamp, timestamp)
    .first<{
      blocked_reason: string | null;
      blocked_waiting: number;
      blocked_permanent_waiting: number;
      paused_waiting: number;
    }>();
  return {
    blocked_reason: waiting?.blocked_reason ?? null,
    blocked_waiting: Number(waiting?.blocked_waiting) || 0,
    blocked_permanent_waiting: Number(waiting?.blocked_permanent_waiting) || 0,
    paused_waiting: Number(waiting?.paused_waiting) || 0,
  };
}
/** Bounded snapshot: each query reads unsettled, in-flight or current-target rows only.
 * A block counts only while it is effective: an expired cooldown is sendable,
 * exactly as the scheduler sees it, and is rechecked on its next attempt. */
export async function alertSnapshot(env: Env, time = Date.now()): Promise<AlertSnapshot> {
  const timestamp = new Date(time).toISOString();
  const settings = await env.DB.prepare(
    `SELECT s.logical_bytes,s.logical_limit_bytes,s.last_backup_at,s.created_at,s.mode,s.current_endpoint_id,s.send_paused,
    e.paused endpoint_paused,e.archived_at endpoint_archived_at,r.blocked_reason,r.blocked_until
    FROM app_settings s LEFT JOIN webhook_endpoints e ON e.id=s.current_endpoint_id LEFT JOIN endpoint_revisions r ON r.id=e.current_revision_id WHERE s.id=1`,
  ).first<{
    logical_bytes: number;
    logical_limit_bytes: number;
    last_backup_at: string | null;
    created_at: string;
    mode: string;
    current_endpoint_id: string | null;
    send_paused: number;
    endpoint_paused: number | null;
    endpoint_archived_at: string | null;
    blocked_reason: string | null;
    blocked_until: string | null;
  }>();
  if (!settings) throw new Error('alert_settings_unavailable');
  const parse = await parseStatus(env);
  const unsettled = await unsettledMail(env);
  const inflight = await env.DB.prepare(
    `SELECT min(d.created_at) oldest_at,d.last_error reason FROM deliveries d INDEXED BY deliveries_due_idx JOIN messages m ON m.id=d.message_id
    WHERE d.state IN('pending','retry_wait','sending') AND m.content_deleted_at IS NULL`,
  ).first<{ oldest_at: string | null; reason: string | null }>();
  const { blocked_reason: waitsFor, ...waiting } = await waitingDeliveries(env, timestamp);
  // The oldest mail that waits, and what for: its parse, its delivery to be made, or what the target last answered.
  const [oldest, step] = (
    [
      [parse.oldest_at, 'parse_waits'],
      [unsettled.oldest_unsent_at, 'delivery_not_made'],
      [inflight?.oldest_at, inflight?.reason ?? 'delivery_waits'],
    ] as const
  )
    .filter((entry): entry is readonly [string, string] => !!entry[0])
    .sort(([a], [b]) => (a < b ? -1 : 1))[0] ?? [null, null];
  const forward = settings.mode === 'forward' && settings.current_endpoint_id;
  const currentBlocked =
    forward && settings.blocked_reason && (!settings.blocked_until || Date.parse(settings.blocked_until) > time);
  return {
    logical_bytes: settings.logical_bytes,
    logical_limit_bytes: settings.logical_limit_bytes,
    last_backup_at: settings.last_backup_at,
    created_at: settings.created_at,
    oldest_pending_at: oldest,
    parse_failed: parse.failed,
    delivery_failed: unsettled.delivery_failed,
    policy_error: unsettled.policy_error,
    current_blocked: currentBlocked ? 1 : 0,
    current_auto_recheck: currentBlocked && settings.blocked_until ? 1 : 0,
    current_paused: forward && settings.endpoint_paused ? 1 : 0,
    ...waiting,
    causes: {
      parse_failed: parse.causes,
      delivery_failed: unsettled.causes,
      pending_stale: [[step, 1]],
      endpoint_blocked: [[(currentBlocked && settings.blocked_reason) || waitsFor, 1]],
    },
    // Read by ops-v1 status() only (modes); alertSignals ignores them.
    send_paused: settings.send_paused ? 1 : 0,
    forwarding: forward ? 1 : 0,
  };
}

/** Keeps one row per code in `alerts`. ops-v1 status() reports the active rows as signals (with `since`), and Home
 * shows them to the owner among its reminders; the owner UI shows them too. Only codes, counts and times are
 * stored, never addresses, subjects, response bodies or event content. */
export async function evaluateAlerts(env: Env, time = Date.now()): Promise<void> {
  const snapshot = await alertSnapshot(env, time);
  try {
    const capacity = await capacitySnapshot(env);
    snapshot.capacity_used_bytes = capacity.used_bytes;
    snapshot.capacity_limit_bytes = capacity.limit_bytes;
  } catch {
    /* D1-only fallback is explicit in each capacity alert's metrics. */
  }
  const existing = await env.DB.prepare('SELECT * FROM alerts').all<{ code: string; active: number }>();
  const previous = new Map(existing.results.map((row) => [row.code, row]));
  const timestamp = new Date(time).toISOString();
  const statements: D1PreparedStatement[] = [];
  for (const signal of alertSignals(snapshot, time)) {
    if (!signal.active && !previous.get(signal.code)?.active) continue;
    // active_since (0010): start of the current activation, kept while it stays active (ops-v1 `since`).
    // last_event_day (0006, NOT NULL) was the removed alert webhook's daily key; it is the day of the last write.
    statements.push(
      env.DB.prepare(
        `INSERT INTO alerts(code,active,severity,metrics_json,first_seen_at,last_seen_at,resolved_at,last_event_day,active_since)
      VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(code) DO UPDATE SET active=excluded.active,severity=excluded.severity,
      metrics_json=excluded.metrics_json,last_seen_at=excluded.last_seen_at,resolved_at=excluded.resolved_at,last_event_day=excluded.last_event_day,
      active_since=CASE WHEN excluded.active=1 THEN COALESCE(CASE WHEN alerts.active=1 THEN alerts.active_since END,excluded.active_since) END`,
      ).bind(
        signal.code,
        +signal.active,
        SIGNALS[signal.code] === 'now' ? 'critical' : 'warning',
        JSON.stringify(signal.metrics),
        timestamp,
        timestamp,
        signal.active ? null : timestamp,
        timestamp.slice(0, 10),
        signal.active ? timestamp : null,
      ),
    );
  }
  if (statements.length) await env.DB.batch(statements);
}

/** An active alert as the owner UI shows it. Its metrics are the stored JSON (evaluateAlerts writes numbers). */
type ActiveAlert = { code: string; severity: string; first_seen_at: string; last_seen_at: string; metrics: unknown };
/** The owner UI's active alerts (alertOverview). */
export type AlertOverview = { active: ActiveAlert[] };
function metricsOf(json: string): unknown {
  return JSON.parse(json);
}
/** The active alerts for the owner UI, most severe first. */
export async function alertOverview(env: Env): Promise<AlertOverview> {
  const active = await env.DB.prepare(
    'SELECT code,severity,metrics_json,first_seen_at,last_seen_at FROM alerts WHERE active=1 ORDER BY severity,code LIMIT 8',
  ).all<Omit<ActiveAlert, 'metrics'> & { metrics_json: string }>();
  return { active: active.results.map(({ metrics_json, ...row }) => ({ ...row, metrics: metricsOf(metrics_json) })) };
}
