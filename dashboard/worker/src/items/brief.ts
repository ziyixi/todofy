/**
 * The `ops_brief` payload (docs/design.md §11): what the assistant tells the owner, built from the inbox and facts its
 * caller collects. Pure and read-only: the read itself records only its time (store.ts briefRead).
 *
 * - `broken`: the errors that cost the owner something now (their card's `loss` is `now`), each with what is missing and
 *   who has it. One a running operation caused, and one whose condition went away, is none of them.
 * - `asks`: what waits for the owner: a step their card names, or a question of the repair run (money, wider access,
 *   deleting data, their own login). Without an answer nothing is done.
 * - `repaired`: what Home's operations and the repair run did in the window, and whether the error is gone since.
 * - `others`: how many errors are open beside those. Home and the repair run have them; the owner need not know them.
 *
 * It carries no secret: no locks, limits of the guardrails or signatures, only codes, ids, numbers, the cards' words and
 * the repair run's bounded summaries (marked as its own). Its JSON is bounded to BRIEF_MAX_BYTES: the caller's facts are
 * kept only in their closed formats (anything else is left out), and the oldest repairs, then the changes, then the
 * oldest merges, then the last asks and errors give way, counted, until it fits.
 */
import type * as W from '@ziyixi/proto/dashboard/ops/v1/ops_agent_wire';
import { CHANGES_AREAS, CHANGES_ENTRIES_MAX, type InfraChangesView } from '../infra-changes.ts';
import { given } from '../given.ts';
import { iso, isoOrNull, DAY_MS } from '../time.ts';
import { cardOf, type Cards } from './cards.ts';
import {
  conditionRecovered,
  HOME_ASKS,
  isCode,
  isId,
  isSource,
  openAsk,
  OPEN_STATES,
  type Item,
  type Report,
} from './schema.ts';

export type BriefMode = 'full' | 'light';

export const BRIEF_MAX_BYTES = 16 * 1024;
export const BROKEN_MAX = 20;
export const ASKS_MAX = 20;
export const REPAIRED_MAX = 20;
export const CHANGES_MAX = 20;
/** Headline numbers and connections due for renewal: at most this many each. */
export const LIST_MAX = 32;
/** A window reaches back at most this far. */
export const WINDOW_MAX_MS = 7 * DAY_MS;

/** A change an operation or the owner made that is still in effect; `until` null holds until the owner restores it. */
export interface ActiveChange {
  readonly id: string;
  readonly app: string;
  readonly op: string;
  readonly until: number | null;
  readonly undo: string;
}

export interface HealthFacts {
  /** The agent switch keeps Home and the repair run from repairing. */
  readonly repairs_stopped: boolean;
  /** When a repair run last called (../guardrails/wake.ts), and whether nobody answers Home's wakes. */
  readonly repair_seen_at: number | null;
  readonly repair_unanswered: boolean;
  readonly last_tick_at: number | null;
  /** The brief's previous read (store.ts briefRead), before this one. */
  readonly last_read_at: number | null;
  /** Connections whose grant needs renewing, by name. */
  readonly renewal_due: readonly string[];
}

/** Null: no source reports it yet (shown as not connected). */
export interface HeadlineFacts {
  readonly usage: { readonly row: string; readonly days_left: number } | null;
  readonly backups_overdue: number | null;
  readonly private: readonly { readonly code: string; readonly value: number }[] | null;
}

/** An item Home's own operation repaired, and when that ended. */
export interface OpRepair {
  readonly item: Item;
  readonly at: number;
}

export interface BriefInput {
  readonly now: number;
  readonly mode: BriefMode;
  /** The window's start: the caller's default or the asked `since`; clamped to WINDOW_MAX_MS. */
  readonly since: number;
  readonly cards: Cards;
  /** The open items (store.ts list). */
  readonly items: readonly Item[];
  /** The items in any state with a report since the window's start (store.ts reportedSince). */
  readonly reported: readonly Item[];
  /** What Home's operations repaired in the window. */
  readonly op_repairs: readonly OpRepair[];
  readonly changes: readonly ActiveChange[];
  readonly health: HealthFacts;
  readonly headline: HeadlineFacts;
  /** The window's CI and infrastructure merges on main (../infra-changes.ts changesView). */
  readonly infra_changes: InfraChangesView;
}

export type Brief = Omit<W.ReadBriefResponse, 'instructions'> &
  Required<Pick<W.ReadBriefResponse, 'broken' | 'asks' | 'repaired' | 'others'>>;

