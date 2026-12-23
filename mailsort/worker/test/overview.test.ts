/** The overview's reads (src/overview.ts) over the store's own SQL: hours, tiers, places, senders and letters. */
import { describe, expect, it } from 'vitest';
import { InspectMailRequestSchema } from '@ziyixi/proto/mailsort/ui/v2/mailsort_ui_service_pb';
import { MailPlace } from '@ziyixi/proto/mailsort/ui/v2/overview_pb';
import { ClassificationProvider } from '@ziyixi/proto/mailsort/ui/v2/status_pb';
import { create } from '@ziyixi/proto/protobuf';
import { timestampFromMs, timestampMs } from '@ziyixi/proto/protobuf/wkt';
import { DAY, HOUR, MINUTE } from '../src/limits.ts';
import { inspectMail, mailSummary } from '../src/overview.ts';
import { Store } from '../src/store.ts';
import { memorySql } from './fakes/sql.ts';

const NOW = Date.parse('2026-12-21T20:30:00Z');
const START = Date.parse('2026-12-21T20:00:00Z') - 29 * DAY;
/** The browser's days, in a zone five hours behind: today began at 05:00 UTC. */
const DAYS = {
  dayStart: Date.parse('2026-12-21T05:00:00Z'),
  sendersStart: Date.parse('2026-12-21T05:00:00Z') - 27 * DAY,
};
const BANK = 'aaaaaaaaaaaaaaaa';
const SHOP = 'bbbbbbbbbbbbbbbb';

interface Mail {
  readonly at: number;
  readonly sender?: string;
  readonly label?: string | null;
  readonly corrected?: string;
  readonly outcome?: string;
  readonly decider?: string;
  readonly reason?: string;
  /** The states of its writes, oldest first, each with whether it archived. */
  readonly writes?: readonly (readonly [string, boolean])[];
}

let next = 0;

function decided(s: Store, mail: Mail): void {
  const id = `m${String(++next)}`;
  const { at, sender = BANK, label = 'p4', corrected, outcome = 'applied', decider = 'claude', reason = '' } = mail;
  s.run(
    `INSERT INTO decisions (message_id, thread_id, received_at, decided_at, outcome, label_id, decider, unsure_reason,
       sender_hash, sender, subject, model_reason, verdict, verdict_label)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'because', ?, ?)`,
    id,
    id,
    at,
    at + 10 * MINUTE,
    outcome,
    label,
    decider,
    reason,
    sender,
    `Name of ${sender.slice(0, 1)} <example.com>`,
    `Subject ${id}`,
    corrected === undefined ? null : 'corrected',
    corrected ?? null,
  );
  for (const [index, [state, archived]] of (mail.writes ?? []).entries())
    s.run(
      `INSERT INTO ledger (id, message_id, label_id, archived, origin, state, create_time) VALUES (?, ?, 'p4', ?, 'auto', ?, ?)`,
      `${id}-${String(index)}`,
      id,
      archived ? 1 : 0,
      state,
      at,
    );
}

function store(...mails: readonly Mail[]): Store {
  const s = new Store(memorySql());
  s.migrate();
  for (const mail of mails) decided(s, mail);
  return s;
}

const inspect = (s: Store, asked: { label?: string; place?: MailPlace; sender?: string; from?: number; to?: number }) =>
  inspectMail(
    s,
    create(InspectMailRequestSchema, {
      startTime: timestampFromMs(asked.from ?? START),
      endTime: timestampFromMs(asked.to ?? NOW),
      label: asked.label ?? '',
      place: asked.place ?? MailPlace.UNSPECIFIED,
      sender: asked.sender ?? '',
    }),
    NOW,
  );

