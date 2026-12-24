/**
 * ops-v1 for mailsort (../../docs/design.md §7, contracts/ops-v1, proto/ops/v1/ops.proto): status() and setGuard()
 * (the operation runs of ops.catalog.v1 are op-runs.ts), built only from MailsortState's own SQLite and the daily
 * backup's facts (backup.ts), with counts and codes only: never a subject, sender, address or label name.
 *
 * Signals cover Gmail auth/freshness and the selected provider's configuration, availability and spend failures.
 * Claude has no Cloudflare guard capability; old shed requests are refused and legacy normal requests clear state.
 */
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import {
  causeMetrics,
  setGuardRows,
  statusSignal as signal,
  statusTime,
  writeStatus,
  type GuardOutcome,
  type SignalFacts,
} from '@ziyixi/ops-kit';
import { drillOps, type DrillRecord } from '@ziyixi/backup-kit';
import { storeReport, type StoreReport } from '@ziyixi/backup-kit/store';
import { modeCeiling, publicHost, type Env } from './env.ts';
import { readClassificationPrompt } from './classification-prompt.ts';
import { ALARM_IDLE_MS, DAY, MINUTE, SECOND } from './limits.ts';
import { modelErrorFacts } from './model-error.ts';
import { authState } from './session.ts';
import { effectiveMode, readSettings, type ClassificationProviderName } from './settings.ts';
import { CLAUDE_MONTHLY_LIMIT_MICROS, utcDay, type Store } from './store.ts';
import { comparisonCounters } from './comparison.ts';
import { SIGNALS } from './signals.ts';

/**
 * What every status names: ops.catalog.v1 operation runs (op-runs.ts, ops.ts), and no guard. A fact of this version, so
 * a status the store could not answer names it too.
 */
export const MAILSORT_CAPABILITIES = ['op_catalog'] as const;

/** No complete sync for this long, while the mode reads Gmail and the grant works, raises `sync_stale`. */
export const SYNC_STALE_MS = 6 * ALARM_IDLE_MS;

/** A saved classification prompt is named this long after its save (`prompt_changed`, info). */
export const PROMPT_CHANGED_MS = 7 * DAY;

// The ops-v1 timestamp, the owner UI's URL and the normal guard (@ziyixi/ops-kit status.ts), under the names this app's
// tests import.
export { normalGuard as guardState, statusTime as iso, uiUrl, type GuardOutcome } from '@ziyixi/ops-kit';

// ---- the guard ------------------------------------------------------------------------------------------------------

/**
 * Claude has no shed action: no shed support, so a shed is `invalid_input`, the guard always reads normal and no clock
 * is read. Normal clears a guard stored by an older release, except while a restore loads the store (`write` false,
 * restore.ts): it refuses every other write, and the restored rows keep any such guard until then.
 */
export function setGuard(store: Store, input: unknown, write = true): GuardOutcome {
  return setGuardRows(store, input, 0, null, write);
}

// ---- status ---------------------------------------------------------------------------------------------------------

/**
 * The selected provider's last safe error as one of Home's signals: configuration (not configured; auth, including a
 * caller the Router does not allow), Codex capacity (quota, rate limit) and everything else unavailable. Claude's
 * spend limit has its own signal.
 */
function modelSignal(provider: ClassificationProviderName, code: string): keyof typeof SIGNALS {
  const failure = code.slice(provider.length + 1);
  if (failure === 'not_configured') return `${provider}_not_configured`;
  if (['auth', 'not_allowed', '401', '403'].includes(failure)) return `${provider}_auth`;
  if (provider === 'codex' && (failure === 'quota' || failure === 'rate_limit')) return 'codex_quota';
  return `${provider}_unavailable`;
}

/** The provider's failure as its signal, with what the Router said (model-error.ts). */
function failureSignal(
  store: Store,
  provider: ClassificationProviderName,
  code: string,
  now: number,
): SignalFacts<keyof typeof SIGNALS> {
  const { metrics, since } = modelErrorFacts(store, provider, code, now);
  return signal(modelSignal(provider, code), metrics, since);
}

type StatusEnv = Pick<
  Env,
  'PUBLIC_HOST' | 'MODE' | 'GMAIL_CLIENT_ID' | 'GMAIL_CLIENT_SECRET' | 'GMAIL_REFRESH_TOKEN' | 'MODEL_ROUTER'
>;

/** `prompt_changed` (`age_seconds`, since the save) for PROMPT_CHANGED_MS after the owner saved the prompt. */
function promptSignals(store: Store, now: number): SignalFacts<keyof typeof SIGNALS>[] {
  const saved = readClassificationPrompt(store).updateTime;
  if (saved === undefined || saved > now || now - saved >= PROMPT_CHANGED_MS) return [];
  return [signal('prompt_changed', { age_seconds: Math.floor((now - saved) / SECOND) }, saved)];
}

