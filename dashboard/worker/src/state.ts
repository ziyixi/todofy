/**
 * HomeState: the one SQLite-backed Durable Object ("home-v1") that does all real work
 * (docs/design.md §3–§5, docs/design-v2.md §4–§6): status polling, the public_http probes, the GraphQL usage
 * query and Worker discovery, guard, canary, digest, and the v2 views assembled from its tables. The
 * fetch and scheduled handlers only call these RPC methods. Its Alarm backs its tables up, copies the newest backup
 * into Dropbox and restores them (docs/backup.md), and runs the operation queue (op-queue.ts): the runs the guardrails
 * accepted, Home's own operations among them (homeOperations). The incident inbox (items/) is projected from the
 * digest's conditions in the same steps. The ops agent's and the owner's calls through OpsAgentApi, and a reserved
 * private app's report through OpsReportApi, reach the guardrails (guardrails/gate.ts) through opsCall and opsReport
 * (ops-calls.ts). It keeps the owner's passkeys (passkeys.ts), which a backup leaves out, and the usage history
 * (usage-history.ts): each quota line's UTC days, the windows of expected usage, and the anomalies and exhaustion
 * forecasts judged on them.
 *
 * Bounds: every tick makes at most outboundPerTick() outbound calls (registry.ts; within MAX_OUTBOUND_PER_TICK) and
 * writes a few dozen rows, and never runs the queue; an Alarm makes at most queueOutboundPerAlarm() calls (op-queue.ts;
 * within MAX_OUTBOUND_PER_ALARM) or one backup, verification, second-copy or restore step; a v2 view reads at most
 * viewRowsRead(view) rows (registry.ts; tested in workerd).
 */

import { HomeTick, statusDue, type WebsiteSyncOutcome } from './state-tick.ts';
import { perApp } from './state-views.ts';
import type { GuardLevel, OpsStatus } from '@ziyixi/proto/ops/v1/ops_wire';
import {
  CANARY_MANUAL_PER_DAY,
  type CanaryRun,
  type CloudflareView,
  type OpsApp,
  type GuardView,
  type QuotaPlan,
  type Usage,
} from './api-types.ts';
import type { ViewId } from './api-types.ts';
import { CANARY_RETENTION_MS, manualRunId, newRun, runView } from './canary.ts';
import { buildSha, canaryEnabled } from './config.ts';
import { backupStatus, CONTINUE_MS, runBackup } from './backup.ts';
import { runVerify, verifyDue } from './backup-verify.ts';
import { runSecondCopy } from './second-copy.ts';
import { backupOverview } from './backup-overview.ts';
import { actionsConfig } from './github-actions.ts';
import { pollLedger, storedLedger, VIEW_BUDGET } from './release-ledger.ts';
import { releasesView } from './releases-view.ts';
import {
  backupStatusView,
  DRILL_OBJECT,
  drillTick,
  restoreDue,
  restoreState,
  restoreStep,
  restoreUnfinished,
  startHomeDrill,
  startRestore,
  type RestoreRefusal,
  type RestoreState,
} from './restore.ts';
import type { BackupStatus } from '@ziyixi/proto/common/backup/v1/backup_wire';
import type { BackupOverview } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import type { ReleasesView } from '@ziyixi/proto/dashboard/ui/v1/releases_view_wire';
import { NO_META, NO_USAGE, type MetaDoc, type UsageDoc } from './docs.ts';
import { ownerOverride, type GuardOverrideDoc } from './guard.ts';
import { withBreakdownResources } from './discovery.ts';
import {
  hashProof,
  type AssertionInput,
  type CreationOptions,
  type PasskeyOutcome,
  type PasskeyPurpose,
  type PasskeyRefusal,
  type PasskeyStatusView,
  type PasskeyView,
  type ProofCheck,
  type ProofRefusal,
  type ProofView,
  type RegistrationInput,
  type RequestOptions,
} from './passkeys.ts';
import { pruneGuardrails } from './guardrails/conditions.ts';
import { OpsCalls, type OpsMethod, type OpsRole } from './ops-calls.ts';
import type { HomeAnswer, HomeDecision } from './ops-home.ts';
import { POLICY_MISSING } from './ops-policy.ts';
import type {
  ReadAppStatusResponse,
  ReadHomeResponse,
  ReadUsageResponse,
} from '@ziyixi/proto/dashboard/mcp/v1/home_service_wire';
import {
  AddUsageWindowResponseSchema,
  EndUsageWindowResponseSchema,
  UsageHistorySchema,
} from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_pb';
import {
  ReadAppStatusResponseSchema,
  ReadHomeResponseSchema,
  ReadUsageResponseSchema,
} from '@ziyixi/proto/dashboard/mcp/v1/home_service_pb';
import { fromWire, toWire } from '@ziyixi/proto/wire-json';
import type { HomeView } from './api-types.ts';
import type { AttentionItem } from './api-types.ts';
import { OPS_APPS } from './ops-client.ts';
import { viewBodyBudget } from './registry.ts';
import { MINUTE_MS, iso, isoOrNull, utcDay } from './time.ts';
import { forecastsView, windowValid, windowView, type QuotaLine, type WindowAsk } from './usage-history.ts';
import type { ViewBody } from './view-body.ts';
import { appDetails, serializeView } from './views.ts';

export {
  GUARD_APPS,
  REQUEST_LOG_KEY,
  REQUEST_LOG_MAX,
  REQUEST_LOG_TTL_MS,
  SCHEMA,
  USAGE_FORECAST_KEY,
  dropRemovedApps,
  migrateCanaryId,
  migrateGuardApplied,
} from './state-store.ts';
export { CAPABILITY_WATCH_KEY, STATUS_REFRESH_MS, perApp } from './state-views.ts';
export { recoveredClosable } from './state-tick.ts';
export type { WebsiteSyncOutcome } from './state-tick.ts';

