/**
 * The incident inbox's state machine, the diagram of docs/design.md §11 edge for edge: an item changes state only by an
 * event of EDGES, from that edge's state, by that edge's actor. Anything else is refused with a code and changes
 * nothing. Home (actor `system`, never a connection) runs an error's ready operation, checks what was repaired, and
 * closes, opens again or takes back an item as its condition says; the repair run (`agent`, through `/ops`) takes what
 * Home cannot repair and reports how it ended; the owner, through the assistant's `/ops-owner` or Home's pages, says
 * that a step is done, answers a question, or sets an item aside. Pure: `decide` answers the changes and the store
 * writes them (store.ts). Who has an item is not the machine's: cards.ts says it from the item's card.
 */
import {
  agentText,
  ASK_KINDS,
  checkNote,
  isCode,
  openAsk,
  OPENINGS_KEPT,
  RECUR_WINDOW_MS,
  STEP_MAX,
  SUMMARY_MAX,
  type AskKind,
  type InboxPolicy,
  type Item,
  type ItemState,
  type OwnerNote,
  QUESTIONS,
  type Report,
  type Via,
} from './schema.ts';

export type Actor = 'agent' | 'owner' | 'system';

/** What a run says of its repair: its summary, and the pull request it is in. */
interface Told {
  readonly summary: string;
  readonly pull_request?: number;
}

/** An event's payload as a caller sends it; `decide` checks it. */
export type ItemEvent =
  /** Home starts the card's operation; it did, or did not, do its part. */
  | { readonly kind: 'run_op' }
  | { readonly kind: 'op_done' }
  | { readonly kind: 'op_failed' }
  /** The repair run takes the item, or its time ran out without a report; `retry_at` keeps it from the next one. */
  | { readonly kind: 'take' }
  | { readonly kind: 'lapsed'; readonly retry_at: number | null }
  | ({ readonly kind: 'fix_merged'; readonly commit: string } & Told & { readonly pull_request: number })
  | ({ readonly kind: 'fix_explained'; readonly reason: string; readonly until: number } & Told)
  | ({ readonly kind: 'fix_failed'; readonly retry_at: number } & Told)
  | ({ readonly kind: 'ask'; readonly ask: AskKind; readonly step: string } & Told)
  | { readonly kind: 'verify_failed' }
  | { readonly kind: 'recovered' }
  | { readonly kind: 'reopen' }
  /** The error's card says now that it passes by itself. */
  | { readonly kind: 'dropped' }
  /** `risen`: the shelved condition grew worse, or another job failed, which ends the shelving before its time. */
  | { readonly kind: 'unshelve'; readonly risen?: true }
  | { readonly kind: 'owner_done'; readonly via: Exclude<Via, 'ops'> }
  | { readonly kind: 'answer'; readonly yes: boolean; readonly via: Exclude<Via, 'ops'> }
  | { readonly kind: 'note'; readonly note: string }
  | { readonly kind: 'shelve'; readonly until: number }
  | { readonly kind: 'close'; readonly reason: string };
export type EventKind = ItemEvent['kind'];

export interface Edge {
  readonly event: EventKind;
  readonly from: ItemState;
  readonly to: ItemState;
  readonly actor: Actor;
}

const OPEN = ['new', 'in_progress', 'fixed_pending_verify'] as const;

/** Every edge of the diagram, and nothing else. */
export const EDGES: readonly Edge[] = [
  { event: 'run_op', from: 'new', to: 'in_progress', actor: 'system' },
  { event: 'op_done', from: 'in_progress', to: 'fixed_pending_verify', actor: 'system' },
  { event: 'op_failed', from: 'in_progress', to: 'new', actor: 'system' },
  { event: 'take', from: 'new', to: 'in_progress', actor: 'agent' },
  { event: 'lapsed', from: 'in_progress', to: 'new', actor: 'system' },
  { event: 'fix_merged', from: 'in_progress', to: 'fixed_pending_verify', actor: 'agent' },
  // No change of the run's own is needed (work in progress causes it, another thread takes it, it is intended): set
  // aside until its time; a condition still present then opens it again.
  { event: 'fix_explained', from: 'in_progress', to: 'harmless', actor: 'agent' },
  { event: 'fix_failed', from: 'in_progress', to: 'new', actor: 'agent' },
  { event: 'ask', from: 'in_progress', to: 'new', actor: 'agent' },
  // The condition is still there after the time a repair has to show.
  { event: 'verify_failed', from: 'fixed_pending_verify', to: 'new', actor: 'system' },
  // A condition that recovered and stayed away closes its item, whoever has it: its return opens the item again.
  ...OPEN.map((from) => ({ event: 'recovered', from, to: 'closed', actor: 'system' }) as const),
  { event: 'reopen', from: 'closed', to: 'new', actor: 'system' },
  { event: 'reopen', from: 'harmless', to: 'new', actor: 'system' },
  { event: 'dropped', from: 'new', to: 'closed', actor: 'system' },
  { event: 'unshelve', from: 'shelved', to: 'new', actor: 'system' },
  { event: 'owner_done', from: 'new', to: 'fixed_pending_verify', actor: 'owner' },
  { event: 'answer', from: 'new', to: 'new', actor: 'owner' },
  { event: 'note', from: 'new', to: 'new', actor: 'owner' },
  ...OPEN.map((from) => ({ event: 'shelve', from, to: 'shelved', actor: 'owner' }) as const),
  ...OPEN.map((from) => ({ event: 'close', from, to: 'closed', actor: 'owner' }) as const),
];

