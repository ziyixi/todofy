/**
 * What HomeState answers OpsAgentApi and OpsReportApi (docs/design.md §16; ops-agent.ts, ops-report.ts): the
 * dashboard.ops.v1 methods of proto/dashboard/ops/v1/ops_agent.proto, each on the guardrails (guardrails/gate.ts) or the
 * inbox's reads, with the connection the entrypoint's binding named (`agent`: `/ops`, `owner`: `/ops-owner`).
 *
 * - The wire's inputs (checked by the entrypoint with their schema) become the guardrails' own inputs, field for field; a
 *   decision or a command takes exactly its kind's fields (any other is `invalid_input`). Every answer is checked against
 *   its schema before it leaves (a bug throws, never a wrong answer).
 * - An item reads the same on both connections: Home's evidence, its error's card, the last repair's report, what follows
 *   from it, and its newest operations. The words of the cards are the repository's; a report's are the repair run's.
 * - The brief (items/brief.ts): the open items with their cards, the reports and operations of its window, the
 *   guardrails' changes, how the repairs themselves are, the brief's own previous reads (recorded by this read, its only
 *   write) and the headline: the usage line that runs out first at its recent rate (usage-history.ts headlineOf; not
 *   connected before Home computed a forecast today), the open items whose backup is stale, and the reserved apps'
 *   reported numbers. Its window starts at the asked `since`, or the previous full read (at most WINDOW_MAX_MS back).
 * - A reserved app's report (its identity from the binding's props, checked against the policy) is stored as that app's
 *   last one; it answers no operation: none waits for such an app.
 */
import type * as W from '@ziyixi/proto/dashboard/ops/v1/ops_agent_wire';
import {
  CommandResponseSchema,
  DecideResponseSchema,
  ReadBriefResponseSchema,
  ReadFixesResponseSchema,
  ReadItemResponseSchema,
  ReadItemsResponseSchema,
  ReadOverviewResponseSchema,
  ReportFixResponseSchema,
  ReportResponseSchema,
} from '@ziyixi/proto/dashboard/ops/v1/ops_agent_pb';
import type { DescMessage } from '@ziyixi/proto/protobuf';
import { fromWire, toWire, type WireOf } from '@ziyixi/proto/wire-json';
import type { Guardrails, ItemDetail, ItemRef, OwnerDecision, Refused, RunView, Ticket } from './guardrails/gate.ts';
import type { RepairWake } from './guardrails/wake.ts';
import { given } from './given.ts';
import { buildBrief, headlineView, WINDOW_MAX_MS, type HeadlineFacts, type OpRepair } from './items/brief.ts';
import { cardOf, type Cards } from './items/cards.ts';
import { itemId, ITEMS_MAX, parseItemId, type Item, type Via } from './items/schema.ts';
import type { ItemStore } from './items/store.ts';
import type { AgentMode, PolicyState } from './ops-policy.ts';
import { NO_CHANGES_VIEW, type InfraChangesView } from './infra-changes.ts';
import type { Switches } from './guardrails/switches.ts';
import type { SignalCard } from './signal-cards.ts';
import { iso, isoOrNull, parseTimestamp } from './time.ts';
import { renewalDue } from './connection-renewal.ts';

/** The connection a binding's props name. */
export type OpsRole = 'agent' | 'owner';
export type OpsMethod = keyof W.OpsAgentService;

/** The connection each role is, in the guardrails' and the audit's words. */
export const ROLE_VIA: Readonly<Record<OpsRole, Via>> = { agent: 'ops', owner: 'ops_owner' };

/** The methods each connection has: OpsAgentApi refuses any other before it reaches Home, and Home again. */
export const ROLE_METHODS: Readonly<Record<OpsRole, readonly OpsMethod[]>> = {
  agent: ['readOverview', 'readItems', 'readItem', 'readFixes', 'reportFix'],
  owner: ['readBrief', 'readItem', 'decide', 'command'],
};

/** An item list's page at most, and the open items an item's answer lists as following from it. */
export const ITEMS_PAGE_MAX = 50;
const JOINED_MAX = 32;

/** The `state` document of a reserved app's last report. */
export const REPORT_PREFIX = 'report:';

/** A reserved app's last report as Home stored it. */
export interface StoredReport {
  readonly received_at: number;
  readonly report: W.ReportRequest;
}