/** Where on Home the owner answers for `item`. */
const itemPath = (item: Pick<Item, 'id'>): string => `/#/items/${item.id}`;

const oldest = (a: Item, b: Item): number => a.opened_at - b.opened_at || a.number - b.number;

/** Whether `item` is open, its condition present, and not one a running operation is expected to cause. */
function standing(item: Item, now: number): boolean {
  return OPEN_STATES.includes(item.state) && item.active && !(item.linked_until !== null && item.linked_until > now);
}

function brokenOf(items: readonly Item[], cards: Cards): W.BrokenEntry[] {
  return items.flatMap((item) => {
    const card = cardOf(cards, item.app, item.code);
    if (card?.loss !== 'now' || card.loss_text === undefined) return [];
    return [
      {
        id: item.id,
        app: item.app,
        title: card.name,
        loss_text: card.loss_text,
        handler: item.handler,
        repaired: item.state === 'fixed_pending_verify',
        opened_at: iso(item.opened_at),
      },
    ];
  });
}

/** What `item` asks the owner: the repair run's question, or its card's step. */
function askOf(item: Item, cards: Cards): W.AskEntry | null {
  const card = cardOf(cards, item.app, item.code);
  const asked: Report | null = openAsk(item);
  const step = asked === null ? card?.owner_step : asked.step?.text;
  if (step === undefined) return null;
  const kind = asked?.ask ?? 'step';
  return {
    id: item.id,
    etag: item.etag,
    app: item.app,
    title: card?.name ?? null,
    kind,
    step,
    summary: asked?.summary ?? null,
    home_path: HOME_ASKS.includes(kind) ? itemPath(item) : null,
    asked_at: iso(asked?.at ?? item.opened_at),
  };
}

function repairedOf({ reported, op_repairs, cards }: BriefInput, since: number): W.RepairedEntry[] {
  const gone = (item: Item): boolean => !item.active;
  const base = (item: Item): Pick<W.RepairedEntry, 'id' | 'app' | 'title' | 'gone'> => ({
    id: item.id,
    app: item.app,
    title: cardOf(cards, item.app, item.code)?.name ?? null,
    gone: gone(item),
  });
  const told = reported.flatMap((item): W.RepairedEntry[] => {
    const { report } = item;
    if (report === null || report.at < since || (report.result !== 'merged' && report.result !== 'explained'))
      return [];
    return [
      {
        ...base(item),
        how: report.result,
        summary: report.summary,
        pull_request: report.pull_request ?? null,
        at: iso(report.at),
      },
    ];
  });
  // An operation that did not help is no repair: its item went on to the repair run.
  const run = op_repairs
    .filter(({ item, at }) => at >= since && gone(item) && !told.some((entry) => entry.id === item.id))
    .map(({ item, at }): W.RepairedEntry => ({
      ...base(item),
      how: 'op',
      summary: null,
      pull_request: null,
      at: iso(at),
    }));
  return [...told, ...run].sort((a, b) => b.at.localeCompare(a.at));
}

const isCount = (value: number): boolean => Number.isSafeInteger(value) && value >= 0;
const isTime = (value: number | null): boolean => value === null || Number.isSafeInteger(value);
const isPullRequest = (value: number | null): boolean => value === null || (Number.isSafeInteger(value) && value > 0);

/** The headline as the brief and the overview show it: bounded, the private numbers a list, what has no source named. */
export function headlineView(facts: HeadlineFacts): W.Headline {
  const { usage, backups_overdue: overdue } = facts;
  const headline = {
    usage: usage !== null && isCode(usage.row) && Number.isFinite(usage.days_left) ? usage : null,
    backups_overdue: overdue !== null && isCount(overdue) ? overdue : null,
    private: facts.private?.filter((entry) => isCode(entry.code) && Number.isFinite(entry.value)) ?? null,
  };
  return {
    ...headline,
    private: headline.private?.slice(0, LIST_MAX) ?? [],
    not_connected: [
      headline.usage === null ? ('usage' as const) : null,
      headline.backups_overdue === null ? ('backups' as const) : null,
      headline.private === null ? ('private' as const) : null,
    ].filter((name) => name !== null),
  };
}

const COMMIT = /^[0-9a-f]{40}$/;

