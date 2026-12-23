/**
 * What HomeState answers Home's pages of the incident inbox (docs/design.md "Home's pages"): the owner API's
 * GetOpsInbox, ListOpsItems, GetOpsItem, DecideOpsItem, SetOpsSwitch, UndoOpsChange and ClearOpsIncident
 * (proto/dashboard/ui/v1/dashboard_ui_service.proto). The reads come from the inbox (items/), its audit and the
 * guardrails' facts; every write goes through the guardrails (guardrails/gate.ts) as the connection `home`, the
 * owner behind Access whose mutations the owner API checked for Origin and CSRF.
 *
 * - The inbox: the items that need the owner (not shelved; first those that wait for the owner, then those whose
 *   condition recovered and that only wait for Home to close them, a security item among them too: critical first
 *   within each, then the oldest), the agent's latest successful writes on items, the changes in effect an operation
 *   made, the two switches, the open incidents, the agent's health and the assistant's last read of the brief (read
 *   here, never recorded: only ops_brief records its reads), and the owner's passkeys registered or removed in the last
 *   7 days and the proofs they answered in the last 24 hours (passkeys.ts audits them).
 * - Home shows the security class's items in full, as the assistant's read does: only Home decides them. Home's
 *   self-test item is left out of the inbox, the list and the counts, as the brief leaves it out; its own page still
 *   answers.
 * - Text an agent wrote (a fix plan's) and the owner's relayed words reach the page bounded as the inbox stored them;
 *   the page shows them as plain text, marked as whose they are.
 * - A write's refusal is the guardrails' closed code; a passkey proof's (or its absence) is told apart for the owner
 *   API, which answers PASSKEY_REQUIRED for it and OPS_REFUSED for any other.
 */
import {
  AppRecordSchema,
  ClearOpsIncidentResponseSchema,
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
  awaitsClose,
  itemId,
  ITEMS_MAX,
  parseItemId,
  PASSKEY_AUDIT_OPS,
  SELFTEST_CODE,
  type FixPlan,
  type Item,
  type PlanOption,
} from './items/schema.ts';
import { BRIEF_READS_KEY, ENDED_STATES, type ItemStore } from './items/store.ts';
import {
  INCIDENT_ITEM,
  type Guardrails,
  type GuardCode,
  type HomeChange,
  type HomeItemView,
  type Outcome,
  type SwitchView,
} from './guardrails/gate.ts';
import { appOfSource, HOME_SOURCE, sourceOf } from './guardrails/rules.ts';
import type { RunState } from './guardrails/schema.ts';
import { isSelftestOp } from './guardrails/selftest.ts';
import { INCIDENT_NAMES, type IncidentName } from './guardrails/switches.ts';
import type { PolicyState } from './ops-policy.ts';
import { sourcesOf } from './registry.ts';
import type { RegistryDef } from './registry-types.ts';
import type { ProofRefusal } from './passkeys.ts';
import { DAY_MS, iso, isoOrNull, parseTimestamp } from './time.ts';

/** Bounds of the inbox's lists (the IDL's max_items). */
export const NEEDS_OWNER_MAX = 20;
export const ACTIVITY_MAX = 12;
/** The passkeys' registrations and removals (shown for PASSKEY_CHANGES_MS) and proofs (PASSKEY_PROOFS_MS) listed. */
export const PASSKEY_ACTIVITY_MAX = 20;
export const PASSKEY_CHANGES_MS = 7 * DAY_MS;
export const PASSKEY_PROOFS_MS = DAY_MS;
/** The audit params of a proof that name what else its purpose acts on (passkeys.ts #proofEvent), first found first. */
const PASSKEY_TARGETS = ['plan_id', 'value', 'incident', 'key_id', 'app', 'change', 'decision', 'removes'] as const;
export const HISTORY_MAX = 20;
export const PAGE_MAX = 50;
/** An app's page (GetAppRecord): its items listed, and each operation's runs (the IDL's max_items). */
export const APP_ITEMS_MAX = 20;
export const APP_RUNS_MAX = 3;
/** The reasons the owner closes an item with on Home ("不用修", "已在别处修好"). */
export const CLOSE_REASONS: readonly string[] = ['not_needed', 'fixed_elsewhere'];
const ITEM_PREFIX = 'opsItems/';
const CHANGE_PREFIX = 'opsChanges/';
const SWITCH_PREFIX = 'opsSwitches/';
const INCIDENT_PREFIX = 'opsIncidents/';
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
  /** The operations the apps declare (their titles name what ran), the guardrails' synthetic ones too. */
  readonly registry: RegistryDef;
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
  readonly plan_id?: string;
  readonly fingerprint?: string;
  readonly proof?: string;
  readonly until?: string;
  readonly reason?: string;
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