/** Name of the single object instance. */
export const HOME_OBJECT = 'home-v1';

/** A cron event within this of the last completed tick is a retry and is skipped. */
export const TICK_DEDUP_MS = 10 * MINUTE_MS;

/**
 * A failure of the call itself (the Durable Object) is an exception, which the Worker maps to 503 UNAVAILABLE.
 * `request_id_reused`: the request's AIP-155 request_id answered another method (BAD_REQUEST).
 */
export type StartCanaryOutcome =
  | { readonly ok: true; readonly run: CanaryRun }
  | { readonly ok: false; readonly code: 'canary_disabled' | 'canary_active' | 'canary_limit' | 'request_id_reused' };

export type GuardOverrideOutcome =
  | { readonly ok: true; readonly guard: GuardView }
  | { readonly ok: false; readonly code: 'request_id_reused' | 'guard_unavailable' | ProofCheckRefusal };

export type SwitchQuotaPlanOutcome =
  | { readonly ok: true; readonly body: string; readonly etag: string }
  | { readonly ok: false; readonly code: 'request_id_reused' | ProofCheckRefusal };

/** Why an owner write that takes the owner's passkey was refused: none given, or its proof's refusal. */
export type ProofCheckRefusal = ProofRefusal | Extract<PasskeyRefusal, 'passkey_required'>;

export type AttentionMutationOutcome =
  | { readonly ok: true; readonly item: AttentionItem }
  | { readonly ok: false; readonly code: 'request_id_reused' | 'attention_changed' };

export type RestoreBackupOutcome =
  { readonly ok: true; readonly status: BackupStatus } | { readonly ok: false; readonly code: RestoreRefusal };

/** GetPlatformOpsKey's answer (dashboard.ui.v1 PlatformOpsKey): the public part only. */
export interface PlatformOpsKeyView {
  readonly name: 'platformOpsKey';
  readonly key_id: string;
  readonly public_key: string;
  readonly created_at: string;
}

/** RotatePlatformOpsKey's answer: the new key, or why none (a passkey proof's refusal, a request_id another method used). */
export type RotatePlatformOpsKeyOutcome =
  | { readonly ok: true; readonly key: PlatformOpsKeyView }
  | { readonly ok: false; readonly code: ProofRefusal | 'passkey_required' | 'request_id_reused' };

/** The passkey RPCs' answers (passkeys.ts): the wire JSON of the method's output, or a closed refusal code. */
export type StartRegistrationOutcome = PasskeyOutcome<{ readonly options: CreationOptions }>;

export type FinishRegistrationOutcome = PasskeyOutcome<{ readonly passkey: PasskeyView }>;

export type StartAssertionOutcome = PasskeyOutcome<{ readonly options: RequestOptions }>;

export type VerifyAssertionOutcome = PasskeyOutcome<{ readonly proof: ProofView }>;

export type RemovePasskeyOutcome = PasskeyOutcome<{ readonly status: PasskeyStatusView }>;

/** The usage windows' owner writes (AddUsageWindow, EndUsageWindow): the method output's wire JSON text, or a refusal. */
export type UsageWindowOutcome =
  | { readonly ok: true; readonly body: string }
  | { readonly ok: false; readonly code: 'invalid_window' | 'window_limit' | 'window_not_found' | 'request_id_reused' };

export class HomeState extends HomeTick {
  // ---- RPC ----------------------------------------------------------------------------------------

  /** Private MCP read: the same cached Home projection, with immutable episode creation cursors. */
  readHome(after: number, at: number | null = null): Promise<ReadHomeResponse> {
    return this.serialize(() => {
      this.refuseWhileRestoring();
      if (!Number.isInteger(after) || after < 0 || after > 2_147_483_647) throw new Error('invalid_input');
      const home = this.buildView('home', at ?? Date.now(), false) as HomeView;
      const response: ReadHomeResponse = {
        generated_at: home.generated_at,
        build: home.build,
        rev: home.rev,
        refresh: home.refresh,
        entries: home.entries,
        ...this.attentionState.poll(after),
        control_unavailable_count: home.attention.control_unavailable_count ?? 0,
      };
      return toWire(ReadHomeResponseSchema, fromWire(ReadHomeResponseSchema, response).message);
    });
  }

  /** Private MCP read: one entry's last stored status, as the ops view shows it (no app call); app null if none. */
  readAppStatus(entry: string, at: number | null = null): Promise<ReadAppStatusResponse> {
    return this.serialize(() => {
      this.refuseWhileRestoring();
      const apps = appDetails(this.statusDocs(), this.registry);
      const response: ReadAppStatusResponse = {
        generated_at: iso(at ?? Date.now()),
        build: buildSha(this.env),
        app: apps.find((app) => app.entry === entry) ?? null,
        entries: apps.map((app) => app.entry),
      };
      return toWire(ReadAppStatusResponseSchema, fromWire(ReadAppStatusResponseSchema, response).message);
    });
  }

  /**
   * OpsAgentApi's call (ops-agent.ts): `method` of dashboard.ops.v1 for the connection its binding's props name, the
   * input checked there; refused while a restore is unfinished (ops-calls.ts). The answer is its wire JSON's text.
   */
  opsCall(role: OpsRole, method: OpsMethod, input: unknown, at: number | null = null): Promise<string> {
    return this.serialize(async () => {
      this.refuseWhileRestoring();
      return JSON.stringify(await this.calls.call(role, method, input, at ?? Date.now()));
    });
  }

  /** OpsReportApi's report (ops-report.ts) of the app its binding's props name, one the loaded policy reserves; its answer's text. */
  opsReport(app: string, input: unknown, at: number | null = null): Promise<string> {
    return this.serialize(() => {
      this.refuseWhileRestoring();
      return JSON.stringify(this.calls.report(app, input as Parameters<OpsCalls['report']>[1], at ?? Date.now()));
    });
  }