/** The window's merges in their closed formats only (an entry outside them is left out, counted), newest first. */
function mergesOf(view: InfraChangesView, since: number): InfraChangesView {
  const entries = view.entries.filter(
    (entry) =>
      Date.parse(entry.at) >= since &&
      COMMIT.test(entry.commit) &&
      isPullRequest(entry.pull_request) &&
      entry.areas.length + entry.more_areas.length > 0 &&
      [...entry.areas, ...entry.more_areas].every((area) => CHANGES_AREAS.includes(area)),
  );
  const shown = entries.slice(0, CHANGES_ENTRIES_MAX);
  const omitted = (isCount(view.omitted) ? view.omitted : 0) + view.entries.length - shown.length;
  return { status: view.status, entries: shown, omitted, truncated: view.truncated };
}

const bytes = (brief: Brief): number => new TextEncoder().encode(JSON.stringify(brief)).byteLength;

/** A list without its last entry, which it counts. */
function shorter<T>(list: { readonly omitted: number }, entries: readonly T[]): { omitted: number; kept: T[] } {
  return { omitted: list.omitted + 1, kept: entries.slice(0, -1) };
}

/** Within BRIEF_MAX_BYTES: the oldest repairs go first, then the changes, the oldest merges, the last asks and errors. */
function fit(brief: Brief): Brief {
  let out = brief;
  while (bytes(out) > BRIEF_MAX_BYTES) {
    const { repaired, changes, infra_changes: merges, asks, broken } = out;
    if (repaired.items.length > 0) {
      const { omitted, kept } = shorter(repaired, repaired.items);
      out = { ...out, repaired: { items: kept, omitted } };
    } else if (changes.entries.length > 0) {
      const { omitted, kept } = shorter(changes, changes.entries);
      out = { ...out, changes: { entries: kept, omitted } };
    } else if (merges !== undefined && merges.entries.length > 0) {
      const { omitted, kept } = shorter(merges, merges.entries);
      out = { ...out, infra_changes: { ...merges, entries: kept, omitted } };
    } else if (asks.items.length > 0) {
      const { omitted, kept } = shorter(asks, asks.items);
      out = { ...out, asks: { items: kept, omitted } };
    } else if (broken.items.length > 0) {
      const { omitted, kept } = shorter(broken, broken.items);
      out = { ...out, broken: { items: kept, omitted } };
    } else break;
  }
  return out;
}

const cut = <T>(entries: readonly T[], max: number): { items: T[]; omitted: number } => ({
  items: entries.slice(0, max),
  omitted: Math.max(entries.length - max, 0),
});

function changesOf(changes: readonly ActiveChange[]): W.Changes {
  const valid = changes.filter(
    (change) =>
      isId(change.id) && isSource(change.app) && isCode(change.op) && isCode(change.undo) && isTime(change.until),
  );
  const { items, omitted } = cut(valid, CHANGES_MAX);
  return { entries: items.map((change) => ({ ...change, until: isoOrNull(change.until) })), omitted };
}

export function buildBrief(input: BriefInput): Brief {
  const { now, health, cards } = input;
  const since = Number.isFinite(input.since)
    ? Math.min(Math.max(input.since, now - WINDOW_MAX_MS), now)
    : now - WINDOW_MAX_MS;
  const open = [...input.items].sort(oldest);
  const present = open.filter((item) => standing(item, now));
  const broken = brokenOf(present, cards);
  // An owner's own question has no condition; an item whose condition went away only waits for Home to close it, and
  // one whose step the owner took (`fixed_pending_verify`) for Home to see whether it helped.
  const asks = open
    .filter((item) => item.handler === 'owner' && item.state === 'new' && !conditionRecovered(item))
    .flatMap((item) => askOf(item, cards) ?? [])
    .sort((a, b) => a.asked_at.localeCompare(b.asked_at));
  const named = new Set([...broken, ...asks].map((entry) => entry.id));
  return fit({
    generated_at: iso(now),
    mode: input.mode,
    window: { since: iso(since), until: iso(now) },
    broken: cut(broken, BROKEN_MAX),
    asks: cut(asks, ASKS_MAX),
    repaired: cut(repairedOf(input, since), REPAIRED_MAX),
    others: present.filter((item) => !named.has(item.id)).length,
    changes: changesOf(input.changes),
    health: {
      agent: health.repairs_stopped ? 'stopped' : 'normal',
      last_tick_at: isoOrNull(health.last_tick_at),
      brief_read_at: isoOrNull(health.last_read_at),
      renewal_due: health.renewal_due.filter(isCode).slice(0, LIST_MAX),
      ...given({ repair_seen_at: isoOrNull(health.repair_seen_at) }),
      repair_unanswered: health.repair_unanswered,
    },
    headline: headlineView(input.headline),
    infra_changes: mergesOf(input.infra_changes, since) as W.InfraChanges,
  });
}
