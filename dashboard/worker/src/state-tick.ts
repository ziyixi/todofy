/**
 * HomeTick (see state-store.ts for the layers of HomeState): the tick's steps (status, usage, drift, guard, canary,
 * probes, digest and inbox) and what the queue runs in Home (op-queue.ts).
 */

import { HomeOverview } from './state-overview.ts';
import { perApp, STATUS_REFRESH_MS, REFRESH_MIN_MS, CLOUDFLARE_REFRESH_MIN_MS } from './state-views.ts';
import { GUARD_APPS, type CanaryRow, QUEUE_RUN_PREFIX, fromRow } from './state-store.ts';
import type { GuardState, OpsStatus } from '@ziyixi/proto/ops/v1/ops_wire';
import { OPS_LIMITS } from '../../../contracts/ops-v1/ops-v1.ts';
import type { OpsApp, QuotaPlan } from './api-types.ts';
import {
  applyDeadline,
  applyDelivery,
  applyResult,
  applyStart,
  finish,
  holdWhenDisabled,
  newRun,
  scheduledRunId,
  startPrecondition,
  waitForStatus,
  type CanaryRecord,
} from './canary.ts';
import { analyticsConfigured, canaryEnabled, canaryHour } from './config.ts';
import { configurationDrift, finalizeItems, itemKey } from './digest.ts';
import { backupVerifyOutcome, startBackupVerify } from './backup-verify.ts';
import { backupOverview } from './backup-overview.ts';
import { backupStatusView, restoreUnfinished } from './restore.ts';
import {
  NO_META,
  NO_USAGE,
  type DigestDoc,
  type MetaDoc,
  type ProbeDoc,
  type StatusDoc,
  type UsageDoc,
} from './docs.ts';
import {
  activeOverride,
  evaluateAuto,
  guardInput,
  needsApply,
  settled,
  type AutoGuard,
  type DesiredGuard,
  type GuardOverrideDoc,
} from './guard.ts';
import { mergeScripts, withLiveInventory, type CfScriptsDoc } from './discovery.ts';
import {
  advanceRun,
  attemptsExhausted,
  comparesAgain,
  completedDoc,
  configurationFindings,
  driftContinues,
  driftPlan,
  failedDoc,
  newDriftRun,
  runComplete,
  runTooLarge,
  storedDrift,
  storedRun,
  totalFindings,
  type AdvanceResult,
  type DriftDoc,
  type DriftRunDoc,
} from './drift.ts';
import { entryState, targetOf } from './evaluate.ts';
import { pollActions, storedActions } from './github-actions.ts';
import { pollChanges, storedChanges } from './infra-changes.ts';
import { pollRefused, withRefusedIds, type RefusedDoc } from './refused-settings.ts';
import { pollLayout, storedLayout } from './repo-layout.ts';
import { refusedConditions, SETTING_REFUSED_CODE } from './settings.ts';
import { observedConditions, projectItems, type InboxCondition } from './items/project.ts';
import type { Item, Via } from './items/schema.ts';
import { GUARD_CODES, guardConditions } from './guardrails/conditions.ts';
import { securityClass } from './guardrails/gate-base.ts';
import { VERIFY_DUE_CODE, verifyDueConditions } from './verify-due.ts';
import { RENEWAL_CODE, renewalConditions } from './connection-renewal.ts';
import { catalogSizeConditions } from './catalog-size.ts';
import type { LedgerRow } from './guardrails/ledger.ts';
import { dailyCounts } from './status-days.ts';
import { HOME_OPERATIONS, type HomeOperation, type RunOutcome } from './op-queue.ts';
import { POLICY_INVALID_CODE, policyConditions, type OpsPolicy } from './ops-policy.ts';
import { ATTENTION_ROW_LIMIT, NEWSLETTER_BATCH_CODES, type AttentionCondition } from './attention-state.ts';
import {
  asAnyStatus,
  OPS_APPS,
  opsCanaryDelivery,
  opsCanaryResult,
  opsSetGuard,
  opsStartCanary,
  opsStatus,
} from './ops-client.ts';
import { callWebsiteRequest, callWebsiteSyncStatus, unconfirmedWebsiteRequest } from './website-sync.ts';
import type { WebsiteSyncRequestResult } from './api-types.ts';
import { nextProbeDoc, probeDue, probeUrl } from './probe.ts';
import { HOUR_MS, utcDay, utcMonthStart } from './time.ts';
import { fetchUsage, type UsageErrorCode } from './usage.ts';
import { keepStorage } from './usage-carry.ts';
import { ALL_LINES, lineOfItem, windowStartOf, type WindowVia } from './usage-history.ts';

/** Whether an app's status() may be polled at `now`: never polled, or the last attempt is at least 10 minutes old (or from a later clock). */
export function statusDue(doc: { readonly checked_at: number | null }, now: number): boolean {
  return doc.checked_at === null || now - doc.checked_at >= STATUS_REFRESH_MS || now < doc.checked_at;
}

export type WebsiteSyncOutcome =
  | { readonly ok: true; readonly request: WebsiteSyncRequestResult }
  | { readonly ok: false; readonly code: 'request_id_reused' };

