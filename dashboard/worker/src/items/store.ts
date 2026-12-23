/**
 * The incident inbox in HomeState's SQLite (schema.ts): reads, the machine's transitions written with their audit row in
 * one transaction, the agent's attempts, the signals an operation is expected to cause, the retention the Alarm runs,
 * the brief's read time and the sightings of conditions not opened yet. The projection from the digest's conditions is project.ts. Reads go through HomeState's row
 * counter, and none is unbounded: the table holds at most ITEMS_MAX rows.
 *
 * Every write that changes what an item says (its state, plan, approval, note or condition signature) takes a new etag,
 * and the transitions compare the caller's first: a decision of the owner makes the agent's older write
 * fail. Refreshed evidence, last_seen, the attempts and the expectations keep the etag.
 *
 * The time bounds are the ops policy's (schema.ts InboxPolicy, read through `policy` at each use). Without a valid
 * policy nothing is deleted (no retention, no eviction), no attempt or expectation is recorded, and the machine refuses
 * what needs a bound.
 */
import { pruneAudit, recordAudit, refValid, type AuditRef, type ReadRows } from './audit.ts';
import {
  actorOf,
  decide,
  EVENT_KINDS,
  type Actor,
  type DecideContext,
  type ItemEvent,
  type Refusal,
} from './machine.ts';
import {
  ATTEMPTS_KEPT,
  checkPlan,
  EXPECTS_MAX,
  isCode,
  isId,
  isSource,
  ITEM_STATES,
  itemId,
  NO_EVIDENCE,
  OPEN_STATES,
  SELFTEST_CODE,
  type Evidence,
  type Expectation,
  type InboxPolicy,
  type Item,
  type Scalar,
} from './schema.ts';
import type { OpsSeverity } from '../api-types.ts';

export type ItemStorage = Pick<DurableObjectStorage, 'sql' | 'transactionSync'>;
export type ItemOutcome =
  | { readonly ok: true; readonly item: Item }
  | { readonly ok: false; readonly code: Refusal | 'item_not_found' | 'item_changed' };
/** The fields a write may set: all but the identity and the first sighting. */
export type ItemUpdate = Partial<Omit<Item, 'number' | 'id' | 'app' | 'code' | 'object' | 'first_seen'>>;
/** The item a step acts on: its number and the etag the caller read. */
export type ItemTarget = Pick<Item, 'number' | 'etag'>;

/** The `state` document holding the brief's last read times (the only thing a brief read writes). */
export const BRIEF_READS_KEY = 'brief_reads';

/** The `state` document holding the sightings of conditions the inbox has not opened yet (project.ts). */
export const SIGHTINGS_KEY = 'item_sightings';

/** The sightings kept at most; past it the oldest go (each is at most about 110 characters of the document). */
export const SIGHTINGS_MAX = 256;

/** A condition that ticks saw while it had no open item: the first and the last such tick, and how many saw it. */
export interface Sighting {
  readonly app: string;
  readonly code: string;
  readonly first: number;
  readonly last: number;
  readonly ticks: number;
}

const isTime = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value);

function isSighting(value: unknown): value is Sighting {
  if (typeof value !== 'object' || value === null) return false;
  const entry = value as Record<string, unknown>;
  return (
    isSource(entry.app) &&
    isCode(entry.code) &&
    isTime(entry.first) &&
    isTime(entry.last) &&
    isTime(entry.ticks) &&
    entry.ticks >= 1 &&
    entry.first <= entry.last
  );
}

/** The brief's reads before this one: the last of either mode, and the last full one (null before the first). */
export interface BriefReads {
  readonly last_read_at: number | null;
  readonly last_full_at: number | null;
}

interface ItemRow extends Record<string, SqlStorageValue> {
  number: number;
  app: string;
  code: string;
  object: string;
  severity: string;
  state: string;
  etag: string;
  signature: string;
  active: number;
  first_seen: number;
  opened_at: number;
  critical_at: number | null;
  last_seen: number;
  state_at: number;
  attempts: string;
  harmless_until: number | null;
  shelved_until: number | null;
  reason: string | null;
  evidence: string;
  plan: string | null;
  approved: string | null;
  owner_note: string | null;
  expects: string | null;
  linked_to: number | null;
  linked_until: number | null;
}