describe('mailSummary', () => {
  it('counts by tier, decider and place, per hour of arrival', () => {
    const s = store(
      { at: NOW - 5 * MINUTE, writes: [['applied', true]] },
      { at: NOW - 6 * MINUTE, writes: [['applied', true]] },
      { at: NOW - 2 * HOUR, writes: [['applied', true]] },
      { at: NOW - 2 * HOUR, label: 'p1', writes: [['applied', false]] },
      { at: NOW - 2 * HOUR, label: 'p4', reason: 'spam_kept', outcome: 'suggested', decider: 'codex' },
      { at: NOW, outcome: 'skipped', label: null },
      { at: START - MINUTE },
    );
    const { series, startTime } = mailSummary(s, NOW, DAYS);
    expect(startTime).toEqual(timestampFromMs(START));
    const last = 29 * 24;
    expect(series).toMatchObject([
      {
        label: 'labels/p1',
        decider: ClassificationProvider.CLAUDE,
        place: MailPlace.INBOX,
        hourOffsets: [last - 2],
        mailCounts: [1],
      },
      {
        label: 'labels/p4',
        decider: ClassificationProvider.CLAUDE,
        place: MailPlace.ARCHIVED,
        hourOffsets: [last - 2, last],
        mailCounts: [1, 2],
      },
      {
        label: 'labels/p4',
        decider: ClassificationProvider.CODEX,
        place: MailPlace.SPAM,
        hourOffsets: [last - 2],
        mailCounts: [1],
      },
    ]);
  });

  it('follows the owner’s correction, the newest standing write, and mail no model decided', () => {
    const s = store(
      { at: NOW - HOUR, label: 'p3', corrected: 'p2', writes: [['applied', true]] },
      { at: NOW - HOUR, writes: [['undone', true]] },
      {
        at: NOW - HOUR,
        label: 'p3',
        writes: [
          ['applied', true],
          ['applied', false],
        ],
      },
      { at: NOW - HOUR, label: null, outcome: 'unsure', decider: 'none' },
    );
    const { series } = mailSummary(s, NOW, DAYS);
    expect(series.map(({ label, decider, place }) => [label, decider, place])).toEqual([
      ['', ClassificationProvider.UNSPECIFIED, MailPlace.INBOX],
      ['labels/p2', ClassificationProvider.CLAUDE, MailPlace.ARCHIVED],
      ['labels/p3', ClassificationProvider.CLAUDE, MailPlace.INBOX],
      ['labels/p4', ClassificationProvider.CLAUDE, MailPlace.INBOX],
    ]);
  });

  it('counts each sender as the window behind the row does, and names nobody for spam alone', () => {
    const s = store(
      { at: NOW - DAY, sender: SHOP },
      { at: NOW - HOUR, sender: SHOP },
      { at: NOW - HOUR, sender: SHOP },
      // Before the first of the 28 days, though within the 29 whole ones that are read.
      { at: DAYS.sendersStart - MINUTE, sender: SHOP },
      { at: DAYS.sendersStart },
      { at: NOW - HOUR, reason: 'spam_kept' },
      ...Array.from({ length: 4 }, () => ({ at: NOW - HOUR, sender: 'c'.repeat(16), reason: 'spam_kept' })),
    );
    const { senders } = mailSummary(s, NOW, DAYS);
    expect(senders).toMatchObject([
      { key: SHOP, displayName: 'Name of b <example.com>', mailCount: 3 },
      { key: BANK, displayName: 'Name of a <example.com>', mailCount: 2 },
    ]);
    for (const { key, mailCount } of senders)
      expect(inspect(s, { sender: key, from: DAYS.sendersStart }).totalCount).toBe(mailCount);
  });

  it('counts what still waits, today’s apart, and leaves the owner’s batch of old unread mail out', () => {
    const s = store({ at: NOW - HOUR });
    const queue = (id: string, at: number) => s.run(`INSERT INTO pending (message_id, added_at) VALUES (?, ?)`, id, at);
    queue('today', NOW);
    queue('yesterday', DAYS.dayStart - MINUTE);
    for (const id of ['old1', 'old2']) {
      s.run(`INSERT INTO unread_batch (message_id) VALUES (?)`, id);
      queue(id, NOW);
    }
    const summary = mailSummary(s, NOW, DAYS);
    expect([summary.waitingCount, summary.waitingTodayCount]).toEqual([2, 1]);
    // New mail is unread too and gets into the batch: what waited before the batch began is still today's.
    s.setMeta('unread_scan', JSON.stringify({ startedAt: NOW - MINUTE, listed: true }));
    s.run(`INSERT INTO unread_batch (message_id) VALUES ('early')`);
    queue('early', NOW - 2 * MINUTE);
    const later = mailSummary(s, NOW, DAYS);
    expect([later.waitingCount, later.waitingTodayCount]).toEqual([3, 2]);
    expect(summary.decideTime).toEqual(timestampFromMs(NOW - HOUR + 10 * MINUTE));
    expect(mailSummary(store(), NOW, DAYS)).toMatchObject({
      series: [],
      senders: [],
      waitingCount: 0,
      waitingTodayCount: 0,
    });
  });
});

describe('inspectMail', () => {
  const s = store(
    { at: NOW - HOUR, label: 'p1' },
    { at: NOW - 2 * HOUR, sender: SHOP },
    { at: NOW - DAY, sender: SHOP, writes: [['applied', true]] },
  );

  it('answers the newest mails of a tier, a sender or a span with their count and senders', () => {
    const all = inspect(s, {});
    expect(all.totalCount).toBe(3);
    expect(all.letters.map((letter) => letter.label)).toEqual(['labels/p1', 'labels/p4', 'labels/p4']);
    expect(all.letters[0]).toMatchObject({ sender: 'Name of a <example.com>', reason: 'because' });
    expect(timestampMs(all.letters[0]?.receiveTime ?? timestampFromMs(0))).toBe(NOW - HOUR);
    expect(all.senders.map(({ key, mailCount }) => [key, mailCount])).toEqual([
      [SHOP, 2],
      [BANK, 1],
    ]);
    expect(inspect(s, { label: 'labels/p1' }).totalCount).toBe(1);
    expect(inspect(s, { sender: SHOP, from: NOW - 3 * HOUR }).totalCount).toBe(1);
    expect(inspect(s, { label: 'labels/p4', to: NOW - 5 * HOUR }).letters[0]?.place).toBe(MailPlace.ARCHIVED);
    expect(inspect(s, { place: MailPlace.ARCHIVED }).totalCount).toBe(1);
  });

  it('adds the weeks the span stands in, whatever the span', () => {
    const { series, seriesStartTime, totalCount } = inspect(s, { sender: SHOP, from: NOW - 3 * HOUR });
    expect(totalCount).toBe(1);
    expect(series.flatMap(({ hourOffsets }) => hourOffsets).sort()).toEqual([28 * 24, 29 * 24 - 2]);
    expect(seriesStartTime).toEqual(timestampFromMs(START));
  });

  it('refuses an empty or too long span, a name that is no label and a key that is no sender', () => {
    for (const asked of [
      { from: NOW, to: NOW },
      { from: START - 1 },
      { label: 'p1' },
      { label: 'labels/P 1' },
      { sender: 'someone@example.com' },
    ])
      expect(() => inspect(s, asked)).toThrow();
  });
});
