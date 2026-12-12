/**
 * The inbox's projection (docs/design.md §11): items come from the same conditions as the attention strip: the digest's
 * finalized items (digest.ts candidates() and finalizeItems) and the strip's observed reasons (evaluate.ts
 * observedItems: a tile, a flow stage or a Worker's error rate), plus Home's own conditions of its ops policy
 * (ops-policy.ts policyConditions); one item per source app and code (an app-wide condition: object ''). HomeState runs
 * it where it rebuilds the digest (runDigest: ticks, refreshes and the owner writes that rebuild it), never while a
 * view is built, and it changes nothing the strip, its occurrences or readHome answer.
 *
 * - A new identity is a `new` item. At ITEMS_MAX rows the oldest recovered item closed before the attempt window makes
 *   room; without one the condition waits for a later run (counted `unavailable`).
 * - A present condition refreshes the item's evidence and marks it active; a changed signature (the strip's own:
 *   attention-state.ts) is written with a new etag, and a rise to critical sets critical_at (the brief's new critical
 *   item). Nothing is written for a condition that did not change, but its last_seen every SEEN_STEP_MS. A closed item
 *   opens again when its signature changed or its condition had recovered since; a harmless one when its signature
 *   changed or its verdict expired. The attempts stay with the item.
 * - An absent condition is marked recovered only when `resolved` says so (the strip's own rule, state-views.ts
 *   attentionResolved): an unavailable source is not recovery.
 * - A shelved item whose shelving ended returns to needs_owner. A new or reopened item whose signal an operation on
 *   another item expected is linked to that item while the expectation holds.
 * - A recovered condition's item records when (its evidence's `recovered` time). An item in new, in_progress,
 *   needs_owner or fixed_pending_verify whose condition has stayed away RECOVERED_CLOSE_MS since then is closed as
 *   recovered, unless `closable` keeps it (HomeState's: a security item, an item the owner returned with a note, one no
 *   full brief read has come after yet). An owner's question has no condition and is never closed. A return opens the
 *   item again like any closed item, with the condition's own evidence.
 */
import type { OpsReportItem } from '@ziyixi/proto/ops/v1/ops_wire';
import type { AttentionItem, OpsSeverity } from '../api-types.ts';
import { signature } from '../attention-state.ts';
import { HOUR_MS } from '../time.ts';
import { decide, type ItemEvent } from './machine.ts';
import { checkEvidence, ITEMS_MAX, NO_EVIDENCE, type Evidence, type Item } from './schema.ts';
import { newEtag, type ItemStore, type ItemUpdate } from './store.ts';

/** A present condition with nothing new writes its sighting at most this often: rows written are a daily quota. */
export const SEEN_STEP_MS = HOUR_MS;

/**
 * How long a recovered condition stays away before Home closes its item, timed from the projection that saw it recover
 * (never from an old sighting: a source that could not be read for hours recovers only once read again).
 */
export const RECOVERED_CLOSE_MS = 6 * HOUR_MS;

/** The evidence time that records when the projection saw an item's condition recover. */
export const RECOVERED_TIME = 'recovered';

export interface Projection {
  readonly created: number;
  readonly reopened: number;
  readonly unavailable: number;
  readonly recovered: number;
}

/** Whether Home may close `item` once its condition recovered; the default keeps every item. */
export type Closable = (item: Item) => boolean;

/** Whether a condition that is no longer reported has recovered, by fresh evidence. */
export type Resolved = (app: string, code: string) => boolean;

/**
 * A condition the inbox projects: a digest item, an observed reason of the strip (no `since`; `observed` its level, as
 * the strip's signature reads it) or one of Home's own (no `since`).
 */
export type InboxCondition = Pick<OpsReportItem, 'source' | 'code' | 'severity' | 'metrics'> & {
  readonly since?: string | null;
  readonly observed?: NonNullable<AttentionItem['observed']>;
};

const key = (app: string, code: string): string => `${app}:${code}`;

/** What an item keeps of a condition: its metrics, and its producer's `since` when it has one. */
export function evidenceOf(condition: InboxCondition): Evidence {
  const times = typeof condition.since === 'string' ? { since: condition.since } : {};
  return checkEvidence({ codes: [], metrics: condition.metrics, times, ids: {} }) ?? NO_EVIDENCE;
}

const RANK: Readonly<Record<OpsSeverity, number>> = { critical: 0, warning: 1, info: 2 };

/** The fields the strip's signature reads (attention-state.ts). */
function signed(condition: InboxCondition): Parameters<typeof signature>[0] {
  const { source, code, severity, metrics, observed } = condition;
  return {
    source,
    code,
    severity,
    metrics,
    since: condition.since ?? null,
    ...(observed === undefined ? {} : { observed }),
  };
}

/**
 * The strip's observed reasons as the inbox's conditions: one per source and code (several Workers' error rates
 * without an entry are one `cloudflare` condition), the most severe kept.
 */
export function observedConditions(items: readonly AttentionItem[]): InboxCondition[] {
  const byKey = new Map<string, InboxCondition>();
  for (const item of items) {
    if (item.observed === undefined) continue;
    const condition: InboxCondition = {
      source: item.source,
      code: item.code,
      severity: item.severity,
      since: null,
      metrics: item.metrics,
      observed: item.observed,
    };
    const existing = byKey.get(key(item.source, item.code));
    if (existing === undefined || RANK[condition.severity] < RANK[existing.severity])
      byKey.set(key(item.source, item.code), condition);
  }
  return [...byKey.values()];
}

