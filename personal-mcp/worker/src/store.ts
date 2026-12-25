import { DurableObject } from 'cloudflare:workers';
import { createMcpHandler, ProtocolError, type McpServer } from '@modelcontextprotocol/server';
import { storeHost, type StoreHost } from '@ziyixi/backup-kit/store';
import { asciiLowerCase, withPrivateHeaders } from '@ziyixi/edge-auth';
import { opsError, type OpRunOutcome } from '@ziyixi/ops-kit';
import { authenticate } from './auth.ts';
import { connectionFor, type ConnectionRole, type OpsRole } from './connections.ts';
import { createOpsServer } from './ops-server.ts';
import {
  createAutomationServer,
  createServer,
  EVENT_NAMES,
  TEST_EVENT_NAME,
  WORK_EVENT_NAME,
  type EventName,
  type GateApi,
  type SubscribeParams,
  type UnsubscribeParams,
} from './server.ts';
import {
  baselineSource,
  pollSource,
  rebaselineSource,
  RESTORED,
  SOURCE_NAMES,
  type SourceEvent,
  type SourceName,
  type SourceState,
} from './events.ts';
import { withLimits } from './dependencies.ts';
import { STORE_OBJECT, type Env } from './env.ts';
import { postSigned, validateCallback, verifyCallback } from './webhook.ts';
import { buildOpsStatus } from './ops.ts';
import { activeShed, applyGuard, checkSpacing, type GuardRequest } from './guard.ts';
import { RpcStatusError } from '@ziyixi/proto/http-client';
import type * as opsWire from '@ziyixi/proto/ops/v1/ops_wire';
import { WorkStore, type WorkAttention } from './work-store.ts';
import { WATCH_POLL_INTERVAL_MS, WorkWatchSource } from './watch-events.ts';
import { backupJob } from './backup.ts';
import { OPERATION_TABLE } from './op-runs.ts';
import { NewsletterNotesStore, type NewsletterFeedback } from './newsletter-notes.ts';
import { RunReportStore } from './run-reports.ts';
import { AgentInboxStore } from './agent-inbox.ts';
import { ScheduleStore } from './schedules.ts';
import { AssistantStore } from './assistants.ts';
import { type Asked, askedByPage, askedOf, isOlder, refusalOf, type Refusal, serveOlder } from './requests.ts';
import { BUSY_TIMES_RETRY_MS, publishBusyTimes } from './busy-times.ts';
import { TaskTextStore } from './task-texts.ts';
import { TrialStore } from './trials.ts';
import type * as records from '@ziyixi/proto/assistant/records/v1/records_service_wire';
import { ActionNoticeStore, type PrivateActionSource, type PrivateActionSyncResult } from './private-actions.ts';
import {
  DRILL_OBJECT,
  drillRecord,
  drillTick,
  restore,
  restoreView,
  startRestore,
  startStoreDrill,
  storeDrillDue,
  type RestoreState,
} from './restore.ts';

type Subscription = {
  id: string;
  owner: string;
  name: EventName;
  arguments: string;
  url: string;
  secret: string;
  expires_at: number | null;
  verified_at: number;
};
type SourceRow = { name: SourceName; state: string; checked_at: number; error_code: string | null };
type Delivery = { subscription_id: string; event_id: string; body: string; attempts: number };
type SubscriptionRequest = {
  method: 'events/subscribe';
  phase: 'received' | 'accepted' | 'rejected';
  event_name?: EventName;
  ttl_ms?: number | null;
  delivery_mode?: 'webhook' | 'poll' | 'push';
  callback_hostname?: string;
  http_status?: number;
  rpc_code?: number;
  reason?: string;
};
const DEFAULT_LIFETIME_MS = 30 * 24 * 60 * 60_000;
const OWNER_RESTORE_PATH = '/owner/restore';
const RETRY_MS = [60_000, 300_000];
const SOURCE_INTERVAL_MS = 60_000;
/** The Alarm never comes sooner than this after the last one. */
const WAKE_MS = 1000;

