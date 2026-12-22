/**
 * What HomeState answers OpsAgentApi and OpsReportApi (docs/design.md §16; ops-agent.ts, ops-report.ts): the
 * dashboard.ops.v1 methods of proto/dashboard/ops/v1/ops_agent.proto, each on the guardrails (guardrails/gate.ts) or the
 * inbox's reads, with the connection the entrypoint's binding named (`agent`: `/ops`, `owner`: `/ops-owner`).
 *
 * - The wire's inputs (checked by the entrypoint with their schema) become the guardrails' own inputs, field for field:
 *   a fix plan's texts are marked agent_authored here, and a decision or a command takes exactly its kind's fields (any
 *   other is `invalid_input`, as the guardrails answer a malformed write). The agent's item event names the field that
 *   does not fit its kind instead (agentEventOf: `reason_missing`, `reason_not_allowed`, `plan_missing`,
 *   `plan_not_allowed`). Every answer is checked against its schema before it leaves (a bug throws, never a wrong
 *   answer).
 * - The brief (items/brief.ts): the open items and the audit window without Home's self-test item, the guardrails'
 *   changes and health, Home's last tick, the brief's own previous reads (recorded by this read, its only write) and the
 *   headline: the usage line that runs out first at its recent rate (usage-history.ts headlineOf; not connected before
 *   Home computed a forecast today), the open items whose backup is stale as the overdue backups, and the reserved apps'
 *   reported numbers. Its window starts at the asked `since`, or the previous full read (at most
 *   WINDOW_MAX_MS back). The activity lists the successful writes only, refusals counted by code, on every item but
 *   Home's self-test one, the security class's included.
 * - The owner's ops_item_get shows every item in full, the security class's too, with the agent's view of it beside
 *   (its evidence, times, attempts, rule and newest runs): the owner reads through the assistant all that the agent
 *   reads.
 * - The fix runs' tools answer `not_yet_available` only where FIX_RUNS_OPEN is not passed (tests); Home passes it,
 *   true.
 * - A reserved app's report (OpsReportApi) is stored whole as `report:<app>` in HomeState's `state` and feeds the
 *   brief's headline; it answers the operations waiting for that app, none while no reserved app has an operation.
 */
import type * as W from '@ziyixi/proto/dashboard/ops/v1/ops_agent_wire';
import {
  CheckinResponseSchema,
  CommandResponseSchema,
  DecideResponseSchema,
  ReadBriefResponseSchema,
  ReadFixesResponseSchema,
  ReadItemResponseSchema,
  ReadItemsResponseSchema,
  ReadOverviewResponseSchema,
  ReportResponseSchema,
  ResetSelftestResponseSchema,
  ReportFixResponseSchema,
  RunItemOpResponseSchema,
  WriteItemResponseSchema,
} from '@ziyixi/proto/dashboard/ops/v1/ops_agent_pb';
import type { DescMessage } from '@ziyixi/proto/protobuf';
import { fromWire, toWire, type WireOf } from '@ziyixi/proto/wire-json';
import type {
  AgentEvent,
  AgentItemView,
  AgentRunView,
  ExplainAssignment,
  FixAssignment,
  ItemSignal,
  Guardrails,
  ItemRef,
  OwnerDecision,
  OwnerItemView,
  Refused,
} from './guardrails/gate.ts';
import { HOME_SOURCE } from './guardrails/rules.ts';
import {
  ACTIVITY_MAX,
  buildBrief,
  headlineView,
  WINDOW_MAX_MS,
  type FixEvent,
  type HeadlineFacts,
} from './items/brief.ts';
import { isSelftest, itemId, parseItemId, SELFTEST_CODE, type FixPlan, type Item, type Via } from './items/schema.ts';
import type { ItemStore } from './items/store.ts';
import type { ActivityRow, ReadRows } from './items/audit.ts';
import { briefPolicy, type AgentMode, type PolicyRule, type PolicyState } from './ops-policy.ts';
import { NO_CHANGES_VIEW, type InfraChangesView } from './infra-changes.ts';
import type { Switches } from './guardrails/switches.ts';
import { iso, isoOrNull, parseTimestamp } from './time.ts';
import { slotAt } from './guardrails/windows.ts';
import type { Suggestion } from './guardrails/suggestions.ts';
import { renewalDue } from './connection-renewal.ts';