  /**
   * Private service-binding read: current cached Usage projection and the exhaustion forecasts the last tick computed
   * today (never triggers GraphQL).
   */
  readUsage(at: number | null = null): Promise<ReadUsageResponse> {
    return this.serialize(() => {
      this.refuseWhileRestoring();
      const now = at ?? Date.now();
      this.readCache = new Map();
      try {
        const raw = this.usageView(now);
        const usage: Usage = {
          ...raw,
          rows: withBreakdownResources(raw.rows, this.registry),
          ...(raw.alternate_rows === undefined
            ? {}
            : { alternate_rows: withBreakdownResources(raw.alternate_rows, this.registry) }),
        };
        const forecasts = forecastsView(this.todaysForecast(now)?.forecasts ?? []);
        return toWire(ReadUsageResponseSchema, fromWire(ReadUsageResponseSchema, { usage, forecasts }).message);
      } finally {
        this.readCache = null;
      }
    });
  }

  /**
   * One cron tick at `scheduledTime` (§5): status and probes, usage, drift, GitHub Actions, the CI and infrastructure
   * merges, guard, canary, digest, cleanup. It arms a lost Alarm again (the backup's, a restore's or the queue's), and one
   * armed later than a run waiting in the queue, a second copy due (the first after the release that bound it) or a
   * restore drill due (the first after the first backup), never runs the queue, calls R2 or copies itself, and does
   * nothing while a restore is unfinished.
   */
  tick(scheduledTime: number): Promise<{ ran: boolean }> {
    return this.serialize(async () => {
      const armed = await this.ctx.storage.getAlarm();
      if (armed === null || Math.min(this.queue.nextDue(), this.secondCopyDue(), this.drillDue(Date.now())) < armed)
        await this.scheduleAlarm();
      if (restoreUnfinished(this.ctx.storage)) {
        console.log(JSON.stringify({ event: 'tick', ran: false, restore: 'unfinished' }));
        return { ran: false };
      }
      const now = scheduledTime;
      const meta = this.doc<MetaDoc>('meta') ?? NO_META;
      if (meta.last_tick_scheduled !== null && Math.abs(now - meta.last_tick_scheduled) < TICK_DEDUP_MS) {
        console.log(JSON.stringify({ event: 'tick', ran: false }));
        return { ran: false };
      }
      const started = Date.now();
      // status() at most every 10 minutes per app (OPS_LIMITS.statusMinIntervalSeconds), counting the
      // polls of owner refreshes and manual canary starts: a recent answer stands in for this tick's.
      const due = OPS_APPS.filter((app) => statusDue(this.statusDoc(app), now));
      const [polled, probes] = await Promise.all([this.pollStatuses(now, due), this.pollProbes(now)]);
      const observed = perApp<OpsStatus | null>(() => null);
      for (const app of OPS_APPS) {
        const doc = this.statusDoc(app);
        observed[app] = due.includes(app) ? polled[app] : doc.ok === true ? doc.status : null;
      }
      const usage = await this.pollUsage(now);
      this.refreshForecast(now);
      const drift = await this.runDrift(now).catch(() => {
        // Never expected (every remote failure is a code); the rest of the tick must still run.
        console.log(JSON.stringify({ event: 'drift', outcome: 'exception' }));
        return { outcome: 'exception', calls: 0 };
      });
      const actions = await this.readActions(now);
      const infraChanges = await this.readChanges(now);
      const layout = await this.readLayout(now);
      const ledger = await this.readLedger(now);
      const guard = await this.runGuard(now, observed);
      const canary = await this.runCanary(now, true);
      const digest = this.runDigest(now, now);
      this.ctx.storage.sql.exec('DELETE FROM canary_runs WHERE created_at < ?', now - CANARY_RETENTION_MS);
      this.dropOrphanProbes();
      this.putDoc('meta', { ...meta, last_tick_at: now, last_tick_scheduled: now, rev: (meta.rev ?? 0) + 1 }, now);
      console.log(
        JSON.stringify({
          event: 'tick',
          ran: true,
          duration_ms: Date.now() - started,
          status: Object.fromEntries(
            OPS_APPS.map((app) => [app, !due.includes(app) ? 'recent' : observed[app] === null ? 'failed' : 'ok']),
          ),
          probes,
          usage: usage ?? 'ok',
          drift: drift.outcome,
          drift_calls: drift.calls,
          actions,
          infra_changes: infraChanges,
          repo_layout: layout,
          release_ledger: ledger,
          guard: guard.desired.level,
          guard_calls: guard.calls,
          canary: canary,
          items: digest.items,
        }),
      );
      return { ran: true };
    });
  }

  /**
   * A view of the owner API (GetHomeView, ...; docs/design-v2.md §5): built from the tables and serialized here, with
   * ETag `"<rev>-<hash>"` (views.ts); `body: null` when `ifNoneMatch` names it (the Worker answers
   * 304). `refresh` only for home (due statuses and probes) and cloudflare (GraphQL), each scope at most
   * once per minute; statuses keep their 10 minutes, probes PROBE_MIN_INTERVAL_SECONDS.
   *
   * `at`, here and on the other API methods: the request's instant when the Worker pins one (DEV_NOW
   * under the loopback dev bypass, http.ts authenticate); null, always in production, reads Date.now().
   */
  async view(view: ViewId, refresh: boolean, ifNoneMatch: string | null, at: number | null = null): Promise<ViewBody> {
    // A refresh writes observations and building a view records attention occurrences: neither while a restore fills
    // the tables. A refresh waits its turn, maybe behind a RestoreBackup that starts one, so each checks right before.
    const refreshed =
      refresh && (view === 'home' || view === 'cloudflare')
        ? await this.serialize(() => {
            this.refuseWhileRestoring();
            return this.refreshScope(view, at ?? Date.now());
          })
        : false;
    this.refuseWhileRestoring();
    const now = at ?? Date.now();
    this.rowsRead = 0;
    const result = serializeView(this.buildView(view, now, refreshed), ifNoneMatch);
    console.log(
      JSON.stringify({
        event: 'v2_view',
        view,
        refreshed,
        status: result.body === null ? 304 : 200,
        bytes: result.bytes,
        over_budget: result.bytes > viewBodyBudget(view, this.registry),
        rows_read: this.rowsRead,
      }),
    );
    return { etag: result.etag, body: result.body };
  }

