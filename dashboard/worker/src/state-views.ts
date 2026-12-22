/**
 * HomeViews (see state-store.ts for the layers of HomeState): the digest's conditions, the attention projection and the
 * v2 views assembled from the tables.
 */

import { HomeStore, GUARD_APPS, USAGE_FORECAST_KEY } from './state-store.ts';
import type { OpsReportItem } from '@ziyixi/proto/ops/v1/ops_wire';
import { OPS_LIMITS } from '../../../contracts/ops-v1/ops-v1.ts';
import {
  CANARY_MANUAL_PER_DAY,
  GUARD_CLEAR_PERCENT,
  GUARD_SHED_PERCENT,
  REFRESH_MIN_INTERVAL_SECONDS,
  type OpsApp,
  type CanaryState,
  type Digest,
  type GuardAppView,
  type GuardView,
  type Usage,
} from './api-types.ts';
import {
  CLOUDFLARE_REFRESH_MIN_SECONDS,
  PROBE_MIN_INTERVAL_SECONDS,
  type ShellFields,
  type ViewId,
} from './api-types.ts';
import { nextScheduledAt, runView } from './canary.ts';
import { analyticsConfigured, buildSha, canaryEnabled, canaryHour } from './config.ts';
import {
  candidates,
  configurationDrift,
  finalizeItems,
  itemKey,
  STATUS_SIGNAL_MAX_AGE_MS,
  type Candidate,
} from './digest.ts';
import { nextWatch, storedWatch, type CapabilityWatch } from './capability-report.ts';
import { drillRecord } from './restore.ts';
import {
  NO_DIGEST,
  NO_META,
  NO_USAGE,
  type DigestDoc,
  type MetaDoc,
  type ProbeDoc,
  type StatusDoc,
  type UsageDoc,
} from './docs.ts';
import { activeOverride, usageFresh, type GuardOverrideDoc } from './guard.ts';
import { workerRows, type CfScriptsDoc } from './discovery.ts';
import { awaitsComparison, configurationFindings, driftView, storedDrift, type DriftDoc } from './drift.ts';
import { attentionView, freshStatus, targetOf, type EvalInput } from './evaluate.ts';
import { ACTIONS_CODES, actionsResolved, storedActions, type PrivateWorkflowCheck } from './github-actions.ts';
import { privateObservedAt, storedLedger } from './release-ledger.ts';
import { vaultCopy } from './vault-copy.ts';
import {
  ATTENTION_ROW_LIMIT,
  NEWSLETTER_BATCH_CODES,
  newsletterBatchCleared,
  type AttentionCondition,
} from './attention-state.ts';
import type { Attention, AttentionItem, Badges } from './api-types.ts';
import { OPS_APPS } from './ops-client.ts';
import { PROBE_ERRORS } from './probe.ts';
import { storesOverLimit } from './store-limits.ts';
import { HOUR_MS, MINUTE_MS, billingPeriod, iso, isoOrNull, utcDay } from './time.ts';
import { cloudflareResponse, flowsResponse, homeResponse, opsResponse, shell } from './views.ts';

/** One value per ops-v1 app (OPS_APPS), so a new app cannot be forgotten in a literal. */
export function perApp<T>(value: (app: OpsApp) => T): Record<OpsApp, T> {
  return Object.fromEntries(OPS_APPS.map((app) => [app, value(app)])) as Record<OpsApp, T>;
}

/** Ticks, owner refreshes and manual starts poll an app's status() only when its last attempt is at least this old. */
export const STATUS_REFRESH_MS = OPS_LIMITS.statusMinIntervalSeconds * 1000;

export const REFRESH_MIN_MS = REFRESH_MIN_INTERVAL_SECONDS * 1000;

const PROBE_MIN_MS = PROBE_MIN_INTERVAL_SECONDS * 1000;

export const CLOUDFLARE_REFRESH_MIN_MS = CLOUDFLARE_REFRESH_MIN_SECONDS * 1000;

/** The declared capabilities' clocks' key in `state` (capability-report.ts CapabilityWatch). */
export const CAPABILITY_WATCH_KEY = 'capability_watch';

