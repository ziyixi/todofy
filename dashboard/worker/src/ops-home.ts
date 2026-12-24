/**
 * What HomeState answers Home's pages of the incident inbox (docs/design.md "Home's pages"): the owner API's
 * GetOpsInbox, ListOpsItems, GetOpsItem, DecideOpsItem, SetOpsSwitch and UndoOpsChange
 * (proto/dashboard/ui/v1/dashboard_ui_service.proto). The reads come from the inbox (items/), its audit and the
 * guardrails' facts; every write goes through the guardrails (guardrails/gate.ts) as the connection `home`, the
 * owner behind Access whose mutations the owner API checked for Origin and CSRF.
 *
 * - The inbox: the open items (what costs the owner something now first, then what waits for them, then the longest
 *   open), the errors of things never set up, what Home and the repair run did lately, the changes in effect an
 *   operation made, the two switches, how the repairs themselves are, the assistant's last read of the brief (read here,
 *   never recorded: only ops_brief records its reads), and the owner's passkeys registered or removed in the last 7 days
 *   and the proofs they answered in the last 24 hours (passkeys.ts audits them).
 * - An item's words are its error's card's, which the page has from the registry; a repair run's report and the owner's
 *   relayed words reach the page bounded as the inbox stored them, shown as plain text and as whose they are.
 * - A write's refusal is the guardrails' closed code; a passkey proof's (or its absence) is told apart for the owner
 *   API, which answers PASSKEY_REQUIRED for it and OPS_REFUSED for any other.
 */
import {
  AppRecordSchema,
  DecideOpsItemResponseSchema,
  ListOpsItemsResponseSchema,
  OpsInboxSchema,
  OpsItemSchema,
  RestoreStorageBatchResponseSchema,
  SetOpsSwitchResponseSchema,
  UndoOpsChangeResponseSchema,
} from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_pb';
import type * as W from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import type { DescMessage } from '@ziyixi/proto/protobuf';
import { fromWire, toWire, type WireOf } from '@ziyixi/proto/wire-json';
import type { ActivityRow, ReadRows } from './items/audit.ts';
import {
  itemId,
  ITEMS_MAX,
  openAsk,
  parseItemId,
  PASSKEY_AUDIT_OPS,
  QUESTIONS,
  type AskKind,
  type Item,
} from './items/schema.ts';
import { BRIEF_READS_KEY, ENDED_STATES, type ItemStore } from './items/store.ts';
import { cardOf } from './items/cards.ts';
import { given } from './given.ts';
import type {
  Guardrails,
  GuardCode,
  HomeChange,
  ItemDetail,
  Outcome,
  OwnerDecision,
  SwitchView,
} from './guardrails/gate.ts';
import { appOfSource, sourceOf } from './guardrails/rules.ts';
import type { RunState } from './guardrails/schema.ts';
import type { RepairWake } from './guardrails/wake.ts';
import { storedNotYet, NOT_YET_KEY } from './not-yet.ts';
import type { PolicyState } from './ops-policy.ts';
import { sourcesOf } from './registry.ts';
import type { RegistryDef } from './registry-types.ts';
import type { ProofRefusal } from './passkeys.ts';
import { DAY_MS, iso, isoOrNull, parseTimestamp } from './time.ts';