export interface OpsCallsDeps {
  readonly guardrails: Guardrails;
  readonly inbox: ItemStore;
  readonly switches: Switches;
  /** HomeState's loaded policy state. */
  readonly policy: () => PolicyState;
  /** The error cards in force (the private apps' join with the settings). */
  readonly cards: () => Cards;
  /** The wakes of the repair run: when one last called, and whether nobody answers. */
  readonly wake: Pick<RepairWake, 'lastSeen' | 'unanswered'>;
  /** Home's last completed tick. */
  readonly lastTickAt: () => number | null;
  /** The stored report of `app`, or null. */
  readonly report: (app: string) => StoredReport | null;
  readonly putReport: (app: string, report: StoredReport, now: number) => void;
  /** The usage line that runs out first at `now` and in how many days (usage-history.ts headlineOf); null: no forecast. */
  readonly usageHeadline?: (now: number) => { readonly row: string; readonly days_left: number } | null;
  /** The CI and infrastructure merges on main at or after `since` (infra-changes.ts changesView); absent: not connected. */
  readonly infraChanges?: (since: number, now: number) => InfraChangesView;
}

/** An answer of its schema, checked the way a reader reads it; one that breaks a rule is a bug and throws. */
function answer<Desc extends DescMessage>(schema: Desc, value: unknown): WireOf<Desc> {
  return toWire(schema, fromWire(schema, value, { strict: true }).message);
}

/** Whether `value` gives no field but `kind` and `keys`: the shape of one kind of a decision or a command. */
function only(value: object, keys: readonly string[]): boolean {
  return Object.entries(value).every(([key, entry]) => key === 'kind' || entry === undefined || keys.includes(key));
}

function itemRefOf(item: ItemRef | undefined): W.ItemRef | null {
  return item === undefined ? null : { id: item.id, etag: item.etag, state: item.state };
}

function noteOf(note: Item['owner_note']): W.OwnerNote | null {
  return note === null ? null : { text: note.text, at: iso(note.at), relayed: true };
}

/** An item's cause (`<source>/<code>`, items/cards.ts keyOf) as the wire names a signal. */
function causeOf({ cause }: Pick<Item, 'cause'>): W.SignalRef | null {
  if (cause === null) return null;
  const at = cause.indexOf('/');
  return { source: cause.slice(0, at), code: cause.slice(at + 1) };
}

function reportOf({ report }: Pick<Item, 'report'>): W.RepairReport | null {
  return report === null
    ? null
    : {
        at: iso(report.at),
        result: report.result,
        summary: report.summary,
        pull_request: report.pull_request ?? null,
        ask: report.ask ?? null,
        step: report.step ?? null,
        answer: report.answer?.yes ?? null,
      };
}

function agentItemOf(item: Item): W.AgentItem {
  return {
    id: item.id,
    etag: item.etag,
    app: item.app,
    code: item.code,
    object: item.object,
    state: item.state,
    active: item.active,
    first_seen: iso(item.first_seen),
    opened_at: iso(item.opened_at),
    last_seen: iso(item.last_seen),
    state_at: iso(item.state_at),
    harmless_until: isoOrNull(item.harmless_until),
    shelved_until: isoOrNull(item.shelved_until),
    reason: item.reason,
    evidence: item.evidence,
    owner_note: noteOf(item.owner_note),
    linked_to: item.linked_to === null ? null : itemId(item.linked_to),
    linked_until: isoOrNull(item.linked_until),
    openings: item.openings.map(iso),
    ...given({
      handler: item.handler,
      cause: causeOf(item),
      retry_at: isoOrNull(item.retry_at),
      report: reportOf(item),
    }),
  };
}

function summaryOf(item: Item, cards: Cards): W.ItemSummary {
  const card = cardOf(cards, item.app, item.code);
  return {
    id: item.id,
    etag: item.etag,
    app: item.app,
    code: item.code,
    object: item.object,
    state: item.state,
    active: item.active,
    opened_at: iso(item.opened_at),
    state_at: iso(item.state_at),
    has_owner_note: item.owner_note !== null,
    ...given({
      title: card?.name ?? null,
      loss: card?.loss ?? null,
      handler: item.handler,
      cause: causeOf(item),
    }),
  };
}

