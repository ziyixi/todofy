/**
 * The inbox's projection (docs/design.md §11): items come from the same conditions as the attention strip: the digest's
 * finalized items (digest.ts candidates() and finalizeItems) and the strip's observed reasons (evaluate.ts
 * observedItems: a tile, a flow stage or a Worker's error rate), plus Home's own conditions; one item per source app and
 * code (an app-wide condition: object ''). HomeState runs it where it rebuilds the digest (runDigest: ticks, refreshes
 * and the owner writes that rebuild it), never while a view is built, and it changes nothing the strip, its occurrences
 * or readHome answer. What an error's card says of it is cards.ts'.
 *
 * - A condition without an open item (a new identity, or the return of a recovered condition that opens its closed or
 *   harmless item again) opens it only once it stood as long as its card says; one that passes by itself opens none, nor
 *   again one that ended or was set aside. Its sightings add up while each comes within SIGHTING_GAP_MS of the one
 *   before, so a condition that keeps coming back opens its item too, and the projection keeps them in HomeState's
 *   `state` (store.ts SIGHTINGS_KEY). One waiting is counted `held`; its ended item stays as it is. So is one that its
 *   source has reported ever since Home first read it (`notYet`): the thing was never set up, which is no failure.
 * - A new identity is a `new` item, first seen at its first sighting. At ITEMS_MAX rows the oldest recovered item closed
 *   before the recurrence window makes room; without one the condition waits for a later run (counted `unavailable`).
 * - A present condition refreshes the item's evidence and marks it active; a changed signature (the strip's own:
 *   attention-state.ts; or another job among the failed ones, jobJoined) is written with a new etag. Nothing is written for a condition that did not change, but its last_seen every SEEN_STEP_MS. A closed item opens
 *   again when its signature changed or its condition had recovered since; a harmless one when its signature changed or
 *   its time is over. Each opening is kept (`openings`): what comes back often is one to find the root cause of.
 * - An absent condition is marked recovered only when `resolved` says so (the strip's own rule, state-views.ts
 *   attentionResolved): an unavailable source is not recovery.
 * - A repaired item whose repair may take long to show (its card's `proof_hours`) is new again as soon as something
 *   fails that began after the repair (cards.ts failedAgain); the guardrails end the time every repair has (proofMs).
 * - A shelved item whose shelving ended is new again, and one whose condition changed and is as bad as it gets now (Seen) or
 *   was joined by another failed job is at once: the owner set aside something else. A new or reopened item whose signal an
 *   operation on another item expected is linked to that item while the expectation holds.
 * - An open item whose error follows from one that is present, or was within CAUSE_GAP_MS (its card's `caused_by`),
 *   belongs to that one: `cause` names it, and nobody repairs the item itself.
 * - A recovered condition's item records when (its evidence's `recovered` time). An open item whose condition has
 *   stayed away RECOVERED_CLOSE_MS since then is closed as recovered, unless `closable` keeps it (HomeState's: one a
 *   repair run holds, or one that keeps coming back and that no run has looked into). An owner's question has no
 *   condition and is never closed. A return opens the item again like any closed item, with the condition's own evidence.
 */
import type { OpsReportItem } from '@ziyixi/proto/ops/v1/ops_wire';
import type { AttentionItem } from '../api-types.ts';
import { almostUsedUp, signature } from '../attention-state.ts';
import { newId } from '../guardrails/tokens.ts';
import { HOUR_MS } from '../time.ts';
import { decide, DROPPED_REASON, type ItemEvent } from './machine.ts';
import {
  cardOf,
  causeOf,
  failedAgain,
  keyOf,
  LAST_FAILURE_METRIC,
  LAST_FAILURE_TIME,
  waitOf,
  type Cards,
} from './cards.ts';
import { checkEvidence, ITEMS_MAX, NO_EVIDENCE, OPEN_STATES, type Evidence, type Item } from './schema.ts';
import { newEtag, type ItemStore, type ItemUpdate, type Sighting } from './store.ts';

/** A present condition with nothing new writes its sighting at most this often: rows written are a daily quota. */
export const SEEN_STEP_MS = HOUR_MS;

/** A condition's sightings add up while each comes within this of the one before. */
export const SIGHTING_GAP_MS = 2 * HOUR_MS;

/**
 * How long a recovered condition stays away before Home closes its item, timed from the projection that saw it recover
 * (never from an old sighting: a source that could not be read for hours recovers only once read again).
 */
export const RECOVERED_CLOSE_MS = 6 * HOUR_MS;