/** Bounds of the inbox's lists (the IDL's max_items). */
export const INBOX_MAX = 50;
export const NOT_YET_MAX = 50;
export const CHANGES_MAX = 20;
export const ACTIVITY_MAX = 12;
/** The passkeys' registrations and removals (shown for PASSKEY_CHANGES_MS) and proofs (PASSKEY_PROOFS_MS) listed. */
export const PASSKEY_ACTIVITY_MAX = 20;
export const PASSKEY_CHANGES_MS = 7 * DAY_MS;
export const PASSKEY_PROOFS_MS = DAY_MS;
/** The audit params of a proof that name what else its purpose acts on (passkeys.ts #proofEvent), first found first. */
const PASSKEY_TARGETS = ['value', 'app', 'change', 'decision', 'removes'] as const;
export const HISTORY_MAX = 20;
/** The open items an item's page lists as following from it. */
export const JOINED_MAX = 32;
export const PAGE_MAX = 50;
/** An app's page (GetAppRecord): its items listed, and each operation's runs (the IDL's max_items). */
export const APP_ITEMS_MAX = 20;
export const APP_RUNS_MAX = 3;
/** The reasons the owner closes an item with on Home ("不用修", "已在别处修好"). */
export const CLOSE_REASONS: readonly string[] = ['not_needed', 'fixed_elsewhere'];
const ITEM_PREFIX = 'opsItems/';
const CHANGE_PREFIX = 'opsChanges/';
const SWITCH_PREFIX = 'opsSwitches/';
const RECORD_PREFIX = 'appRecords/';
/** The refusals of a passkey proof (or its absence): the owner API answers them PASSKEY_REQUIRED. */
const PROOF_CODES: ReadonlySet<string> = new Set<ProofRefusal | 'passkey_required'>([
  'passkey_required',
  'proof_unknown',
  'proof_expired',
  'proof_used',
  'purpose_mismatch',
]);

export interface OpsHomeDeps {
  readonly guardrails: Guardrails;
  /** The registry in force: the operations the apps declare (their titles name what ran) and the errors' cards. */
  readonly registry: () => RegistryDef;
  /** The wakes of the repair run: when one last called, and whether nobody answers. */
  readonly wake: Pick<RepairWake, 'lastSeen' | 'unanswered'>;
  readonly inbox: ItemStore;
  readonly readRows: ReadRows;
  /** HomeState's loaded policy state. */
  readonly policy: () => PolicyState;
  /** Home's last completed tick. */
  readonly lastTickAt: () => number | null;
}

/** An answer of the owner API, or why the guardrails refused it: `proof` for a passkey proof's refusal. */
export type HomeAnswer<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly code: string; readonly proof: boolean };

/** What DecideOpsItem asks, as the owner API read it. */
export interface HomeDecision {
  readonly name: string;
  readonly etag: string;
  readonly kind: string;
  readonly proof?: string;
  readonly until?: string;
  readonly reason?: string;
  readonly yes?: boolean;
  readonly note?: string;
  readonly request_id: string;
}

/** An answer of its schema, checked the way a reader reads it; one that breaks a rule is a bug and throws. */
function answer<Desc extends DescMessage>(schema: Desc, value: unknown): WireOf<Desc> {
  return toWire(schema, fromWire(schema, value, { strict: true }).message);
}

function refusal<T>(code: GuardCode | 'invalid_input' | 'not_found'): HomeAnswer<T> {
  return { ok: false, code, proof: PROOF_CODES.has(code) };
}

function settled<T, R extends object>(outcome: Outcome<R>, value: (result: R) => T): HomeAnswer<T> {
  return outcome.ok ? { ok: true, value: value(outcome) } : refusal(outcome.code);
}

const itemName = (item: Pick<Item, 'number'>): string => `${ITEM_PREFIX}${itemId(item.number)}`;

/** `op`'s title as an app declares it (app.toml): in `source`'s app first, else any app's; null for an inbox event. */
function titleOf(registry: RegistryDef, source: string | null, op: string): string | null {
  const app = source === null ? null : appOfSource(source);
  const found =
    registry.operations.find((operation) => operation.id === op && operation.entry === app) ??
    registry.operations.find((operation) => operation.id === op);
  return found?.title ?? null;
}

/** The present error an item follows from (`<source>/<code>`, items/cards.ts keyOf), as the page's reference. */
function causeOf({ cause }: Pick<Item, 'cause'>): W.OpsSignalRef | null {
  if (cause === null) return null;
  const at = cause.indexOf('/');
  return { app: cause.slice(0, at), code: cause.slice(at + 1), object: '' };
}