const JSON_COLUMNS: ReadonlySet<string> = new Set([
  'attempts',
  'evidence',
  'plan',
  'approved',
  'owner_note',
  'expects',
]);
const OPEN_SQL = OPEN_STATES.map((state) => `'${state}'`).join(',');
/** Every item but Home's self-test item (schema.ts isSelftest), which no retention, eviction, list or count touches. */
const NOT_SELFTEST = `NOT (app = 'dashboard' AND code = '${SELFTEST_CODE}')`;

/** A page of the agent's item list (ListFilter: by state, or every open one; by app; after an item). */
export interface ListFilter {
  readonly state?: Item['state'];
  readonly app?: string;
  /** Only these sources' items. */
  readonly apps?: readonly string[];
  readonly after?: number;
  readonly limit: number;
}

/** The states that end an item. */
export const ENDED_STATES = ['closed', 'harmless'] as const;

/** A page of the items that ended in `state`: of `apps` when given, those that ended before `before`. */
export interface EndedFilter {
  readonly state: (typeof ENDED_STATES)[number];
  readonly apps?: readonly string[];
  readonly before?: Pick<Item, 'number' | 'state_at'>;
  readonly limit: number;
}

function parsed<T>(text: string | null, empty: T): T {
  return text === null ? empty : (JSON.parse(text) as T);
}

function fromRow(row: ItemRow): Item {
  return {
    number: row.number,
    id: itemId(row.number),
    app: row.app,
    code: row.code,
    object: row.object,
    severity: row.severity as OpsSeverity,
    state: row.state as Item['state'],
    etag: row.etag,
    signature: row.signature,
    active: row.active === 1,
    first_seen: row.first_seen,
    opened_at: row.opened_at,
    critical_at: row.critical_at,
    last_seen: row.last_seen,
    state_at: row.state_at,
    attempts: parsed<number[]>(row.attempts, []),
    harmless_until: row.harmless_until,
    shelved_until: row.shelved_until,
    reason: row.reason,
    evidence: parsed<Evidence>(row.evidence, NO_EVIDENCE),
    plan: parsed<Item['plan']>(row.plan, null),
    approved: parsed<Item['approved']>(row.approved, null),
    owner_note: parsed<Item['owner_note']>(row.owner_note, null),
    expects: parsed<Expectation[]>(row.expects, []),
    linked_to: row.linked_to,
    linked_until: row.linked_until,
  };
}

/** A field's column value: JSON for the structured ones (no expectation: NULL), 0/1 for `active`. */
function column(key: string, value: unknown): SqlStorageValue {
  if (key === 'expects') return (value as readonly Expectation[]).length === 0 ? null : JSON.stringify(value);
  if (JSON_COLUMNS.has(key)) return value === null ? null : JSON.stringify(value);
  if (key === 'active') return value === true ? 1 : 0;
  return value as SqlStorageValue;
}

export function newEtag(): string {
  return `i1-${crypto.randomUUID()}`;
}

/** The item's automatic attempts within `windowMs` (the policy's attempt window) of `now`. */
export function attemptsWithin(item: Item, now: number, windowMs: number): number {
  return item.attempts.filter((at) => at > now - windowMs && at <= now).length;
}

const isPullRequest = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

/** What an audit row keeps of an event: codes, numbers and ids, never text. */
function auditParams(event: ItemEvent): Record<string, Scalar> {
  switch (event.kind) {
    case 'harmless':
    case 'close':
      return isCode(event.reason) ? { reason: event.reason } : {};
    case 'approve':
      return isId(event.plan_id) ? { plan_id: event.plan_id } : {};
    case 'shelve':
      return Number.isSafeInteger(event.until) ? { until: event.until } : {};
    case 'fix_merged':
      return {
        ...(isId(event.commit) ? { commit: event.commit } : {}),
        ...(isPullRequest(event.pull_request) ? { pull_request: event.pull_request } : {}),
      };
    case 'fix_explained':
      return {
        ...(isCode(event.reason) ? { reason: event.reason } : {}),
        ...(Number.isSafeInteger(event.until) ? { until: event.until } : {}),
        ...(isPullRequest(event.pull_request) ? { pull_request: event.pull_request } : {}),
      };
    case 'reject':
      return { note: event.note === undefined ? 0 : 1 };
    case 'escalate':
    case 'fix_failed': {
      const plan = checkPlan(event.plan);
      return plan === null ? {} : { plan_id: plan.recommendation.plan_id, options: 1 + plan.alternatives.length };
    }
    default:
      return {};
  }
}