function cardView(card: SignalCard | null): W.Card | null {
  return card === null
    ? null
    : {
        title: card.name,
        loss: card.loss,
        loss_text: card.loss_text ?? null,
        repair: card.repair,
        owner_step: card.owner_step ?? null,
        note: card.note ?? null,
      };
}

function runOf(run: RunView): W.AgentRun {
  return {
    run_id: run.run_id,
    app: run.app,
    op: run.op,
    state: run.state,
    code: run.code,
    at: iso(run.at),
    finished_at: isoOrNull(run.finished_at),
    effect_until: isoOrNull(run.effect_until),
    counters: run.counters,
    verify: run.verify,
  };
}

function viewOf(detail: ItemDetail, cards: Cards): W.AgentItemView {
  return {
    item: agentItemOf(detail.item),
    joined: detail.joined.slice(0, JOINED_MAX).map((item) => summaryOf(item, cards)),
    runs: detail.runs.map(runOf),
    ...given({ card: cardView(detail.card), root: detail.root }),
  };
}

function ticketOf(ticket: Ticket, cards: Cards): W.Ticket {
  return {
    why: ticket.why,
    view: viewOf(ticket, cards),
    lock: { ...ticket.lock, expires_at: iso(ticket.lock.expires_at) },
    ...(ticket.public_grant === undefined ? {} : { public_grant: ticket.public_grant }),
    ...(ticket.private_grant === undefined ? {} : { private_grant: ticket.private_grant }),
  };
}

/** The owner's decision as the guardrails take it, or null when `given` is malformed (a field its kind does not take). */
function ownerDecision(given: W.DecideRequest['decision']): OwnerDecision | null {
  const until = given.until === undefined ? null : parseTimestamp(given.until);
  switch (given.kind) {
    case 'owner_done':
      return only(given, []) ? { kind: given.kind } : null;
    case 'answer':
      return given.yes !== undefined && only(given, ['yes']) ? { kind: given.kind, yes: given.yes } : null;
    case 'note':
      return given.note !== undefined && only(given, ['note']) ? { kind: given.kind, note: given.note } : null;
    case 'shelve':
      return until !== null && only(given, ['until']) ? { kind: given.kind, until } : null;
    case 'close':
      return given.reason !== undefined && only(given, ['reason']) ? { kind: given.kind, reason: given.reason } : null;
    default:
      return null;
  }
}

/** The command as the guardrails take it (guardrails/command.ts), or null for a field its kind does not take. */
function ownerCommand(given: W.CommandRequest['command']): Record<string, unknown> | null {
  const ends = {
    ...(given.hours === undefined ? {} : { hours: given.hours }),
    ...(given.until === undefined ? {} : { until: given.until }),
  };
  switch (given.kind) {
    case 'switch':
      return only(given, ['switch', 'to']) ? { kind: given.kind, switch: given.switch, to: given.to } : null;
    case 'tighten':
      return only(given, ['app', 'op', 'hours', 'until'])
        ? { kind: given.kind, app: given.app, op: given.op, ...ends }
        : null;
    case 'undo':
      return only(given, ['change_id']) ? { kind: given.kind, change_id: given.change_id } : null;
    case 'owner_question':
      return only(given, ['app', 'note']) ? { kind: given.kind, app: given.app, note: given.note } : null;
    case 'usage_window':
      return only(given, ['hours', 'until']) ? { kind: given.kind, ...ends } : null;
    default:
      return null;
  }
}

/** A refusal's shared fields. */
const refusal = (outcome: Refused): { ok: false; code: string; home_path: string | null } => ({
  ok: false,
  code: outcome.code,
  home_path: outcome.home_path ?? null,
});
const OK = { ok: true, code: null, home_path: null } as const;
const malformed = { ok: false, code: 'invalid_input', home_path: null } as const;

export class OpsCalls {
  private readonly deps: OpsCallsDeps;

  constructor(deps: OpsCallsDeps) {
    this.deps = deps;
  }