function reportOf({ report }: Pick<Item, 'report'>): W.OpsReport | null {
  return report === null
    ? null
    : {
        at: iso(report.at),
        result: report.result,
        summary: report.summary.text,
        pull_request: report.pull_request ?? null,
        ask: report.ask ?? null,
        step: report.step?.text ?? null,
        answer: report.answer?.yes ?? null,
      };
}

function summaryOf(item: Item): W.OpsItemSummary {
  return {
    name: itemName(item),
    etag: item.etag,
    app: item.app,
    code: item.code,
    state: item.state,
    active: item.active,
    opened_at: iso(item.opened_at),
    state_at: iso(item.state_at),
    shelved_until: isoOrNull(item.shelved_until),
    ...given({ handler: item.handler, cause: causeOf(item), report: reportOf(item) }),
  };
}

function activityOf(registry: RegistryDef, row: ActivityRow): W.OpsActivity {
  return {
    at: iso(row.at),
    via: row.via,
    item: row.item === null ? null : `${ITEM_PREFIX}${itemId(row.item)}`,
    app: row.app,
    code: row.code,
    op: row.op,
    result: row.result,
    verify: row.verify,
    op_title: titleOf(registry, row.app, row.op),
  };
}

function switchOf(view: SwitchView): W.OpsSwitch {
  return {
    name: `${SWITCH_PREFIX}${view.name}`,
    value: view.value,
    stored: view.stored?.value ?? null,
    changed_at: isoOrNull(view.stored?.at ?? null),
    changed_via: view.stored?.via ?? null,
    reason: view.stored?.reason ?? null,
  };
}

function changeOf(registry: RegistryDef, change: HomeChange): W.OpsChange {
  return {
    name: `${CHANGE_PREFIX}${change.id}`,
    app: change.app,
    op: change.op,
    until: isoOrNull(change.until),
    undo: change.undo,
    undoable: change.undoable,
    op_title: titleOf(registry, change.app, change.op),
  };
}

/** The passkeys' audit rows since the window of registrations and removals, newest first, as Home's pages list them. */
function passkeyActivity(readRows: ReadRows, now: number): W.PasskeyActivity[] {
  // Each read names PASSKEY_AUDIT_OPS, so that it reads the passkeys' rows alone (their partial index).
  const read = (proofs: boolean, since: number) =>
    readRows<{ at: number; op: string; item: number | null; params: string }>(
      `SELECT at, op, item, params FROM ops_audit WHERE at >= ? AND ${PASSKEY_AUDIT_OPS}
        AND (op = 'passkey_proof') = ? AND via = 'home' AND result = 'ok' ORDER BY at DESC, rowid DESC LIMIT ?`,
      since,
      proofs ? 1 : 0,
      PASSKEY_ACTIVITY_MAX,
    );
  // A registration or removal is never crowded out by proofs.
  const changes = read(false, now - PASSKEY_CHANGES_MS);
  const proofs = read(true, now - PASSKEY_PROOFS_MS).slice(0, PASSKEY_ACTIVITY_MAX - changes.length);
  const listed = [...changes, ...proofs].sort((a, b) => b.at - a.at);
  return listed.map((row) => {
    const params = JSON.parse(row.params) as Record<string, unknown>;
    const text = (key: string): string | null => {
      const value = params[key];
      return typeof value === 'string' ? value : null;
    };
    const proof = row.op === 'passkey_proof';
    return {
      at: iso(row.at),
      event: proof ? 'proof' : row.op === 'passkey_registered' ? 'registered' : 'removed',
      label: text('label'),
      purpose: proof ? text('purpose') : null,
      item: proof && row.item !== null ? `${ITEM_PREFIX}${itemId(row.item)}` : null,
      target: proof ? (PASSKEY_TARGETS.map(text).find((value) => value !== null) ?? null) : null,
    };
  });
}

/** Where a page of ended items goes on: after the item of this id, which ended at this time. */
const ENDED_TOKEN = /^(M-\d+)@(\d{1,15})$/;