/**
 * Whether Home may close `item` once its condition recovered and stayed away (items/project.ts): never without a valid
 * policy, never one the owner returned with a note for a new diagnosis (it waits for the round), and only once a full
 * brief read came after it opened or turned critical; a security item as any other, so that none waits on the owner
 * for a problem that went away by itself, except a security item's approved fix (items/schema.ts fixOutlived); and never
 * one a fix run holds (`held`), whose report is still to come. The brief names no item whose condition recovered
 * (items/brief.ts), so that read does not show it to the owner: it only keeps even an incident of the night on Home's
 * pages, quietly, until the owner's next report has come.
 */
export function recoveredClosable(
  policy: OpsPolicy | null,
  lastFull: number | null,
  item: Item,
  held: ReadonlySet<number>,
): boolean {
  if (policy === null || held.has(item.number)) return false;
  if (item.state === 'approved_pending_fix' && securityClass(policy, item)) return false;
  if (item.owner_note !== null && item.owner_note.at >= item.state_at) return false;
  return lastFull !== null && lastFull > Math.max(item.opened_at, item.critical_at ?? 0);
}

export abstract class HomeTick extends HomeOverview {
  /** RequestWebsiteSync's work (also the queue's `website_sync`): sent once under its receipt, an unconfirmed one only read again. */
  protected async websiteRequest(requestId: string, now: number): Promise<WebsiteSyncOutcome> {
    const replay = this.replay(requestId, 'website_sync', now);
    if (replay === 'reused') return { ok: false, code: 'request_id_reused' };
    if (replay !== null && (replay as WebsiteSyncRequestResult).state !== 'unconfirmed') {
      return { ok: true, request: replay as WebsiteSyncRequestResult };
    }
    if (replay === null) this.remember(requestId, 'website_sync', unconfirmedWebsiteRequest(requestId), now);
    const result = await callWebsiteRequest(this.env, requestId, replay !== null);
    const request = result.ok
      ? result.value
      : ((replay as WebsiteSyncRequestResult | null) ?? unconfirmedWebsiteRequest(requestId, result.code));
    this.remember(requestId, 'website_sync', request, now);
    this.bumpRev(now);
    return { ok: true, request };
  }

  /** After a window changed: the forecasts, the digest and the views' revision. */
  protected usageChanged(now: number): void {
    this.refreshForecast(now);
    this.runDigest(now, (this.doc<MetaDoc>('meta') ?? NO_META).last_tick_at);
    this.bumpRev(now);
  }

  // ---- the queue's runs (op-queue.ts) ------------------------------------------------------------------------

  protected override async startOperation(op: HomeOperation, run: LedgerRow, now: number): Promise<RunOutcome> {
    switch (op) {
      case 'refresh': {
        // RefreshHomeView's own work and rates; nothing fetched means every status and probe was recent.
        const fetched = await this.refreshScope('home', now);
        return { state: 'succeeded', counters: { fetched: fetched ? 1 : 0 } };
      }
      case 'canary_run':
        return this.startCanaryRun(run, now);
      case 'website_sync':
        return this.websiteRun(run, now);
      case 'switch_quota_plan':
        return this.switchPlanRun(now);
      case 'usage_window':
        return this.usageWindowRun(run, now);
      case 'backup_verify':
        // It only records the run; the Alarm's verification steps read the bucket (alarmStep).
        return startBackupVerify(
          this.ctx.storage,
          this.env.BACKUPS,
          run.run_id,
          now,
          restoreUnfinished(this.ctx.storage),
        );
    }
  }

  /** A start found unfinished: read back where that is safe, else it ended there and never starts twice. */
  protected override async resumeOperation(op: HomeOperation, run: LedgerRow, now: number): Promise<RunOutcome> {
    switch (op) {
      case 'canary_run':
        return this.canaryRunState(run);
      case 'website_sync':
        return this.websiteRun(run, now);
      case 'usage_window': {
        // Its window is written in one step with nothing sent: found, it started; else it never did.
        const window = this.usageHistory.byRun(run.run_id);
        return window === null
          ? { state: 'lost', code: 'interrupted' }
          : { state: 'succeeded', started_at: window.created_at, effect_until: window.ends_at };
      }
      case 'backup_verify':
        // Running, ended, or lost (`run_lost`) when its start never recorded it: never a second start.
        return backupVerifyOutcome(this.ctx.storage, run.run_id);
      case 'refresh':
      case 'switch_quota_plan':
        return { state: 'lost', code: 'interrupted' };
    }
  }

  /**
   * A manual canary run of the queue's own (`canary-<run id>`): the owner's daily manual runs leave it out and it has its
   * own daily count; one canary at a time, only while the canary is switched on. Its later steps happen on ticks.
   */
  private async startCanaryRun(run: LedgerRow, now: number): Promise<RunOutcome> {
    const id = queueCanaryId(run.run_id);
    if (this.runExists(id)) return this.canaryRunState(run);
    if (!canaryEnabled(this.env)) return { state: 'refused', code: 'canary_disabled' };
    if (this.activeRun() !== null) return { state: 'refused', code: 'canary_active' };
    if (this.queueCanaries(utcDay(now)) >= HOME_OPERATIONS.canary_run.per_utc_day)
      return { state: 'refused', code: 'daily_cap' };
    const stale = CANARY_APPS.filter((app) => statusDue(this.statusDoc(app), now));
    if (stale.length > 0) await this.pollStatuses(now, stale);
    const record = await this.advance(newRun(id, 'manual', now), now);
    this.saveRun(record);
    this.bumpRev(now);
    return canaryOutcome(record);
  }