  /**
   * Rows the last v2 view build read (workerd tests: stays within viewRowsRead). Diagnostic only; the
   * Worker never calls it.
   */
  lastRowsRead(): number {
    return this.rowsRead;
  }

  /**
   * RunCanary: a manual run with its first start attempt; later steps happen on ticks. With a `requestId` already
   * answered (AIP-155), the first answer again.
   */
  startCanary(at: number | null = null, requestId: string | null = null): Promise<StartCanaryOutcome> {
    return this.serialize(async (): Promise<StartCanaryOutcome> => {
      this.refuseWhileRestoring();
      const now = at ?? Date.now();
      const replay = this.replay(requestId, 'run_canary', now);
      if (replay === 'reused') return { ok: false, code: 'request_id_reused' };
      if (replay !== null) return { ok: true, run: replay as CanaryRun };
      // Switched off: refused before anything is read or called.
      if (!canaryEnabled(this.env)) return { ok: false, code: 'canary_disabled' };
      if (this.activeRun() !== null) return { ok: false, code: 'canary_active' };
      if (this.manualCount(utcDay(now)) >= CANARY_MANUAL_PER_DAY) return { ok: false, code: 'canary_limit' };
      const stale = OPS_APPS.filter((app) => statusDue(this.statusDoc(app), now));
      if (stale.length > 0) await this.pollStatuses(now, stale);
      // Run IDs have one-second resolution and Mail Hero is idempotent per run_id: never reuse one.
      let runId = manualRunId(now);
      for (let k = 1; this.runExists(runId); k++) runId = manualRunId(now + k * 1000);
      const run = await this.advance(newRun(runId, 'manual', now), now);
      this.saveRun(run);
      this.bumpRev(now);
      console.log(JSON.stringify({ event: 'canary_manual', phase: run.phase, outcome: run.outcome, code: run.code }));
      const view = runView(run);
      this.remember(requestId, 'run_canary', view, now);
      return { ok: true, run: view };
    });
  }

  /**
   * OverrideGuard for one app: force shed for 24 h, or clear and suppress the automatic shed until 00:00 UTC, which
   * relaxes the guard and takes the owner's passkey proof for exactly that app (purpose `guard_clear`), spent after
   * every other check. With a `requestId` already answered (AIP-155), the first answer again.
   */
  setGuardOverride(
    app: OpsApp,
    level: GuardLevel,
    at: number | null = null,
    requestId: string | null = null,
    proof = '',
  ): Promise<GuardOverrideOutcome> {
    return this.serialize(async (): Promise<GuardOverrideOutcome> => {
      this.refuseWhileRestoring();
      const now = at ?? Date.now();
      const inputKey = JSON.stringify([app, level]);
      const replay = this.replay(requestId, 'override_guard', now, inputKey);
      if (replay === 'reused') return { ok: false, code: 'request_id_reused' };
      if (replay !== null) return { ok: true, guard: replay as GuardView };
      // A listed app whose status has been seen with the capability: otherwise no setGuard could carry the override.
      if (!this.canGuard(app) || this.statusDoc(app).status === null) return { ok: false, code: 'guard_unavailable' };
      if (level === 'normal') {
        const denied = await this.proofDenied(proof, { kind: 'guard_clear', app }, now);
        if (denied !== null) return { ok: false, code: denied };
      }
      // A shed the queue set (op-queue.ts) that this override replaces is no longer a change in effect.
      const replaced = this.doc<GuardOverrideDoc>(`guard_override:${app}`)?.run_id;
      if (replaced !== undefined) this.queue.ledger.markUndone(replaced, now);
      this.putDoc(`guard_override:${app}`, ownerOverride(level, now), now);
      const calls = await this.applyGuard(
        now,
        perApp((id) => this.statusDoc(id).status?.guard ?? null),
        app,
      );
      this.runDigest(now, (this.doc<MetaDoc>('meta') ?? NO_META).last_tick_at);
      this.bumpRev(now);
      console.log(JSON.stringify({ event: 'guard_override', level, guard_calls: calls }));
      const guard = this.guardView(now);
      this.remember(requestId, 'override_guard', guard, now, inputKey);
      return { ok: true, guard };
    });
  }