function parseEnded(token: string): Pick<Item, 'number' | 'state_at'> | null {
  const [, id = '', at = ''] = ENDED_TOKEN.exec(token) ?? [];
  const number = parseItemId(id);
  return number === null ? null : { number, state_at: Number(at) };
}

const isQuestion = (ask: AskKind | undefined): boolean => ask !== undefined && QUESTIONS.includes(ask);

/**
 * What the owner may decide on `item` now: any open one takes a note while it waits (`new`), and may be set aside or
 * closed; a repair run's question takes its answer, and a step only the owner can take is said to be done.
 */
function decisionsOf(item: Item, shelvable: boolean): W.OpsItem['decisions'] {
  if (item.state !== 'new' && item.state !== 'in_progress' && item.state !== 'fixed_pending_verify') return [];
  const waits = item.state === 'new';
  const question = isQuestion(openAsk(item)?.ask);
  return [
    ...(waits && question ? ['answer' as const] : []),
    ...(waits && !question && item.handler === 'owner' ? ['owner_done' as const] : []),
    ...(waits ? ['note' as const] : []),
    ...(shelvable ? ['shelve' as const] : []),
    'close',
  ];
}

/** The decision `input` names, or null for a missing field or one of another kind. */
function decisionOf(input: HomeDecision): OwnerDecision | null {
  const only = (...allowed: readonly (keyof HomeDecision)[]): boolean =>
    (['proof', 'until', 'reason', 'yes', 'note'] as const).every(
      (key) => input[key] === undefined || allowed.includes(key),
    );
  switch (input.kind) {
    case 'owner_done':
      return only() ? { kind: input.kind } : null;
    case 'answer':
      return input.yes !== undefined && only('yes', 'proof') ? { kind: input.kind, yes: input.yes } : null;
    case 'note':
      return input.note !== undefined && only('note') ? { kind: input.kind, note: input.note } : null;
    case 'shelve': {
      const until = input.until === undefined ? null : parseTimestamp(input.until);
      return until !== null && only('until', 'proof') ? { kind: input.kind, until } : null;
    }
    case 'close':
      return input.reason !== undefined && CLOSE_REASONS.includes(input.reason) && only('reason', 'proof')
        ? { kind: input.kind, reason: input.reason }
        : null;
    default:
      return null;
  }
}

export class OpsHome {
  private readonly deps: OpsHomeDeps;

  constructor(deps: OpsHomeDeps) {
    this.deps = deps;
  }

  /** What costs the owner something now first, then what waits for them, then the longest open. */
  private urgent(items: Item[]): Item[] {
    const cards = this.deps.registry().signals;
    const rank = (item: Item): number =>
      item.active && item.cause === null && cardOf(cards, item.app, item.code)?.loss === 'now'
        ? 0
        : item.handler === 'owner' && item.state === 'new'
          ? 1
          : 2;
    const ranked = items.map((item) => ({ item, rank: rank(item) }));
    ranked.sort((a, b) => a.rank - b.rank || a.item.opened_at - b.item.opened_at || a.item.number - b.item.number);
    return ranked.map(({ item }) => item);
  }

  private doc(key: string): unknown {
    const row = this.deps.readRows<{ doc: string }>('SELECT doc FROM state WHERE key = ?', key)[0];
    return row === undefined ? null : JSON.parse(row.doc);
  }