/** projectAttention's inputs; each defaults to what the tables hold now. */
interface AttentionOptions {
  /** The last tick the digest conditions are judged against (null: none ran). */
  readonly lastTickAt?: number | null;
  /** Nothing ran yet: no items, and the level is unknown. */
  readonly neverRan?: boolean;
  /** The digest's conditions and their items when the caller has just built them (runDigest). */
  readonly candidates?: readonly Candidate[];
  readonly items?: readonly OpsReportItem[];
}

export abstract class HomeViews extends HomeStore {
  /** Unblinded private workflow observations from the stored release ledger for Actions overdue/disabled checks. */
  private privateWorkflowChecks(): PrivateWorkflowCheck[] {
    if (this.privateWorkflows.length === 0) return [];
    const unit = storedLedger(this.doc<unknown>('release_ledger')).units?.private;
    const observedAt = privateObservedAt(unit);
    return this.privateWorkflows.map((def) => {
      const row = unit?.private_workflows?.[def.id];
      return {
        name: def.name,
        overdue_hours: def.overdue_hours,
        finished_at: row?.at ?? null,
        observed_at: observedAt,
        disabled: row?.disabled === true,
      };
    });
  }

  /** This tick's conditions; a digest run (`refreshWatch`) first moves the capabilities' clocks on the same statuses. */
  protected digestCandidates(now: number, lastTickAt: number | null, refreshWatch = false): Candidate[] {
    const usage = this.doc<UsageDoc>('usage') ?? NO_USAGE;
    const apps = perApp((app) => this.statusDoc(app));
    const probed = this.probedStatuses();
    const stored = storedWatch(this.doc<unknown>(CAPABILITY_WATCH_KEY));
    return candidates({
      now,
      usage: {
        configured: analyticsConfigured(this.env),
        fresh: usageFresh(usage, now),
        rows: this.activeRows(usage),
        fetched_at: usage.fetched_at,
        consecutive_failures: usage.consecutive_failures,
        last_http_status: usage.last_http_status,
        plan: this.activePlan(),
        stores_over_limit: storesOverLimit(usage.resources, this.registry),
      },
      desired: this.summaryDesired(now),
      guardFailures: perApp((app) => this.applied(app).consecutive_failures),
      latestFinished: this.latestFinished(),
      lastTickAt,
      apps,
      probed,
      drift: this.driftInput(),
      backup: this.backup.report(),
      actions: storedActions(this.doc<unknown>('actions')),
      privateWorkflows: this.privateWorkflowChecks(),
      usageHistory: this.todaysForecast(now),
      drill: drillRecord(this.ctx.storage.kv),
      vault: { copy: vaultCopy(this.env.VAULT_FINGERPRINTS), home: this.homeCredentials },
      capabilityWatch: refreshWatch ? this.refreshCapabilityWatch(stored, { ...probed, ...apps }, now) : stored,
      capabilityReports: this.capabilities,
    });
  }

  /**
   * The declared capabilities' clocks after the statuses Home now keeps (capability-report.ts nextWatch), stored when
   * they change: each digest run starts the clock of a capability a fresh status does not report and drops the clock
   * of one it reports.
   */
  private refreshCapabilityWatch(
    watch: CapabilityWatch,
    statuses: Readonly<Record<string, StatusDoc>>,
    now: number,
  ): CapabilityWatch {
    const next = nextWatch(watch, statuses, now, STATUS_SIGNAL_MAX_AGE_MS, this.capabilities);
    if (JSON.stringify(next) !== JSON.stringify(watch)) this.putDoc(CAPABILITY_WATCH_KEY, next, now);
    return next;
  }

  /**
   * The usage history's judgements at `now` (usage-history.ts): yesterday's anomalies of every line and, on a fresh read,
   * the forecasts of the active plan's monthly rows; stored for the digest, the brief and the reads of the day.
   */
  protected refreshForecast(now: number): void {
    const usage = this.doc<UsageDoc>('usage') ?? NO_USAGE;
    const plan = this.activePlan();
    this.putDoc(
      USAGE_FORECAST_KEY,
      this.usageHistory.forecast(usage, plan, this.activeRows(usage), usageFresh(usage, now), now),
      now,
    );
  }