  /**
   * SwitchQuotaPlan: persists the active billing plan (`free` or `paid`) and optional renewal anchor day,
   * re-evaluates automatic guard & digest against the selected plan's allowances, and answers the updated CloudflareView.
   * Either plan changes what the guard sheds, so it takes the owner's passkey proof for exactly that plan (purpose
   * `quota_plan`). The request log keeps only that the switch happened, never the view (some 30 KB: two would not fit
   * the log's document); a repeated request answers the view as it is now.
   */
  switchQuotaPlan(
    plan: QuotaPlan,
    at: number | null = null,
    requestId: string | null = null,
    billingAnchorDay: number | null = null,
    proof = '',
  ): Promise<SwitchQuotaPlanOutcome> {
    return this.serialize(async (): Promise<SwitchQuotaPlanOutcome> => {
      this.refuseWhileRestoring();
      const now = at ?? Date.now();
      const inputKey = JSON.stringify([plan, billingAnchorDay]);
      const replay = this.replay(requestId, 'switch_quota_plan', now, inputKey);
      if (replay === 'reused') return { ok: false, code: 'request_id_reused' };
      if (replay !== null) return { ok: true, ...this.cloudflareAnswer(now) };
      const denied = await this.proofDenied(proof, { kind: 'quota_plan', value: plan }, now);
      if (denied !== null) return { ok: false, code: denied };
      const meta = this.doc<MetaDoc>('meta') ?? NO_META;
      this.putDoc(
        'meta',
        {
          ...meta,
          quota_plan: plan,
          ...(billingAnchorDay === null ? {} : { billing_anchor_day: billingAnchorDay }),
          rev: (meta.rev ?? 0) + 1,
        },
        now,
      );
      const guard = await this.runGuard(
        now,
        perApp((app) => this.statusDoc(app).status),
      );
      this.refreshForecast(now);
      this.runDigest(now, meta.last_tick_at);
      console.log(JSON.stringify({ event: 'quota_plan', plan, guard: guard.desired.level, guard_calls: guard.calls }));
      this.remember(requestId, 'switch_quota_plan', { plan }, now, inputKey);
      return { ok: true, ...this.cloudflareAnswer(now) };
    });
  }

  /** The Cloudflare view at `now` as SwitchQuotaPlan answers it. */
  private cloudflareAnswer(now: number): { readonly body: string; readonly etag: string } {
    const view = this.buildView('cloudflare', now, false) as CloudflareView;
    const serialized = serializeView(view, null);
    return { body: serialized.body ?? JSON.stringify(view), etag: serialized.etag };
  }

  /** Why the owner's passkey proof does not take `purpose` (null: it does, and is spent): none given, or its check. */
  private async proofDenied(proof: string, purpose: PasskeyPurpose, now: number): Promise<ProofCheckRefusal | null> {
    if (proof === '') return 'passkey_required';
    const checked = await this.passkeys.verifyProof(proof, purpose, now);
    return checked === 'ok' ? null : checked;
  }

  /** Persist uncertainty before dispatch: loss of the external response can never cause a second POST. */
  requestWebsiteSync(requestId: string, at: number | null = null): Promise<WebsiteSyncOutcome> {
    return this.serialize(() => {
      this.refuseWhileRestoring();
      return this.websiteRequest(requestId, at ?? Date.now());
    });
  }

  dismissAttention(
    name: string,
    etag: string,
    requestId: string,
    at: number | null = null,
  ): Promise<AttentionMutationOutcome> {
    return this.changeAttention(name, etag, requestId, true, at);
  }

  restoreAttention(
    name: string,
    etag: string,
    requestId: string,
    at: number | null = null,
  ): Promise<AttentionMutationOutcome> {
    return this.changeAttention(name, etag, requestId, false, at);
  }

  /** The change is published only by the next scheduled digest (its key includes the dispositions), never here. */
  private changeAttention(
    name: string,
    etag: string,
    requestId: string,
    dismiss: boolean,
    at: number | null,
  ): Promise<AttentionMutationOutcome> {
    return this.serialize((): AttentionMutationOutcome => {
      this.refuseWhileRestoring();
      const now = at ?? Date.now(),
        method = dismiss ? 'dismiss_attention' : 'restore_attention';
      const inputKey = JSON.stringify([name, etag]);
      const replay = this.replay(requestId, method, now, inputKey);
      if (replay === 'reused') return { ok: false, code: 'request_id_reused' };
      if (replay !== null) return { ok: true, item: replay as AttentionItem };
      this.projectAttention(now);
      const item = this.attentionState.change(name, etag, dismiss, now);
      if (item === null) return { ok: false, code: 'attention_changed' };
      this.bumpRev(now);
      this.remember(requestId, method, item, now, inputKey);
      return { ok: true, item };
    });
  }

  // ---- passkeys (passkeys.ts; docs/design.md "Passkeys") ------------------------------------------

  /**
   * GetPasskeyStatus and the passkey ceremonies, each serialized like every owner write (a ceremony's steps read and
   * write the passkey tables in turn) and refused while a restore is unfinished. Every answer is the wire JSON of the
   * method's output or a closed refusal code; nothing is logged.
   */
  passkeyStatus(at: number | null = null): Promise<PasskeyStatusView> {
    return this.serialize(() => {
      this.refuseWhileRestoring();
      return this.passkeys.status(at ?? Date.now());
    });
  }

  startPasskeyRegistration(proof = '', at: number | null = null): Promise<StartRegistrationOutcome> {
    return this.serialize(() => {
      this.refuseWhileRestoring();
      return this.passkeys.startRegistration(at ?? Date.now(), proof);
    });
  }

  finishPasskeyRegistration(input: RegistrationInput, at: number | null = null): Promise<FinishRegistrationOutcome> {
    return this.serialize(() => {
      this.refuseWhileRestoring();
      return this.passkeys.finishRegistration(input, at ?? Date.now());
    });
  }

  startPasskeyAssertion(purpose: unknown, at: number | null = null): Promise<StartAssertionOutcome> {
    return this.serialize(() => {
      this.refuseWhileRestoring();
      return this.passkeys.startAssertion(purpose, at ?? Date.now());
    });
  }

  verifyPasskeyAssertion(input: AssertionInput, at: number | null = null): Promise<VerifyAssertionOutcome> {
    return this.serialize(() => {
      this.refuseWhileRestoring();
      return this.passkeys.verifyAssertion(input, at ?? Date.now());
    });
  }

  removePasskey(name: string, proof: string, at: number | null = null): Promise<RemovePasskeyOutcome> {
    return this.serialize(() => {
      this.refuseWhileRestoring();
      return this.passkeys.remove(name, proof, at ?? Date.now());
    });
  }

  // ---- the inbox's pages (ops-home.ts; docs/design.md "Home's pages") ------------------------------