  /** GetOpsInbox. */
  inbox(now: number): W.OpsInbox {
    const state = this.deps.policy();
    const items = this.urgent(this.deps.inbox.list({ limit: ITEMS_MAX }));
    const facts = this.deps.guardrails.homeFacts(now);
    // What Home did by itself has its own request ids (guardrails/tokens.ts newId); taking an item is one row, not two.
    const activity = this.deps.readRows<ActivityRow>(
      `SELECT a.at AS at, a.via AS via, a.item AS item, i.app AS app, i.code AS code, a.op AS op,
        a.result AS result, a.verify AS verify FROM ops_audit a JOIN ops_items i ON i.number = a.item
        WHERE (a.via = 'ops' OR (a.via = 'home' AND a.request_id GLOB 'h-*')) AND a.result = 'ok' AND a.op != 'fix_lock'
        ORDER BY a.at DESC, a.rowid DESC LIMIT ?`,
      ACTIVITY_MAX,
    );
    const lastRead = (this.doc(BRIEF_READS_KEY) as { last_read_at?: number } | null)?.last_read_at ?? null;
    const registry = this.deps.registry();
    const stopped = facts.switches.some((entry) => entry.name === 'agent_mode' && entry.value !== 'allow_t1');
    return answer(OpsInboxSchema, {
      name: 'opsInbox',
      generated_at: iso(now),
      policy: state.policy === null ? 'missing' : state.status === 'draft' ? 'draft' : 'active',
      items: items.slice(0, INBOX_MAX).map(summaryOf),
      items_omitted: Math.max(items.length - INBOX_MAX, 0),
      not_yet: storedNotYet(this.doc(NOT_YET_KEY))
        .slice(0, NOT_YET_MAX)
        .map(({ app, code }) => ({ app, code, object: '' })),
      activity: activity.map((row) => activityOf(registry, row)),
      changes: facts.changes.slice(0, CHANGES_MAX).map((change) => changeOf(registry, change)),
      switches: facts.switches.map(switchOf),
      health: {
        agent_stopped: stopped,
        brief_read_at: isoOrNull(lastRead),
        last_tick_at: isoOrNull(this.deps.lastTickAt()),
        ...given({ repair_seen_at: isoOrNull(this.deps.wake.lastSeen()) }),
        repair_unanswered: !stopped && this.deps.wake.unanswered(now),
      },
      states: this.deps.inbox.stateCounts(),
      passkey_activity: passkeyActivity(this.deps.readRows, now),
    } satisfies W.OpsInbox);
  }

  /**
   * ListOpsItems: a page of the open items or those in `state`, of one group's apps when `domain` names it. By number,
   * the token being the last item's; those that ended by when, the last one first (ENDED_TOKEN).
   */
  list(
    { state, domain }: { readonly state: string | undefined; readonly domain: string | undefined },
    pageSize: number,
    pageToken: string,
  ): HomeAnswer<W.ListOpsItemsResponse> {
    const limit = pageSize <= 0 || pageSize > PAGE_MAX ? PAGE_MAX : pageSize;
    const apps = domain === undefined ? {} : { apps: sourcesOf(this.deps.registry(), domain) };
    const ended = ENDED_STATES.find((each) => each === state);
    let found: Item[];
    if (ended === undefined) {
      const after = pageToken === '' ? 0 : parseItemId(pageToken);
      if (after === null) return refusal('invalid_input');
      const only = state === undefined ? {} : { state: state as Item['state'] };
      found = this.deps.inbox.list({ ...only, ...apps, after, limit });
    } else {
      const before = pageToken === '' ? undefined : parseEnded(pageToken);
      if (before === null) return refusal('invalid_input');
      found = this.deps.inbox.ended({ state: ended, ...apps, ...(before === undefined ? {} : { before }), limit });
    }
    const page = found.slice(0, limit);
    const last = page[page.length - 1];
    const token = (item: Item): string => (ended === undefined ? item.id : `${item.id}@${String(item.state_at)}`);
    return {
      ok: true,
      value: answer(ListOpsItemsResponseSchema, {
        ops_items: page.map(summaryOf),
        next_page_token: found.length > limit && last !== undefined ? token(last) : '',
      } satisfies W.ListOpsItemsResponse),
    };
  }

  /** GetOpsItem: the item in full, its runs and history, and what the owner may decide now. */
  item(name: string, now: number): HomeAnswer<W.OpsItem> {
    const detail = this.deps.guardrails.itemDetail(name.startsWith(ITEM_PREFIX) ? name.slice(ITEM_PREFIX.length) : '');
    return detail.ok ? { ok: true, value: this.itemOf(detail, now) } : refusal(detail.code);
  }