/** When an item of `severity` became critical: kept while it stays critical, `now` on a rise, null below critical. */
function criticalAt(item: Item, severity: OpsSeverity, now: number): number | null {
  if (severity !== 'critical') return null;
  return item.severity === 'critical' ? item.critical_at : now;
}

/** Home's own event on an item (actor `system`), written with a new etag; the item unchanged when the machine refuses it. */
function apply(store: ItemStore, item: Item, event: ItemEvent, now: number): Item {
  const decision = decide(item, event, 'system', now, { policy: store.policy() });
  return decision.ok ? store.update(item, { ...decision.changes, etag: newEtag() }) : item;
}

/** A projection's store and time, and the link of a new or reopened item to an operation that expects its signal. */
interface ProjectionRun {
  readonly store: ItemStore;
  readonly now: number;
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

/** Whether a condition seen again reopens its item: closed and changed or recovered, or harmless and changed or out of time. */
function reopens(item: Item, changed: boolean, now: number): boolean {
  return (
    (item.state === 'closed' && (changed || !item.active)) ||
    (item.state === 'harmless' && (changed || (item.harmless_until !== null && item.harmless_until <= now)))
  );
}

/**
 * A condition seen again on its item: reopened when `reopens` says so, its evidence, activity, link and signature
 * brought up to date, and its last sighting moved on at most every SEEN_STEP_MS otherwise. Answers whether it reopened.
 */
function seenAgain(run: ProjectionRun, found: Item, condition: InboxCondition): boolean {
  const { store, now } = run;
  const wanted = signature(signed(condition));
  const evidence = evidenceOf(condition);
  const changed = found.signature !== wanted;
  const reopen = reopens(found, changed, now);
  const item = reopen ? apply(store, found, { kind: 'reopen' }, now) : found;
  const update: ItemUpdate = {
    ...(JSON.stringify(item.evidence) === JSON.stringify(evidence) ? {} : { evidence }),
    ...(item.active ? {} : { active: true }),
    ...(reopen ? run.link(item.number, item.app, item.code) : {}),
    // A reopen took a new etag already.
    ...(changed
      ? {
          signature: wanted,
          severity: condition.severity,
          critical_at: criticalAt(item, condition.severity, now),
          ...(reopen ? {} : { etag: newEtag() }),
        }
      : {}),
  };
  if (Object.keys(update).length > 0 || now - item.last_seen >= SEEN_STEP_MS)
    store.update(item, { ...update, last_seen: now });
  return reopen;
}

/** Marks the active items whose condition is gone and resolved as recovered, with the time it recovered. */
function markRecovered(store: ItemStore, present: ReadonlySet<string>, resolved: Resolved, now: number): void {
  for (const item of store.active()) {
    if (!present.has(key(item.app, item.code)) && resolved(item.app, item.code)) {
      const times = { ...item.evidence.times, [RECOVERED_TIME]: new Date(now).toISOString() };
      store.update(item, { active: false, evidence: checkEvidence({ ...item.evidence, times }) ?? item.evidence });
    }
  }
}

/** Projects `conditions` (the digest's finalized items, the observed reasons, Home's own) into the inbox at `now`, in one transaction. */
export function projectItems(
  store: ItemStore,
  conditions: readonly InboxCondition[],
  now: number,
  resolved: Resolved,
  closable: Closable = () => false,
): Projection {
  return store.transaction(() => {
    let created = 0,
      reopened = 0,
      unavailable = 0,
      recovered = 0;
    for (const item of store.shelvedUntil(now)) apply(store, item, { kind: 'unshelve' }, now);
    const expected = expectations(store, now);
    const run: ProjectionRun = {
      store,
      now,
      link: (number, app, code) => {
        const by = expected.get(key(app, code));
        return by === undefined || by.number === number
          ? { linked_to: null, linked_until: null }
          : { linked_to: by.number, linked_until: by.until };
      },
    };
    let size: number | null = null;
    for (const condition of conditions) {
      const app = condition.source,
        code = condition.code;
      const item = store.find(app, code);
      if (item !== null) {
        if (seenAgain(run, item, condition)) reopened++;
        continue;
      }
      size ??= store.count();
      if (size >= ITEMS_MAX) {
        if (!store.evict(now)) {
          unavailable++;
          continue;
        }
        size--;
      }
      store.create(
        {
          app,
          code,
          object: '',
          severity: condition.severity,
          signature: signature(signed(condition)),
          evidence: evidenceOf(condition),
          ...run.link(null, app, code),
        },
        now,
      );
      size++;
      created++;
    }
    markRecovered(store, new Set(conditions.map((condition) => key(condition.source, condition.code))), resolved, now);
    for (const item of store.recoveredOpen()) {
      // An item that recovered before its time was recorded counts from its last sighting.
      const at = Date.parse(item.evidence.times[RECOVERED_TIME] ?? '');
      if (now - (Number.isFinite(at) ? at : item.last_seen) < RECOVERED_CLOSE_MS || !closable(item)) continue;
      if (apply(store, item, { kind: 'recovered' }, now) !== item) recovered++;
    }
    return { created, reopened, unavailable, recovered };
  });
}