  private canaryRunState(run: LedgerRow): RunOutcome {
    const row = this.rows<CanaryRow>('SELECT * FROM canary_runs WHERE run_id = ?', queueCanaryId(run.run_id))[0];
    return row === undefined ? { state: 'lost', code: 'interrupted' } : canaryOutcome(fromRow(row));
  }

  /** The website relay's sync request with the run's own id: sent once, an unconfirmed one only read again. */
  private async websiteRun(run: LedgerRow, now: number): Promise<RunOutcome> {
    const answer = await this.websiteRequest(run.run_id.slice(QUEUE_RUN_PREFIX.length), now);
    if (!answer.ok) return { state: 'refused', code: answer.code };
    switch (answer.request.state) {
      case 'accepted':
        return { state: 'succeeded' };
      case 'failed':
        return { state: 'failed', code: answer.request.error_code ?? 'website_sync_failed' };
      default:
        return { state: 'running', code: answer.request.error_code ?? null };
    }
  }

  /**
   * Home's operation `usage_window`: a window of expected usage to the run's end (within the operation's bound), for the
   * line of the run's item or every line, without an amount, from now or, run from a line's anomaly item, from the UTC
   * day the item is about (usage-history.ts windowStartOf); the forecasts and the digest judged again.
   */
  private usageWindowRun(run: LedgerRow, now: number): RunOutcome {
    const end =
      run.until === null ? null : Math.min(run.until, now + HOME_OPERATIONS.usage_window.until_max_hours * HOUR_MS);
    if (end === null || end <= now) return { state: 'refused', code: 'dispatch_expired' };
    const item = run.item === null ? null : this.inbox.get(run.item);
    const via: WindowVia = run.via === 'ops' ? 'agent' : run.via === 'ops_owner' ? 'owner_mcp' : 'owner_home';
    const added = this.usageHistory.add(
      {
        id: run.run_id,
        quota: lineOfItem(item),
        starts_at: windowStartOf(item, now),
        ends_at: end,
        extra: null,
        via,
        run_id: run.run_id,
        created_at: now,
      },
      now,
    );
    if (!added.ok) return { state: 'refused', code: added.code };
    this.usageChanged(now);
    return {
      state: 'succeeded',
      started_at: now,
      effect_until: end,
      counters: { all_lines: added.window.quota === ALL_LINES ? 1 : 0 },
    };
  }

  /** SwitchQuotaPlan's work toward the other plan (the anchor day unchanged): the guard and the digest judged again. */
  private async switchPlanRun(now: number): Promise<RunOutcome> {
    const meta = this.doc<MetaDoc>('meta') ?? NO_META;
    const plan: QuotaPlan = this.activePlan() === 'paid' ? 'free' : 'paid';
    this.putDoc('meta', { ...meta, quota_plan: plan, rev: (meta.rev ?? 0) + 1 }, now);
    await this.runGuard(
      now,
      perApp((app) => this.statusDoc(app).status),
    );
    this.refreshForecast(now);
    this.runDigest(now, meta.last_tick_at);
    return { state: 'succeeded', counters: { paid: plan === 'paid' ? 1 : 0 } };
  }

  /**
   * The guard's shed of `run` (`shed`): the app's override until the run's end (within ops-v1's bound), applied through
   * the guard's own setGuard path, as the owner's OverrideGuard is. It takes another override's place only as
   * shedReplaces allows (else `override_active`); the one it replaces through a connection is then no longer in effect.
   * A shed the call did not apply is removed again and the override it replaced put back, so Home keeps no shed the run
   * reports as failed and loses none that was in effect. Repeating it is harmless.
   */
  protected override async shedRun(run: LedgerRow, now: number): Promise<RunOutcome> {
    const app = run.app as OpsApp;
    if (!this.canGuard(app) || this.statusDoc(app).status === null)
      return { state: 'refused', code: 'guard_unavailable' };
    const until = Math.min(run.until ?? now, now + OPS_LIMITS.guardMaxAheadSeconds * 1000);
    if (until <= now) return { state: 'refused', code: 'dispatch_expired' };
    const key = `guard_override:${app}`;
    const current = activeOverride(this.doc<GuardOverrideDoc>(key), now);
    const replaced = current?.run_id === run.run_id ? null : current;
    if (replaced !== null) {
      if (!this.shedReplaces(replaced, run, until)) return { state: 'refused', code: 'override_active' };
      if (replaced.run_id !== undefined) this.queue.ledger.markUndone(replaced.run_id, now);
    }
    const override: GuardOverrideDoc = {
      level: 'shed',
      until,
      set_at: current?.run_id === run.run_id ? current.set_at : now,
      run_id: run.run_id,
    };
    this.putDoc(key, override, now);
    await this.applyGuard(
      now,
      perApp((id) => this.statusDoc(id).status?.guard ?? null),
      app,
    );
    this.bumpRev(now);
    const applied = this.applied(app);
    if (applied.last_call_at === now && applied.consecutive_failures > 0) {
      if (replaced === null) this.deleteDoc(key);
      else this.putDoc(key, replaced, now);
      if (replaced?.run_id !== undefined) this.queue.ledger.markNotUndone(replaced.run_id);
      return { state: 'failed', code: applied.last_error ?? 'guard_apply_failed' };
    }
    return { state: 'succeeded', started_at: override.set_at, effect_until: until };
  }