/**
 * An error stays the cause of others this long after it recovered: one that comes back at once never left (a daily job
 * that looks again every hour), and what followed from it needs a moment to pass too.
 */
export const CAUSE_GAP_MS = HOUR_MS;

/** The evidence time that records when the projection saw an item's condition recover. */
export const RECOVERED_TIME = 'recovered';

/** The evidence time that records when the projection last saw another job among an app's failed ones (jobJoined). */
export const JOINED_TIME = 'joined';

export interface Projection {
  readonly created: number;
  readonly reopened: number;
  readonly unavailable: number;
  readonly recovered: number;
  /** Conditions without an open item: not standing long enough yet, or never healthy so far. */
  readonly held: number;
}

/** Whether Home may close `item` once its condition recovered; the default keeps every item. */
export type Closable = (item: Item) => boolean;

/** Whether a condition that is no longer reported has recovered, by fresh evidence. */
export type Resolved = (app: string, code: string) => boolean;

/**
 * A condition the inbox projects: a digest item, an observed reason of the strip (no `since`; `observed` its level, as
 * the strip's signature reads it) or one of Home's own (no `since`).
 */
export type InboxCondition = Pick<OpsReportItem, 'source' | 'code' | 'metrics'> & {
  readonly since?: string | null;
  readonly observed?: NonNullable<AttentionItem['observed']>;
  /** What the item names beside its numbers (refused-settings.ts). */
  readonly ids?: Readonly<Record<string, string>>;
};

const iso = (at: number): string => new Date(at).toISOString();
const key = keyOf;

/**
 * What an item keeps of a condition: its metrics and ids, and as times its producer's `since` and LAST_FAILURE_METRIC when
 * it has them (and see withJoined).
 */
export function evidenceOf({ metrics: reported, since, ids = {} }: InboxCondition): Evidence {
  const { [LAST_FAILURE_METRIC]: last, ...metrics } = reported;
  const times = {
    ...(typeof since === 'string' ? { since } : {}),
    // An app's number may be no time at all.
    ...(last === undefined || Number.isNaN(new Date(last).getTime()) ? {} : { [LAST_FAILURE_TIME]: iso(last) }),
  };
  return checkEvidence({ codes: [], metrics, times, ids }) ?? NO_EVIDENCE;
}

/** The fields the strip's signature reads (attention-state.ts). */
function signed(condition: InboxCondition): Parameters<typeof signature>[0] {
  const { source, code, metrics, observed } = condition;
  return {
    source,
    code,
    metrics,
    since: condition.since ?? null,
    ...(observed === undefined ? {} : { observed }),
  };
}

/**
 * The strip's observed reasons as the inbox's conditions: one per source and code (several Workers' error rates
 * without an entry are one `cloudflare` condition), a critical one kept over the others.
 */
export function observedConditions(items: readonly AttentionItem[]): InboxCondition[] {
  const byKey = new Map<string, InboxCondition>();
  for (const item of items) {
    if (item.observed === undefined) continue;
    const condition: InboxCondition = {
      source: item.source,
      code: item.code,
      since: null,
      metrics: item.metrics,
      observed: item.observed,
    };
    const existing = byKey.get(key(item.source, item.code));
    if (existing === undefined || (condition.observed === 'critical' && existing.observed !== 'critical'))
      byKey.set(key(item.source, item.code), condition);
  }
  return [...byKey.values()];
}

/** Home's own event on an item (actor `system`), written with a new etag; the item unchanged when the machine refuses it. */
function apply(store: ItemStore, item: Item, event: ItemEvent, now: number): Item {
  const decision = decide(item, event, 'system', now, store.policy());
  return decision.ok ? store.update(item, { ...decision.changes, etag: newEtag() }) : item;
}

/** A projection's store, time and cards, and the link of a new or reopened item to an operation that expects its signal. */
interface ProjectionRun {
  readonly store: ItemStore;
  readonly now: number;
  readonly cards: Cards;
  readonly link: (number: number | null, app: string, code: string) => Pick<Item, 'linked_to' | 'linked_until'>;
}

/** The signals operations expect, by app and code; expectations past their time are dropped. */
function expectations(store: ItemStore, now: number): Map<string, { readonly number: number; readonly until: number }> {
  const expected = new Map<string, { readonly number: number; readonly until: number }>();
  for (const item of store.expecting()) {
    const holding = item.expects.filter((expectation) => expectation.until > now);
    if (holding.length < item.expects.length) store.update(item, { expects: holding });
    for (const expectation of holding)
      expected.set(key(expectation.app, expectation.code), { number: item.number, until: expectation.until });
  }
  return expected;
}