  // ---- v2 views -----------------------------------------------------------------------------------

  /** Everything the evaluation reads (evaluate.ts), from the tables. */
  protected evalInput(now: number): EvalInput {
    const meta = this.doc<MetaDoc>('meta') ?? NO_META;
    return {
      now,
      lastTickAt: meta.last_tick_at,
      analyticsConfigured: analyticsConfigured(this.env),
      statuses: this.statusDocs(),
      probes: Object.fromEntries(
        this.probed.flatMap((probe) => {
          const doc = this.doc<ProbeDoc>(`probe:${probe.id}`);
          return doc === null ? [] : [[probe.id, doc] as const];
        }),
      ),
      scripts: this.doc<CfScriptsDoc>('cf_scripts'),
      canaryRecent: this.recentRuns(),
    };
  }

  /** The drift check as the digest reads it: its last result, and whether that waits for a new comparison. */
  protected driftInput(): { configured: boolean; doc: DriftDoc; awaited: boolean } {
    const doc = storedDrift(this.doc<DriftDoc>('drift'));
    return { configured: analyticsConfigured(this.env), doc, awaited: awaitsComparison(doc, this.desiredHash) };
  }

  /** Full cached conditions before the Ops view's 20-item bound. No provider call. */
  private currentItems(now: number, list: readonly Candidate[]): OpsReportItem[] {
    const cached = this.readCache?.get('#attention_since') as Map<string, number> | undefined;
    const since =
      cached ??
      new Map(
        this.rows<{ key: string; since: number }>('SELECT key,since FROM item_since').map((row) => [
          row.key,
          row.since,
        ]),
      );
    this.readCache?.set('#attention_since', since);
    return finalizeItems(list, since, now, ATTENTION_ROW_LIMIT);
  }

  /**
   * Build all raw explanations first; filtering sooner would recreate a dismissed item as "observed". Answers the
   * strip's `resolved` too, the recovery rule the inbox shares (projectInbox).
   */
  protected projectAttention(
    now: number,
    options: AttentionOptions = {},
  ): {
    attention: Attention;
    badges: Badges;
    resolved: (condition: AttentionCondition) => boolean;
    observed: readonly AttentionItem[];
  } {
    const { lastTickAt, neverRan = false } = options;
    const tickAt = lastTickAt === undefined ? (this.doc<MetaDoc>('meta') ?? NO_META).last_tick_at : lastTickAt;
    const list = options.candidates ?? this.digestCandidates(now, tickAt);
    const items = neverRan ? [] : (options.items ?? this.currentItems(now, list));
    const evaluation = this.evalInput(now);
    const raw = attentionView(
      {
        now,
        neverRan,
        items,
        canaryEnabled: canaryEnabled(this.env),
        desired: this.summaryDesired(now),
        ownerShedApps: GUARD_APPS.filter((app) => {
          const target = this.currentDesired(now, app);
          return this.canGuard(app) && target.level === 'shed' && target.source === 'owner';
        }),
        statuses: evaluation.statuses,
        ...(neverRan ? {} : { evaluation }),
      },
      this.registry,
    );
    const active = new Set([...list.map(itemKey), ...raw.attention.items.map(itemKey)]);
    const resolved = (condition: AttentionCondition): boolean =>
      this.attentionResolved(condition, now, tickAt, active, evaluation);
    // The observed reasons before the owner's dismissals: the inbox keeps its own dispositions.
    const observed = raw.attention.items.filter((item) => item.observed !== undefined);
    return { ...this.attentionState.project(raw.attention, now, resolved), resolved, observed };
  }

  /** The digest items the owner has not dismissed: what the Ops view's digest lists. */
  protected undismissed(items: readonly OpsReportItem[]): OpsReportItem[] {
    return items.filter(
      (item) => !this.attentionState.isDismissed({ ...item, target: targetOf(item.source, item.code, this.registry) }),
    );
  }