  /**
   * Whether the shed `run` until `until` may take the place of the app's override `current` (docs/design.md §15): the
   * agent's shed never replaces an override of the owner's, set on Home or through a connection; a stop the owner set
   * on Home changes only on Home; and no shed is ever shortened. So the owner's command may shed over a Home `normal`,
   * and a longer shed replaces a shorter one made through a connection.
   */
  private shedReplaces(current: GuardOverrideDoc, run: LedgerRow, until: number): boolean {
    // Who set it: the owner on Home (no run id), else that run's connection; a run the ledger no longer holds counts as Home's.
    const by: Via = current.run_id === undefined ? 'home' : (this.queue.ledger.get(current.run_id)?.via ?? 'home');
    if (run.via === 'ops' && by !== 'ops') return false;
    if (current.level !== 'shed') return true;
    return (by !== 'home' || run.via === 'home') && current.until < until;
  }

  /** The undo of the shed `of`: its override removed while it is still the app's, the guard applied again. */
  protected override async unshedRun(of: LedgerRow | null, now: number): Promise<RunOutcome> {
    if (of === null) return { state: 'succeeded', counters: { changed: 0 } };
    const app = of.app as OpsApp;
    const key = `guard_override:${app}`;
    if (this.doc<GuardOverrideDoc>(key)?.run_id !== of.run_id) return { state: 'succeeded', counters: { changed: 0 } };
    this.deleteDoc(key);
    await this.applyGuard(
      now,
      perApp((id) => this.statusDoc(id).status?.guard ?? null),
      app,
    );
    this.bumpRev(now);
    return { state: 'succeeded', counters: { changed: 1 } };
  }

  // ---- the tick's steps -------------------------------------------------------------------------

  /**
   * status() of the given apps in parallel, and with notion-publish's the relay's sync evidence; returns the statuses
   * this call obtained (null on failure).
   */
  protected async pollStatuses(now: number, apps: readonly OpsApp[]): Promise<Record<OpsApp, OpsStatus | null>> {
    const observed = perApp<OpsStatus | null>(() => null);
    const [results, sync] = await Promise.all([
      Promise.all(apps.map(async (app) => [app, await opsStatus(this.env, app)] as const)),
      apps.includes('notion-publish') ? callWebsiteSyncStatus(this.env) : null,
    ]);
    for (const [app, result] of results) {
      const previous = this.statusDoc(app);
      let doc: StatusDoc = result.ok
        ? { checked_at: now, ok: true, error: null, consecutive_failures: 0, status: result.value, status_at: now }
        : {
            ...previous,
            checked_at: now,
            ok: false,
            error: result.code,
            consecutive_failures: previous.consecutive_failures + 1,
          };
      if (app === 'notion-publish' && sync !== null) {
        const evidence = sync.ok
          ? sync.value
          : previous.website_sync && { ...previous.website_sync, error_code: sync.code };
        doc = { ...doc, ...(evidence ? { website_sync: evidence } : {}) };
      }
      this.putDoc(`status:${app}`, doc, now);
      if (!result.ok) continue;
      observed[app] = result.value;
      // A change the app no longer shows was put back, there or by another operation: no longer one in effect.
      this.queue.ledger.restored(app, result.value.modes, Date.parse(result.value.generated_at), now);
    }
    return observed;
  }

  /** The tick's slot of the status history (status-days.ts): every entry as the home view shows it, and its day's counts. */
  protected recordStatuses(now: number): void {
    const input = this.evalInput(now);
    const counts = Object.entries(input.statuses).flatMap(([id, doc]) => {
      const read = dailyCounts(doc, now);
      return read === null ? [] : [[id, read] as const];
    });
    this.statusDays.record(
      this.registry.entries.map((entry) => entryState(entry, input, this.registry)),
      now,
      Object.fromEntries(counts),
    );
  }

  /** One GraphQL request (or none without a token); returns the error code, null on success. */
  protected async pollUsage(now: number): Promise<UsageErrorCode | null> {
    const previous = this.doc<UsageDoc>('usage') ?? NO_USAGE;
    const result = await fetchUsage(this.env.CF_ANALYTICS_TOKEN, this.env.ACCOUNT_ID, now, undefined, {
      anchorDay: this.billingAnchorDay(),
      ownedDoNamespaces: this.ownedDo,
    });
    let doc: UsageDoc;
    if (result.ok) {
      // The previous read was its day's last when this one is of a later day: that day goes into the history.
      this.usageHistory.rollover(previous, now);
      const data = keepStorage(result.data, previous);
      doc = {
        fetched_at: now,
        day: utcDay(now),
        month: utcMonthStart(now),
        rows: data.rows,
        paid_rows: data.paid_rows,
        billing_period_start: data.billing_period_start,
        billing_period_end: data.billing_period_end,
        unclassified_r2_operations: data.unclassified_r2_operations,
        resources: data.resources,
        last_error: null,
        last_error_at: null,
        last_http_status: 200,
        consecutive_failures: 0,
        last_attempt_at: now,
      };
    } else {
      const configured = result.code !== 'not_configured';
      doc = {
        ...previous,
        last_error: result.code,
        last_error_at: now,
        last_http_status: result.http_status,
        consecutive_failures: configured ? previous.consecutive_failures + 1 : 0,
        last_attempt_at: now,
      };
    }
    this.putDoc('usage', doc, now);
    if (result.ok) {
      // Worker discovery (design-v2.md §4): one document, rewritten with each successful answer.
      const scripts = mergeScripts(
        this.doc<CfScriptsDoc>('cf_scripts'),
        result.data.scripts,
        result.data.workers_truncated,
        now,
      );
      this.putDoc('cf_scripts', scripts, now);
    }
    return result.ok ? null : result.code;
  }