/** The selected provider's signal, if any: Claude's spend limit first, else its last error or a missing binding. */
function providerSignals(
  store: Store,
  env: StatusEnv,
  provider: ClassificationProviderName,
  claude: { readonly month: string; readonly costMicros: number },
  now: number,
): SignalFacts<keyof typeof SIGNALS>[] {
  if (provider === 'claude') {
    const modelError = store.getMeta('claude_error') ?? (env.MODEL_ROUTER === undefined ? 'claude_not_configured' : '');
    if (store.getMeta('claude_limited_month') === claude.month || claude.costMicros >= CLAUDE_MONTHLY_LIMIT_MICROS)
      return [signal('claude_spend_limit')];
    return modelError !== '' && modelError !== 'claude_spend_limit'
      ? [failureSignal(store, provider, modelError, now)]
      : [];
  }
  const modelError =
    store.getMeta(`${provider}_error`) ?? (env.MODEL_ROUTER === undefined ? `${provider}_not_configured` : '');
  return modelError !== '' ? [failureSignal(store, provider, modelError, now)] : [];
}

/** Gmail's signals while sorting is on: its authorization, and a sync older than SYNC_STALE_MS. */
function gmailSignals(
  store: Store,
  auth: ReturnType<typeof authState>,
  synced: number | null,
  now: number,
): SignalFacts<keyof typeof SIGNALS>[] {
  if (auth === 'failed')
    return [signal('gmail_auth_failed', { failures: Number(store.getMeta('auth_failures') ?? '0') })];
  if (auth === 'not_configured') return [signal('gmail_not_configured')];
  if (auth === 'ok' && (synced === null || now - synced > SYNC_STALE_MS))
    return [
      signal(
        'sync_stale',
        {
          ...(synced === null ? {} : { minutes: Math.floor((now - synced) / MINUTE) }),
          ...causeMetrics(store.errors().map((code) => [code, 1])),
        },
        synced ?? undefined,
      ),
    ];
  return [];
}

/** What the object's `storeHost` says of the backup, its second copy and a restore, and the monthly drill's record. */
export interface StatusFacts {
  readonly backup?: StoreReport;
  readonly drill?: DrillRecord | null;
}
const NO_BACKUP: StoreReport = { backup: null, verify: null, copy: null, restoring: false, unrestored: null };

/**
 * status(): a few indexed counts and meta rows, the daily backup and its second copy (nothing of one not configured),
 * `maintenance_mode` while the store is being restored, and the monthly restore drill's record (restore.ts; nothing
 * before its first drill).
 */
export function sortStatus(store: Store, env: StatusEnv, now: number, facts: StatusFacts = {}): wire.OpsStatus {
  const host = publicHost(env);
  const ceiling = modeCeiling(env);
  return writeStatus(
    {
      app: 'mailsort',
      cards: SIGNALS,
      now,
      host,
      capabilities: MAILSORT_CAPABILITIES,
      // The deployment variable (MODE) is known without storage; the switches read from storage are left out.
      knownModes: { maintenance: false, mode_limited: ceiling !== 'live' },
    },
    () => {
      const settings = readSettings(store);
      const mode = effectiveMode(settings, ceiling);
      const usage = store.usage(utcDay(now));
      const auth = authState(store, env);
      const month = utcDay(now).slice(0, 7);
      const claude = store.claudeUsage(month);
      const lastSync = Number(store.getMeta('last_sync_at') ?? '');
      const synced = Number.isFinite(lastSync) && lastSync > 0 ? lastSync : null;

      const report = facts.backup ?? NO_BACKUP;
      const backups = storeReport(report, now);
      const lastBackup = report.backup?.last_backup_at;
      const drills = drillOps(facts.drill ?? null, now);
      const signals: SignalFacts<keyof typeof SIGNALS>[] = [...backups.signals, ...drills.signals];
      if (mode !== 'off')
        signals.push(
          ...gmailSignals(store, auth, synced, now),
          ...providerSignals(
            store,
            env,
            settings.classificationProvider,
            { month, costMicros: claude.cost_micros },
            now,
          ),
        );
      signals.push(...promptSignals(store, now));

      const counters: Record<string, number> = {
        decided_today: usage.decided,
        applied_today: usage.applied,
        unsure_today: usage.unsure,
        review_pending: store.count(`SELECT count(*) AS n FROM review WHERE state = 'pending'`),
        pending: store.count(`SELECT count(*) AS n FROM pending`),
        gmail_calls_today: usage.gmail_calls,
        claude_spent_usd: claude.cost_micros / 1_000_000,
        claude_monthly_limit_usd: CLAUDE_MONTHLY_LIMIT_MICROS / 1_000_000,
        claude_input_tokens: claude.input_tokens,
        claude_cache_write_tokens: claude.cache_write_tokens,
        claude_cache_read_tokens: claude.cache_read_tokens,
        claude_output_tokens: claude.output_tokens,
        ...(claude.thinking_tokens === null ? {} : { claude_thinking_tokens: claude.thinking_tokens }),
        ...backups.counters,
        ...drills.counters,
        ...comparisonCounters(store, now),
      };
      if (synced !== null) counters['last_sync_minutes'] = Math.floor((now - synced) / MINUTE);
      return {
        modes: {
          maintenance: report.restoring,
          live: mode === 'live',
          sorting_off: mode === 'off',
          mode_limited: ceiling !== 'live',
          breaker: false,
        },
        signals,
        counters,
        lastBackupAt: lastBackup ? statusTime(lastBackup) : null,
        jobs: backups.jobs ?? [],
      };
    },
  );
}