/** The connection a binding's props name. */
export type OpsRole = 'agent' | 'owner';
export type OpsMethod = keyof W.OpsAgentService;

/** The connection each role is, in the guardrails' and the audit's words. */
export const ROLE_VIA: Readonly<Record<OpsRole, Via>> = { agent: 'ops', owner: 'ops_owner' };

/** The methods each connection has: OpsAgentApi refuses any other before it reaches Home, and Home again. */
export const ROLE_METHODS: Readonly<Record<OpsRole, readonly OpsMethod[]>> = {
  agent: [
    'checkin',
    'readOverview',
    'readItems',
    'readItem',
    'runItemOp',
    'writeItem',
    'readFixes',
    'reportFix',
    'resetSelftest',
  ],
  owner: ['readBrief', 'readItem', 'decide', 'command', 'resetSelftest'],
};

/**
 * Whether the fix runs' tools answer (ops_fix_list, ops_fix_report). Open: a scheduled Claude session in the owner's
 * project runs private/ops/prompts/fix-run.md in the policy's fix-run windows: it fixes the approved code changes and
 * explains, without a change, the items waiting for the owner that Home may not approve itself.
 */
export const FIX_RUNS_OPEN = true;

/** The fix runs' audit rows a brief reads at most (it lists FIXES_MAX and counts the rest). */
const FIX_EVENTS_READ = 200;

/** An item list's page at most. */
export const ITEMS_PAGE_MAX = 50;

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
  readonly readRows: ReadRows;
  readonly switches: Switches;
  /** HomeState's loaded policy state. */
  readonly policy: () => PolicyState;
  /** Home's last completed tick, and when its tick counts as stale without a policy (the digest's tick_stale). */
  readonly lastTickAt: () => number | null;
  readonly tickStaleMs: number;
  /** The stored report of `app`, or null. */
  readonly report: (app: string) => StoredReport | null;
  readonly putReport: (app: string, report: StoredReport, now: number) => void;
  /** Whether the fix runs' tools answer; FIX_RUNS_OPEN but in tests. */
  readonly fixRunsOpen?: boolean;
  /** The usage line that runs out first at `now` and in how many days (usage-history.ts headlineOf); null: no forecast. */
  readonly usageHeadline?: (now: number) => { readonly row: string; readonly days_left: number } | null;
  /** The CI and infrastructure merges on main at or after `since` (infra-changes.ts changesView); absent: not connected. */
  readonly infraChanges?: (since: number, now: number) => InfraChangesView;
}

/** An answer of its schema, checked the way a reader reads it; one that breaks a rule is a bug and throws. */
function answer<Desc extends DescMessage>(schema: Desc, value: unknown): WireOf<Desc> {
  return toWire(schema, fromWire(schema, value, { strict: true }).message);
}

const agentText = (text: string): { text: string; agent_authored: true } => ({ text, agent_authored: true });

/** The guardrails' draft of an agent's plan (fingerprint.ts sealPlan): its texts marked, absent lists empty. */
function draftOf(plan: W.PlanDraft | undefined): unknown {
  if (plan === undefined) return undefined;
  const option = (draft: W.OptionDraft): unknown => ({
    type: draft.type,
    op: draft.op ?? '',
    target: draft.target,
    params: draft.params ?? {},
    scope: draft.scope ?? [],
    summary: agentText(draft.summary),
  });
  return {
    conclusion: agentText(plan.conclusion),
    root_cause: agentText(plan.root_cause),
    recommendation: option(plan.recommendation),
    alternatives: (plan.alternatives ?? []).map(option),
    consequence: agentText(plan.consequence),
  };
}

/** Whether `value` gives no field but `kind` and `keys`: the shape of one kind of a decision or a command. */
function only(value: object, keys: readonly string[]): boolean {
  return Object.entries(value).every(([key, entry]) => key === 'kind' || entry === undefined || keys.includes(key));
}

