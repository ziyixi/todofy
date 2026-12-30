/**
 * What an error's card makes of it (src/items/cards.ts): how long it stands before its item opens, which present error
 * it follows from, who has it, and how long a repair has to show. Synthetic cards only (items-fixture.ts).
 */
import { describe, expect, it } from 'vitest';
import {
  causeOf,
  failedAgain,
  LAST_FAILURE_TIME,
  handlerOf,
  keyOf,
  PROOF_MS,
  PROOF_NOW_MS,
  proofMs,
  UNKNOWN_WAIT_MS,
  waitOf,
} from '../src/items/cards.ts';
import { NO_EVIDENCE, RECUR_WINDOW_MS, type Item } from '../src/items/schema.ts';
import type { SignalCard } from '../src/signal-cards.ts';
import { HOUR_MS as HOUR } from '../src/time.ts';
import { card, DAY, item, NOW, report, text } from './items-fixture.ts';

describe('the wait', () => {
  it("is the card's minutes, two hours for an error without a card, and never over for one that passes by itself", () => {
    expect(waitOf(card({ wait_minutes: 45 }))).toBe(45 * 60_000);
    expect(waitOf(card({ wait_minutes: 0 }))).toBe(0);
    expect(waitOf(undefined)).toBe(UNKNOWN_WAIT_MS);
    expect(UNKNOWN_WAIT_MS).toBe(2 * 3_600_000);
    expect(waitOf(card({ repair: 'self' }))).toBeNull();
  });
});

describe('the cause', () => {
  const follows = card({
    caused_by: [
      { source: 'fleet', code: 'host_missing' },
      { source: '*', code: 'maintenance_mode' },
    ],
  });
  const causeIn = (...present: string[]) => causeOf(follows, 'mail-hero', new Set(present));

  it("is the first of the card's causes that is present", () => {
    expect(causeIn()).toBeNull();
    expect(causeIn('mail-hero/maintenance_mode')).toBe('mail-hero/maintenance_mode');
    expect(causeIn('mail-hero/maintenance_mode', 'fleet/host_missing')).toBe('fleet/host_missing');
    expect(keyOf('fleet', 'host_missing')).toBe('fleet/host_missing');
  });

  it('takes `*` for the same app alone, and another code of a cause for none', () => {
    expect(causeIn('storage/maintenance_mode', '*/maintenance_mode', 'fleet/cluster_unavailable')).toBeNull();
  });

  it('is none for an error whose card names none, or that has no card', () => {
    const present = new Set(['fleet/host_missing', 'mail-hero/backup_stale']);
    expect(causeOf(card(), 'mail-hero', present)).toBeNull();
    expect(causeOf(undefined, 'mail-hero', present)).toBeNull();
  });
});

describe('who has an item', () => {
  const op = card({ repair: 'op', op: 'backup_now' });
  const owner = card({ repair: 'owner', owner_step: '合成：重新登录' });
  const noted = (at: number) => ({ owner_note: { text: 'Synthetic note.', at, relayed: true as const } });
  const asked = report({ at: NOW - HOUR, result: 'ask', ask: 'login', step: text('Sign in again.') });
  const answered = { ...asked, answer: { yes: false, at: NOW, via: 'home' as const } };
  const often = { openings: [NOW - 3 * DAY, NOW - 2 * DAY, NOW - DAY] };
  const who = (of: typeof op | undefined, fields: Partial<Item> = {}, ready = true) =>
    handlerOf(of, item(fields), ready, NOW);

  it("follows the card: Home for its operation, the owner for their step, else the repair run's", () => {
    expect(who(op)).toBe('home');
    expect(who(owner)).toBe('owner');
    expect(who(card())).toBe('claude');
    // An error nobody registered: the repair run adds its card.
    expect(who(undefined)).toBe('claude');
  });

  it('goes to the repair run once the operation may not run, was reported on, or the error keeps coming back', () => {
    expect(who(op, {}, false)).toBe('claude');
    expect(who(op, { report: report({ result: 'failed' }) })).toBe('claude');
    expect(who(op, often)).toBe('claude');
    // Openings before the recurrence window count no more.
    expect(who(op, { openings: [NOW - RECUR_WINDOW_MS, ...often.openings.slice(1)] })).toBe('home');
    // The owner's step stays theirs however often it comes back.
    expect(who(owner, often)).toBe('owner');
  });

  it("is the owner's while a question waits for them, whoever the card names", () => {
    for (const of of [op, owner, card(), undefined]) expect(who(of, { report: asked })).toBe('owner');
  });

  it("is the repair run's again once the owner answered, or said something after the question", () => {
    for (const of of [op, owner, card()]) {
      expect(who(of, { report: answered })).toBe('claude');
      expect(who(of, { report: asked, ...noted(NOW) })).toBe('claude');
      expect(who(of, noted(NOW))).toBe('claude');
      // A note the question came after is one the run had read.
      expect(who(of, { report: asked, ...noted(NOW - 2 * HOUR) })).toBe('owner');
    }
  });
});

describe('the time a repair has to show', () => {
  it('is short for an error that costs the owner something now', () => {
    expect(proofMs(card({ loss: 'now' }))).toBe(PROOF_NOW_MS);
    for (const other of [card(), card({ loss: 'nothing' }), undefined]) expect(proofMs(other)).toBe(PROOF_MS);
    expect(PROOF_NOW_MS).toBeLessThan(PROOF_MS);
  });

  it("is the card's own where it names one, whatever is lost", () => {
    for (const loss of ['now', 'later'] as const) expect(proofMs(card({ loss, proof_hours: 170 }))).toBe(170 * HOUR);
  });

  it('ends early once something fails that began after the repair, not for what had begun before', () => {
    const slow = card({ proof_hours: 170 });
    const again = (last: number, overrides: Partial<Item> = {}, of: SignalCard | null = slow) => {
      const evidence = { ...NO_EVIDENCE, times: { [LAST_FAILURE_TIME]: new Date(last).toISOString() } };
      const repaired = item({ state: 'fixed_pending_verify', state_at: NOW, ...overrides });
      return failedAgain(of ?? undefined, repaired, evidence, NOW + DAY);
    };
    expect(again(NOW + 1)).toBe(true);
    for (const last of [NOW, NOW - HOUR]) expect(again(last)).toBe(false);
    // A failed read of the app looks as if all had gone, and then as if it were back: nothing new failed.
    expect(again(NOW - HOUR, { active: false })).toBe(false);
    // Only of a repaired item, and only where the card gives a repair its own time.
    for (const state of ['new', 'in_progress', 'closed', 'harmless', 'shelved'] as const)
      expect(again(NOW + 1, { state })).toBe(false);
    for (const of of [card(), null]) expect(again(NOW + 1, {}, of)).toBe(false);
  });

  it('is the usual one for a signal that does not say when something failed last', () => {
    for (const [loss, usual] of [
      ['now', PROOF_NOW_MS],
      ['later', PROOF_MS],
    ] as const) {
      const repaired = item({ state: 'fixed_pending_verify', state_at: NOW });
      const over = (now: number) => failedAgain(card({ loss, proof_hours: 170 }), repaired, NO_EVIDENCE, now);
      expect([over(NOW + usual - 1), over(NOW + usual)]).toEqual([false, true]);
    }
  });
});