export class ItemStore {
  private readonly storage: ItemStorage;
  private readonly readRows: ReadRows;
  /** The ops policy's bounds as they are now (HomeState's loaded policy), null without a valid one. */
  readonly policy: () => InboxPolicy | null;

  constructor(storage: ItemStorage, readRows: ReadRows, policy: () => InboxPolicy | null) {
    this.storage = storage;
    this.readRows = readRows;
    this.policy = policy;
  }

  /** Runs `fn` in one SQLite transaction: a throw writes nothing. */
  transaction<T>(fn: () => T): T {
    return this.storage.transactionSync(fn);
  }

  get(number: number): Item | null {
    const row = this.readRows<ItemRow>('SELECT * FROM ops_items WHERE number = ?', number)[0];
    return row === undefined ? null : fromRow(row);
  }

  find(app: string, code: string, object = ''): Item | null {
    const row = this.readRows<ItemRow>(
      'SELECT * FROM ops_items WHERE app = ? AND code = ? AND object = ?',
      app,
      code,
      object,
    )[0];
    return row === undefined ? null : fromRow(row);
  }

  /** Every item but the closed ones, by number. */
  open(): Item[] {
    return this.readRows<ItemRow>("SELECT * FROM ops_items WHERE state != 'closed' ORDER BY number").map(fromRow);
  }

  /**
   * The other open items (OPEN_STATES), which may explain `item` (a rule's `explained_by` and `explained_by_others`): by
   * its code for one of the item's own source, by `source/code` for another's.
   */
  openCodes(item: Pick<Item, 'number' | 'app'>): Set<string> {
    return new Set(
      this.readRows<{ app: string; code: string }>(
        `SELECT DISTINCT app, code FROM ops_items WHERE number != ? AND state IN (${OPEN_SQL})`,
        item.number,
      ).map((row) => (row.app === item.app ? row.code : `${row.app}/${row.code}`)),
    );
  }

  /**
   * A page of the items (not Home's self-test item) by number: those in `state`, or every open one (OPEN_STATES), of
   * `app` or of `apps` when given, after item `after`; one more than `limit` read, so the caller knows whether a page follows.
   */
  list(filter: ListFilter): Item[] {
    if (filter.state !== undefined && !ITEM_STATES.includes(filter.state)) return [];
    const states = filter.state === undefined ? OPEN_SQL : `'${filter.state}'`;
    const apps = filter.apps === undefined ? null : JSON.stringify(filter.apps);
    return this.readRows<ItemRow>(
      `SELECT * FROM ops_items WHERE state IN (${states}) AND ${NOT_SELFTEST} AND (? IS NULL OR app = ?)
      AND (? IS NULL OR app IN (SELECT value FROM json_each(?))) AND number > ? ORDER BY number LIMIT ?`,
      filter.app ?? null,
      filter.app ?? null,
      apps,
      apps,
      filter.after ?? 0,
      filter.limit + 1,
    ).map(fromRow);
  }

  /**
   * A page of the items that ended (not Home's self-test item), the last one first: an item keeps its number when it
   * opens again, so its number does not say when it ended. One more than `limit` read, as `list` does.
   */
  ended({ state, apps, before, limit }: EndedFilter): Item[] {
    const only = apps === undefined ? null : JSON.stringify(apps);
    return this.readRows<ItemRow>(
      `SELECT * FROM ops_items WHERE state = ? AND ${NOT_SELFTEST}
      AND (? IS NULL OR app IN (SELECT value FROM json_each(?))) AND (state_at, number) < (?, ?)
      ORDER BY state_at DESC, number DESC LIMIT ?`,
      state,
      only,
      only,
      before?.state_at ?? Number.MAX_SAFE_INTEGER,
      before?.number ?? 0,
      limit + 1,
    ).map(fromRow);
  }

  /**
   * `app`'s items in any state (not Home's self-test item), newest first: at most `limit`, and how many it has in all.
   * The (app, code, object) key's index finds them.
   */
  ofApp(app: string, limit: number): { readonly items: Item[]; readonly total: number } {
    const items = this.readRows<ItemRow>(
      `SELECT * FROM ops_items WHERE app = ? AND ${NOT_SELFTEST} ORDER BY number DESC LIMIT ?`,
      app,
      limit,
    ).map(fromRow);
    const total =
      this.readRows<{ n: number }>(`SELECT count(*) AS n FROM ops_items WHERE app = ? AND ${NOT_SELFTEST}`, app)[0]
        ?.n ?? 0;
    return { items, total };
  }