function itemRefOf(item: ItemRef | undefined): W.ItemRef | null {
  return item === undefined ? null : { id: item.id, etag: item.etag, state: item.state };
}

function planOf(plan: FixPlan | null): W.FixPlan | null {
  return plan as W.FixPlan | null;
}

function noteOf(note: Item['owner_note']): W.OwnerNote | null {
  return note === null ? null : { text: note.text, at: iso(note.at), relayed: true };
}

function agentItemOf(item: Item): W.AgentItem {
  return {
    id: item.id,
    etag: item.etag,
    app: item.app,
    code: item.code,
    object: item.object,
    severity: item.severity,
    state: item.state,
    active: item.active,
    first_seen: iso(item.first_seen),
    opened_at: iso(item.opened_at),
    critical_at: isoOrNull(item.critical_at),
    last_seen: iso(item.last_seen),
    state_at: iso(item.state_at),
    attempts: item.attempts.map(iso),
    harmless_until: isoOrNull(item.harmless_until),
    shelved_until: isoOrNull(item.shelved_until),
    reason: item.reason,
    evidence: item.evidence,
    plan: planOf(item.plan),
    // The IDL's fields only: an approval by the policy also records `by`, which the answer does not carry.
    approved:
      item.approved === null
        ? null
        : {
            plan_id: item.approved.plan_id,
            version: item.approved.version,
            fingerprint: item.approved.fingerprint,
            type: item.approved.type,
            at: iso(item.approved.at),
          },
    owner_note: noteOf(item.owner_note),
    linked_to: item.linked_to === null ? null : itemId(item.linked_to),
    linked_until: isoOrNull(item.linked_until),
  };
}

function ruleOf(rule: PolicyRule): W.Rule {
  const what = rule.disposition;
  const none = {
    op: null,
    op_app: null,
    hours: null,
    verify: null,
    verify_metric: null,
    expected_signals: [],
    max_attempts: null,
    plan: null,
    hint: null,
    criteria: [],
    validity_days: null,
  };
  const disposition: W.Disposition =
    what.kind === 't1_op'
      ? {
          ...none,
          kind: what.kind,
          op: what.op,
          op_app: what.op_app,
          hours: what.hours,
          verify: what.verify.expect,
          verify_metric: what.verify.metric,
          expected_signals: what.expected_signals,
          max_attempts: what.max_attempts,
          plan: what.then,
        }
      : what.kind === 't2_proposal'
        ? {
            ...none,
            kind: what.kind,
            op: what.op,
            op_app: what.op_app,
            hours: what.hours,
            max_attempts: what.max_attempts,
            hint: what.hint,
          }
        : what.kind === 'harmless'
          ? {
              ...none,
              kind: what.kind,
              criteria: what.criteria,
              validity_days: what.validity_days,
              ...(what.handler === null ? {} : { handler: what.handler }),
            }
          : { ...none, kind: what.kind, plan: { plan: what.plan, hint: what.hint, ops: what.ops } };
  return {
    id: rule.id,
    app: rule.app,
    source: rule.source,
    security: rule.security,
    signals: rule.signals,
    conditions: rule.conditions,
    explained_by: rule.explained_by,
    ...(rule.explained_by_others.length === 0 ? {} : { explained_by_others: rule.explained_by_others }),
    disposition,
  };
}