  private itemOf({ item, joined, runs }: ItemDetail, now: number): W.OpsItem {
    const { guardrails, inbox, readRows } = this.deps;
    const registry = this.deps.registry();
    const history = readRows<Pick<ActivityRow, 'at' | 'via' | 'op' | 'result' | 'verify'>>(
      'SELECT at, via, op, result, verify FROM ops_audit WHERE item = ? ORDER BY at DESC, rowid DESC LIMIT ?',
      item.number,
      HISTORY_MAX,
    );
    const bounds = inbox.policy();
    const decisions = decisionsOf(item, bounds !== null);
    const proving = [{ kind: 'answer', yes: true } as const, { kind: 'close' } as const, { kind: 'shelve' } as const]
      .filter(({ kind }) => decisions.includes(kind))
      .flatMap((decision) => guardrails.proofDecision(item, decision) ?? []);
    return answer(OpsItemSchema, {
      ...summaryOf(item),
      object: item.object,
      first_seen: iso(item.first_seen),
      last_seen: iso(item.last_seen),
      harmless_until: isoOrNull(item.harmless_until),
      reason: item.reason,
      evidence: item.evidence,
      owner_note: item.owner_note === null ? null : { text: item.owner_note.text, at: iso(item.owner_note.at) },
      runs: runs.map((run) => ({
        run_id: run.run_id,
        app: run.app,
        op: run.op,
        state: run.state,
        code: run.code,
        at: iso(run.at),
        finished_at: isoOrNull(run.finished_at),
        verify: run.verify,
        op_title: titleOf(registry, run.app, run.op),
      })),
      history: history.map((row) =>
        activityOf(registry, { ...row, item: item.number, app: item.app, code: item.code }),
      ),
      decisions,
      passkey_decisions: proving,
      shelve_until_max: decisions.includes('shelve') && bounds !== null ? iso(now + bounds.shelve_max_ms) : null,
      joined: joined.slice(0, JOINED_MAX).map(summaryOf),
      openings: item.openings.map(iso),
      ...given({ retry_at: isoOrNull(item.retry_at) }),
    } satisfies W.OpsItem);
  }

  /**
   * GetAppRecord: what an app's page shows beyond its status. The operations its app.toml declares, each with its latest
   * runs from the ledger (its runs only: not undos), and the app's items in any state, newest first. The ledger's rows of the app are read once (no index by app: the policy's
   * audit retention bounds them); the items through their (app, code, object) key.
   */
  record(name: string, now: number): HomeAnswer<W.AppRecord> {
    const entry = name.startsWith(RECORD_PREFIX) ? name.slice(RECORD_PREFIX.length) : '';
    const registry = this.deps.registry();
    if (!registry.entries.some((known) => known.id === entry)) return refusal('not_found');
    const runs = this.deps.readRows<{
      run_id: string;
      via: W.AppOperationRun['via'];
      item: number | null;
      op: string;
      state: RunState;
      code: string | null;
      at: number;
      finished_at: number | null;
    }>(
      `SELECT run_id, via, item, op, state, code, at, finished_at FROM (SELECT *, row_number() OVER
        (PARTITION BY op ORDER BY at DESC, rowid DESC) AS n FROM ops_runs WHERE app = ? AND kind = 'run') WHERE n <= ? ORDER BY at DESC, run_id`,
      entry,
      APP_RUNS_MAX,
    );
    const operations = registry.operations.filter((operation) => operation.entry === entry);
    const { items, total } = this.deps.inbox.ofApp(sourceOf(entry), APP_ITEMS_MAX);
    return {
      ok: true,
      value: answer(AppRecordSchema, {
        name: `${RECORD_PREFIX}${entry}`,
        generated_at: iso(now),
        operations: operations.map((operation) => ({
          id: operation.id,
          title: operation.title,
          description: operation.description,
          tier: operation.tier,
          undo: operation.undo,
          until_max_hours: operation.until_max_hours,
          per_utc_day: operation.per_utc_day,
          home_only: operation.via !== null && operation.via.every((via) => via === 'owner_home'),
          runs: runs
            .filter((run) => run.op === operation.id)
            .map((run) => ({
              run_id: run.run_id,
              via: run.via,
              item: run.item === null ? null : `${ITEM_PREFIX}${itemId(run.item)}`,
              state: run.state,
              code: run.code,
              at: iso(run.at),
              finished_at: isoOrNull(run.finished_at),
            })),
        })),
        items: items.map(summaryOf),
        items_omitted: Math.max(total - items.length, 0),
      } satisfies W.AppRecord),
    };
  }