  /** Whether a Newsletter batch item's records are gone, by a fresh and successful status read (projectInbox). */
  protected newsletterBatchRecovered(code: string, now: number): boolean {
    const doc = this.statusDoc('newsletter'),
      status = freshStatus(doc, now);
    return doc.ok === true && status !== null && newsletterBatchCleared(code, status.counters);
  }

  /** A missing/unavailable source is not evidence that its prior business condition recovered. */
  private attentionResolved(
    condition: AttentionCondition,
    now: number,
    tickAt: number | null,
    active: ReadonlySet<string>,
    evaluation: EvalInput,
  ): boolean {
    const code = condition.code === 'unreachable' ? 'app_unreachable' : condition.code;
    const scriptsFresh =
      evaluation.scripts !== null &&
      usageFresh({ fetched_at: evaluation.scripts.observed_at, day: evaluation.scripts.day, rows: [] }, now);
    if (condition.target.script !== undefined) {
      return (
        scriptsFresh &&
        workerRows(evaluation.scripts, now, this.registry).some(
          (row) => row.script === condition.target.script && row.level === 'ok',
        )
      );
    }
    if (active.has(`${condition.source}:${code}`)) return false;
    const probe = evaluation.probes[condition.source];
    // A probe's failure (a public_http entry's, or the one beside an app's status) resolves only with a passing probe.
    const probeFailed = PROBE_ERRORS.includes(condition.code);
    if (probeFailed && probe !== undefined) return probe.ok && now - probe.checked_at <= 60 * MINUTE_MS;
    // A probed tile's error rate (an app's too) resolves only with fresh analytics, never with its Ops answer.
    if (condition.code === 'error_rate') return scriptsFresh;
    if (OPS_APPS.includes(condition.source as OpsApp))
      return this.appResolved(condition.code, condition.source as OpsApp, evaluation, now);
    return this.sourceResolved(condition, probe, tickAt, now);
  }

  /** An app's condition: by its fresh and successful status read only. */
  private appResolved(code: string, app: OpsApp, evaluation: EvalInput, now: number): boolean {
    const doc = evaluation.statuses[app],
      status = freshStatus(doc, now);
    if (doc?.ok !== true || status === null) return false;
    // Stable batches retain their disposition even through a temporary zero count.
    if (NEWSLETTER_BATCH_CODES.includes(code))
      return status.counters.unknown_revision === undefined && status.counters.unknown_count === 0;
    if (code === 'guard_apply_failed')
      return this.applied(app).last_call_at !== null && this.applied(app).consecutive_failures === 0;
    if (
      status.health === 'down' ||
      status.signals.some(
        (signal) =>
          signal.code.endsWith('_unavailable') ||
          ['host_never_seen', 'host_stale', 'host_missing'].includes(signal.code),
      )
    )
      return false;
    return true;
  }

  /** Any other source's condition. */
  private sourceResolved(
    condition: AttentionCondition,
    probe: ProbeDoc | undefined,
    tickAt: number | null,
    now: number,
  ): boolean {
    if (condition.code.startsWith('drift_') || condition.code === 'config_drift') {
      const drift = storedDrift(this.doc<DriftDoc>('drift'));
      const fresh = drift.checked_at !== null && now - drift.checked_at <= 48 * HOUR_MS && drift.last_error === null;
      return (
        fresh &&
        (condition.code === 'config_drift'
          ? configurationFindings(drift.counts) === 0 && !awaitsComparison(drift, this.desiredHash)
          : drift.consecutive_failed_days === 0)
      );
    }
    if (condition.source === 'cloudflare' || condition.code.startsWith('usage_')) {
      const usage = this.doc<UsageDoc>('usage') ?? NO_USAGE;
      return usage.consecutive_failures === 0 && usageFresh(usage, now);
    }
    if (condition.source === 'dashboard' && ACTIONS_CODES.includes(condition.code))
      return actionsResolved(
        storedActions(this.doc<unknown>('actions')),
        condition.code,
        now,
        this.privateWorkflowChecks(),
      );
    if (condition.source === 'dashboard') return tickAt !== null && now - tickAt <= 75 * MINUTE_MS;
    return probe?.ok === true && now - probe.checked_at <= 60 * MINUTE_MS;
  }