function options(plan: FixPlan | null): PlanOption[] {
  return plan === null ? [] : [plan.recommendation, ...plan.alternatives];
}

type Approvable = HomeItemView['approvable'];

/** `op`'s title as an app declares it (app.toml): in `source`'s app first, else any app's; null for an inbox event. */
function titleOf(registry: RegistryDef, source: string | null, op: string): string | null {
  const app = source === null ? null : appOfSource(source);
  const found =
    registry.operations.find((operation) => operation.id === op && operation.entry === app) ??
    registry.operations.find((operation) => operation.id === op);
  return found?.title ?? null;
}

function optionOf(registry: RegistryDef, option: PlanOption, approvable: Approvable): W.OpsPlanOption {
  const offered = approvable.find((entry) => entry.plan_id === option.plan_id);
  return {
    plan_id: option.plan_id,
    fingerprint: option.fingerprint,
    version: option.version,
    type: option.type,
    op: option.op,
    target: option.target,
    params: Object.fromEntries(
      Object.entries(option.params).filter((entry): entry is [string, number] => typeof entry[1] === 'number'),
    ),
    scope: option.scope,
    summary: option.summary.text,
    approvable: offered !== undefined,
    home_only: offered?.home_only ?? false,
    op_title: option.type === 'runtime_op' ? titleOf(registry, option.target, option.op) : null,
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
    blocked_by: view.blocked_by,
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

/** Critical first, then the longest waiting. */
function urgency(a: Item, b: Item): number {
  const critical = Number(b.severity === 'critical') - Number(a.severity === 'critical');
  return critical !== 0 ? critical : a.state_at - b.state_at || a.number - b.number;
}

export class OpsHome {
  private readonly deps: OpsHomeDeps;

  constructor(deps: OpsHomeDeps) {
    this.deps = deps;
  }

  private summaryOf(item: Item): W.OpsItemSummary {
    const approvable = this.deps.guardrails.homeApprovable(item);
    return {
      name: itemName(item),
      etag: item.etag,
      app: item.app,
      code: item.code,
      severity: item.severity,
      state: item.state,
      active: item.active,
      security: this.deps.guardrails.isSecurity(item),
      opened_at: iso(item.opened_at),
      state_at: iso(item.state_at),
      shelved_until: isoOrNull(item.shelved_until),
      conclusion: item.plan?.conclusion.text ?? null,
      recommendation: item.plan === null ? null : optionOf(this.deps.registry, item.plan.recommendation, approvable),
    };
  }

  /** GetOpsInbox. */
  inbox(now: number): W.OpsInbox {
    const state = this.deps.policy();
    // What needs the owner: those that wait for the owner first, then those that only wait for Home to close them
    // (items/schema.ts awaitsClose), each by urgency. The page reads the cut list by it: when the list holds one that
    // awaits its close, every item it left out (`needs_owner_omitted`) does too; else it counts them as waiting.
    const all = this.deps.inbox.list({ state: 'needs_owner', after: 0, limit: ITEMS_MAX });
    const closing = (item: Item): boolean => awaitsClose(item, state.policy !== null);
    const waiting = [...all.filter((item) => !closing(item)).sort(urgency), ...all.filter(closing).sort(urgency)];
    const facts = this.deps.guardrails.homeFacts(now);
    const activity = this.deps.readRows<ActivityRow>(
      `SELECT a.at AS at, a.via AS via, a.item AS item, i.app AS app, i.code AS code, a.op AS op,
        a.result AS result, a.verify AS verify FROM ops_audit a JOIN ops_items i ON i.number = a.item
        WHERE a.via = 'ops' AND a.result = 'ok' AND NOT (i.app = ? AND i.code = ?) ORDER BY a.at DESC, a.rowid DESC LIMIT ?`,
      HOME_SOURCE,
      SELFTEST_CODE,
      ACTIVITY_MAX,
    );
    const incidents = INCIDENT_NAMES.flatMap((name): W.OpsIncident[] => {
      const incident = facts.incidents[name];
      if (incident === undefined) return [];
      const item = this.deps.inbox.find(HOME_SOURCE, INCIDENT_ITEM[name]);
      return [
        {
          name: `${INCIDENT_PREFIX}${name}`,
          first_at: iso(incident.first_at),
          last_at: iso(incident.last_at),
          count: incident.count,
          item: item === null ? null : itemName(item),
        },
      ];
    });
    const reads = this.deps.readRows<{ doc: string }>('SELECT doc FROM state WHERE key = ?', BRIEF_READS_KEY)[0];
    const lastRead =
      reads === undefined ? null : ((JSON.parse(reads.doc) as { last_read_at?: number }).last_read_at ?? null);
    return answer(OpsInboxSchema, {
      name: 'opsInbox',
      generated_at: iso(now),
      policy: state.policy === null ? 'missing' : state.status === 'draft' ? 'draft' : 'active',
      needs_owner: waiting.slice(0, NEEDS_OWNER_MAX).map((item) => this.summaryOf(item)),
      needs_owner_omitted: Math.max(waiting.length - NEEDS_OWNER_MAX, 0),
      activity: activity.map((row) => activityOf(this.deps.registry, row)),
      changes: facts.changes.slice(0, NEEDS_OWNER_MAX).map((change) => changeOf(this.deps.registry, change)),
      switches: facts.switches.map(switchOf),
      incidents,
      health: {
        last_round_result: facts.health.last_round?.result ?? null,
        last_round_at: isoOrNull(facts.health.last_round?.at ?? null),
        round_running: facts.health.round_running,
        agent_stopped: facts.health.agent_stopped,
        agent_missing: facts.health.agent_missing,
        brief_read_at: isoOrNull(lastRead),
        last_tick_at: isoOrNull(this.deps.lastTickAt()),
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
    const apps = domain === undefined ? {} : { apps: sourcesOf(this.deps.registry, domain) };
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
        ops_items: page.map((item) => this.summaryOf(item)),
        next_page_token: found.length > limit && last !== undefined ? token(last) : '',
      } satisfies W.ListOpsItemsResponse),
    };
  }

  /** GetOpsItem: the item in full, its runs and history, and what the owner may decide now. */
  item(name: string, now: number): HomeAnswer<W.OpsItem> {
    const view = this.deps.guardrails.homeItem(name.startsWith(ITEM_PREFIX) ? name.slice(ITEM_PREFIX.length) : '');
    if (!view.ok) return refusal(view.code);
    const { item, approvable } = view;
    const history = this.deps.readRows<{
      at: number;
      via: ActivityRow['via'];
      op: string;
      result: string;
      verify: string | null;
    }>(
      `SELECT at, via, op, result,
        verify FROM ops_audit WHERE item = ? ORDER BY at DESC, rowid DESC LIMIT ?`,
      item.number,
      HISTORY_MAX,
    );
    const bounds = this.deps.inbox.policy();
    const owner = item.state === 'needs_owner';
    const shelveMax = owner && bounds !== null ? iso(now + bounds.shelve_max_ms) : null;
    const decisions: W.OpsItem['decisions'] = !owner
      ? []
      : [
          ...(approvable.length > 0 ? ['approve' as const] : []),
          'reject',
          ...(shelveMax === null ? [] : ['shelve' as const]),
          'close',
          'owner_done',
        ];
    const plan = item.plan;
    return {
      ok: true,
      value: answer(OpsItemSchema, {
        name: itemName(item),
        etag: item.etag,
        app: item.app,
        code: item.code,
        object: item.object,
        severity: item.severity,
        state: item.state,
        active: item.active,
        security: view.security,
        first_seen: iso(item.first_seen),
        opened_at: iso(item.opened_at),
        critical_at: isoOrNull(item.critical_at),
        last_seen: iso(item.last_seen),
        state_at: iso(item.state_at),
        attempts: item.attempts.length,
        harmless_until: isoOrNull(item.harmless_until),
        shelved_until: isoOrNull(item.shelved_until),
        reason: item.reason,
        evidence: item.evidence,
        plan:
          plan === null
            ? null
            : {
                conclusion: plan.conclusion.text,
                root_cause: plan.root_cause.text,
                consequence: plan.consequence.text,
                options: options(plan).map((option) => optionOf(this.deps.registry, option, approvable)),
              },
        approved:
          item.approved === null
            ? null
            : { plan_id: item.approved.plan_id, type: item.approved.type, at: iso(item.approved.at) },
        owner_note: item.owner_note === null ? null : { text: item.owner_note.text, at: iso(item.owner_note.at) },
        runs: view.runs.map((run) => ({
          run_id: run.run_id,
          app: run.app,
          op: run.op,
          state: run.state,
          code: run.code,
          at: iso(run.at),
          finished_at: isoOrNull(run.finished_at),
          verify: run.verify,
          op_title: titleOf(this.deps.registry, run.app, run.op),
        })),
        history: history.map((row) => ({
          at: iso(row.at),
          via: row.via,
          item: itemName(item),
          app: item.app,
          code: item.code,
          op: row.op,
          result: row.result,
          verify: row.verify,
          op_title: titleOf(this.deps.registry, item.app, row.op),
        })),
        decisions,
        shelve_until_max: shelveMax,
        incidents: view.incidents,
      } satisfies W.OpsItem),
    };
  }

  /**
   * GetAppRecord: what an app's page shows beyond its status. The operations its app.toml declares (never the self-test
   * item's synthetic ones), each with its latest runs from the ledger (its runs only: not proposals or undos), and the
   * app's items in any state, newest first. The ledger's rows of the app are read once (no index by app: the policy's
   * audit retention bounds them); the items through their (app, code, object) key.
   */
  record(name: string, now: number): HomeAnswer<W.AppRecord> {
    const entry = name.startsWith(RECORD_PREFIX) ? name.slice(RECORD_PREFIX.length) : '';
    if (!this.deps.registry.entries.some((known) => known.id === entry)) return refusal('not_found');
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
    const operations = this.deps.registry.operations.filter(
      (operation) => operation.entry === entry && !isSelftestOp(entry, operation.id),
    );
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
        items: items.map((item) => this.summaryOf(item)),
        items_omitted: Math.max(total - items.length, 0),
      } satisfies W.AppRecord),
    };
  }

  /** DecideOpsItem, as the connection `home`: exactly the decision's own fields, else `invalid_input`. */
  async decide(input: HomeDecision, now: number): Promise<HomeAnswer<W.DecideOpsItemResponse>> {
    const id = input.name.startsWith(ITEM_PREFIX) ? input.name.slice(ITEM_PREFIX.length) : '';
    const extra = (allowed: readonly (keyof HomeDecision)[]): boolean =>
      (['plan_id', 'fingerprint', 'proof', 'until', 'reason'] as const).some(
        (key) => input[key] !== undefined && !allowed.includes(key),
      );
    let decision: Parameters<Guardrails['decide']>[1]['decision'] | null = null;
    switch (input.kind) {
      case 'approve':
        if (
          input.plan_id !== undefined &&
          input.fingerprint !== undefined &&
          !extra(['plan_id', 'fingerprint', 'proof'])
        ) {
          decision = { kind: 'approve', plan_id: input.plan_id, fingerprint: input.fingerprint };
        }
        break;
      // A close or shelve may carry a passkey proof: the guardrails take it for the items that need one.
      case 'shelve': {
        const until = input.until === undefined ? null : parseTimestamp(input.until);
        if (until !== null && !extra(['until', 'proof'])) decision = { kind: 'shelve', until };
        break;
      }
      case 'close':
        if (input.reason !== undefined && CLOSE_REASONS.includes(input.reason) && !extra(['reason', 'proof']))
          decision = { kind: 'close', reason: input.reason };
        break;
      case 'reject':
      case 'owner_done':
        if (!extra([])) decision = { kind: input.kind };
        break;
    }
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
        run_id: result.run_id ?? null,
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

  /** ClearOpsIncident, as the connection `home`. */
  async clear(
    name: string,
    proof: string | undefined,
    requestId: string,
    now: number,
  ): Promise<HomeAnswer<W.ClearOpsIncidentResponse>> {
    const incident = name.startsWith(INCIDENT_PREFIX) ? name.slice(INCIDENT_PREFIX.length) : '';
    const outcome = await this.deps.guardrails.clearIncident(
      'home',
      { request_id: requestId, incident, ...(proof === undefined ? {} : { proof }) },
      now,
    );
    return settled(outcome, (result: { incident: IncidentName }) =>
      answer(ClearOpsIncidentResponseSchema, {
        name: `${INCIDENT_PREFIX}${result.incident}`,
      } satisfies W.ClearOpsIncidentResponse),
    );
  }
}