  /** `method` of OpsAgentService for `role`, its input checked by the entrypoint; throws `connection_not_allowed` for another role's. */
  async call(role: OpsRole, method: OpsMethod, input: unknown, now: number): Promise<unknown> {
    if (!(ROLE_METHODS[role] as readonly string[]).includes(method)) throw new Error('connection_not_allowed');
    switch (method) {
      case 'readOverview':
        return this.overview(now);
      case 'readItems':
        return this.items(input as W.ReadItemsRequest);
      case 'readItem':
        return this.item(role, (input as W.ReadItemRequest).item_id);
      case 'readFixes':
        return this.fixes(now);
      case 'reportFix':
        return this.reportFix(input as W.ReportFixRequest, now);
      case 'readBrief':
        return this.brief(input as W.ReadBriefRequest, now);
      case 'decide':
        return this.decide(input as W.DecideRequest, now);
      case 'command':
        return this.command(input as W.CommandRequest, now);
    }
  }

  private open(): Item[] {
    return this.deps.inbox.list({ limit: ITEMS_MAX });
  }

  private overview(now: number): W.ReadOverviewResponse {
    const open = this.open();
    const handlers = open.reduce<Record<string, number>>((counts, item) => {
      // Once their step is done, Home watches whether it helped.
      const done = item.handler === 'owner' && item.state !== 'new';
      const who = item.cause === null ? (done ? 'home' : item.handler) : 'joined';
      return who === null ? counts : { ...counts, [who]: (counts[who] ?? 0) + 1 };
    }, {});
    return answer(ReadOverviewResponseSchema, {
      generated_at: iso(now),
      agent_mode: this.deps.switches.effective('agent_mode', this.deps.policy()) as AgentMode,
      states: this.deps.inbox.stateCounts(),
      headline: headlineView(this.headline(open, now)),
      handlers,
    } satisfies W.ReadOverviewResponse);
  }

  private items(input: W.ReadItemsRequest): W.ReadItemsResponse {
    const limit = input.limit ?? ITEMS_PAGE_MAX;
    const after = input.after === undefined ? 0 : (parseItemId(input.after) ?? 0);
    const found = this.deps.inbox.list({
      ...(input.state === undefined ? {} : { state: input.state }),
      ...(input.app === undefined ? {} : { app: input.app }),
      after,
      limit,
    });
    const cards = this.deps.cards();
    const page = found.slice(0, limit);
    const last = page[page.length - 1];
    return answer(ReadItemsResponseSchema, {
      items: page.map((item) => summaryOf(item, cards)),
      next: found.length > limit && last !== undefined ? last.id : null,
    } satisfies W.ReadItemsResponse);
  }

  private item(role: OpsRole, id: string): W.ReadItemResponse {
    const { guardrails } = this.deps;
    const detail = role === 'agent' ? guardrails.agentItem('ops', id) : guardrails.ownerItem('ops_owner', id);
    return answer(
      ReadItemResponseSchema,
      (detail.ok
        ? { ok: true, code: null, view: viewOf(detail, this.deps.cards()) }
        : { ok: false, code: detail.code }) satisfies W.ReadItemResponse,
    );
  }

  private async fixes(now: number): Promise<W.ReadFixesResponse> {
    const outcome = await this.deps.guardrails.fixList('ops', now);
    const cards = this.deps.cards();
    return answer(
      ReadFixesResponseSchema,
      (outcome.ok
        ? {
            ok: true,
            code: null,
            tickets: outcome.tickets.map((ticket) => ticketOf(ticket, cards)),
            more: outcome.more,
          }
        : { ok: false, code: outcome.code, tickets: [], more: false }) satisfies W.ReadFixesResponse,
    );
  }

  private async reportFix(input: W.ReportFixRequest, now: number): Promise<W.ReportFixResponse> {
    const { summary } = input;
    // What a report always says; the field came after the message, so the wire cannot require it.
    if (summary === undefined) return answer(ReportFixResponseSchema, { ok: false, code: 'invalid_input', item: null });
    const outcome = await this.deps.guardrails.fixReport('ops', { ...input, summary }, now);
    return answer(
      ReportFixResponseSchema,
      (outcome.ok
        ? { ok: true, code: null, item: itemRefOf(outcome.item) }
        : { ok: false, code: outcome.code, item: null }) satisfies W.ReportFixResponse,
    );
  }