  /**
   * The tick's GitHub Actions read (github-actions.ts): at most one request, its document rewritten only when it changed.
   * Returns the outcome's code for the tick's log.
   */
  protected async readActions(now: number): Promise<string> {
    const raw = this.doc<unknown>('actions');
    const result = await pollActions(this.env, storedActions(raw), now);
    if (JSON.stringify(result.doc) !== JSON.stringify(raw)) this.putDoc('actions', result.doc, now);
    return result.outcome;
  }

  /**
   * The tick's read of the CI and infrastructure merges on main (infra-changes.ts): at most one request, its document
   * rewritten only when it changed. Returns the outcome's code for the tick's log.
   */
  protected async readChanges(now: number): Promise<string> {
    const raw = this.doc<unknown>('infra_changes');
    const result = await pollChanges(this.env, storedChanges(raw), now);
    if (JSON.stringify(result.doc) !== JSON.stringify(raw)) this.putDoc('infra_changes', result.doc, now);
    return result.outcome;
  }

  /**
   * The tick's read of the repository's layout around the guarded paths (repo-layout.ts): at most one request, its
   * document rewritten only when it changed. Returns the outcome's code for the tick's log.
   */
  protected async readLayout(now: number): Promise<string> {
    const raw = this.doc<unknown>('repo_layout');
    const result = await pollLayout(this.env, storedLayout(raw), this.policyState?.policy ?? null, now);
    if (JSON.stringify(result.doc) !== JSON.stringify(raw)) this.putDoc('repo_layout', result.doc, now);
    return result.outcome;
  }

  /** Which settings the services whose status says so refuse, and why (refused-settings.ts); one is asked a tick. */
  protected async readRefused(now: number, statuses: Readonly<Record<OpsApp, OpsStatus | null>>): Promise<void> {
    const previous = this.doc<RefusedDoc>('refused_settings') ?? {};
    const refused = await pollRefused(this.env, statuses, previous, now);
    if (JSON.stringify(refused) !== JSON.stringify(previous)) this.putDoc('refused_settings', refused, now);
  }

  /**
   * The day's drift check: started by the first tick at or after DRIFT_UTC_HOUR, by any tick while the last one's
   * differences stand (comparesAgain), or an explicit refresh; the Alarm goes on with it (continueDrift).
   * Each invocation advances ≤ DRIFT_CALLS_PER_TICK read-only GETs until complete or DRIFT_MAX_ATTEMPTS
   * attempts failed. A changed desired state discards old partial reads once. Logs carry codes and counts only.
   */
  protected async runDrift(now: number, recheck = false): Promise<{ outcome: string; calls: number }> {
    const configured = analyticsConfigured(this.env);
    let doc = storedDrift(this.doc<DriftDoc>('drift'));
    let pending = storedRun(this.doc<DriftRunDoc>('drift_run'));
    const contextChanged =
      doc.desired_hash !== this.desiredHash || (pending !== null && pending.desired_hash !== this.desiredHash);
    if (contextChanged) {
      recheck ||= doc.checked_at !== null || doc.last_run_day !== null || pending !== null;
      // Keep the last completed result and audit cursor while replacing the obsolete scheduling context, an attempt that
      // failed under it included.
      doc = {
        ...doc,
        desired_hash: this.desiredHash,
        last_run_day: null,
        running_day: null,
        continue_at: null,
        last_error: null,
        last_error_step: null,
        last_error_at: null,
      };
      this.putDoc('drift', doc, now);
      this.deleteDoc('drift_run');
      pending = null;
    }
    recheck ||= comparesAgain(doc);
    let plan = driftPlan(now, pending, doc, configured, recheck);
    if (plan.kind === 'abandon') {
      // A run of an earlier day did not finish: that day failed, unless it already completed or gave up (failedDoc).
      doc = failedDoc(
        doc,
        plan.run,
        { code: 'incomplete', step: plan.run.account === null ? 'account' : 'script' },
        now,
        true,
      );
      this.putDoc('drift', doc, now);
      this.deleteDoc('drift_run');
      plan = driftPlan(now, null, doc, configured, recheck);
    }
    if (plan.kind !== 'start' && plan.kind !== 'continue') return { outcome: 'idle', calls: 0 };
    const run = plan.kind === 'start' ? newDriftRun(now, doc, this.desiredHash) : plan.run;
    const result = await advanceRun(
      run,
      (this.env.CF_ANALYTICS_TOKEN ?? '').trim(),
      this.env.ACCOUNT_ID,
      (url, init) => globalThis.fetch(url, init),
      this.desired,
    );
    if (result.run.account !== null && (run.account === null || runComplete(result.run))) {
      this.putDoc(
        'cf_scripts',
        withLiveInventory(this.doc<CfScriptsDoc>('cf_scripts'), result.run.account.scripts, now),
        now,
      );
    }
    const settled = this.settleDrift(doc, result, now);
    const outcome = settled.outcome;
    doc = settled.doc;
    console.log(
      JSON.stringify({
        event: 'drift',
        outcome,
        calls: result.calls,
        findings: totalFindings(doc.counts),
        failed_days: doc.consecutive_failed_days,
      }),
    );
    return { outcome, calls: result.calls };
  }