  /**
   * The owner API's inbox methods, each serialized like every owner write and refused while a restore is unfinished.
   * Every answer is the wire JSON of the method's output or the guardrails' closed refusal code.
   */
  opsInbox(at: number | null = null): Promise<unknown> {
    return this.serialize(() => {
      this.refuseWhileRestoring();
      return this.home.inbox(at ?? Date.now());
    });
  }

  opsItems(state: string | undefined, pageSize: number, pageToken: string): Promise<HomeAnswer<unknown>> {
    return this.serialize(() => {
      this.refuseWhileRestoring();
      return this.home.list(state, pageSize, pageToken);
    });
  }

  opsItem(name: string, at: number | null = null): Promise<HomeAnswer<unknown>> {
    return this.serialize(() => {
      this.refuseWhileRestoring();
      return this.home.item(name, at ?? Date.now());
    });
  }

  appRecord(name: string, at: number | null = null): Promise<HomeAnswer<unknown>> {
    return this.serialize(() => {
      this.refuseWhileRestoring();
      return this.home.record(name, at ?? Date.now());
    });
  }

  decideOpsItem(input: HomeDecision, at: number | null = null): Promise<HomeAnswer<unknown>> {
    return this.serialize(() => {
      this.refuseWhileRestoring();
      return this.home.decide(input, at ?? Date.now());
    });
  }

  setOpsSwitch(
    name: string,
    value: string,
    proof: string | undefined,
    requestId: string,
    at: number | null = null,
  ): Promise<HomeAnswer<unknown>> {
    return this.serialize(() => {
      this.refuseWhileRestoring();
      return this.home.setSwitch(name, value, proof, requestId, at ?? Date.now());
    });
  }

  undoOpsChange(
    name: string,
    proof: string | undefined,
    requestId: string,
    at: number | null = null,
  ): Promise<HomeAnswer<unknown>> {
    return this.serialize(() => {
      this.refuseWhileRestoring();
      return this.home.undo(name, proof, requestId, at ?? Date.now());
    });
  }

  clearOpsIncident(
    name: string,
    proof: string | undefined,
    requestId: string,
    at: number | null = null,
  ): Promise<HomeAnswer<unknown>> {
    return this.serialize(() => {
      this.refuseWhileRestoring();
      return this.home.clear(name, proof, requestId, at ?? Date.now());
    });
  }

  // ---- the usage history (usage-history.ts; docs/design.md §20) ---------------------------------

  /**
   * GetUsageHistory: `line`'s complete days of the last `days` UTC days and today so far, the first day held, the
   * windows kept, and today's forecasts and anomalies; the wire JSON text. Reads HomeState's tables only.
   */
  usageHistoryView(line: QuotaLine, days: number, at: number | null = null): Promise<string> {
    return this.serialize(() => {
      this.refuseWhileRestoring();
      const now = at ?? Date.now();
      const history = this.usageHistory.history(line, days, this.doc<UsageDoc>('usage') ?? NO_USAGE, now);
      const forecast = this.todaysForecast(now);
      const value = {
        name: 'usageHistory',
        generated_at: iso(now),
        quota: line,
        days: history.days,
        first_day: history.first_day,
        windows: history.windows,
        forecasts: forecastsView(forecast?.forecasts ?? []),
        anomalies: forecast?.anomalies ?? [],
        forecast_at: isoOrNull(forecast?.at),
        plan: this.activePlan(),
      };
      return JSON.stringify(toWire(UsageHistorySchema, fromWire(UsageHistorySchema, value).message));
    });
  }

  /**
   * AddUsageWindow: the owner's window of expected usage (usage-history.ts windowValid), then the forecasts and the
   * digest judged again. A request_id already answered answers the first answer (AIP-155).
   */
  addUsageWindow(ask: WindowAsk, requestId: string, at: number | null = null): Promise<UsageWindowOutcome> {
    return this.serialize((): UsageWindowOutcome => {
      this.refuseWhileRestoring();
      const now = at ?? Date.now();
      const inputKey = JSON.stringify([ask.quota, ask.starts_at, ask.ends_at, ask.extra]);
      const replay = this.replay(requestId, 'add_usage_window', now, inputKey);
      if (replay === 'reused') return { ok: false, code: 'request_id_reused' };
      if (replay !== null) return { ok: true, body: replay as string };
      if (!windowValid(ask, now)) return { ok: false, code: 'invalid_window' };
      const added = this.usageHistory.add(
        { id: `w-${crypto.randomUUID()}`, ...ask, via: 'owner_home', run_id: null, created_at: now },
        now,
      );
      if (!added.ok) return { ok: false, code: added.code };
      this.usageChanged(now);
      const body = JSON.stringify(
        toWire(
          AddUsageWindowResponseSchema,
          fromWire(AddUsageWindowResponseSchema, { window: windowView(added.window, now) }).message,
        ),
      );
      this.remember(requestId, 'add_usage_window', body, now, inputKey);
      return { ok: true, body };
    });
  }

  /**
   * EndUsageWindow: ends an open window now, or removes one still to come; one an operation registered is then no longer
   * a change in effect. The forecasts and the digest judged again.
   */
  endUsageWindow(name: string, requestId: string, at: number | null = null): Promise<UsageWindowOutcome> {
    return this.serialize((): UsageWindowOutcome => {
      this.refuseWhileRestoring();
      const now = at ?? Date.now();
      const replay = this.replay(requestId, 'end_usage_window', now, name);
      if (replay === 'reused') return { ok: false, code: 'request_id_reused' };
      if (replay !== null) return { ok: true, body: replay as string };
      const id = name.startsWith(WINDOW_NAME_PREFIX) ? name.slice(WINDOW_NAME_PREFIX.length) : '';
      const before = this.usageHistory.get(id);
      const ended = this.usageHistory.end(id, now);
      if (!ended.ok) return { ok: false, code: 'window_not_found' };
      if (before?.run_id != null) this.queue.ledger.markUndone(before.run_id, now);
      this.usageChanged(now);
      const window = ended.window === null ? null : windowView(ended.window, now);
      const body = JSON.stringify(
        toWire(EndUsageWindowResponseSchema, fromWire(EndUsageWindowResponseSchema, { window }).message),
      );
      this.remember(requestId, 'end_usage_window', body, now, name);
      return { ok: true, body };
    });
  }