  /** The items by state, closed ones and Home's self-test item left out. */
  stateCounts(): Record<string, number> {
    const rows = this.readRows<{
      state: string;
      n: number;
    }>(`SELECT state, count(*) AS n FROM ops_items WHERE state != 'closed' AND ${NOT_SELFTEST}
      GROUP BY state ORDER BY state`);
    return Object.fromEntries(rows.map((row) => [row.state, row.n]));
  }

  /** The items whose condition is present (or not yet known to have recovered). */
  active(): Item[] {
    return this.readRows<ItemRow>('SELECT * FROM ops_items WHERE active = 1 ORDER BY number').map(fromRow);
  }

  /**
   * The open items Home may close as recovered: in new, in_progress, needs_owner, approved_pending_fix or
   * fixed_pending_verify, their condition recovered, and kept up by the projection (object '': an owner's question has
   * no condition of its own and is never one of them, nor is Home's self-test item).
   */
  recoveredOpen(): Item[] {
    return this.readRows<ItemRow>(
      `SELECT * FROM ops_items WHERE active = 0 AND object = '' AND ${NOT_SELFTEST}
      AND state IN ('new', 'in_progress', 'needs_owner', 'approved_pending_fix', 'fixed_pending_verify') ORDER BY number`,
    ).map(fromRow);
  }

  /** The items with expected signals of an operation. */
  expecting(): Item[] {
    return this.readRows<ItemRow>('SELECT * FROM ops_items WHERE expects IS NOT NULL ORDER BY number').map(fromRow);
  }

  /** Shelved items whose shelving has ended at `now`. */
  shelvedUntil(now: number): Item[] {
    return this.readRows<ItemRow>(
      "SELECT * FROM ops_items WHERE state = 'shelved' AND shelved_until <= ? ORDER BY number",
      now,
    ).map(fromRow);
  }

  count(): number {
    return this.readRows<{ n: number }>('SELECT count(*) AS n FROM ops_items')[0]?.n ?? 0;
  }

  /**
   * A new item in state `new`, opened at `now`: its number is the next one, never one handed out before; its first
   * sighting is `firstSeen` (a tick before it opened, when the projection waited for its condition to persist).
   */
  create(
    fields: Pick<
      Item,
      'app' | 'code' | 'object' | 'severity' | 'signature' | 'evidence' | 'linked_to' | 'linked_until'
    >,
    now: number,
    firstSeen = now,
  ): Item {
    const row = this.readRows<ItemRow>(
      `INSERT INTO ops_items (app, code, object, severity, state, etag, signature, active, first_seen, opened_at,
        critical_at, last_seen, state_at, attempts, evidence, linked_to, linked_until) VALUES (?, ?, ?, ?, 'new', ?, ?, 1, ?, ?, ?, ?, ?, '[]', ?, ?, ?)
        RETURNING *`,
      fields.app,
      fields.code,
      fields.object,
      fields.severity,
      newEtag(),
      fields.signature,
      Math.min(firstSeen, now),
      now,
      fields.severity === 'critical' ? now : null,
      now,
      now,
      JSON.stringify(fields.evidence),
      fields.linked_to,
      fields.linked_until,
    )[0];
    if (row === undefined) throw new Error('item_not_created');
    return fromRow(row);
  }

  /** Writes `changes` as they are (the machine and the projection decide them). */
  update(item: Item, changes: ItemUpdate): Item {
    const entries = Object.entries(changes);
    if (entries.length === 0) return item;
    this.storage.sql.exec(
      `UPDATE ops_items SET ${entries.map(([key]) => `${key} = ?`).join(', ')} WHERE number = ?`,
      ...entries.map(([key, value]) => column(key, value)),
      item.number,
    );
    return { ...item, ...changes };
  }

  /**
   * One event of the machine on item `number`, by the connection in `ref`, if `etag` is the item's: the changes and their
   * audit row in one transaction. A refusal changes nothing but is audited too; a reference or an event kind outside the
   * audit's schema writes nothing at all (`invalid_input`). The verification of a `verified` or `verify_failed` is
   * recorded only when the event was taken.
   */
  transition(number: number, etag: string, event: ItemEvent, ref: AuditRef, now: number): ItemOutcome {
    if (!refValid(ref) || !Number.isSafeInteger(number) || !EVENT_KINDS.includes(event.kind))
      return { ok: false, code: 'invalid_input' };
    return this.storage.transactionSync((): ItemOutcome => this.step({ number, etag }, event, ref, now));
  }