  /** The shared part of every view: attention strip, badges, freshness and this scope's refresh times. */
  private shellFor(view: ViewId, now: number, refreshed: boolean): ShellFields {
    const meta = this.doc<MetaDoc>('meta') ?? NO_META;
    const homeAt = meta.last_refresh_home_at ?? null;
    const cloudflareAt = meta.last_refresh_cloudflare_at ?? null;
    const neverRan =
      meta.last_tick_at === null && meta.last_refresh_at === null && homeAt === null && cloudflareAt === null;
    const { attention, badges } = this.projectAttention(now, { lastTickAt: meta.last_tick_at, neverRan });
    let lastRefreshAt: number | null;
    let nextRefreshAt: number;
    if (view === 'home') {
      lastRefreshAt = homeAt;
      const dues = [
        ...OPS_APPS.map((app) => {
          const checked = this.statusDoc(app).checked_at;
          return checked === null ? now : checked + STATUS_REFRESH_MS;
        }),
        ...this.probed.map((probe) => {
          const checked = this.doc<ProbeDoc>(`probe:${probe.id}`)?.checked_at;
          return checked === undefined ? now : checked + PROBE_MIN_MS;
        }),
      ];
      nextRefreshAt = Math.max(Math.min(...dues), homeAt === null ? now : homeAt + REFRESH_MIN_MS);
    } else if (view === 'cloudflare') {
      lastRefreshAt = cloudflareAt;
      const attempt = (this.doc<UsageDoc>('usage') ?? NO_USAGE).last_attempt_at;
      nextRefreshAt = Math.max(
        attempt === null ? now : attempt + CLOUDFLARE_REFRESH_MIN_MS,
        cloudflareAt === null ? now : cloudflareAt + CLOUDFLARE_REFRESH_MIN_MS,
      );
    } else {
      lastRefreshAt = homeAt === null ? cloudflareAt : cloudflareAt === null ? homeAt : Math.max(homeAt, cloudflareAt);
      nextRefreshAt = now;
    }
    return shell({
      now,
      rev: meta.rev ?? 0,
      build: buildSha(this.env),
      attention,
      badges,
      lastTickAt: meta.last_tick_at,
      lastRefreshAt,
      nextRefreshAt,
      refreshed,
    });
  }

  /** One v2 view from the tables (synchronous: no call interleaves while it reads). */
  protected buildView(view: ViewId, now: number, refreshed: boolean): ShellFields {
    this.readCache = new Map();
    try {
      const base = this.shellFor(view, now, refreshed);
      switch (view) {
        case 'home':
          return homeResponse(base, this.evalInput(now), this.usageView(now), this.summaryDesired(now), this.registry);
        case 'flows':
          return flowsResponse(base, this.evalInput(now), this.canaryView(now), this.registry);
        case 'cloudflare':
          return cloudflareResponse(
            base,
            now,
            {
              usage: this.usageView(now),
              usageDoc: this.doc<UsageDoc>('usage') ?? NO_USAGE,
              scripts: this.doc<CfScriptsDoc>('cf_scripts'),
              guard: this.guardView(now),
              drift: driftView(
                storedDrift(this.doc<DriftDoc>('drift')),
                analyticsConfigured(this.env),
                now,
                this.desired,
                this.desiredHash,
              ),
            },
            this.registry,
          );
        case 'ops': {
          const digest = this.doc<DigestDoc>('digest') ?? NO_DIGEST;
          return opsResponse(
            base,
            {
              guard: this.guardView(now),
              canary: this.canaryView(now),
              digest: this.digestView(digest),
              statuses: this.statusDocs(),
            },
            this.registry,
          );
        }
      }
    } finally {
      this.readCache = null;
    }
  }

  // ---- parts of the v2 views ----------------------------------------------------------------------