/** Why a run found no change of its own is needed (`fix_explained`). */
export const EXPLAINED_REASONS = ['dev_change', 'handed_off', 'transient', 'expected'] as const;
export type ExplainedReason = (typeof EXPLAINED_REASONS)[number];

/** The reasons Home writes: a condition that recovered (`recovered`), an error that passes by itself (`dropped`). */
export const RECOVERED_REASON = 'recovered';
export const DROPPED_REASON = 'heals_itself';
/** The events EDGES knows; any other kind is `invalid_input`. */
export const EVENT_KINDS: readonly EventKind[] = Array.from(new Set(EDGES.map((edge) => edge.event)));

/** Why an event changed nothing (`item_not_found`, `item_changed` and `invalid_input` for a reference come from the store). */
export type Refusal =
  | 'invalid_transition'
  | 'actor_not_allowed'
  | 'invalid_input'
  | 'condition_present'
  | 'not_asked'
  | 'policy_unavailable';

/** The fields an event sets; every other field keeps its value. */
export interface ItemChanges {
  readonly state: ItemState;
  readonly state_at: number;
  readonly opened_at?: number;
  readonly openings?: readonly number[];
  readonly harmless_until?: number | null;
  readonly shelved_until?: number | null;
  readonly retry_at?: number | null;
  readonly reason?: string | null;
  readonly report?: Report | null;
  readonly owner_note?: OwnerNote | null;
}

export type Decision =
  { readonly ok: true; readonly changes: ItemChanges } | { readonly ok: false; readonly code: Refusal };

/** Who writes through a connection: the repair run on `/ops`, the owner on `/ops-owner` and Home's pages. */
export function actorOf(via: Via): Actor {
  return via === 'ops' ? 'agent' : 'owner';
}

const refuse = (code: Refusal): Decision => ({ ok: false, code });

/** The edge `actor`'s event of `kind` takes from the item's state, or why there is none. */
function edgeOf(item: Item, kind: EventKind, actor: Actor): Edge | Refusal {
  if (!EVENT_KINDS.includes(kind)) return 'invalid_input';
  const edges = EDGES.filter((edge) => edge.event === kind);
  if (!edges.some((edge) => edge.actor === actor)) return 'actor_not_allowed';
  return edges.find((entry) => entry.from === item.state) ?? 'invalid_transition';
}

/** The state an edge moves the item to, and when. */
interface Moved {
  readonly state: ItemState;
  readonly state_at: number;
}

/** An end the policy allows: after `now` and at most its shelving maximum later. */
function validUntil(until: number, now: number, policy: InboxPolicy): boolean {
  return Number.isSafeInteger(until) && until > now && until <= now + policy.shelve_max_ms;
}

/** The changes `event` by `actor` makes to `item` at `now` under the ops policy's bounds, or why it makes none. */
export function decide(item: Item, event: ItemEvent, actor: Actor, now: number, policy: InboxPolicy | null): Decision {
  const edge = edgeOf(item, event.kind, actor);
  if (typeof edge === 'string') return refuse(edge);
  const base: Moved = { state: edge.to, state_at: now };
  switch (event.kind) {
    case 'run_op':
    case 'op_done':
    case 'op_failed':
    case 'take':
    case 'verify_failed':
      return { ok: true, changes: base };
    case 'lapsed':
      return { ok: true, changes: { ...base, retry_at: event.retry_at } };
    case 'recovered':
    case 'dropped':
      return ended(item, event.kind, base);
    case 'reopen':
      return { ok: true, changes: opened(item, base) };
    case 'unshelve':
      return event.risen === true || (item.shelved_until ?? 0) <= now
        ? { ok: true, changes: { ...base, shelved_until: null } }
        : refuse('invalid_transition');
    case 'shelve':
    case 'close':
      return putAway(event, base, policy);
    case 'note':
    case 'answer':
    case 'owner_done':
      return told(item, event, base);
    default:
      return reported(event, base, policy);
  }
}

