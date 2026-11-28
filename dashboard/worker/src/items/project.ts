/**
 * The inbox's projection (docs/design.md §11): items come from the same conditions as the attention strip, the digest's finalized
 * items (digest.ts candidates() and finalizeItems), one item per source app and code (an app-wide condition: object '').
 * HomeState runs it where it rebuilds the digest (runDigest: ticks, refreshes and the owner writes that rebuild it), never
 * while a view is built, and it changes nothing the strip, its occurrences or readHome answer.
 *
 * - A new identity is a `new` item. At ITEMS_MAX rows the oldest recovered closed item makes room; without one the
 *   condition waits for a later run (counted `unavailable`).
 * - A present condition refreshes the item's evidence and last_seen and marks it active; a changed signature (the
 *   strip's own: attention-state.ts) is written with a new etag. A closed item opens again when its signature changed or
 *   its condition had recovered since; a harmless one when its signature changed or its verdict expired. The attempts
 *   stay with the item.
 * - An absent condition is marked recovered only when `resolved` says so (fresh evidence, the strip's rule): an
 *   unavailable source is not recovery.
 * - A shelved item whose shelving ended returns to needs_owner. A new or reopened item whose signal an operation on
 *   another item expected is linked to that item while the expectation holds.
 */
import type { OpsReportItem } from '@ziyixi/proto/ops/v1/ops_wire';
import { signature } from '../attention-state.ts';
import { decide, type ItemEvent } from './machine.ts';
import { checkEvidence, ITEMS_MAX, NO_EVIDENCE, type Evidence, type Item } from './schema.ts';
import { newEtag, type ItemStore } from './store.ts';

export interface Projection {
  readonly created: number;
  readonly reopened: number;
  readonly unavailable: number;
}

/** Whether a condition that is no longer reported has recovered, by fresh evidence. */
export type Resolved = (app: string, code: string) => boolean;

const key = (app: string, code: string): string => `${app}:${code}`;

/** What an item keeps of a condition: its metrics, and its producer's `since`. */
export function evidenceOf(condition: OpsReportItem): Evidence {
  return checkEvidence({ codes: [], metrics: condition.metrics, times: { since: condition.since }, ids: {} }) ?? NO_EVIDENCE;
}

/** Home's own event on an item (actor `home`), written with a new etag; the item unchanged when the machine refuses it. */
function apply(store: ItemStore, item: Item, event: ItemEvent, now: number): Item {
  const decision = decide(item, event, 'home', now);
  return decision.ok ? store.update(item, { ...decision.changes, etag: newEtag() }) : item;
}

/** Projects `conditions` (the digest's finalized items) into the inbox at `now`, in one transaction. */
export function projectItems(store: ItemStore, conditions: readonly OpsReportItem[], now: number, resolved: Resolved): Projection {
  return store.transaction(() => {
    let created = 0, reopened = 0, unavailable = 0;
    for (const item of store.shelvedUntil(now)) apply(store, item, { kind: 'unshelve' }, now);
    // The signals operations expect; expectations past their time are dropped.
    const expected = new Map<string, { readonly number: number; readonly until: number }>();
    for (const item of store.expecting()) {
      const holding = item.expects.filter((expectation) => expectation.until > now);
      if (holding.length < item.expects.length) store.update(item, { expects: holding });
      for (const expectation of holding) expected.set(key(expectation.app, expectation.code), { number: item.number, until: expectation.until });
    }
    const link = (number: number | null, app: string, code: string) => {
      const by = expected.get(key(app, code));
      return by === undefined || by.number === number ? { linked_to: null, linked_until: null } : { linked_to: by.number, linked_until: by.until };
    };
    let size: number | null = null;
    for (const condition of conditions) {
      const app = condition.source, code = condition.code, wanted = signature(condition), evidence = evidenceOf(condition);
      let item = store.find(app, code);
      if (item === null) {
        size ??= store.count();
        if (size >= ITEMS_MAX) {
          if (!store.evict()) {
            unavailable++;
            continue;
          }
          size--;
        }
        store.create({ app, code, object: '', severity: condition.severity, signature: wanted, evidence, ...link(null, app, code) }, now);
        size++;
        created++;
        continue;
      }
      const changed = item.signature !== wanted;
      const reopen = (item.state === 'closed' && (changed || !item.active))
        || (item.state === 'harmless' && (changed || (item.harmless_until !== null && item.harmless_until <= now)));
      if (reopen) {
        item = apply(store, item, { kind: 'reopen' }, now);
        reopened++;
      }
      store.update(item, {
        evidence, last_seen: now, active: true,
        ...(reopen ? link(item.number, app, code) : {}),
        // A reopen took a new etag already.
        ...(changed ? { signature: wanted, severity: condition.severity, ...(reopen ? {} : { etag: newEtag() }) } : {}),
      });
    }
    const present = new Set(conditions.map((condition) => key(condition.source, condition.code)));
    for (const item of store.active()) {
      if (!present.has(key(item.app, item.code)) && resolved(item.app, item.code)) store.update(item, { active: false });
    }
    return { created, reopened, unavailable };
  });
}
