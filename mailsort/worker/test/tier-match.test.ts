/** MailTiers' matching (src/tier-match.ts) over the store's own SQL: a letter finds its sender's mail by time. */
import { describe, expect, it } from 'vitest';
import { DAY, MINUTE, SECOND } from '../src/limits.ts';
import { senderHash } from '../src/mask.ts';
import { Store } from '../src/store.ts';
import { arrivalsAfter, countArrivals, letterQueries, matchTiers } from '../src/tier-match.ts';
import { memorySql } from './fakes/sql.ts';

const T0 = Date.parse('2026-12-20T08:00:00Z');
const BANK = 'alerts@bank.example.com';
const SHOP = 'orders@shop.example.com';

async function store(): Promise<Store> {
  const s = new Store(memorySql());
  s.migrate();
  await decided(s, 'a', { sender: BANK, at: T0, label: 'p1' });
  return s;
}

async function decided(
  s: Store,
  id: string,
  mail: { sender: string; at: number; label: string | null; corrected?: string; archived?: boolean },
): Promise<void> {
  s.run(
    `INSERT INTO decisions (message_id, thread_id, received_at, decided_at, outcome, label_id, decider, sender_hash, verdict, verdict_label)
     VALUES (?, ?, ?, ?, ?, ?, 'claude', ?, ?, ?)`,
    id,
    id,
    mail.at,
    mail.at + 20 * MINUTE,
    mail.label === null ? 'skipped' : 'applied',
    mail.label,
    await senderHash(mail.sender),
    mail.corrected === undefined ? null : 'corrected',
    mail.corrected ?? null,
  );
  if (mail.archived === true)
    s.run(
      `INSERT INTO ledger (id, message_id, label_id, archived, origin, state, create_time) VALUES (?, ?, ?, 1, 'auto', 'applied', ?)`,
      `l-${id}`,
      id,
      mail.label,
      mail.at,
    );
}

async function find(s: Store, letters: readonly { key: string; sender: string; at: number }[]) {
  const queries = await letterQueries({
    letters: letters.map(({ key, sender, at }) => ({ key, sender, receive_time: new Date(at).toISOString() })),
  });
  return queries === null ? null : matchTiers(s, queries);
}

describe('countArrivals', () => {
  it('counts sorted mail that Gmail received after the time, and says when the first came', async () => {
    const s = await store();
    await decided(s, 'b', { sender: SHOP, at: T0 + 5 * MINUTE, label: 'p4' });
    await decided(s, 'c', { sender: SHOP, at: T0 + 9 * MINUTE, label: 'p2' });
    await decided(s, 'skipped', { sender: SHOP, at: T0 + 2 * MINUTE, label: null });
    expect(countArrivals(s, T0)).toEqual({
      arrival_count: 2,
      first_receive_time: new Date(T0 + 5 * MINUTE).toISOString(),
    });
    expect(countArrivals(s, T0 + DAY)).toEqual({ arrival_count: 0 });
  });

  it('refuses a request without a time', () => {
    expect(arrivalsAfter({ after_time: '2026-12-20T08:00:00Z' })).toBe(T0);
    expect(arrivalsAfter({})).toBeNull();
    expect(arrivalsAfter({ after_time: 'yesterday' })).toBeNull();
  });
});

describe('matchTiers', () => {
  it('finds the same sender within ten minutes and leaves out every other letter', async () => {
    const s = await store();
    await decided(s, 'b', { sender: SHOP, at: T0, label: 'p4', archived: true });
    await decided(s, 'c', { sender: SHOP, at: T0 + DAY, label: null });
    const letters = [
      { key: 'shop', sender: SHOP.toUpperCase(), at: T0 + 9 * SECOND },
      { key: 'bank', sender: BANK, at: T0 + 9 * MINUTE },
      { key: 'late', sender: BANK, at: T0 + 11 * MINUTE },
      { key: 'other', sender: 'nobody@example.com', at: T0 },
      { key: 'skipped', sender: SHOP, at: T0 + DAY },
    ];
    expect(await find(s, letters)).toEqual([
      { key: 'shop', tier: 'p4', archived: true },
      { key: 'bank', tier: 'p1', archived: false },
    ]);
  });

  it("gives two mails of one sender to the nearest letter each, and answers the owner's correction", async () => {
    const s = await store();
    await decided(s, 'b', { sender: BANK, at: T0 + 2 * MINUTE, label: 'p3', corrected: 'p2' });
    const letters = [
      { key: 'second', sender: BANK, at: T0 + 2 * MINUTE + 5 * SECOND },
      { key: 'first', sender: BANK, at: T0 + 5 * SECOND },
      { key: 'third', sender: BANK, at: T0 + 3 * MINUTE },
    ];
    expect(await find(s, letters)).toEqual([
      { key: 'second', tier: 'p2', archived: false },
      { key: 'first', tier: 'p1', archived: false },
    ]);
  });

  it('refuses a letter without a key, a sender or a time, and more than a hundred', async () => {
    const receive_time = new Date(T0).toISOString();
    const letter = { key: 'k', sender: BANK, receive_time };
    for (const bad of [
      { ...letter, key: '' },
      { ...letter, sender: ' ' },
      { key: 'k', sender: BANK },
    ])
      expect(await letterQueries({ letters: [bad] })).toBeNull();
    expect(await letterQueries({ letters: Array.from({ length: 101 }, () => letter) })).toBeNull();
    expect(await letterQueries({ letters: [] })).toEqual([]);
  });
});