  // ---- backup and restore (backup.ts, restore.ts; docs/backup.md) -------------------------------

  /**
   * GetBackupStatus: the daily job, its second copy, its last verification and the last restore, from the object's own
   * state at `at` (the request's pinned instant, else now); answers while a restore runs.
   */
  backupStatus(at: number | null = null): BackupStatus {
    return backupStatusView(this.ctx.storage, this.env.HOME_BACKUPS, this.secondCopyFacts(), at ?? Date.now());
  }

  /**
   * GetBackupOverview (backup-overview.ts): Home's own backup and each ops_v1 entry's as its last status reported it,
   * in the registry's order. It reads one status document per ops-v1 app and the object's KV and calls nothing; refused
   * while a restore is unfinished, which fills those documents.
   */
  backupOverview(at: number | null = null): BackupOverview {
    this.refuseWhileRestoring();
    const now = at ?? Date.now();
    return backupOverview(
      this.registry,
      this.statusDocs(),
      backupStatusView(this.ctx.storage, this.env.HOME_BACKUPS, this.secondCopyFacts(), now, { restore: false }),
    );
  }

  /**
   * GetReleasesView (releases-view.ts): the production ledger, read first when its tree's last read is over
   * LEDGER_VIEW_FRESH_MS old (pollLedger with VIEW_BUDGET: the tree and each changed file, at most
   * RELEASES_CALLS_PER_VIEW requests), so the page shows what the branch says now and not the tick's slower read. Refused
   * while a restore is unfinished, one that started during the read too: its write would take a restored row's place.
   */
  async releasesView(at: number | null = null): Promise<ReleasesView> {
    this.refuseWhileRestoring();
    const now = at ?? Date.now();
    const raw = this.doc<unknown>('release_ledger');
    const result = await pollLedger(this.env, storedLedger(raw), now, undefined, VIEW_BUDGET);
    this.refuseWhileRestoring();
    if (JSON.stringify(result.doc) !== JSON.stringify(raw)) this.putDoc('release_ledger', result.doc, now);
    const config = actionsConfig(this.env);
    return releasesView(result.doc, config?.repository ?? null, now, {
      releaseUnits: this.releaseUnits,
      privateWorkflows: this.privateWorkflows,
    });
  }

  /**
   * RestoreBackup: starts (or resumes) the restore of `backup` (empty: the newest) into this store, only while it holds
   * no row; the Alarm then runs it a step at a time. Serialized: no tick or write runs while it reads the manifest.
   */
  restoreBackup(backup: string): Promise<RestoreBackupOutcome> {
    return this.serialize(async (): Promise<RestoreBackupOutcome> => {
      const started = await startRestore(this.ctx.storage, this.env.HOME_BACKUPS, backup, Date.now());
      if (!started.ok) return started;
      await this.ctx.storage.setAlarm(Date.now());
      return { ok: true, status: this.backupStatus() };
    });
  }

  /**
   * The monthly restore drill's scratch (restore.ts; docs/backup.md "Restore drill"), in the object named DRILL_OBJECT
   * only: starts (or resumes) a drill of the newest complete backup, restored by Home's own restore into this empty
   * object, and arms its Alarm, which runs the restore's steps and empties the object at the drill's end; null, or the
   * start's refusal. The main object calls it from its Alarm (drillStep); every other call is refused here while the
   * drill's state is kept (restoreUnfinished).
   */
  drillStart(): Promise<string | null> {
    return this.serialize(async () => {
      this.onlyDrillScratch();
      const now = Date.now();
      const refused = await startHomeDrill(this.ctx.storage, this.env.HOME_BACKUPS, now);
      if (refused === null) await this.ctx.storage.setAlarm(now);
      return refused;
    });
  }

  /** The drill's scratch only: its restore's state (with its verification once it ended), or null before a drill. */
  drillState(): Promise<RestoreState | null> {
    return this.serialize(() => {
      this.onlyDrillScratch();
      return restoreState(this.ctx.storage) ?? null;
    });
  }

  /** The main object's drill call (@ziyixi/backup-kit drillTick): start a drill in the scratch, or read it back. */
  private async drillStep(now: number): Promise<void> {
    const scratch = this.env.HOME.get(this.env.HOME.idFromName(DRILL_OBJECT));
    await drillTick(
      this.ctx.storage.kv,
      {
        drillStart: () => scratch.drillStart(),
        drillState: () => scratch.drillState(),
      },
      now,
      buildSha(this.env),
    );
  }

  // ---- the key of the VPS operations method (platform-ops-key.ts) ---------------------------------------------

  /**
   * GetPlatformOpsKey: the key's id and public key, for the owner to install on the VPS; the first read makes the key
   * (WebCrypto). Its private part never leaves this object.
   */
  platformOpsKey(at: number | null = null): Promise<PlatformOpsKeyView> {
    return this.serialize(async (): Promise<PlatformOpsKeyView> => {
      this.refuseWhileRestoring();
      const key = await this.platformKey.current(at ?? Date.now());
      return {
        name: 'platformOpsKey',
        key_id: key.key_id,
        public_key: key.public_key,
        created_at: iso(key.created_at),
      };
    });
  }