/** Fleet's condition for the failed CronJobs of an app: one item holds them all. */
const JOBS_CODE = 'workload_job_failed';
/** A metric of JOBS_CODE that names a failed job, with or without why its last run ended (fleet-report-v1). */
const FAILED_JOB = /^job_(.+?)(?:_(?:oom_killed|deadline_exceeded|evicted|error))?$/;

/** The failed jobs a JOBS_CODE item's evidence names, without the reasons. */
const failedJobs = (evidence: Evidence): string[] =>
  Object.keys(evidence.metrics).flatMap((name) => FAILED_JOB.exec(name)?.[1] ?? []);

/**
 * Whether a job failed that the item's evidence, as the last projection left it, does not name. One item holds every
 * failed job of an app, so a verdict on one job must not hide another that fails later. A job that recovers, or whose
 * failure only gives another reason, joins nothing. Evidence without a JOINED_TIME was written before Home recorded
 * one: what a verdict on it covered is unknown, so every job counts as another once.
 */
function jobJoined(item: Item, evidence: Evidence): boolean {
  if (item.code !== JOBS_CODE) return false;
  const known = item.evidence.times[JOINED_TIME] === undefined ? [] : failedJobs(item.evidence);
  return failedJobs(evidence).some((job) => !known.includes(job));
}

/** The evidence of a condition with `joined` as its JOINED_TIME; only JOBS_CODE has one. */
function withJoined(code: string, evidence: Evidence, joined: string | undefined): Evidence {
  if (code !== JOBS_CODE || joined === undefined) return evidence;
  return { ...evidence, times: { ...evidence.times, [JOINED_TIME]: joined } };
}

/**
 * A fix run's explanation of `item`, taken at `now`, only covers the failed jobs its handout at `since` named: when
 * another failed after it, the item is opened again at once.
 */
export function reopenJoined(store: ItemStore, item: Item, since: number, now: number): Item {
  const joined = item.code === JOBS_CODE ? Date.parse(item.evidence.times[JOINED_TIME] ?? '') : Number.NaN;
  return joined > since ? apply(store, item, { kind: 'reopen' }, now) : item;
}

/**
 * Whether a condition seen again reopens its item: a closed one that changed, recovered, or was closed because its error
 * passed by itself, which its card no longer says; a harmless one that changed or ran out of time.
 */
function reopens(item: Item, changed: boolean, now: number): boolean {
  return (
    (item.state === 'closed' && (changed || !item.active || item.reason === DROPPED_REASON)) ||
    (item.state === 'harmless' && (changed || (item.harmless_until !== null && item.harmless_until <= now)))
  );
}

/** Whether a condition seen on its item is another one than the item holds, by another failed job (`joined`) or at all. */
function compared(item: Item, condition: InboxCondition): { readonly joined: boolean; readonly changed: boolean } {
  const joined = jobJoined(item, evidenceOf(condition));
  return { joined, changed: joined || item.signature !== signature(signed(condition)) };
}

/** What a condition seen again on its item changed of it. */
interface Seen {
  readonly reopen: boolean;
  readonly joined: boolean;
  /** Its condition is another one now, and as bad as it gets: a view that is down, or an allowance almost used up. */
  readonly risen: boolean;
  /** It was repaired and happened again (cards.ts failedAgain). */
  readonly again: boolean;
}

/**
 * The item with Home's own event for a condition seen again on it: a reopen, a repair that did not help (audited, as the
 * guardrails' own verdict on it is), or the end of a shelving it outgrew.
 */
function moved({ store, now }: ProjectionRun, found: Item, { reopen, joined, risen, again }: Seen): Item {
  if (reopen) return apply(store, found, { kind: 'reopen' }, now);
  if (again) {
    const outcome = store.systemStep(found, { kind: 'verify_failed' }, { via: 'home', request_id: newId('h') }, now);
    return outcome.ok ? outcome.item : found;
  }
  if (found.state === 'shelved' && (joined || risen))
    return apply(store, found, { kind: 'unshelve', risen: true }, now);
  return found;
}

/**
 * A condition seen again on its item: reopened when `reopens` says so, its evidence, activity, link and signature
 * brought up to date, and its last sighting moved on at most every SEEN_STEP_MS otherwise. Answers whether it reopened,
 * or its repair turned out not to help.
 */