  /** When the Alarm goes on with the drift check a tick or a refresh began; Infinity when it has none to go on with. */
  protected driftDue(now: number): number {
    return driftContinues(this.doc<DriftDoc>('drift'), now);
  }

  /** The Alarm's step of the drift check; the one that completes it rebuilds the digest, as a refresh does. */
  protected async continueDrift(now: number): Promise<void> {
    try {
      const { outcome } = await this.runDrift(now);
      if (outcome === 'ok' || outcome === 'drift') this.rebuildDigest(now, {});
    } catch {
      // Never expected (every remote failure is a code): the next tick goes on with it, not an Alarm a second later.
      console.log(JSON.stringify({ event: 'drift', outcome: 'exception' }));
      this.putDoc('drift', { ...storedDrift(this.doc<DriftDoc>('drift')), continue_at: null }, now);
    }
  }

  /** The digest rebuilt between ticks from data read since, with `stamp` in the meta document. */
  private rebuildDigest(now: number, stamp: Partial<MetaDoc>): void {
    this.runDigest(now, (this.doc<MetaDoc>('meta') ?? NO_META).last_tick_at);
    const current = this.doc<MetaDoc>('meta') ?? NO_META;
    this.putDoc('meta', { ...current, ...stamp, rev: (current.rev ?? 0) + 1 }, now);
  }

  /** Where a step of the drift run leaves the day (written), and the outcome the tick logs. */
  private settleDrift(doc: DriftDoc, result: AdvanceResult, now: number): { doc: DriftDoc; outcome: string } {
    let outcome: string;
    if (runComplete(result.run)) {
      doc = completedDoc(doc, result.run, now, this.desired);
      this.deleteDoc('drift_run');
      outcome = configurationFindings(doc.counts) === 0 ? 'ok' : 'drift';
    } else if (result.error !== null && attemptsExhausted(result.run)) {
      doc = failedDoc(doc, result.run, result.error, now, true);
      this.deleteDoc('drift_run');
      outcome = result.error.code;
    } else if (runTooLarge(result.run)) {
      // More live names than one state row holds (far beyond this account): give the day up.
      doc = failedDoc(doc, result.run, { code: 'too_large', step: 'script' }, now, true);
      this.deleteDoc('drift_run');
      outcome = 'too_large';
    } else {
      doc =
        result.error === null
          ? { ...doc, running_day: result.run.day, continue_at: now }
          : failedDoc(doc, result.run, result.error, now, false);
      this.putDoc('drift_run', result.run, now);
      outcome = result.error === null ? 'running' : `retry:${result.error.code}`;
    }
    this.putDoc('drift', doc, now);
    return { doc, outcome };
  }

  protected async runGuard(
    now: number,
    observed: Record<OpsApp, OpsStatus | null>,
  ): Promise<{ desired: DesiredGuard; calls: number }> {
    const usage = this.doc<UsageDoc>('usage');
    const auto = evaluateAuto(now, usage === null ? null : this.activeUsage(usage), this.doc<AutoGuard>('guard'));
    this.putDoc('guard', auto, now);
    const calls = await this.applyGuard(
      now,
      perApp((app) => observed[app]?.guard ?? null),
    );
    return { desired: this.autoDesired(now), calls };
  }

  /** setGuard on each guarded app that supports it and needs it (§5.3 "Applying"), in parallel. */
  protected async applyGuard(
    now: number,
    observed: Record<OpsApp, GuardState | null>,
    only: OpsApp | null = null,
  ): Promise<number> {
    const inputs = perApp((app) => guardInput(this.currentDesired(now, app), now));
    const targets = GUARD_APPS.filter((app) => {
      const status = this.statusDoc(app).status;
      return (
        (only === null || only === app) &&
        status !== null &&
        status.capabilities.includes('guard') &&
        needsApply(inputs[app], this.applied(app), observed[app])
      );
    });
    // An app that needs no call has nothing pending: earlier failures (for a level no longer wanted,
    // or already in place) stop counting.
    for (const app of OPS_APPS) {
      if (targets.includes(app) || (only !== null && app !== only)) continue;
      const applied = this.applied(app);
      const next = settled(applied);
      if (next !== applied) this.saveApplied(app, next);
    }
    const results = await Promise.all(
      targets.map(async (app) => [app, await opsSetGuard(this.env, app, inputs[app])] as const),
    );
    for (const [app, result] of results) {
      const previous = this.applied(app);
      this.saveApplied(
        app,
        result.ok
          ? { input: inputs[app], state: result.value, last_call_at: now, last_error: null, consecutive_failures: 0 }
          : {
              ...previous,
              last_call_at: now,
              last_error: result.code,
              consecutive_failures: previous.consecutive_failures + 1,
            },
      );
    }
    return targets.length;
  }

  /**
   * Advances the active run, or starts the day's scheduled run when due (§5.4). While the canary is
   * switched off, a queued run is still polled to its verdict (so a Todofy rollback can wait for it),
   * a run not yet queued ends without another start call, and no new run starts.
   */
  protected async runCanary(now: number, scheduled: boolean): Promise<string> {
    const found = this.activeRun();
    const active = found !== null && !canaryEnabled(this.env) ? holdWhenDisabled(found, now) : found;
    if (active !== null) {
      const run = await this.advance(active, now);
      this.saveRun(run);
      return run.phase === 'done' ? `${run.outcome ?? 'done'}:${run.code ?? ''}` : run.phase;
    }
    if (!canaryEnabled(this.env)) return 'disabled';
    const day = utcDay(now);
    if (!scheduled || new Date(now).getUTCHours() < canaryHour(this.env) || this.scheduledExists(day)) return 'idle';
    const run = await this.advance(newRun(scheduledRunId(now), 'scheduled', now), now);
    this.saveRun(run);
    return `scheduled:${run.phase}`;
  }