/** The changes of an item Home closes: its condition went away, or its error passes by itself. The report stays, as a record. */
function ended(item: Item, kind: 'recovered' | 'dropped', base: Moved): Decision {
  if (kind === 'dropped') return { ok: true, changes: { ...base, reason: DROPPED_REASON } };
  return item.active ? refuse('condition_present') : { ok: true, changes: { ...base, reason: RECOVERED_REASON } };
}

/** The changes of what the owner said of the item: a note, the answer to its question, or that their step is done. */
function told(
  item: Item,
  event: Extract<ItemEvent, { kind: 'note' | 'answer' | 'owner_done' }>,
  base: Moved,
): Decision {
  const now = base.state_at;
  if (event.kind === 'note') {
    const note = checkNote(event.note, now);
    return note === null ? refuse('invalid_input') : { ok: true, changes: { ...base, owner_note: note } };
  }
  const asked = openAsk(item);
  if (event.kind === 'owner_done') return stepDone(item, asked, { yes: true, at: now, via: event.via }, base);
  if (asked === null) return refuse('not_asked');
  if (typeof event.yes !== 'boolean') return refuse('invalid_input');
  const answer = { yes: event.yes, at: now, via: event.via };
  return { ok: true, changes: { ...base, retry_at: null, report: { ...asked, answer } } };
}

/**
 * The changes of a step the owner took: only one that waits for them, which a question (yes or no) is not. A step a run
 * asked for is answered by it, so when it did not help, that run hears of it instead of the owner of the step again.
 */
function stepDone(item: Item, asked: Report | null, answer: NonNullable<Report['answer']>, base: Moved): Decision {
  if (item.handler !== 'owner' || (asked?.ask !== undefined && QUESTIONS.includes(asked.ask)))
    return refuse('invalid_transition');
  return { ok: true, changes: { ...base, ...(asked === null ? {} : { report: { ...asked, answer } }) } };
}

/** The changes of an owner's end to the item for now: set aside until a time the policy allows, or closed. */
function putAway(
  event: Extract<ItemEvent, { kind: 'shelve' | 'close' }>,
  base: Moved,
  policy: InboxPolicy | null,
): Decision {
  if (event.kind === 'close')
    return isCode(event.reason) ? { ok: true, changes: { ...base, reason: event.reason } } : refuse('invalid_input');
  if (policy === null) return refuse('policy_unavailable');
  if (!validUntil(event.until, base.state_at, policy)) return refuse('invalid_input');
  return { ok: true, changes: { ...base, shelved_until: event.until } };
}

/** A new episode: what was found of the last one goes with it, but not when it was, which is what makes it recur. */
function opened(item: Item, base: Moved): ItemChanges {
  return {
    ...base,
    opened_at: base.state_at,
    openings: [...item.openings.filter((at) => at > base.state_at - RECUR_WINDOW_MS), base.state_at].slice(
      -OPENINGS_KEPT,
    ),
    harmless_until: null,
    shelved_until: null,
    retry_at: null,
    reason: null,
    report: null,
    owner_note: null,
  };
}

/** The changes of a repair run's report. */
function reported(event: Extract<ItemEvent, Told>, base: Moved, policy: InboxPolicy | null): Decision {
  const now = base.state_at;
  const summary = agentText(event.summary, SUMMARY_MAX, true);
  const { pull_request } = event;
  if (summary === null || (pull_request !== undefined && !(Number.isSafeInteger(pull_request) && pull_request > 0)))
    return refuse('invalid_input');
  const told = { at: now, summary, ...(pull_request === undefined ? {} : { pull_request }) };
  switch (event.kind) {
    case 'fix_merged':
      return { ok: true, changes: { ...base, report: { ...told, result: 'merged' } } };
    case 'fix_failed':
      return { ok: true, changes: { ...base, retry_at: event.retry_at, report: { ...told, result: 'failed' } } };
    case 'fix_explained':
      if (policy === null) return refuse('policy_unavailable');
      if (!(EXPLAINED_REASONS as readonly string[]).includes(event.reason) || !validUntil(event.until, now, policy))
        return refuse('invalid_input');
      return {
        ok: true,
        changes: {
          ...base,
          reason: event.reason,
          harmless_until: event.until,
          report: { ...told, result: 'explained' },
        },
      };
    case 'ask': {
      const step = agentText(event.step, STEP_MAX);
      if (step === null || !ASK_KINDS.includes(event.ask)) return refuse('invalid_input');
      return { ok: true, changes: { ...base, report: { ...told, result: 'ask', ask: event.ask, step } } };
    }
  }
}