  /**
   * RotatePlatformOpsKey: a new key in place of the stored one, only with a proof of the owner's passkey for replacing
   * exactly that key (purpose `rotate_platform_ops_key` with its id), spent in the key's own transaction. A repeated
   * request_id answers the key the first request made.
   */
  rotatePlatformOpsKey(
    proof: string | undefined,
    requestId: string,
    at: number | null = null,
  ): Promise<RotatePlatformOpsKeyOutcome> {
    return this.serialize(async (): Promise<RotatePlatformOpsKeyOutcome> => {
      this.refuseWhileRestoring();
      const now = at ?? Date.now();
      const replay = this.replay(requestId, 'rotate_platform_ops_key', now);
      if (replay === 'reused') return { ok: false, code: 'request_id_reused' };
      if (replay !== null) return { ok: true, key: replay as PlatformOpsKeyView };
      const hash = proof === undefined ? null : await hashProof(proof);
      const rotated = await this.platformKey.rotate((keyId): ProofCheck | 'passkey_required' => {
        if (proof === undefined) return 'passkey_required';
        return hash === null
          ? 'proof_unknown'
          : this.passkeys.consumeProof(hash, { kind: 'rotate_platform_ops_key', key_id: keyId }, now);
      }, now);
      if (!rotated.ok) return rotated;
      const key: PlatformOpsKeyView = {
        name: 'platformOpsKey',
        key_id: rotated.key.key_id,
        public_key: rotated.key.public_key,
        created_at: iso(rotated.key.created_at),
      };
      this.remember(requestId, 'rotate_platform_ops_key', key, now);
      console.log(JSON.stringify({ event: 'platform_ops_key_rotated', key_id: key.key_id }));
      return { ok: true, key };
    });
  }

  /**
   * The Alarm runs the backup, its verification (backup-verify.ts), its second copy (second-copy.ts), its restore drill,
   * a restore and the operation queue, one bounded step per invocation, through the serialized chain, so it never
   * interleaves with a tick or a write; it arms itself for the next step, the next daily job or the next run due,
   * whichever comes first. The drill's scratch (DRILL_OBJECT) runs only the drill's restore steps. An object the Worker
   * no longer routes to (left behind by a restore into a new one, docs/backup.md) keeps its data and stays quiet.
   */
  override async alarm(): Promise<void> {
    if (!this.ctx.id.equals(this.env.HOME.idFromName(HOME_OBJECT))) {
      if (this.isDrillScratch()) {
        await this.serialize(async () => {
          const next = await restoreStep(this.ctx.storage, this.env.HOME_BACKUPS, Date.now());
          if (next !== null) await this.ctx.storage.setAlarm(next);
        });
      } else {
        await this.ctx.storage.deleteAlarm();
      }
      return;
    }
    await this.runAlarm(Date.now());
  }

  /** One Alarm at `now`, serialized (the workerd suite's probe runs it at pinned instants: test/stubs/home-queue-probe.js). */
  protected runAlarm(now: number): Promise<void> {
    return this.serialize(() => this.alarmStep(now));
  }

  /**
   * One Alarm's work: while a restore is unfinished only its step (the queue waits: nothing it would call may act on a
   * store being filled); else the retention, then a backup step when one is due, or else a step of its verification
   * when one is due (never while a backup job runs: backup-verify.ts verifyDue), or else a step of its second copy when
   * one is due (never while a backup job runs: second-copy.ts), or else the restore drill's call to its scratch when one
   * is due, or else the queue's step, so an invocation's calls are one of their bounds, never two.
   */
  private async alarmStep(now: number): Promise<void> {
    if (restoreUnfinished(this.ctx.storage)) {
      // Only the restore runs; a failed one waits for the owner to repeat RestoreBackup.
      const next = await restoreStep(this.ctx.storage, this.env.HOME_BACKUPS, now);
      if (next !== null) {
        await this.ctx.storage.setAlarm(next);
        return;
      }
    } else {
      // The inbox's, the guardrails' and the usage history's retention run before each step (items/store.ts,
      // guardrails/conditions.ts, usage-history.ts).
      this.inbox.prune(now);
      pruneGuardrails(this.ctx.storage.sql, this.policyState ?? POLICY_MISSING, now);
      this.usageHistory.prune(now);
      if (backupStatus(this.ctx.storage, this.env.HOME_BACKUPS).due <= now)
        await runBackup(this.ctx.storage, this.env.HOME_BACKUPS, now);
      else if (verifyDue(this.ctx.storage, this.env.HOME_BACKUPS) <= now)
        await runVerify(this.ctx.storage, this.env.HOME_BACKUPS, now);
      else if (this.secondCopyDue() <= now)
        await runSecondCopy(this.ctx.storage, this.env.HOME_BACKUPS, this.env.BACKUP_COPIES, now);
      else if (this.drillDue(now) <= now) await this.drillStep(now);
      else {
        const step = await this.queue.step(now);
        if (step.due > 0) console.log(JSON.stringify({ event: 'op_queue', ...step }));
      }
    }
    await this.scheduleAlarm();
  }

  /**
   * Arms the Alarm for the next backup, verification, second-copy, drill or restore step or the next run due, the only
   * work it does; without one, disarms it. While a restore is unfinished no run is due.
   */
  private async scheduleAlarm(): Promise<void> {
    const due =
      restoreDue(this.ctx.storage, Date.now()) ??
      Math.min(
        backupStatus(this.ctx.storage, this.env.HOME_BACKUPS).due,
        verifyDue(this.ctx.storage, this.env.HOME_BACKUPS),
        this.secondCopyDue(),
        this.drillDue(Date.now()),
        this.queue.nextDue(),
      );
    if (Number.isFinite(due)) await this.ctx.storage.setAlarm(Math.max(due, Date.now() + CONTINUE_MS));
    else await this.ctx.storage.deleteAlarm();
  }
}

/** A usage window's name (dashboard.ui.v1 UsageWindowName): the prefix and its id. */
const WINDOW_NAME_PREFIX = 'usageWindows/';