  /** DecideOpsItem, as the connection `home`: exactly the decision's own fields, else `invalid_input`. */
  async decide(input: HomeDecision, now: number): Promise<HomeAnswer<W.DecideOpsItemResponse>> {
    const id = input.name.startsWith(ITEM_PREFIX) ? input.name.slice(ITEM_PREFIX.length) : '';
    const decision = decisionOf(input);
    if (decision === null || parseItemId(id) === null) return refusal('invalid_input');
    const outcome = await this.deps.guardrails.decide(
      'home',
      {
        request_id: input.request_id,
        item_id: id,
        etag: input.etag,
        decision,
        ...(input.proof === undefined ? {} : { proof: input.proof }),
      },
      now,
    );
    return settled(outcome, (result) =>
      answer(DecideOpsItemResponseSchema, {
        etag: result.item.etag,
        state: result.item.state,
      } satisfies W.DecideOpsItemResponse),
    );
  }

  /** SetOpsSwitch, as the connection `home`. */
  async setSwitch(
    name: string,
    value: string,
    proof: string | undefined,
    requestId: string,
    now: number,
  ): Promise<HomeAnswer<W.SetOpsSwitchResponse>> {
    const setting = name.startsWith(SWITCH_PREFIX) ? name.slice(SWITCH_PREFIX.length) : '';
    const outcome = await this.deps.guardrails.setSwitch(
      'home',
      { request_id: requestId, setting, value, ...(proof === undefined ? {} : { proof }) },
      now,
    );
    return settled(outcome, (result) =>
      answer(SetOpsSwitchResponseSchema, { ops_switch: switchOf(result.switch) } satisfies W.SetOpsSwitchResponse),
    );
  }

  /** A batch chosen on the Storage page, confirmed and signed on Home. */
  async restoreStorageBatch(
    batch: string,
    proof: string | undefined,
    requestId: string,
    now: number,
  ): Promise<HomeAnswer<W.RestoreStorageBatchResponse>> {
    const outcome = await this.deps.guardrails.restoreStorageBatch(
      'home',
      { request_id: requestId, batch, ...(proof === undefined ? {} : { proof }) },
      now,
    );
    return settled(outcome, ({ run_id }) =>
      answer(RestoreStorageBatchResponseSchema, { run_id } satisfies W.RestoreStorageBatchResponse),
    );
  }

  /** UndoOpsChange, as the connection `home`, with the owner's passkey proof for exactly that change. */
  async undo(
    name: string,
    proof: string | undefined,
    requestId: string,
    now: number,
  ): Promise<HomeAnswer<W.UndoOpsChangeResponse>> {
    const changeId = name.startsWith(CHANGE_PREFIX) ? name.slice(CHANGE_PREFIX.length) : '';
    const outcome = await this.deps.guardrails.undoChange(
      'home',
      { request_id: requestId, change_id: changeId, ...(proof === undefined ? {} : { proof }) },
      now,
    );
    return settled(outcome, (result) =>
      answer(UndoOpsChangeResponseSchema, { run_id: result.run_id } satisfies W.UndoOpsChangeResponse),
    );
  }
}
