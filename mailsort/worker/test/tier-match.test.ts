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
  mail: { sender: string; at: number; label: string | null; corrected?: string | null },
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
    expect(arrivalsAfter({ start_time: '2026-12-20T08:00:00Z' })).toBe(T0);
    expect(arrivalsAfter({})).toBeNull();
    expect(arrivalsAfter({ start_time: 'yesterday' })).toBeNull();
  });
});

describe('matchTiers', () => {
  it('finds the same sender within ten minutes and leaves out every other letter', async () => {
    const s = await store();
    await decided(s, 'b', { sender: SHOP, at: T0, label: 'p4' });
    await decided(s, 'c', { sender: SHOP, at: T0 + DAY, label: null });
    const letters = [
      { key: 'shop', sender: SHOP.toUpperCase(), at: T0 + 9 * SECOND },
      { key: 'bank', sender: BANK, at: T0 + 9 * MINUTE },
      { key: 'late', sender: BANK, at: T0 + 11 * MINUTE },
      { key: 'other', sender: 'nobody@example.com', at: T0 },
      { key: 'skipped', sender: SHOP, at: T0 + DAY },
    ];
    expect(await find(s, letters)).toEqual([
      { key: 'shop', tier: 'p4' },
      { key: 'bank', tier: 'p1' },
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
      { key: 'second', tier: 'p2' },
      { key: 'first', tier: 'p1' },
    ]);
  });

  it("leaves out a letter whose label the owner took off, and gives it no other mail's tier", async () => {
    const s = await store();
    await decided(s, 'b', { sender: BANK, at: T0 + 2 * MINUTE, label: 'p4', corrected: null });
    const second = { key: 'second', sender: BANK, at: T0 + 2 * MINUTE + 5 * SECOND };
    expect(await find(s, [second])).toEqual([]);
    expect(await find(s, [second, { key: 'first', sender: BANK, at: T0 + 5 * SECOND }])).toEqual([
      { key: 'first', tier: 'p1' },
    ]);
  });

  it('answers the tier the owner gave a mail Mailsort had none for, and no other tier before that', async () => {
    const s = await store();
    await decided(s, 'b', { sender: BANK, at: T0 + 2 * MINUTE, label: null });
    const letter = { key: 'letter', sender: BANK, at: T0 + 2 * MINUTE + 5 * SECOND };
    expect(await find(s, [letter])).toEqual([]);
    s.run(`UPDATE decisions SET verdict = 'corrected', verdict_label = 'p2' WHERE message_id = 'b'`);
    expect(await find(s, [letter])).toEqual([{ key: 'letter', tier: 'p2' }]);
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