function seenAgain(run: ProjectionRun, found: Item, condition: InboxCondition): boolean {
  const { store, now, cards } = run;
  const { joined, changed } = compared(found, condition);
  const joinedAt = joined ? iso(now) : found.evidence.times[JOINED_TIME];
  const evidence = withJoined(found.code, evidenceOf(condition), joinedAt);
  const reopen = reopens(found, changed, now);
  const risen = changed && (condition.observed === 'critical' || almostUsedUp(condition));
  const again = failedAgain(cardOf(cards, found.app, found.code), found, evidence, now);
  const item = moved(run, found, { reopen, joined, risen, again });
  const update: ItemUpdate = {
    ...(JSON.stringify(item.evidence) === JSON.stringify(evidence) ? {} : { evidence }),
    ...(item.active ? {} : { active: true }),
    ...(reopen ? run.link(item.number, item.app, item.code) : {}),
    // A reopen took a new etag already.
    ...(changed ? { signature: signature(signed(condition)), ...(reopen ? {} : { etag: newEtag() }) } : {}),
  };
  if (Object.keys(update).length > 0 || now - item.last_seen >= SEEN_STEP_MS)
    store.update(item, { ...update, last_seen: now });
  return reopen || again;
}

/**
 * Whether a seen condition's item opens only once the condition stood its `wait` again: one that would open again before
 * that though its condition had recovered (a closed one, or a harmless one as `reopens` says of the end of that wait), and
 * for an error that passes by itself (null) any that is not open, which stays as it is.
 */
const returning = (item: Item, condition: InboxCondition, wait: number | null, now: number): boolean =>
  wait === null
    ? !OPEN_STATES.includes(item.state)
    : !item.active && reopens(item, compared(item, condition).changed, now + wait);

/**
 * The conditions without an open item that ticks saw, as stored (store.ts sightings), but those whose last sighting is
 * further back than SIGHTING_GAP_MS; written back once, when changed.
 */
class Sightings {
  private readonly store: ItemStore;
  private readonly now: number;
  private readonly byKey: Map<string, Sighting>;
  private changed: boolean;

  constructor(store: ItemStore, now: number) {
    this.store = store;
    this.now = now;
    const stored = store.sightings();
    const kept = stored.filter((entry) => now - entry.last <= SIGHTING_GAP_MS);
    this.byKey = new Map(kept.map((entry) => [key(entry.app, entry.code), entry]));
    this.changed = this.byKey.size !== stored.length;
  }

  /**
   * When the condition was first seen, if its item may open now: at once for no `wait`, else once a tick sees it that
   * long after the first that did; null while it waits.
   */
  ready(app: string, code: string, wait: number, tick: boolean): number | null {
    const id = key(app, code);
    let seen = this.byKey.get(id);
    if (wait <= 0) return seen?.first ?? this.now;
    if (tick && seen?.last !== this.now) {
      seen =
        seen === undefined
          ? { app, code, first: this.now, last: this.now, ticks: 1 }
          : { ...seen, last: this.now, ticks: seen.ticks + 1 };
      this.byKey.set(id, seen);
      this.changed = true;
    }
    return seen !== undefined && seen.last - seen.first >= wait ? seen.first : null;
  }

  /** The condition's item opened: its sightings are done. */
  opened(app: string, code: string): void {
    if (this.byKey.delete(key(app, code))) this.changed = true;
  }

  save(): void {
    if (this.changed) this.store.writeSightings([...this.byKey.values()], this.now);
  }
}

/** Marks the active items whose condition is gone and resolved as recovered, with the time it recovered. */
function markRecovered(store: ItemStore, present: ReadonlySet<string>, resolved: Resolved, now: number): void {
  for (const item of store.active()) {
    if (!present.has(key(item.app, item.code)) && resolved(item.app, item.code)) {
      const times = { ...item.evidence.times, [RECOVERED_TIME]: iso(now) };
      store.update(item, { active: false, evidence: checkEvidence({ ...item.evidence, times }) ?? item.evidence });
    }
  }
}

/**
 * Each open item's cause among the errors that are present or just went away, as its card names them; one never set up
 * (`notYet`) causes nothing. One without an open item left no recovery time, only its sightings.
 */
function joinCauses(run: ProjectionRun & Reading, present: ReadonlySet<string>): void {
  const { store, now, cards, notYet } = run;
  const since = now - CAUSE_GAP_MS;
  const sighted = store.sightings().filter(({ last }) => last > since);
  const gone = [...store.recoveredSince(since), ...sighted].map(({ app, code }) => key(app, code));
  const causes = new Set([...present, ...gone].filter((id) => !notYet.has(id)));
  for (const item of store.list({ limit: ITEMS_MAX })) {
    const cause = item.object === '' ? causeOf(cardOf(cards, item.app, item.code), item.app, causes) : null;
    if (cause !== item.cause) store.update(item, { cause });
  }
}