function runOf(run: AgentRunView): W.AgentRun {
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

function agentViewOf(view: AgentItemView): W.AgentItemView {
  return {
    item: agentItemOf(view.item),
    rule: view.rule === null ? null : ruleOf(view.rule),
    attempts_left: view.attempts_left,
    runs: view.runs.map(runOf),
    ...(view.fix_scope === null ? {} : { fix_scope: view.fix_scope }),
  };
}

function ownerViewOf(view: OwnerItemView): W.OwnerItemView {
  return {
    id: view.id,
    security: view.security,
    details: null,
    etag: view.etag,
    app: view.app,
    code: view.code,
    severity: view.severity,
    state: view.state,
    plan: planOf(view.plan),
    owner_note: noteOf(view.owner_note),
    approvable: view.approvable,
    token: view.token === null ? null : { token: view.token.token, expires_at: iso(view.token.expires_at) },
    detail: agentViewOf(view.detail),
  };
}

/** An item's signal as Home last looked (its app, code, times and evidence). */
function signalOf(signal: ItemSignal): W.ItemSignal {
  return {
    app: signal.app,
    code: signal.code,
    opened_at: iso(signal.opened_at),
    active: signal.active,
    last_seen: iso(signal.last_seen),
    evidence: signal.evidence,
  };
}

function fixOf(fix: FixAssignment): W.FixAssignment {
  return {
    item: { id: fix.item.id, etag: fix.item.etag, state: fix.item.state },
    approved: fix.approved,
    conclusion: fix.conclusion,
    root_cause: fix.root_cause,
    lock: { lock_id: fix.lock.lock_id, token: fix.lock.token, expires_at: iso(fix.lock.expires_at) },
    ...(fix.public_grant === undefined ? {} : { public_grant: fix.public_grant }),
    ...(fix.private_grant === undefined ? {} : { private_grant: fix.private_grant }),
    signal: signalOf(fix.signal),
  };
}

function explainOf(entry: ExplainAssignment): W.ExplainAssignment {
  return {
    item: { id: entry.item.id, etag: entry.item.etag, state: entry.item.state },
    app: entry.app,
    code: entry.code,
    opened_at: iso(entry.opened_at),
    conclusion: entry.conclusion,
    root_cause: entry.root_cause,
    recommendation: entry.recommendation,
    lock: { lock_id: entry.lock.lock_id, token: entry.lock.token, expires_at: iso(entry.lock.expires_at) },
    signal: signalOf(entry.signal),
  };
}

/** A round's suggestion as the wire carries it: the agent's words, marked so. */
function suggestionOf(entry: Suggestion): W.RoundSuggestion {
  return { text: { text: entry.text, agent_authored: true }, suggested_at: iso(entry.at) };
}

/** The owner's decision as the guardrails take it, or null when `given` is malformed (a field its kind does not take). */
function ownerDecision(given: W.DecideRequest['decision']): OwnerDecision | null {
  const until = given.until === undefined ? null : parseTimestamp(given.until);
  let decision: OwnerDecision | null = null;
  switch (given.kind) {
    case 'approve':
      if (
        given.plan_id !== undefined &&
        given.fingerprint !== undefined &&
        only(given, ['plan_id', 'fingerprint', 'token'])
      ) {
        decision = {
          kind: given.kind,
          plan_id: given.plan_id,
          fingerprint: given.fingerprint,
          ...(given.token === undefined ? {} : { token: given.token }),
        };
      }
      break;
    case 'reject':
      if (only(given, ['note']))
        decision = given.note === undefined ? { kind: given.kind } : { kind: given.kind, note: given.note };
      break;
    case 'shelve':
      if (until !== null && only(given, ['until'])) decision = { kind: given.kind, until };
      break;
    case 'close':
      if (given.reason !== undefined && only(given, ['reason'])) decision = { kind: given.kind, reason: given.reason };
      break;
    case 'owner_done':
      if (only(given, [])) decision = { kind: given.kind };
      break;
  }
  return decision;
}

/** Why an agent event's fields do not fit its kind: the field it lacks, or the one it may not carry. */
type EventFieldsCode = 'reason_missing' | 'reason_not_allowed' | 'plan_missing' | 'plan_not_allowed';

/**
 * The guardrails' event of the agent's `given` one, or why its fields do not fit its kind: a harmless verdict takes a
 * reason and no plan, an escalation a plan and no reason, every other kind neither.
 */
function agentEventOf(given: W.AgentEvent): AgentEvent | EventFieldsCode {
  const { kind, reason, plan } = given;
  if (kind === 'harmless') {
    if (plan !== undefined) return 'plan_not_allowed';
    return reason === undefined ? 'reason_missing' : { kind, reason };
  }
  if (reason !== undefined) return 'reason_not_allowed';
  if (kind === 'escalate') return plan === undefined ? 'plan_missing' : { kind, plan: draftOf(plan) };
  return plan === undefined ? { kind } : 'plan_not_allowed';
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
    const via = ROLE_VIA[role];
    switch (method) {
      case 'checkin':
        return this.checkin(input as W.CheckinRequest, now);
      case 'readOverview':
        return this.overview(now);
      case 'readItems':
        return this.items(input as W.ReadItemsRequest);
      case 'readItem':
        return this.item(role, (input as W.ReadItemRequest).item_id, now);
      case 'runItemOp':
        return this.run(input as W.RunItemOpRequest, now);
      case 'writeItem':
        return this.write(input as W.WriteItemRequest, now);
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
      case 'resetSelftest':
        return this.selftest(via, input as W.ResetSelftestRequest, now);
    }
  }

  private async checkin(input: W.CheckinRequest, now: number): Promise<W.CheckinResponse> {
    const outcome =
      input.action === 'start'
        ? await this.deps.guardrails.checkin('ops', { action: 'start' }, now)
        : await this.deps.guardrails.checkin(
            'ops',
            {
              action: 'end',
              lease_id: input.lease_id ?? '',
              token: input.token ?? '',
              outcome: input.outcome ?? '',
              ...(input.suggestions === undefined ? {} : { suggestions: input.suggestions }),
            },
            now,
          );
    const value: W.CheckinResponse = outcome.ok
      ? { ...OK, lease_id: outcome.lease_id, token: outcome.token ?? null, expires_at: isoOrNull(outcome.expires_at) }
      : { ...refusal(outcome), lease_id: null, token: null, expires_at: null };
    return answer(CheckinResponseSchema, value);
  }

  private overview(now: number): W.ReadOverviewResponse {
    const state = this.deps.policy();
    const policy = state.policy;
    // The round's instructions only inside an ops-round window: a run that starts outside one gets none and ends
    // without checking in, as its fixed stub says.
    const inWindow = policy !== null && slotAt(policy.policy.windows.ops_round, policy.policy.time_zone, now) !== null;
    const prompts = inWindow ? policy.prompts : null;
    return answer(ReadOverviewResponseSchema, {
      generated_at: iso(now),
      agent_mode: this.deps.switches.effective('agent_mode', state) as AgentMode,
      states: this.deps.inbox.stateCounts(),
      headline: headlineView(this.headline(this.realItems(), now)) as W.Headline,
      ...(prompts === null ? {} : { instructions: prompts.ops_round }),
      recent_suggestions: this.deps.guardrails.suggestions.recent(now).map(suggestionOf),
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
    const page = found.slice(0, limit);
    const last = page[page.length - 1];
    return answer(ReadItemsResponseSchema, {
      items: page.map((item) => ({
        id: item.id,
        etag: item.etag,
        app: item.app,
        code: item.code,
        object: item.object,
        severity: item.severity,
        state: item.state,
        active: item.active,
        opened_at: iso(item.opened_at),
        state_at: iso(item.state_at),
        has_owner_note: item.owner_note !== null,
      })),
      next: found.length > limit && last !== undefined ? last.id : null,
    } satisfies W.ReadItemsResponse);
  }

  private async item(role: OpsRole, id: string, now: number): Promise<W.ReadItemResponse> {
    let value: W.ReadItemResponse;
    if (role === 'agent') {
      const view = this.deps.guardrails.agentItem('ops', id, now);
      value = view.ok
        ? { ok: true, code: null, agent: agentViewOf(view), owner: null }
        : { ok: false, code: view.code, agent: null, owner: null };
    } else {
      const view = await this.deps.guardrails.ownerItem('ops_owner', id, now);
      value = view.ok
        ? { ok: true, code: null, agent: null, owner: ownerViewOf(view) }
        : { ok: false, code: view.code, agent: null, owner: null };
    }
    return answer(ReadItemResponseSchema, value);
  }

  private async run(input: W.RunItemOpRequest, now: number): Promise<W.RunItemOpResponse> {
    const outcome = await this.deps.guardrails.run(
      'ops',
      {
        lease_id: input.lease_id,
        token: input.token,
        item_id: input.item_id,
        etag: input.etag,
        rule_id: input.rule_id,
        op_id: input.op_id,
        ...(input.plan === undefined ? {} : { plan: draftOf(input.plan) }),
      },
      now,
    );
    const value: W.RunItemOpResponse = outcome.ok
      ? { ...OK, item: itemRefOf(outcome.item), run_id: outcome.run_id, kind: outcome.kind }
      : { ...refusal(outcome), item: null, run_id: null, kind: null };
    return answer(RunItemOpResponseSchema, value);
  }

  private async write(input: W.WriteItemRequest, now: number): Promise<W.WriteItemResponse> {
    const event = agentEventOf(input.event);
    if (typeof event === 'string')
      return answer(WriteItemResponseSchema, { ok: false, code: event, home_path: null, item: null });
    const outcome = await this.deps.guardrails.update(
      'ops',
      {
        lease_id: input.lease_id,
        token: input.token,
        item_id: input.item_id,
        etag: input.etag,
        ...(input.rule_id === undefined ? {} : { rule_id: input.rule_id }),
        event,
      },
      now,
    );
    const value: W.WriteItemResponse = outcome.ok
      ? { ...OK, item: itemRefOf(outcome.item) }
      : { ...refusal(outcome), item: null };
    return answer(WriteItemResponseSchema, value);
  }

  private async fixes(now: number): Promise<W.ReadFixesResponse> {
    if (this.deps.fixRunsOpen !== true)
      return answer(ReadFixesResponseSchema, {
        ok: false,
        code: 'not_yet_available',
        fixes: [],
        explain: [],
        suggestions: [],
      });
    const outcome = await this.deps.guardrails.fixList('ops', now);
    const value: W.ReadFixesResponse = outcome.ok
      ? {
          ok: true,
          code: null,
          fixes: outcome.fixes.map(fixOf),
          explain: outcome.explain.map(explainOf),
          suggestions: (outcome.suggestions ?? []).map(suggestionOf),
        }
      : { ok: false, code: outcome.code, fixes: [], explain: [], suggestions: [] };
    return answer(ReadFixesResponseSchema, value);
  }

  private async reportFix(input: W.ReportFixRequest, now: number): Promise<W.ReportFixResponse> {
    const closed: W.ReportFixResponse = {
      ok: false,
      code: 'not_yet_available',
      item: null,
      ci_failures: null,
      plan_kept: false,
    };
    if (this.deps.fixRunsOpen !== true) return answer(ReportFixResponseSchema, closed);
    const outcome = await this.deps.guardrails.fixReport(
      'ops',
      {
        lock_id: input.lock_id,
        token: input.token,
        item_id: input.item_id,
        etag: input.etag,
        result: input.result,
        ...(input.plan === undefined ? {} : { plan: draftOf(input.plan) }),
        ...(input.commit === undefined ? {} : { commit: input.commit }),
        ...(input.reason === undefined ? {} : { reason: input.reason }),
        ...(input.days === undefined ? {} : { days: input.days }),
        ...(input.pull_request === undefined ? {} : { pull_request: input.pull_request }),
      },
      now,
    );
    const value: W.ReportFixResponse = outcome.ok
      ? {
          ok: true,
          code: null,
          item: itemRefOf(outcome.item),
          ci_failures: outcome.ci_failures ?? null,
          plan_kept: outcome.plan_kept === true,
        }
      : { ...closed, code: outcome.code };
    return answer(ReportFixResponseSchema, value);
  }

  private async decide(input: W.DecideRequest, now: number): Promise<W.DecideResponse> {
    const decision = ownerDecision(input.decision);
    if (decision === null) return answer(DecideResponseSchema, { ...malformed, item: null, run_id: null });
    const outcome = await this.deps.guardrails.decide(
      'ops_owner',
      { request_id: input.request_id, item_id: input.item_id, etag: input.etag, decision },
      now,
    );
    const value: W.DecideResponse = outcome.ok
      ? { ...OK, item: itemRefOf(outcome.item), run_id: outcome.run_id ?? null }
      : { ...refusal(outcome), item: null, run_id: null };
    return answer(DecideResponseSchema, value);
  }

  private async command(input: W.CommandRequest, now: number): Promise<W.CommandResponse> {
    const given = input.command;
    let command: Record<string, unknown> | null = null;
    switch (given.kind) {
      case 'switch':
        if (only(given, ['switch', 'to'])) command = { kind: given.kind, switch: given.switch, to: given.to };
        break;
      case 'tighten':
        if (only(given, ['app', 'op', 'hours', 'until'])) {
          command = {
            kind: given.kind,
            app: given.app,
            op: given.op,
            ...(given.hours === undefined ? {} : { hours: given.hours }),
            ...(given.until === undefined ? {} : { until: given.until }),
          };
        }
        break;
      case 'undo':
        if (only(given, ['change_id'])) command = { kind: given.kind, change_id: given.change_id };
        break;
      case 'owner_question':
        if (only(given, ['app', 'note'])) command = { kind: given.kind, app: given.app, note: given.note };
        break;
      case 'usage_window':
        if (only(given, ['hours', 'until'])) {
          command = {
            kind: given.kind,
            ...(given.hours === undefined ? {} : { hours: given.hours }),
            ...(given.until === undefined ? {} : { until: given.until }),
          };
        }
        break;
    }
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

  private async selftest(via: Via, input: W.ResetSelftestRequest, now: number): Promise<W.ResetSelftestResponse> {
    const outcome = await this.deps.guardrails.selftest(
      via,
      {
        request_id: input.request_id,
        scenario: input.scenario,
        ...(input.lease_id === undefined ? {} : { lease_id: input.lease_id }),
        ...(input.token === undefined ? {} : { token: input.token }),
      },
      now,
    );
    const value: W.ResetSelftestResponse = outcome.ok
      ? { ok: true, code: null, item: itemRefOf(outcome.item) }
      : { ok: false, code: outcome.code, item: null };
    return answer(ResetSelftestResponseSchema, value);
  }

  // ---- the brief -------------------------------------------------------------------------------------------

  /** Every open item but Home's self-test item. */
  private realItems(): Item[] {
    return this.deps.inbox.open().filter((item) => !isSelftest(item));
  }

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

  /**
   * The newest successful audit rows at or after `since`, newest first, but those of the items `skip`, at most `limit`:
   * refusals are only counted (refused), so that no stream of them, a caller's without a lease among them, pushes what
   * happened out of the brief.
   */
  private window(since: number, limit: number, skip: readonly number[]): ActivityRow[] {
    return this.deps.readRows<ActivityRow>(
      `SELECT a.at AS at, a.via AS via, a.item AS item, i.app AS app, i.code AS code, a.op AS op, a.result AS result,
        a.verify AS verify FROM ops_audit a LEFT JOIN ops_items i ON i.number = a.item
        WHERE a.at >= ? AND a.result = 'ok' AND (a.item IS NULL OR a.item NOT IN (SELECT value FROM json_each(?)))
        ORDER BY a.at DESC, a.rowid DESC LIMIT ?`,
      since,
      JSON.stringify(skip),
      limit,
    );
  }

  /** The refused audit rows at or after `since` by their code, but those of the items `skip`. */
  private refused(since: number, skip: readonly number[]): Record<string, number> {
    const rows = this.deps.readRows<{ result: string; n: number }>(
      `SELECT result, count(*) AS n FROM ops_audit WHERE at >= ? AND result != 'ok'
        AND (item IS NULL OR item NOT IN (SELECT value FROM json_each(?))) GROUP BY result ORDER BY result`,
      since,
      JSON.stringify(skip),
    );
    return Object.fromEntries(rows.map((row) => [row.result, row.n]));
  }

  /** The successful audit rows at or after `since` by operation or event, but those of item `skip`. */
  private counts(since: number, skip: number | null): Record<string, number> {
    const rows = this.deps.readRows<{ op: string; n: number }>(
      `SELECT op, count(*) AS n FROM ops_audit WHERE at >= ? AND result = 'ok'
        AND (? IS NULL OR item IS NOT ?) GROUP BY op ORDER BY op`,
      since,
      skip,
      skip,
    );
    return Object.fromEntries(rows.map((row) => [row.op, row.n]));
  }

  /**
   * What the fix runs did at or after `since`, newest first (at most `limit`): Home's approvals by the policy and the fix
   * runs' merged, explained and failed reports, with the codes and numbers their audit rows keep; never Home's self-test
   * item (`skip`).
   */
  private fixEvents(since: number, skip: number | null, limit: number): FixEvent[] {
    const rows = this.deps.readRows<{
      at: number;
      item: number;
      app: string;
      code: string;
      op: string;
      params: string;
    }>(
      `SELECT a.at AS at, a.item AS item, i.app AS app, i.code AS code, a.op AS op, a.params AS params
        FROM ops_audit a JOIN ops_items i ON i.number = a.item
        WHERE a.at >= ? AND a.result = 'ok' AND a.op IN ('auto_approve','fix_merged','fix_explained','fix_failed')
        AND (? IS NULL OR a.item IS NOT ?) ORDER BY a.at DESC, a.rowid DESC LIMIT ?`,
      since,
      skip,
      skip,
      limit,
    );
    return rows.map((row) => {
      const params = JSON.parse(row.params) as Record<string, unknown>;
      return {
        at: row.at,
        item: row.item,
        app: row.app,
        code: row.code,
        op: row.op as FixEvent['op'],
        reason: typeof params.reason === 'string' ? params.reason : null,
        pull_request: typeof params.pull_request === 'number' ? params.pull_request : null,
      };
    });
  }

  private brief(input: W.ReadBriefRequest, now: number): W.ReadBriefResponse {
    const reads = this.deps.inbox.briefRead(now, input.mode);
    const asked = input.since === undefined ? null : parseTimestamp(input.since);
    // The brief's own window (buildBrief clamps it the same way), so the rows read and counted are the ones it shows.
    const since = Math.min(Math.max(asked ?? reads.last_full_at ?? now - WINDOW_MAX_MS, now - WINDOW_MAX_MS), now);
    const selftest = this.deps.inbox.find(HOME_SOURCE, SELFTEST_CODE);
    const skip = selftest?.number ?? null;
    const items = this.realItems();
    const facts = this.deps.guardrails.briefFacts(now);
    const policy = briefPolicy(this.deps.policy(), this.deps.tickStaleMs);
    const hidden = skip === null ? [] : [skip];
    const brief = buildBrief({
      now,
      mode: input.mode,
      policy,
      since,
      items,
      activity: this.window(since, ACTIVITY_MAX + 1, hidden),
      activity_counts: this.counts(since, skip),
      activity_refused: this.refused(since, hidden),
      changes: facts.changes,
      health: {
        ...facts.health,
        last_tick_at: this.deps.lastTickAt(),
        last_read_at: reads.last_read_at,
        renewal_due: renewalDue(this.deps.policy(), now),
      },
      headline: this.headline(items, now),
      selftest: selftest === null ? null : { id: selftest.id, state: selftest.state },
      infra_changes: this.deps.infraChanges?.(since, now) ?? NO_CHANGES_VIEW,
      fix_events: this.fixEvents(since, skip, FIX_EVENTS_READ),
      fix_runs: this.deps.guardrails.fixRunOutlook(now),
    });
    // The policy's instructions for this read ride beside the bounded brief.
    const prompts = this.deps.policy().policy?.prompts ?? null;
    return answer(
      ReadBriefResponseSchema,
      prompts === null
        ? brief
        : { ...brief, instructions: input.mode === 'full' ? prompts.duet_full : prompts.duet_light },
    );
  }

  // ---- a reserved app's report -----------------------------------------------------------------------------

  /** OpsReportApi's report of `app`: refused (`connection_not_allowed`) unless the loaded policy reserves it. */
  report(app: string, input: W.ReportRequest, now: number): W.ReportResponse {
    if (!(this.deps.policy().policy?.reserved_apps.includes(app) ?? false)) throw new Error('connection_not_allowed');
    this.deps.putReport(app, { received_at: now, report: input }, now);
    return answer(ReportResponseSchema, { received_at: iso(now), operations: [] } satisfies W.ReportResponse);
  }
}