  /**
   * transition's body, for a caller that runs it inside its own transaction with more writes (the guardrails:
   * ../guardrails/gate.ts), with what that caller judged besides (`context`: the runtime operations the item's rule
   * names). The caller checked the reference and the event kind; `target` is the item's number and the etag it read.
   */
  step(
    target: ItemTarget,
    event: ItemEvent,
    ref: AuditRef,
    now: number,
    context: Pick<DecideContext, 'runtime_ops'> = {},
  ): ItemOutcome {
    return this.stepAs(target, event, ref, now, { actor: actorOf(ref.via), ...context });
  }

  /**
   * step for an event Home takes itself (actor `system`) inside a guardrail's transaction, audited under `ref` (Home's own
   * connection): its approval of an agent's code change by the policy (../guardrails/gate-round.ts autoApprove).
   */
  systemStep(target: ItemTarget, event: ItemEvent, ref: AuditRef, now: number): ItemOutcome {
    return this.stepAs(target, event, ref, now, { actor: 'system' });
  }

  private stepAs(
    { number, etag }: ItemTarget,
    event: ItemEvent,
    ref: AuditRef,
    now: number,
    { actor, ...context }: Pick<DecideContext, 'runtime_ops'> & { readonly actor: Actor },
  ): ItemOutcome {
    const item = this.get(number);
    let outcome: ItemOutcome;
    if (item === null) outcome = { ok: false, code: 'item_not_found' };
    else if (item.etag !== etag) outcome = { ok: false, code: 'item_changed' };
    else {
      const decision = decide(item, event, actor, now, {
        policy: this.policy(),
        ...context,
        ...(ref.rule_id === undefined ? {} : { rule_id: ref.rule_id }),
        ...(event.kind === 'harmless' ? { open_codes: this.openCodes(item) } : {}),
      });
      outcome = decision.ok
        ? { ok: true, item: this.update(item, { ...decision.changes, etag: newEtag() }) }
        : decision;
    }
    const verify = !outcome.ok
      ? null
      : event.kind === 'verified'
        ? 'passed'
        : event.kind === 'verify_failed'
          ? 'failed'
          : null;
    recordAudit(this.storage.sql, {
      at: now,
      ref,
      item: number,
      op: event.kind,
      params: auditParams(event),
      result: outcome.ok ? 'ok' : outcome.code,
      verify,
    });
    return outcome;
  }

  /** Counts one automatic attempt on the item at `now`; the window survives a close and a reopen. Null, writing nothing, without a policy. */
  recordAttempt(number: number, now: number): Item | null {
    const policy = this.policy();
    const item = policy === null ? null : this.get(number);
    if (item === null || policy === null) return null;
    const attempts = [...item.attempts.filter((at) => at > now - policy.attempt_window_ms), now].slice(-ATTEMPTS_KEPT);
    return this.update(item, { attempts });
  }

  /**
   * Records the signals an operation on open item `number` is expected to cause until `until` (the operation catalog
   * declares them, and its rule), as run `runId`'s: while they hold, the items those signals open are linked to this one
   * (project.ts). False, writing nothing, for a closed or missing item, a value outside its bounds or without a policy.
   */
  expect(
    number: number,
    signals: readonly { readonly app: string; readonly code: string }[],
    until: number,
    now: number,
    runId?: string,
  ): boolean {
    const policy = this.policy();
    const item = this.get(number);
    const valid =
      policy !== null &&
      signals.length > 0 &&
      signals.length <= EXPECTS_MAX &&
      signals.every((signal) => isSource(signal.app) && isCode(signal.code)) &&
      Number.isSafeInteger(until) &&
      until > now &&
      until <= now + policy.closed_item_ms &&
      (runId === undefined || isId(runId));
    if (item === null || item.state === 'closed' || !valid) return false;
    this.update(item, {
      expects: signals.map((signal) => ({
        app: signal.app,
        code: signal.code,
        until,
        ...(runId === undefined ? {} : { run_id: runId }),
      })),
    });
    return true;
  }

  /**
   * Moves the time of run `runId`'s expected signals on item `number` to `until` once the run ended (../op-queue.ts):
   * the end of its effect as the app reports it, a while after an untimed one, or none (null) for a run that never
   * started. Within the policy's bound; without a policy, or for an item without them, nothing is written.
   */
  retime(number: number, runId: string, until: number | null, now: number): void {
    const policy = this.policy();
    const item = policy === null ? null : this.get(number);
    if (item === null || policy === null || !item.expects.some((expectation) => expectation.run_id === runId)) return;
    const end = until === null || until <= now ? null : Math.min(until, now + policy.closed_item_ms);
    const expects = item.expects.flatMap((expectation) =>
      expectation.run_id !== runId ? [expectation] : end === null ? [] : [{ ...expectation, until: end }],
    );
    this.update(item, { expects });
  }