type Counts = { -readonly [K in keyof Projection]: number };

/**
 * One condition into the inbox: its open item seen again, or, once it persisted (`sightings`), its ended item opened
 * again or a new item; `size` is the inbox's row count once a creation read it.
 */
function projectCondition(
  run: ProjectionRun & { readonly sightings: Sightings; readonly tick: boolean; readonly counts: Counts } & Reading,
  condition: InboxCondition,
  size: { rows: number | null },
): void {
  const { store, now, sightings, counts } = run;
  const app = condition.source,
    code = condition.code;
  const item = store.find(app, code);
  const wait = waitOf(cardOf(run.cards, app, code));
  if (item !== null && !returning(item, condition, wait, now)) {
    if (wait === null && item.state === 'new') apply(store, item, { kind: 'dropped' }, now);
    else if (seenAgain(run, item, condition)) counts.reopened++;
    return;
  }
  const first = wait === null || run.notYet.has(key(app, code)) ? null : sightings.ready(app, code, wait, run.tick);
  if (first === null) {
    counts.held++;
    return;
  }
  if (item !== null) {
    sightings.opened(app, code);
    if (seenAgain(run, item, condition)) counts.reopened++;
    return;
  }
  size.rows ??= store.count();
  if (size.rows >= ITEMS_MAX) {
    if (!store.evict(now)) {
      counts.unavailable++;
      return;
    }
    size.rows--;
  }
  store.create(
    {
      app,
      code,
      object: '',
      signature: signature(signed(condition)),
      evidence: withJoined(code, evidenceOf(condition), iso(now)),
      ...run.link(null, app, code),
    },
    now,
    first,
  );
  sightings.opened(app, code);
  size.rows++;
  counts.created++;
}

/**
 * What the projection reads beside the conditions: the cards, the errors (keyOf) of things never set up, and those that
 * open no item but may be why another is there (quiet.ts).
 */
export interface Reading {
  readonly cards: Cards;
  readonly notYet: ReadonlySet<string>;
  readonly quiet: ReadonlySet<string>;
}

/** How a projection runs: `closable` (the default keeps every item) and whether a tick runs it (the default: one). */
export interface ProjectionOptions extends Partial<Reading> {
  readonly closable?: Closable;
  /** Only a tick's sightings count toward opening an item (a refresh may read again what the tick read). */
  readonly tick?: boolean;
}

/** Projects `conditions` (the digest's finalized items, the observed reasons, Home's own) into the inbox at `now`, in one transaction. */
export function projectItems(
  store: ItemStore,
  conditions: readonly InboxCondition[],
  now: number,
  resolved: Resolved,
  { closable = () => false, tick = true, cards = [], notYet = new Set(), quiet = new Set() }: ProjectionOptions = {},
): Projection {
  return store.transaction(() => {
    const counts: Counts = { created: 0, reopened: 0, unavailable: 0, recovered: 0, held: 0 };
    for (const item of store.shelvedUntil(now)) apply(store, item, { kind: 'unshelve' }, now);
    const expected = expectations(store, now);
    const sightings = new Sightings(store, now);
    const run = {
      store,
      now,
      sightings,
      tick,
      counts,
      cards,
      notYet,
      quiet,
      link: (number: number | null, app: string, code: string) => {
        const by = expected.get(key(app, code));
        return by === undefined || by.number === number
          ? { linked_to: null, linked_until: null }
          : { linked_to: by.number, linked_until: by.until };
      },
    };
    const size = { rows: null as number | null };
    for (const condition of conditions) projectCondition(run, condition, size);
    sightings.save();
    const present = new Set(conditions.map((condition) => key(condition.source, condition.code)));
    markRecovered(store, present, resolved, now);
    joinCauses(run, new Set([...present, ...quiet]));
    for (const item of store.recoveredOpen()) {
      // An item that recovered before its time was recorded counts from its last sighting.
      const at = Date.parse(item.evidence.times[RECOVERED_TIME] ?? '');
      if (now - (Number.isFinite(at) ? at : item.last_seen) < RECOVERED_CLOSE_MS || !closable(item)) continue;
      if (apply(store, item, { kind: 'recovered' }, now) !== item) counts.recovered++;
    }
    return counts;
  });
}
