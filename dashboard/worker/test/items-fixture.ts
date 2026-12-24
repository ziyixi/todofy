/**
 * Synthetic inbox values for the items tests (src/items/): an item in any state, a repair run's report, an error's card,
 * and the ops policy's bounds (values of their own, never the private policy's).
 */
import { itemId, NO_EVIDENCE, type InboxPolicy, type Item, type Report } from '../src/items/schema.ts';
import type { SignalCard } from '../src/signal-cards.ts';

export const NOW = Date.parse('2026-11-28T12:00:00Z');
export const DAY = 86_400_000;

/** Synthetic policy bounds: items kept 190 days, audit rows 210, set aside up to 6 days. */
export function bounds(overrides: Partial<InboxPolicy> = {}): InboxPolicy {
  return { closed_item_ms: 190 * DAY, audit_ms: 210 * DAY, shelve_max_ms: 6 * DAY, ...overrides };
}

export const text = (value: string) => ({ text: value, agent_authored: true as const });

/** What a repair run reported an hour ago: a merged fix, unless `overrides` say else. */
export function report(overrides: Partial<Report> = {}): Report {
  return {
    at: NOW - 3_600_000,
    result: 'merged',
    summary: text('Synthetic: the upload step waits for the listing now.'),
    ...overrides,
  };
}

/** The card of Mail Hero's `backup_stale`: something missing later, repaired by the repair run after 30 minutes. */
export function card(overrides: Partial<SignalCard> = {}): SignalCard {
  return {
    source: 'mail-hero',
    code: 'backup_stale',
    name: '合成：备份过期',
    loss: 'later',
    loss_text: '合成：恢复点变旧',
    repair: 'claude',
    wait_minutes: 30,
    ...overrides,
  };
}

export function item(overrides: Partial<Item> = {}): Item {
  const number = overrides.number ?? 1;
  return {
    number,
    id: itemId(number),
    app: 'mail-hero',
    code: 'backup_stale',
    object: '',
    severity: 'critical',
    state: 'new',
    etag: 'i1-a',
    signature: '["critical",null,[],null]',
    active: true,
    first_seen: NOW - DAY,
    opened_at: NOW - DAY,
    critical_at: null,
    last_seen: NOW,
    state_at: NOW - DAY,
    harmless_until: null,
    shelved_until: null,
    reason: null,
    evidence: NO_EVIDENCE,
    owner_note: null,
    handler: null,
    cause: null,
    openings: [NOW - DAY],
    retry_at: null,
    report: null,
    expects: [],
    linked_to: null,
    linked_until: null,
    ...overrides,
  };
}