export class SubscriptionStore extends DurableObject<Env> implements GateApi {
  readonly work: WorkStore;
  readonly actions: ActionNoticeStore;
  readonly newsletter: NewsletterNotesStore;
  readonly runReports: RunReportStore;
  readonly inbox: AgentInboxStore;
  readonly schedules: ScheduleStore;
  readonly assistants: AssistantStore;
  readonly texts: TaskTextStore;
  readonly trials: TrialStore;
  private readonly workWatches: WorkWatchSource;
  /**
   * The daily backup (backup.ts), its check, its second copy, the runs of its operations (op-runs.ts) and the restore of
   * an empty store: until that is settled the store answers no request, and its Alarm does nothing else.
   */
  protected readonly backup: StoreHost;
  /** When the Alarm is to look at the list of busy times (busy-times.ts), besides whenever it rings. */
  private busyTimesAt = Infinity;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, withLimits(env));
    const hasTotals =
      ctx.storage.sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='delivery_totals'").toArray()
        .length > 0;
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS subscriptions (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, url TEXT NOT NULL, secret TEXT NOT NULL,
        expires_at INTEGER, verified_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS test_events (id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS step_batches (request_id TEXT PRIMARY KEY, input_hash TEXT NOT NULL, identities TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS own_changes (task_id TEXT PRIMARY KEY, etag TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS event_sources (name TEXT PRIMARY KEY, state TEXT NOT NULL, checked_at INTEGER NOT NULL, error_code TEXT);
      CREATE TABLE IF NOT EXISTS deliveries (
        subscription_id TEXT NOT NULL, event_id TEXT NOT NULL, body TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
        next_at INTEGER NOT NULL, accepted_at INTEGER, error_code TEXT,
        PRIMARY KEY(subscription_id, event_id)
      );
      CREATE INDEX IF NOT EXISTS pending_deliveries ON deliveries(state, next_at);
      CREATE TABLE IF NOT EXISTS delivery_totals (state TEXT PRIMARY KEY, count INTEGER NOT NULL);
    `);
    if (
      !ctx.storage.sql
        .exec<{ name: string }>('PRAGMA table_info(subscriptions)')
        .toArray()
        .some((column) => column.name === 'name')
    )
      ctx.storage.sql.exec("ALTER TABLE subscriptions ADD COLUMN name TEXT NOT NULL DEFAULT 'personal_cloud.test'");
    if (
      !ctx.storage.sql
        .exec<{ name: string }>('PRAGMA table_info(subscriptions)')
        .toArray()
        .some((column) => column.name === 'arguments')
    )
      ctx.storage.sql.exec("ALTER TABLE subscriptions ADD COLUMN arguments TEXT NOT NULL DEFAULT '{}'");
    if (!hasTotals)
      ctx.storage.sql.exec(`INSERT INTO delivery_totals SELECT state, count(*) FROM deliveries GROUP BY state`);
    ctx.storage.sql.exec(`
      CREATE TRIGGER IF NOT EXISTS delivery_insert AFTER INSERT ON deliveries BEGIN
        INSERT INTO delivery_totals VALUES (NEW.state, 1) ON CONFLICT(state) DO UPDATE SET count=count+1;
      END;
      CREATE TRIGGER IF NOT EXISTS delivery_delete AFTER DELETE ON deliveries BEGIN
        UPDATE delivery_totals SET count=count-1 WHERE state=OLD.state;
      END;
      CREATE TRIGGER IF NOT EXISTS delivery_state AFTER UPDATE OF state ON deliveries WHEN OLD.state<>NEW.state BEGIN
        UPDATE delivery_totals SET count=count-1 WHERE state=OLD.state;
        INSERT INTO delivery_totals VALUES (NEW.state, 1) ON CONFLICT(state) DO UPDATE SET count=count+1;
      END;
    `);
    this.work = new WorkStore(ctx.storage, (attention) => {
      this.queueWorkNotice(attention);
    });
    this.actions = new ActionNoticeStore(ctx.storage);
    this.newsletter = new NewsletterNotesStore(ctx.storage);
    this.runReports = new RunReportStore(ctx.storage);
    this.inbox = new AgentInboxStore(ctx.storage);
    this.schedules = new ScheduleStore(ctx.storage);
    this.assistants = new AssistantStore(ctx.storage);
    this.texts = new TaskTextStore(ctx.storage);
    this.trials = new TrialStore(ctx.storage);
    this.workWatches = new WorkWatchSource(ctx.storage, this.work, this.env);
    this.backup = storeHost(ctx.storage, {
      job: backupJob,
      restore,
      bucket: this.env.BACKUPS,
      copies: this.env.BACKUP_COPIES,
      operations: OPERATION_TABLE,
    });
    void ctx.blockConcurrencyWhile(async () => {
      await ctx.storage.delete('last_event_request');
      // A new object looks for its backup whoever reaches it first.
      if (this.serving() && this.waitsForBackup() && (await ctx.storage.getAlarm()) === null)
        await ctx.storage.setAlarm(Date.now());
    });
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    // The connection, and so the audience and the tools, follow from the host alone (connections.ts). The Worker
    // forwards only a connection's own paths; the object checks again.
    const connection = connectionFor(url, this.env);
    if (connection === null || !connection.paths.has(url.pathname)) return new Response('Not found', { status: 404 });
    const origin = request.headers.get('origin');
    const local = this.env.DEV_AUTH_BYPASS === 'true' && !request.headers.has('cf-ray') && url.hostname === '127.0.0.1';
    if (origin && origin !== `https://${connection.host}` && !local) return this.refuseOrigin(request, connection.role);
    const auth = await authenticate(request, this.env, connection.role);
    if (!auth.ok)
      return withPrivateHeaders(
        Response.json(
          { error: auth.failure },
          {
            status: ['not_configured', 'keys_unavailable'].includes(auth.failure) ? 503 : 401,
          },
        ),
      );
    if (url.pathname === OWNER_RESTORE_PATH) {
      if (auth.serviceToken !== undefined)
        return withPrivateHeaders(Response.json({ error: 'owner_required' }, { status: 403 }));
      return withPrivateHeaders(await this.ownerRestore(request));
    }
    // While the store waits for its backup it answers nothing else: no write, and no read of half a store.
    if (this.waitsForBackup())
      return withPrivateHeaders(
        Response.json({ error: 'restore_unfinished' }, { status: 503, headers: { 'retry-after': '60' } }),
      );
    const asked = await askedOf(request.clone());
    const automation = auth.serviceToken !== undefined;
    if (!automation) this.assistants.seen(connection.role, asked.client, Date.now());
    const response = await this.serve(request, asked, connection.role, automation);
    // A GET or DELETE is an older client asking for a session, which no connection keeps: it goes on without one.
    if (request.method === 'POST') await this.noteRefusal(asked, connection.role, response);
    return withPrivateHeaders(response);
  }

  private serve(request: Request, asked: Asked, role: ConnectionRole, automation: boolean): Promise<Response> {
    if (role !== 'main') return this.serveOps(request, role);
    return automation ? this.serveAutomation(request) : this.serveMcp(request, asked);
  }

  /**
   * A page of another host is refused whoever asks. That is kept only when the browser it runs in is let in by Access, and
   * without a word from the request's body: any page could send one, and an assistant reads the record.
   */
  private async refuseOrigin(request: Request, role: ConnectionRole): Promise<Response> {
    const response = new Response('Forbidden origin', { status: 403 });
    const known = request.method === 'POST' && (await authenticate(request, this.env, role)).ok;
    if (known && !this.waitsForBackup()) await this.noteRefusal(askedByPage(request), role, response);
    return response;
  }

  private async noteRefusal(asked: Asked, role: ConnectionRole, response: Response): Promise<void> {
    const refusal = await refusalOf(asked, role, response, Date.now());
    if (refusal !== null) await this.ctx.storage.put('last_refused_request', refusal);
  }

  /**
   * The main connection's MCP request; a subscription attempt is recorded. Clients older than 2026-07-28 are served as
   * well (requests.ts), with the same tools: the parts of an assistant's product do not all move to a new protocol at
   * once. The other connections and the automation stay on the newest one alone.
   */
  private async serveMcp(request: Request, asked: Asked): Promise<Response> {
    const attempt = asked.method === 'events/subscribe' ? await this.recordSubscriptionRequest(request) : undefined;
    const server = () =>
      this.noteCalls(
        this.assistants.observe(createServer(this, this.env.BUILD_SHA ?? 'development', this.env), 'main'),
      );
    const handler = createMcpHandler(server, { legacy: 'reject', responseMode: 'auto' });
    try {
      const older = await isOlder(asked, request);
      const response = older ? await serveOlder(request, server()) : await handler.fetch(request);
      if (older && response.ok) await this.ctx.storage.put('last_older_protocol_at', Date.now());
      if (attempt) await this.recordSubscriptionResponse(attempt, response);
      return response;
    } catch (error) {
      if (attempt)
        await this.ctx.storage.put('last_subscription_request', {
          ...attempt,
          phase: 'rejected',
          reason: 'handler_failed',
        });
      throw error;
    } finally {
      await handler.close();
    }
  }

  /** What a tool call means for the store: its time, and when the Alarm is to ring next. */
  private noteCalls(server: McpServer): McpServer {
    server.server.use('tools/call', async (request, ctx, next) => {
      const name = String(request.params?.['name']);
      if (['work_report', 'work_context', 'work_list', 'work_get'].includes(name))
        await this.ctx.storage.setAlarm(Date.now() + 1000);
      try {
        return await next(request, ctx);
      } finally {
        await this.ctx.storage.put('last_tool_at', Date.now());
        // Every tool that can move one of the assistant's alarms is named so (busy-times.ts).
        if (name.startsWith('schedule_')) this.busyTimesAt = Date.now();
        await this.schedulePending();
      }
    });
    return server;
  }

  /** Narrow MCP endpoint for unattended automation service tokens on the main host. */
  private async serveAutomation(request: Request): Promise<Response> {
    const handler = createMcpHandler(() => this.assistants.observe(createAutomationServer(this, this.env), 'main'), {
      legacy: 'reject',
      responseMode: 'auto',
    });
    try {
      return await handler.fetch(request);
    } finally {
      await handler.close();
    }
  }

  /**
   * An operations connection: its own tool registry (ops-server.ts), without the main connection's subscription
   * diagnostics or Work alarm. Each connection counts successful tool calls separately.
   */
  private async serveOps(request: Request, role: OpsRole): Promise<Response> {
    const handler = createMcpHandler(() => this.assistants.observe(createOpsServer(role, this.env, this), role), {
      legacy: 'reject',
      responseMode: 'auto',
    });
    try {
      return await handler.fetch(request);
    } finally {
      await handler.close();
    }
  }

  /**
   * The owner's restore call (docs/backup.md), behind Access and the same assertion and Origin checks as /mcp: GET
   * answers the backup's and the restore's state; POST {"backup": "backups/<job start>/"} starts a restore of another
   * backup than the newest (which an empty name means) into this store when it is empty, or resumes an unfinished one.
   */
  private async ownerRestore(request: Request): Promise<Response> {
    if (request.method === 'GET') return Response.json(this.backupView());
    if (request.method !== 'POST')
      return Response.json({ error: 'method_not_allowed' }, { status: 405, headers: { allow: 'GET, POST' } });
    // A JSON body cannot come from a cross-site form; a cross-site script's Origin was refused above.
    if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json'))
      return Response.json({ error: 'json_required' }, { status: 415 });
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: 'invalid_json' }, { status: 400 });
    }
    const backup = typeof body === 'object' && body !== null && 'backup' in body ? body.backup : undefined;
    const { status, ...answer } = await startRestore(this.backup, this.ctx.storage, backup, Date.now());
    if (status === 202) await this.ctx.storage.setAlarm(Date.now());
    return Response.json(answer, { status });
  }

  private backupView() {
    const { backup, restoring, unrestored } = this.backup.report(Date.now());
    return { backup, restore: restoreView(restore.restoreState(this.ctx.storage)), restoring, unrestored };
  }

  /**
   * The monthly restore drill's scratch (restore.ts; docs/backup.md "Restore drill"), in the object named DRILL_OBJECT
   * only: starts (or resumes) a drill of the newest complete backup, restored by this store's own restore into this
   * empty object, and arms its Alarm, which runs the restore's steps and empties the object at the drill's end; null, or
   * the start's refusal. The store calls it from its Alarm (drillStep); the scratch answers no request.
   */
  async drillStart(): Promise<string | null> {
    this.onlyDrillScratch();
    const now = Date.now();
    const refused = await startStoreDrill(this.ctx.storage, this.env.BACKUPS, now);
    if (refused === null) await this.ctx.storage.setAlarm(now);
    return refused;
  }

  /** The drill's scratch only: its restore's state (with its verification once it ended), or null before a drill. */
  drillState(): RestoreState | null {
    this.onlyDrillScratch();
    return restore.restoreState(this.ctx.storage) ?? null;
  }

  /** Whether this is the drill's scratch object, not the store. */
  private isDrillScratch(): boolean {
    return this.ctx.id.equals(this.env.SUBSCRIPTIONS.idFromName(DRILL_OBJECT));
  }

  private onlyDrillScratch(): void {
    if (!this.isDrillScratch()) throw new Error('not_drill_scratch');
  }

  /** The store's drill call (@ziyixi/backup-kit drillTick): start a drill in the scratch, or read it back. */
  private async drillStep(now: number): Promise<void> {
    const scratch = this.env.SUBSCRIPTIONS.get(this.env.SUBSCRIPTIONS.idFromName(DRILL_OBJECT));
    await drillTick(
      this.ctx.storage.kv,
      {
        drillStart: () => scratch.drillStart(),
        drillState: () => scratch.drillState(),
      },
      now,
    );
  }

  /** The newsletter's edition through Todofy's relay (NewsletterBridge): refuses while the store waits for its backup. */
  putNewsletterEdition(input: unknown): { issue_date: string; stored: true } {
    if (this.waitsForBackup()) throw new Error('unavailable');
    return this.newsletter.putEdition(input);
  }

  /** The owner's active newsletter feedback for the newsletter's next selection (NewsletterBridge). */
  newsletterFeedback(): { feedback: NewsletterFeedback[] } {
    if (this.waitsForBackup()) throw new Error('unavailable');
    return { feedback: this.newsletter.activeFeedback() };
  }

  /** Reverse-bound source sync (PrivateActionBridge): refuses while the store waits for its backup. */
  syncPrivateAction(source: PrivateActionSource, input: unknown): PrivateActionSyncResult {
    if (this.waitsForBackup()) throw new Error('unavailable');
    return this.actions.sync(source, input);
  }

  /** The assistant's schedule registry for Home (AssistantRecords): refuses while the store waits for its backup. */
  readSchedules(): records.ReadSchedulesResponse {
    if (this.waitsForBackup()) throw new Error('unavailable');
    return this.schedules.view(Date.now());
  }

  /** The current text of a registered task, never the history or the other tasks. */
  readScheduleText(task: string): records.ReadScheduleTextResponse {
    if (this.waitsForBackup()) throw new Error('unavailable');
    const current = this.schedules.hasTask(task) ? this.texts.get(task) : null;
    return current === null ? { task } : { task, text: current.text };
  }

  private async recordSubscriptionRequest(request: Request): Promise<SubscriptionRequest> {
    let attempt: SubscriptionRequest = { method: 'events/subscribe', phase: 'received' };
    try {
      const body: unknown = await request.clone().json();
      if (
        typeof body === 'object' &&
        body !== null &&
        'params' in body &&
        typeof body.params === 'object' &&
        body.params !== null
      ) {
        const params = body.params as Record<string, unknown>;
        const delivery =
          typeof params.delivery === 'object' && params.delivery !== null
            ? (params.delivery as Record<string, unknown>)
            : {};
        attempt = {
          ...attempt,
          ...(EVENT_NAMES.includes(params.name as EventName) ? { event_name: params.name as EventName } : {}),
          ...(params.ttlMs === null || (typeof params.ttlMs === 'number' && Number.isFinite(params.ttlMs))
            ? { ttl_ms: params.ttlMs }
            : {}),
          ...(delivery.mode === 'webhook' || delivery.mode === 'poll' || delivery.mode === 'push'
            ? { delivery_mode: delivery.mode }
            : {}),
        };
        if (typeof delivery.url === 'string')
          attempt = { ...attempt, callback_hostname: new URL(delivery.url).hostname };
      }
    } catch {
      // Malformed input still reaches the SDK; diagnostics retain only the safe fields already extracted.
    }
    await this.ctx.storage.put('last_subscription_request', attempt);
    return attempt;
  }

  private async recordSubscriptionResponse(attempt: SubscriptionRequest, response: Response): Promise<void> {
    let result: SubscriptionRequest = {
      ...attempt,
      phase: 'rejected',
      http_status: response.status,
      reason: 'invalid_response',
    };
    try {
      const reply: unknown = await response.clone().json();
      if (typeof reply === 'object' && reply !== null) {
        if ('error' in reply && typeof reply.error === 'object' && reply.error !== null) {
          const error = reply.error as Record<string, unknown>;
          const data =
            typeof error.data === 'object' && error.data !== null ? (error.data as Record<string, unknown>) : {};
          const reason = [
            'callback_host_unapproved',
            'challenge_failed',
            'unreachable_or_timeout',
            'source_unavailable',
            'events_frozen',
          ].includes(String(data.reason))
            ? String(data.reason)
            : error.code === -32602
              ? 'invalid_params'
              : 'protocol_error';
          result = { ...result, reason, ...(typeof error.code === 'number' ? { rpc_code: error.code } : {}) };
        } else if (response.ok && 'result' in reply)
          result = { ...attempt, phase: 'accepted', http_status: response.status };
      }
    } catch {
      // Do not retain response text or exception details, which may contain callback credentials.
    }
    await this.ctx.storage.put('last_subscription_request', result);
    if (result.phase === 'accepted') await this.ctx.storage.put('last_subscription_at', Date.now());
  }

  async planSteps(
    requestId: string,
    input: string,
    count: number,
  ): Promise<readonly { taskId: string; requestId: string }[]> {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
    const inputHash = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    return this.ctx.storage.transactionSync(() => {
      const previous = this.ctx.storage.sql
        .exec<{ input_hash: string; identities: string }>(
          'SELECT input_hash, identities FROM step_batches WHERE request_id = ?',
          requestId,
        )
        .toArray()[0];
      if (previous) {
        if (previous.input_hash !== inputHash)
          throw new ProtocolError(-32602, 'Request ID already used for different Steps.');
        return JSON.parse(previous.identities) as { taskId: string; requestId: string }[];
      }
      const identities = Array.from({ length: count }, () => ({
        taskId: crypto.randomUUID(),
        requestId: crypto.randomUUID(),
      }));
      this.ctx.storage.sql.exec(
        'INSERT INTO step_batches VALUES (?, ?, ?)',
        requestId,
        inputHash,
        JSON.stringify(identities),
      );
      return identities;
    });
  }

  rememberTask(id: string, etag: string): Promise<void> {
    this.ctx.storage.sql.exec('INSERT OR REPLACE INTO own_changes VALUES (?, ?)', id, etag);
    return Promise.resolve();
  }

  private owner(): string {
    return asciiLowerCase(this.env.ACCESS_OWNER?.trim() ?? 'owner@example.org');
  }

  private async subscriptionId(params: UnsubscribeParams): Promise<string> {
    const args = params.arguments.work_id ? { work_id: params.arguments.work_id } : {};
    const identity = JSON.stringify([this.owner(), params.delivery.url, params.name, args]);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity));
    return `sub_${Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, '0')).join('')}`;
  }

  async subscribe(params: SubscribeParams) {
    if (this.env.EVENTS_FROZEN === 'true')
      throw new ProtocolError(-32000, 'Event subscriptions are frozen on this connection.', {
        reason: 'events_frozen',
      });
    if (params.arguments.work_id) this.work.get({ work_id: params.arguments.work_id });
    validateCallback(params.delivery.url, params.delivery.secret, this.env.CALLBACK_HOSTS);
    const id = await this.subscriptionId(params);
    const existing = this.ctx.storage.sql
      .exec<Subscription>('SELECT * FROM subscriptions WHERE id = ?', id)
      .toArray()[0];
    const now = Date.now();
    let verifiedAt = existing?.verified_at ?? 0;
    if (!existing || existing.secret !== params.delivery.secret || now - existing.verified_at > 600_000) {
      await verifyCallback({ id, url: params.delivery.url, secret: params.delivery.secret });
      verifiedAt = Date.now();
    }
    const expiresAt = params.ttlMs === null ? null : now + (params.ttlMs ?? DEFAULT_LIFETIME_MS);
    let baseline: SourceState | undefined;
    if (params.name === WORK_EVENT_NAME) {
      if (this.workWatches.hasLinks()) await this.workWatches.initialize();
      await this.ctx.storage.setAlarm(Date.now() + 1000);
    } else if (params.name !== TEST_EVENT_NAME && !this.activeSources().includes(params.name)) {
      const previous = this.source(params.name);
      try {
        baseline = await baselineSource(
          params.name,
          this.env,
          previous ? (JSON.parse(previous.state) as SourceState) : undefined,
        );
      } catch {
        throw new ProtocolError(
          -32000,
          'The event source is unavailable. Check its Home status before subscribing again.',
          { reason: 'source_unavailable' },
        );
      }
    }
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        `INSERT INTO subscriptions (id, owner, name, url, secret, expires_at, verified_at, arguments) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET secret=excluded.secret, expires_at=excluded.expires_at, verified_at=excluded.verified_at`,
        id,
        this.owner(),
        params.name,
        params.delivery.url,
        params.delivery.secret,
        expiresAt,
        verifiedAt,
        JSON.stringify(params.arguments),
      );
      if (baseline)
        this.ctx.storage.sql.exec(
          'INSERT OR REPLACE INTO event_sources VALUES (?, ?, ?, NULL)',
          params.name,
          JSON.stringify(baseline),
          now,
        );
      if (params.name === WORK_EVENT_NAME) this.queuePendingWork(params.arguments.work_id);
    });
    await this.schedulePending();
    return {
      id,
      refreshBefore: expiresAt === null ? null : new Date(expiresAt).toISOString(),
      cursor: null,
      truncated: false,
    };
  }

  async unsubscribe(params: UnsubscribeParams): Promise<Record<string, never>> {
    const id = await this.subscriptionId(params);
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec('DELETE FROM subscriptions WHERE id = ?', id);
      this.ctx.storage.sql.exec("DELETE FROM deliveries WHERE subscription_id = ? AND state <> 'accepted'", id);
    });
    await this.schedulePending();
    return {};
  }

  async status() {
    const now = Date.now();
    const active = this.ctx.storage.sql
      .exec<{ count: number }>(
        'SELECT count(*) AS count FROM subscriptions WHERE owner = ? AND (expires_at IS NULL OR expires_at > ?)',
        this.owner(),
        now,
      )
      .one().count;
    const counts = this.ctx.storage.sql
      .exec<{ state: string; count: number }>('SELECT state, count FROM delivery_totals')
      .toArray();
    const last =
      this.ctx.storage.sql
        .exec<{
          event_id: string;
          state: string;
          attempts: number;
          accepted_at: number | null;
          error_code: string | null;
          event_at: string;
        }>(
          "SELECT event_id, state, attempts, accepted_at, error_code, json_extract(body, '$.timestamp') AS event_at FROM deliveries ORDER BY rowid DESC LIMIT 1",
        )
        .toArray()[0] ?? null;
    const sources = this.activeSources().map((name) => {
      const row = this.source(name);
      return {
        name,
        checked_at: row?.checked_at ?? null,
        error_code: row?.error_code ?? (row ? null : 'source_state_missing'),
      };
    });
    const work = this.ctx.storage.sql
      .exec<{ open: number; waiting: number; pending_reports: number }>(
        `SELECT
      count(*) AS open, coalesce(sum(state='waiting'),0) AS waiting,
      (SELECT count(*) FROM work_entries e JOIN work w ON w.id=e.work_id WHERE w.state IN ('active','waiting')
        AND e.report_id IS NOT NULL AND e.seq>w.handled_through_report_seq) AS pending_reports
      FROM work WHERE state IN ('active','waiting')`,
      )
      .one();
    const { verify, copy } = this.backup.report();
    return {
      stage: 'work_memory',
      build_sha: this.env.BUILD_SHA ?? 'development',
      subscriptions: active,
      deliveries: Object.fromEntries(counts.map((row) => [row.state, row.count])),
      last_delivery: last,
      sources: [...sources, ...(this.workWatches.hasLinks() ? [this.workWatches.status()] : [])],
      work: { open: work.open, waiting: work.waiting, pending_reports: work.pending_reports },
      last_tool_at: (await this.ctx.storage.get<number>('last_tool_at')) ?? null,
      last_older_protocol_at: (await this.ctx.storage.get<number>('last_older_protocol_at')) ?? null,
      last_refused_request: (await this.ctx.storage.get<Refusal>('last_refused_request')) ?? null,
      last_subscription_at: (await this.ctx.storage.get<number>('last_subscription_at')) ?? null,
      last_subscription_request: (await this.ctx.storage.get<SubscriptionRequest>('last_subscription_request')) ?? null,
      ...this.backupView(),
      drill: drillRecord(this.ctx.storage.kv),
      verify,
      second_copy: copy,
      guard: activeShed(this.ctx.storage.kv, now),
      meaning: 'accepted means the client received the webhook; it does not prove the assistant finished its work.',
    };
  }

  /**
   * Also the one write ops-v1 allows: Home's tick re-arms a lost Alarm, or brings it forward (never later) to a due
   * backup; the first one after the release that bound the bucket starts this way.
   */
  async getOpsStatus() {
    const status = await this.status();
    if (this.serving()) {
      const alarm = await this.ctx.storage.getAlarm();
      const backupAt = restore.restoreState(this.ctx.storage)?.phase === 'running' ? Infinity : this.backupDue();
      if (alarm === null) await this.schedulePending();
      else if (backupAt < alarm) await this.ctx.storage.setAlarm(Math.max(backupAt, Date.now()));
    }
    const now = Date.now();
    return buildOpsStatus(status, now, this.backup.report(now));
  }

  /**
   * ops-v1 setGuard (guard.ts), from Ops, which read the input: Home's shed of the Alarm's source and Watch feed checks,
   * or its end. The Alarm is armed again from the guard now in force, so an end, or a sooner until, takes up the minute's
   * spacing at once. While the store waits for its backup it rejects with `unavailable` and writes nothing, as runOp does.
   */
  async setGuard(request: GuardRequest): Promise<opsWire.GuardState> {
    if (this.waitsForBackup()) opsError('unavailable');
    const state = applyGuard(this.ctx.storage.kv, request, Date.now());
    await this.schedulePending();
    return state;
  }

  /**
   * ops.catalog.v1 runOp(input), from Ops: the ledger records or answers the run, and a started one arms the Alarm. While
   * the store waits for its backup it answers `unavailable` before the ledger is read or written: `op_runs` is a table a restore
   * fills and then counts against the backup's manifest.
   */
  async runOp(input: unknown): Promise<OpRunOutcome> {
    if (this.waitsForBackup()) return { error: 'unavailable' };
    const run = this.backup.runOp(input, Date.now());
    if ('ok' in run && run.ok.finished_at === null) await this.schedulePending();
    return run;
  }

  /** ops.catalog.v1 getOpRun(runId); `unavailable` while the store waits for its backup, as runOp, since a read may record
   * a lost run's end. */
  getOpRun(runId: string): OpRunOutcome {
    if (this.waitsForBackup()) return { error: 'unavailable' };
    return this.backup.getOpRun(runId, Date.now());
  }

  /**
   * Whether the store waits for its backup: it is being restored, it is not known yet whether it has to be, or it is empty
   * and Storage has no Dropbox to look in (for a week at most). Everything here comes by itself, an assistant's scheduled
   * run as a neighbour's hand-over, and its first row would keep the old ones from coming back.
   */
  private waitsForBackup(): boolean {
    return this.backup.expecting(Date.now());
  }

  /** When a restore, the backup, its check, its second copy or the restore drill's call is next due (Infinity: none). */
  private backupDue(): number {
    const now = Date.now();
    const due = this.backup.due(now);
    return this.waitsForBackup() ? due : Math.min(due, storeDrillDue(this.ctx.storage, this.env.BACKUPS, now));
  }

  /** Whether this is the object the Worker routes to; one a release moved away from (docs/backup.md) stays quiet. */
  private serving(): boolean {
    return this.ctx.id.equals(this.env.SUBSCRIPTIONS.idFromName(STORE_OBJECT));
  }

  initializeWorkSources(): Promise<void> {
    return this.workWatches.initialize();
  }

  async refreshWorkSources(): Promise<Record<string, unknown>> {
    await this.workWatches.refresh();
    return this.workWatches.hasLinks() ? { watch: this.workWatches.status() } : {};
  }

  async emitTest(requestId: string): Promise<unknown> {
    const eventId = `test_${requestId}`;
    const previous = this.ctx.storage.sql.exec('SELECT id FROM test_events WHERE id = ?', eventId).toArray()[0];
    if (previous) return { event_id: eventId, repeated: true };
    const now = Date.now();
    const subscriptions = this.ctx.storage.sql
      .exec<Subscription>(
        'SELECT * FROM subscriptions WHERE owner = ? AND name = ? AND (expires_at IS NULL OR expires_at > ?)',
        this.owner(),
        TEST_EVENT_NAME,
        now,
      )
      .toArray();
    if (!subscriptions.length) throw new ProtocolError(-32602, 'Subscribe to personal_cloud.test first.');
    const body = JSON.stringify({
      eventId,
      name: 'personal_cloud.test',
      timestamp: new Date(now).toISOString(),
      data: { message: 'Personal MCP connection test', build_sha: this.env.BUILD_SHA ?? 'development' },
      cursor: null,
    });
    await this.ctx.storage.setAlarm(now + 1000);
    const repeated = this.ctx.storage.transactionSync(() => {
      if (this.ctx.storage.sql.exec('SELECT id FROM test_events WHERE id = ?', eventId).toArray().length) {
        return true;
      }
      this.ctx.storage.sql.exec('INSERT INTO test_events VALUES (?)', eventId);
      for (const sub of subscriptions) {
        this.ctx.storage.sql.exec(
          'INSERT INTO deliveries (subscription_id, event_id, body, next_at) VALUES (?, ?, ?, ?)',
          sub.id,
          eventId,
          body,
          now,
        );
      }
      return false;
    });
    return repeated ? { event_id: eventId, repeated: true } : { event_id: eventId, queued: subscriptions.length };
  }

  override async alarm(): Promise<void> {
    if (!this.serving()) {
      // The drill's scratch runs only the drill's restore steps (drillStart); any other object stays quiet.
      const next = this.isDrillScratch()
        ? await restore.restoreStep(this.ctx.storage, this.env.BACKUPS, Date.now())
        : null;
      if (next !== null) await this.ctx.storage.setAlarm(next);
      else await this.ctx.storage.deleteAlarm();
      return;
    }
    if (this.waitsForBackup()) {
      const now = Date.now();
      if (restore.restoreState(this.ctx.storage)?.phase === 'running') {
        // The restore's failed step returns its retry time. A fresh due() only says it is running.
        const next = await restore.restoreStep(this.ctx.storage, this.env.BACKUPS, now);
        if (next !== null) return this.ctx.storage.setAlarm(next);
      } else if (this.backup.due(now) <= now) await this.backup.step(now);
      return this.schedulePending();
    }
    // Home's shed (guard.ts) spaces these background checks out; deliveries and backups below keep their times.
    await this.pollSources();
    if (this.hasWorkSubscription())
      await this.workWatches.refresh(checkSpacing(this.ctx.storage.kv, Date.now(), WATCH_POLL_INTERVAL_MS));
    const pending = this.ctx.storage.sql
      .exec<Delivery>(
        "SELECT subscription_id, event_id, body, attempts FROM deliveries WHERE state = 'pending' AND next_at <= ? ORDER BY next_at LIMIT 5",
        Date.now(),
      )
      .toArray();
    for (const delivery of pending) await this.deliver(delivery);
    await this.backup.step(Date.now());
    // The monthly restore drill's call to its scratch (restore.ts), when due.
    if (storeDrillDue(this.ctx.storage, this.env.BACKUPS, Date.now()) <= Date.now()) await this.drillStep(Date.now());
    // At least once a day, with the backup. A tool may move an alarm while this waits for R2.
    this.busyTimesAt = Infinity;
    if (!(await publishBusyTimes(this.env.BACKUPS, this, Date.now())))
      this.busyTimesAt = Math.min(this.busyTimesAt, Date.now() + BUSY_TIMES_RETRY_MS);
    await this.schedulePending();
  }

  /** One pending delivery: posted signed to its live subscription, then accepted, retried later or failed. */
  private async deliver(delivery: Delivery): Promise<void> {
    const sub = this.ctx.storage.sql
      .exec<Subscription>('SELECT * FROM subscriptions WHERE id = ?', delivery.subscription_id)
      .toArray()[0];
    if (!sub || sub.owner !== this.owner() || (sub.expires_at !== null && sub.expires_at <= Date.now())) {
      this.ctx.storage.sql.exec(
        'DELETE FROM deliveries WHERE subscription_id = ? AND event_id = ?',
        delivery.subscription_id,
        delivery.event_id,
      );
      return;
    }
    let code = 'callback_unreachable';
    let accepted = false;
    let retry = true;
    try {
      validateCallback(sub.url, sub.secret, this.env.CALLBACK_HOSTS);
      const response = await postSigned(sub, delivery.event_id, delivery.body);
      accepted = response.ok;
      code = accepted ? '' : `callback_http_${String(response.status)}`;
      retry = response.status === 408 || response.status === 429 || response.status >= 500;
      await response.body?.cancel();
    } catch (error) {
      if (error instanceof ProtocolError) {
        code = 'callback_host_unapproved';
        retry = false;
      }
    }
    const attempts = delivery.attempts + 1;
    const delay = RETRY_MS[attempts - 1];
    const state = accepted ? 'accepted' : retry && delay !== undefined ? 'pending' : 'failed';
    this.ctx.storage.sql.exec(
      `UPDATE deliveries SET state=?, attempts=?, next_at=?, accepted_at=?, error_code=?
      WHERE subscription_id=? AND event_id=?`,
      state,
      attempts,
      Date.now() + (delay ?? 0),
      accepted ? Date.now() : null,
      code || null,
      sub.id,
      delivery.event_id,
    );
  }

  private activeSources(): SourceName[] {
    return this.ctx.storage.sql
      .exec<{ name: SourceName }>(
        `SELECT DISTINCT name FROM subscriptions WHERE owner = ? AND (expires_at IS NULL OR expires_at > ?)
       AND name IN (SELECT value FROM json_each(?))`,
        this.owner(),
        Date.now(),
        JSON.stringify(SOURCE_NAMES),
      )
      .toArray()
      .map((row) => row.name);
  }

  private source(name: SourceName): SourceRow | undefined {
    return this.ctx.storage.sql.exec<SourceRow>('SELECT * FROM event_sources WHERE name = ?', name).toArray()[0];
  }

  /**
   * Source progress and its frozen deliveries commit together; no business content is copied into this store. A source
   * is checked once its last check is a minute old, or the shed's spacing while Home sheds (guard.ts). A check that may
   * have left more to read keeps the minute until one finds the source caught up (ops-v1 setGuard: a job that works in
   * pages keeps its normal cadence once due): its time is stored that much earlier, as the Watch feed does for a full page.
   */
  private async pollSources(): Promise<void> {
    const spacing = checkSpacing(this.ctx.storage.kv, Date.now(), SOURCE_INTERVAL_MS);
    for (const name of this.activeSources()) {
      const row = this.source(name);
      if (!row || Date.now() - row.checked_at < spacing) continue;
      try {
        const state = JSON.parse(row.state) as SourceState;
        const result =
          row.error_code === RESTORED
            ? { state: await rebaselineSource(name, state, this.env, Date.now()), events: [], more: false }
            : await pollSource(
                name,
                state,
                this.env,
                () =>
                  new Map(
                    this.ctx.storage.sql
                      .exec<{ task_id: string; etag: string }>(
                        'SELECT task_id, etag FROM own_changes ORDER BY rowid DESC LIMIT 2000',
                      )
                      .toArray()
                      .map((task) => [task.task_id, task.etag]),
                  ),
              );
        const now = Date.now();
        this.ctx.storage.transactionSync(() => {
          const current = this.source(name);
          if (current?.state !== row.state || current.checked_at !== row.checked_at) return;
          for (const event of result.events) this.queueSourceEvent(event, now);
          this.ctx.storage.sql.exec(
            'UPDATE event_sources SET state=?, checked_at=?, error_code=NULL WHERE name=?',
            JSON.stringify(result.state),
            result.more ? now - (spacing - SOURCE_INTERVAL_MS) : now,
            name,
          );
        });
      } catch (error) {
        const code =
          error instanceof RpcStatusError && error.status.reason === 'CURSOR_RESET_REQUIRED'
            ? 'cursor_reset_required'
            : 'source_unavailable';
        // A restored source keeps its mark until its new baseline succeeds.
        this.ctx.storage.sql.exec(
          `UPDATE event_sources SET checked_at=?, error_code=iif(error_code=?,error_code,?)
          WHERE name=? AND state=? AND checked_at=?`,
          Date.now(),
          RESTORED,
          code,
          name,
          row.state,
          row.checked_at,
        );
      }
    }
  }

  private queueSourceEvent(event: SourceEvent, now: number): void {
    const body = JSON.stringify({
      eventId: event.id,
      name: event.name,
      timestamp: new Date(now).toISOString(),
      data: event.data,
      cursor: null,
    });
    const subscriptions = this.ctx.storage.sql
      .exec<Subscription>(
        'SELECT * FROM subscriptions WHERE owner=? AND name=? AND (expires_at IS NULL OR expires_at>?)',
        this.owner(),
        event.name,
        now,
      )
      .toArray();
    for (const sub of subscriptions)
      this.ctx.storage.sql.exec(
        'INSERT OR IGNORE INTO deliveries (subscription_id,event_id,body,next_at) VALUES (?,?,?,?)',
        sub.id,
        event.id,
        body,
        now,
      );
  }

  private queueWorkNotice(attention: WorkAttention): void {
    const now = Date.now();
    const { event_id: eventId, timestamp, ...data } = attention;
    const body = JSON.stringify({ eventId, name: WORK_EVENT_NAME, timestamp, data, cursor: null });
    const subscriptions = this.ctx.storage.sql
      .exec<Subscription>(
        'SELECT * FROM subscriptions WHERE owner=? AND name=? AND (expires_at IS NULL OR expires_at>?)',
        this.owner(),
        WORK_EVENT_NAME,
        now,
      )
      .toArray();
    for (const sub of subscriptions) {
      const filter = JSON.parse(sub.arguments) as { work_id?: string };
      if (filter.work_id && filter.work_id !== attention.work_id) continue;
      this.ctx.storage.sql.exec(
        'INSERT OR IGNORE INTO deliveries (subscription_id,event_id,body,next_at) VALUES (?,?,?,?)',
        sub.id,
        eventId,
        body,
        now,
      );
    }
  }

  private queuePendingWork(workId?: string): void {
    const reports = this.ctx.storage.sql
      .exec<{
        id: string;
        seq: number;
        kind: WorkAttention['kind'];
        source_type: WorkAttention['source']['type'];
        source_ref: string;
        created_at: string;
      }>(
        `SELECT
        w.id,e.seq,e.kind,e.source_type,e.source_ref,e.created_at FROM work w JOIN work_entries e ON e.seq=w.last_report_seq
        WHERE w.state IN ('active','waiting') AND w.last_report_seq>w.handled_through_report_seq${workId ? ' AND w.id=?' : ''}`,
        ...(workId ? [workId] : []),
      )
      .toArray();
    for (const report of reports)
      this.queueWorkNotice({
        event_id: `work_${report.id}_${String(report.seq)}`,
        work_id: report.id,
        report_seq: report.seq,
        kind: report.kind,
        timestamp: report.created_at,
        source: { type: report.source_type, ref: report.source_ref },
      });
  }

  private hasWorkSubscription(): boolean {
    return (
      this.ctx.storage.sql
        .exec(
          'SELECT 1 FROM subscriptions WHERE owner=? AND name=? AND (expires_at IS NULL OR expires_at>?) LIMIT 1',
          this.owner(),
          WORK_EVENT_NAME,
          Date.now(),
        )
        .toArray().length > 0
    );
  }

  private async schedulePending(): Promise<void> {
    if (this.waitsForBackup())
      return this.ctx.storage.setAlarm(Math.max(this.backup.due(Date.now()), Date.now() + WAKE_MS));
    const row = this.ctx.storage.sql
      .exec<{ next_at: number | null }>("SELECT min(next_at) AS next_at FROM deliveries WHERE state = 'pending'")
      .one();
    const checks = this.activeSources().map((name) => this.source(name)?.checked_at ?? Date.now());
    if (this.hasWorkSubscription() && this.workWatches.hasLinks())
      checks.push(this.workWatches.status().checked_at ?? Date.now());
    // While Home sheds the checks wait longer, and the Alarm wakes at the shed's end to take up the minute's spacing.
    const shedEnd = activeShed(this.ctx.storage.kv, Date.now())?.until ?? Infinity;
    const spacing = checkSpacing(this.ctx.storage.kv, Date.now(), SOURCE_INTERVAL_MS);
    const sourceAt = checks.length ? Math.min(Math.min(...checks) + spacing, shedEnd) : null;
    const backupAt = this.backupDue();
    const next = [row.next_at, sourceAt, backupAt, this.busyTimesAt].filter(
      (value): value is number => value !== null && Number.isFinite(value),
    );
    if (!next.length) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(Math.max(Date.now() + WAKE_MS, Math.min(...next)));
  }
}