  private async decide(input: W.DecideRequest, now: number): Promise<W.DecideResponse> {
    const decision = ownerDecision(input.decision);
    if (decision === null) return answer(DecideResponseSchema, { ...malformed, item: null });
    const outcome = await this.deps.guardrails.decide(
      'ops_owner',
      { request_id: input.request_id, item_id: input.item_id, etag: input.etag, decision },
      now,
    );
    const value: W.DecideResponse = outcome.ok
      ? { ...OK, item: itemRefOf(outcome.item) }
      : { ...refusal(outcome), item: null };
    return answer(DecideResponseSchema, value);
  }

  private async command(input: W.CommandRequest, now: number): Promise<W.CommandResponse> {
    const command = ownerCommand(input.command);
    const empty = { applied: null, until: null, item: null, run_id: null };
    if (command === null) return answer(CommandResponseSchema, { ...malformed, ...empty });
    const outcome = await this.deps.guardrails.command('ops_owner', { request_id: input.request_id, command }, now);
    const value: W.CommandResponse = outcome.ok
      ? {
          ...OK,
          applied: outcome.applied,
          until: isoOrNull(outcome.until),
          item: itemRefOf(outcome.item),
          run_id: outcome.run_id ?? null,
        }
      : { ...refusal(outcome), ...empty };
    return answer(CommandResponseSchema, value);
  }

  // ---- the brief -------------------------------------------------------------------------------------------

  private headline(items: readonly Item[], now: number): HeadlineFacts {
    const state = this.deps.policy();
    const reported = (state.policy?.reserved_apps ?? []).flatMap((app) => {
      const stored = this.deps.report(app);
      return stored === null ? [] : [Object.entries(stored.report.headline).map(([code, value]) => ({ code, value }))];
    });
    return {
      usage: this.deps.usageHeadline?.(now) ?? null,
      backups_overdue: items.filter((item) => item.code === 'backup_stale' && item.active).length,
      private: reported.length === 0 ? null : reported.flat(),
    };
  }

  /** The items Home's operations did their part for at or after `since`, as they are now. */
  private opRepairs(since: number): OpRepair[] {
    return this.deps.inbox.eventsSince('op_done', since).flatMap(({ item, at }) => {
      const found = this.deps.inbox.get(item);
      return found === null ? [] : [{ item: found, at }];
    });
  }

  private brief(input: W.ReadBriefRequest, now: number): W.ReadBriefResponse {
    const { inbox, guardrails, wake } = this.deps;
    const reads = inbox.briefRead(now, input.mode);
    const asked = input.since === undefined ? null : parseTimestamp(input.since);
    // The brief's own window (buildBrief clamps it the same way), so the rows read are the ones it shows.
    const since = Math.min(Math.max(asked ?? reads.last_full_at ?? now - WINDOW_MAX_MS, now - WINDOW_MAX_MS), now);
    const items = this.open();
    const facts = guardrails.briefFacts(now);
    const brief = buildBrief({
      now,
      mode: input.mode,
      since,
      cards: this.deps.cards(),
      items,
      reported: inbox.reportedSince(since),
      op_repairs: this.opRepairs(since),
      changes: facts.changes,
      health: {
        repairs_stopped: facts.repairs_stopped,
        repair_seen_at: wake.lastSeen(),
        repair_unanswered: !facts.repairs_stopped && wake.unanswered(now),
        last_tick_at: this.deps.lastTickAt(),
        last_read_at: reads.last_read_at,
        renewal_due: renewalDue(this.deps.policy(), now),
      },
      headline: this.headline(items, now),
      infra_changes: this.deps.infraChanges?.(since, now) ?? NO_CHANGES_VIEW,
    });
    // The policy's instructions for the daily report ride beside the bounded brief.
    const instructions = input.mode === 'full' ? this.deps.policy().policy?.prompts?.brief : undefined;
    return answer(ReadBriefResponseSchema, instructions === undefined ? brief : { ...brief, instructions });
  }

  // ---- a reserved app's report -----------------------------------------------------------------------------

  /** OpsReportApi's report of `app`: refused (`connection_not_allowed`) unless the loaded policy reserves it. */
  report(app: string, input: W.ReportRequest, now: number): W.ReportResponse {
    if (!(this.deps.policy().policy?.reserved_apps.includes(app) ?? false)) throw new Error('connection_not_allowed');
    this.deps.putReport(app, { received_at: now, report: input }, now);
    return answer(ReportResponseSchema, { received_at: iso(now), operations: [] } satisfies W.ReportResponse);
  }
}