  protected usageView(now: number): Usage {
    const usage = this.doc<UsageDoc>('usage') ?? NO_USAGE;
    const plan = this.activePlan();
    const rows = this.activeRows(usage);
    const alternateRows = plan === 'paid' ? usage.rows : (usage.paid_rows ?? []);
    const period = billingPeriod(now, this.billingAnchorDay());
    const status: Usage['status'] = !analyticsConfigured(this.env)
      ? 'not_configured'
      : usage.fetched_at === null
        ? 'unavailable'
        : usageFresh(usage, now)
          ? 'ok'
          : 'stale';
    return {
      status,
      fetched_at: isoOrNull(usage.fetched_at),
      day: usage.day,
      month: usage.month,
      last_error: usage.last_error,
      last_error_at: isoOrNull(usage.last_error_at),
      consecutive_failures: usage.consecutive_failures,
      rows,
      unclassified_r2_operations: usage.unclassified_r2_operations,
      plan,
      ...(alternateRows.length > 0 ? { alternate_rows: alternateRows } : {}),
      billing_period_start: usage.billing_period_start ?? period.startDay,
      billing_period_end: usage.billing_period_end ?? period.endDay,
    };
  }

  protected guardView(now: number): GuardView {
    const desired = this.autoDesired(now);
    const appView = (app: OpsApp): GuardAppView => {
      const applied = this.applied(app);
      const status = this.statusDoc(app);
      const seen = status.status;
      const fromStatus =
        seen !== null &&
        status.status_at !== null &&
        (applied.last_call_at === null || status.status_at > applied.last_call_at);
      const owner = activeOverride(this.doc<GuardOverrideDoc>(`guard_override:${app}`), now);
      const wanted = this.currentDesired(now, app);
      return {
        state: fromStatus ? seen.guard : applied.state,
        last_call_at: isoOrNull(applied.last_call_at),
        last_error: applied.last_error,
        desired: { level: wanted.level, reason: wanted.reason, until: isoOrNull(wanted.until), source: wanted.source },
        ...(owner === null
          ? {}
          : { override: { level: owner.level, until: iso(owner.until), set_at: iso(owner.set_at) } }),
      };
    };
    return {
      desired: {
        level: desired.level,
        reason: desired.reason,
        until: isoOrNull(desired.until),
        source: desired.source,
      },
      // Deprecated: overrides are per app (apps[].override) since 2026-10-04, so there is no global one.
      override: null,
      thresholds: { shed_percent: GUARD_SHED_PERCENT, clear_percent: GUARD_CLEAR_PERCENT },
      apps: Object.fromEntries(GUARD_APPS.filter((app) => this.canGuard(app)).map((app) => [app, appView(app)])),
    };
  }

  private canaryView(now: number): CanaryState {
    const day = utcDay(now);
    const recent = this.recentDays();
    const active = this.activeRun();
    const today = recent.find((run) => run.day === day) ?? null;
    const hour = canaryHour(this.env);
    const enabled = canaryEnabled(this.env);
    return {
      enabled,
      hour_utc: hour,
      next_scheduled_at: enabled ? iso(nextScheduledAt(now, hour, this.scheduledExists(day))) : null,
      today: today === null ? null : runView(today),
      active: active === null ? null : runView(active),
      recent: recent.map(runView),
      manual_today: this.manualCount(day),
      manual_limit: CANARY_MANUAL_PER_DAY,
    };
  }

  /** The ops view's digest: its items; the retired daily task's fields stay neutral (Home creates no task). */
  private digestView(digest: DigestDoc): Digest {
    const { configured, doc, awaited } = this.driftInput();
    const drift = configured && !awaited ? configurationDrift(doc) : null;
    // An older digest may still contain the audit-only warning until the next tick rebuilds it.
    const items = digest.items.flatMap((item) => {
      if (item.source !== 'dashboard' || item.code !== 'config_drift') return [item];
      return drift === null ? [] : [{ ...item, metrics: drift.metrics }];
    });
    return {
      items: this.undismissed(items).slice(0, 20),
      enabled: false,
      last_sent_at: null,
      last_generated_at: null,
      last_receipt: null,
      last_error: null,
      next_due_at: null,
    };
  }
}