  /**
   * At ITEMS_MAX rows: deletes the oldest closed item whose condition recovered, closed before the policy's attempt
   * window (its attempts are older, so a recurrence loses none); false when there is none or no policy.
   */
  evict(now: number): boolean {
    const policy = this.policy();
    if (policy === null) return false;
    const row = this.readRows<{ number: number }>(
      `SELECT number FROM ops_items WHERE state = 'closed' AND active = 0 AND state_at <= ? AND ${NOT_SELFTEST}
      ORDER BY state_at, number LIMIT 1`,
      now - policy.attempt_window_ms,
    )[0];
    if (row === undefined) return false;
    this.storage.sql.exec('DELETE FROM ops_items WHERE number = ?', row.number);
    return true;
  }

  /**
   * The retention (HomeState's Alarm): closed and harmless items whose condition recovered and that have kept their state
   * the policy's item retention, and audit rows past its audit retention. An item whose condition is still present
   * stays, so it never comes back as new. Without a policy nothing is deleted.
   */
  prune(now: number): void {
    const policy = this.policy();
    if (policy === null) return;
    this.storage.sql.exec(
      `DELETE FROM ops_items WHERE state IN ('closed', 'harmless') AND active = 0 AND state_at < ? AND ${NOT_SELFTEST}`,
      now - policy.closed_item_ms,
    );
    pruneAudit(this.storage.sql, now - policy.audit_ms);
  }

  /** The stored sightings (project.ts), the well-formed ones of the document; none when it cannot be read. */
  sightings(): Sighting[] {
    const row = this.readRows<{ doc: string }>('SELECT doc FROM state WHERE key = ?', SIGHTINGS_KEY)[0];
    if (row === undefined) return [];
    try {
      const stored: unknown = JSON.parse(row.doc);
      return Array.isArray(stored) ? stored.filter(isSighting) : [];
    } catch {
      return [];
    }
  }

  /** Replaces the stored sightings with `sightings`, the newest SIGHTINGS_MAX of them; none deletes the document. */
  writeSightings(sightings: readonly Sighting[], now: number): void {
    if (sightings.length === 0) {
      this.storage.sql.exec('DELETE FROM state WHERE key = ?', SIGHTINGS_KEY);
      return;
    }
    const kept = [...sightings].sort((a, b) => b.last - a.last).slice(0, SIGHTINGS_MAX);
    this.storage.sql.exec(
      'INSERT INTO state (key, doc, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET doc = excluded.doc, updated_at = excluded.updated_at',
      SIGHTINGS_KEY,
      JSON.stringify(kept),
      now,
    );
  }

  /** The last full brief read, without recording one; null before the first. */
  lastFullRead(): number | null {
    const row = this.readRows<{ doc: string }>('SELECT doc FROM state WHERE key = ?', BRIEF_READS_KEY)[0];
    const stored = row === undefined ? {} : (JSON.parse(row.doc) as { last_full_at?: number });
    return stored.last_full_at ?? null;
  }

  /**
   * Records a brief read of `mode` at `now` (a full one is also the last full read); answers the reads before it. A
   * document of an earlier release, which kept only the last read, has no full read yet.
   */
  briefRead(now: number, mode: 'full' | 'light' = 'full'): BriefReads {
    const row = this.readRows<{ doc: string }>('SELECT doc FROM state WHERE key = ?', BRIEF_READS_KEY)[0];
    const stored = row === undefined ? {} : (JSON.parse(row.doc) as { last_read_at?: number; last_full_at?: number });
    const previous: BriefReads = {
      last_read_at: stored.last_read_at ?? null,
      last_full_at: stored.last_full_at ?? null,
    };
    const next = {
      last_read_at: now,
      ...(mode === 'full'
        ? { last_full_at: now }
        : previous.last_full_at === null
          ? {}
          : { last_full_at: previous.last_full_at }),
    };
    this.storage.sql.exec(
      'INSERT INTO state (key, doc, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET doc = excluded.doc, updated_at = excluded.updated_at',
      BRIEF_READS_KEY,
      JSON.stringify(next),
      now,
    );
    return previous;
  }
}