  /** At most one call per phase (two when a delivery completes and the result is read at once). */
  protected async advance(run: CanaryRecord, now: number): Promise<CanaryRecord> {
    switch (run.phase) {
      case 'starting': {
        const mh = this.statusDoc('mail-hero');
        const td = this.statusDoc('todofy');
        const pre = startPrecondition(mh, td, now);
        if (pre.kind === 'skip') return finish(run, 'skipped', 'start', pre.code, now);
        const next =
          pre.kind === 'wait'
            ? waitForStatus(run)
            : applyStart(run, await opsStartCanary(this.env, { run_id: run.run_id }), now);
        return applyDeadline(next, now);
      }
      case 'delivering': {
        const next = applyDelivery(run, await opsCanaryDelivery(this.env, run.event_id ?? ''), now);
        if (next.phase === 'consuming')
          return applyResult(next, await opsCanaryResult(this.env, run.event_id ?? ''), now);
        return applyDeadline(next, now);
      }
      case 'consuming':
        return applyDeadline(applyResult(run, await opsCanaryResult(this.env, run.event_id ?? ''), now), now);
      case 'done':
        return run;
    }
  }

  /**
   * Builds raw facts, records their attention episodes and stores them as the digest's items; Home's reminder
   * dispositions apply when the items are read. Nothing is sent: the items reach the owner on Home's pages and
   * through the attention sequence (readHome).
   */
  protected runDigest(now: number, lastTickAt: number | null): { items: number } {
    const list = this.digestCandidates(now, lastTickAt, true);
    // Differences that wait for a new comparison keep when they were first seen: they may be back in a minute.
    const { configured, doc: drift, awaited } = this.driftInput();
    const waiting = configured && awaited ? configurationDrift(drift) : null;
    const firstSeen = this.syncSince([...list, ...(waiting === null ? [] : [waiting])].map(itemKey), now);
    const rawItems = finalizeItems(list, firstSeen, now, ATTENTION_ROW_LIMIT);
    // Records the attention episodes of this tick's conditions (the strip's sequence).
    const { resolved, observed } = this.projectAttention(now, { lastTickAt, candidates: list, items: rawItems });
    const own =
      this.policyState === null
        ? []
        : [
            ...policyConditions(this.policyState),
            ...guardConditions(
              this.guardSwitches,
              <T extends Record<string, SqlStorageValue>>(query: string, ...bindings: SqlStorageValue[]) =>
                this.rows<T>(query, ...bindings),
              this.policyState,
              now,
            ),
            ...(this.policyState.status === 'approved' ? this.verifyDue(now) : []),
            ...renewalConditions(this.policyState, now),
            ...refusedConditions(this.policySetting, this.splitsSetting),
            ...catalogSizeConditions(this.privateBytes),
          ];
    // A tick runs the digest with its own time as the last tick's (state.ts tick); only its sightings count (project.ts).
    const conditions = withRefusedIds(
      [...rawItems, ...observedConditions(observed)],
      this.doc('refused_settings') ?? {},
    );
    this.projectInbox(now, [...conditions, ...own], resolved, lastTickAt === now);
    const doc: DigestDoc = { items: rawItems };
    this.putDoc('digest', doc, now);
    return { items: this.undismissed(rawItems).length };
  }

  /**
   * The verification-due conditions at `now` (verify-due.ts), from the backups the overview reads (each app's stored
   * status and HomeState's KV, no call); none when they cannot be read, so the digest goes on.
   */
  private verifyDue(now: number): InboxCondition[] {
    try {
      const overview = backupOverview(
        this.registry,
        this.statusDocs(),
        backupStatusView(this.ctx.storage, this.backup.report(), now, { restore: false }),
      );
      return verifyDueConditions(this.registry, overview, now);
    } catch {
      return [];
    }
  }

  /**
   * The inbox's items from the digest's conditions, the strip's observed reasons and Home's own conditions of its policy
   * and its guardrails (items/project.ts), an absent one recovered by the strip's own `resolved` (projectAttention's,
   * with the same present conditions), the policy's once a valid policy is loaded, the guardrails' by Home's own state
   * (guardrails/conditions.ts), a Newsletter batch's once a fresh status shows none of its own records left (the strip's
   * rule keeps a batch for its dismissal, attention-state.ts newsletterBatchCleared). An item whose condition recovered
   * and stayed away is closed (project.ts; recoveredClosable). It writes nothing the strip or readHome read; a
   * failure writes nothing and the digest goes on. A condition without an open item opens it once the policy's number
   * of later ticks saw it too (`tick`: whether a tick runs this projection).
   */
  private projectInbox(
    now: number,
    items: readonly InboxCondition[],
    resolved: (condition: AttentionCondition) => boolean,
    tick: boolean,
  ): void {
    const recovered = (app: string, code: string): boolean =>
      app === 'dashboard' && code === POLICY_INVALID_CODE
        ? (this.policyState?.policy ?? null) !== null
        : app === 'dashboard' && GUARD_CODES.includes(code)
          ? true
          : code === VERIFY_DUE_CODE || (app === 'dashboard' && [RENEWAL_CODE, SETTING_REFUSED_CODE].includes(code))
            ? true
            : app === 'newsletter' && NEWSLETTER_BATCH_CODES.includes(code)
              ? this.newsletterBatchRecovered(code, now)
              : resolved({ source: app, code, target: targetOf(app, code, this.registry) });
    const policy = this.policyState?.policy ?? null;
    const lastFull = this.inbox.lastFullRead();
    const held = this.guardrails.leases.locked(now);
    const closable = (item: Item): boolean => recoveredClosable(policy, lastFull, item, held);
    try {
      const result = projectItems(this.inbox, items, now, recovered, { closable, tick });
      if (result.created + result.reopened + result.unavailable + result.recovered + result.held > 0)
        console.log(JSON.stringify({ event: 'items', ...result }));
    } catch {
      console.log(JSON.stringify({ event: 'items', outcome: 'exception' }));
    }
  }

  /**
   * The probes that are due (design-v2.md §3), in parallel: one GET each at most, never
   * more often than PROBE_MIN_INTERVAL_SECONDS (a refresh's probe stands in for the tick's).
   */
  protected async pollProbes(now: number): Promise<Record<string, string>> {
    const due = this.probed.filter((probe) => probeDue(this.doc<ProbeDoc>(`probe:${probe.id}`), now));
    const results = await Promise.all(
      due.map(async (probe) => [probe, await probeUrl(probe, undefined, undefined, asAnyStatus)] as const),
    );
    const summary: Record<string, string> = {};
    for (const [probe, result] of results) {
      this.putDoc(`probe:${probe.id}`, nextProbeDoc(this.doc<ProbeDoc>(`probe:${probe.id}`), result, now), now);
      summary[probe.id] = result.ok ? 'ok' : (result.error ?? 'failed');
    }
    return summary;
  }

  /** Probe documents of entries that are no longer probed (registry change, `enabled: false`). */
  protected dropOrphanProbes(): void {
    const keep = new Set(this.probed.map((probe) => `probe:${probe.id}`));
    const keys = this.ctx.storage.sql
      .exec<{ key: string }>("SELECT key FROM state WHERE key >= 'probe:' AND key < 'probe;'")
      .toArray();
    for (const { key } of keys) if (!keep.has(key)) this.deleteDoc(key);
  }

  /**
   * A refresh of a scope (RefreshHomeView, RefreshCloudflareView); true when something was fetched. home: due statuses (10 min each) and
   * probes; cloudflare: GraphQL and one bounded drift batch (60 s). Each scope at most once per minute; the digest items are
   * rebuilt from the new data.
   */
  protected async refreshScope(scope: 'home' | 'cloudflare', now: number): Promise<boolean> {
    const meta = this.doc<MetaDoc>('meta') ?? NO_META;
    const last = scope === 'home' ? meta.last_refresh_home_at : meta.last_refresh_cloudflare_at;
    const min = scope === 'home' ? REFRESH_MIN_MS : CLOUDFLARE_REFRESH_MIN_MS;
    if (last != null && now - last < min && now >= last) return false;
    if (!(await (scope === 'home' ? this.refreshHome(now) : this.refreshCloudflare(now)))) return false;
    this.rebuildDigest(now, scope === 'home' ? { last_refresh_home_at: now } : { last_refresh_cloudflare_at: now });
    console.log(JSON.stringify({ event: 'v2_refresh', scope }));
    return true;
  }
  private async refreshHome(now: number): Promise<boolean> {
    const statuses = OPS_APPS.filter((app) => statusDue(this.statusDoc(app), now));
    const probes = this.probed.filter((probe) => probeDue(this.doc<ProbeDoc>(`probe:${probe.id}`), now));
    if (statuses.length === 0 && probes.length === 0) return false;
    await Promise.all([
      statuses.length > 0 ? this.pollStatuses(now, statuses) : Promise.resolve(),
      probes.length > 0 ? this.pollProbes(now) : Promise.resolve(),
    ]);
    return true;
  }

  private async refreshCloudflare(now: number): Promise<boolean> {
    const usage = this.doc<UsageDoc>('usage') ?? NO_USAGE;
    const due =
      analyticsConfigured(this.env) &&
      (usage.last_attempt_at === null ||
        now - usage.last_attempt_at >= CLOUDFLARE_REFRESH_MIN_MS ||
        now < usage.last_attempt_at);
    if (due) {
      await this.pollUsage(now);
      this.refreshForecast(now);
    }
    const drift = await this.runDrift(now, true);
    return due || drift.calls !== 0;
  }
}

function queueCanaryId(runId: string): string {
  return `canary-${runId}`;
}

/** The apps whose fresh statuses a canary's start needs (canary.ts startPrecondition). */
const CANARY_APPS: readonly OpsApp[] = ['mail-hero', 'todofy'];

/** A canary run as the queue reports it: under way until done, then ok, failed (its code) or skipped (refused). */
function canaryOutcome(run: CanaryRecord): RunOutcome {
  if (run.phase !== 'done') return { state: 'running', started_at: run.created_at };
  const times = { started_at: run.created_at, finished_at: run.finished_at };
  if (run.outcome === 'ok') return { state: 'succeeded', ...times };
  return { state: run.outcome === 'skipped' ? 'refused' : 'failed', code: run.code ?? 'canary_failed', ...times };
}
