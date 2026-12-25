/** Fixed priority identities, optional Gmail feedback, and ledger undo in real workerd. */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import { Label_GmailState } from '@ziyixi/proto/mailsort/ui/v2/label_pb';
import { Mode } from '@ziyixi/proto/mailsort/ui/v2/status_pb';
import { MAILS } from '../fakes/fixtures.ts';
import { DAY, HOUR, MINUTE, op, reasonOf, rejection, startHarness, T0, type Harness } from './harness.ts';
import { checkGoogleCalls, decision, deliver, gmailLabels, modifies, setMode } from './helpers.ts';

describe('fixed priority labels and owner corrections', () => {
  let h: Harness;
  let now = T0;
  beforeAll(async () => {
    h = await startHarness();
    await h.clock(now);
    expect((await h.api.initializePriorities({ requestId: op() })).completed).toBe(true);
    await setMode(h, Mode.LIVE);
    await h.step(now);
  });
  afterAll(async () => {
    await h.dispose();
  });
  afterEach(() => {
    checkGoogleCalls(h);
  });

  async function classified(id: string, priority: string, labels?: string[]): Promise<void> {
    h.up.claude.bucket = priority.toUpperCase() as 'P1' | 'P2' | 'P3' | 'P4';
    deliver(h, { ...MAILS.bankEn, id, ...(labels === undefined ? {} : { labels }) }, now + MINUTE);
    now += HOUR;
    await h.step(now);
    expect(await decision(h, id)).toMatchObject({ outcome: 'applied', label_id: priority, shown: 0 });
  }

  it('owns exactly four flat Gmail identities, with P1 retained and P2-P4 archived', async () => {
    const labels = (await h.api.listLabels({})).labels;
    expect(labels.map((label) => [label.name, label.displayName, label.keepInInbox])).toEqual([
      ['labels/p1', 'P1', true],
      ['labels/p2', 'P2', false],
      ['labels/p3', 'P3', false],
      ['labels/p4', 'P4', false],
    ]);
    expect(labels.every((label) => label.enabled && label.gmailState === Label_GmailState.LINKED)).toBe(true);
    expect([...h.up.gmail.labels.values()].filter((label) => label.type === 'user').map((label) => label.name)).toEqual(
      ['P1', 'P2', 'P3', 'P4'],
    );
  });

  it('repeated setup preserves existing Gmail IDs and sends no further writes', async () => {
    const before = h.up.gmail.calls.length;
    const ids = (await h.api.listLabels({})).labels.map((label) => label.gmailLabelId);
    const requestId = op();
    const first = await h.api.initializePriorities({ requestId });
    const second = await h.api.initializePriorities({ requestId });
    expect(second).toEqual(first);
    expect(first.completed).toBe(true);
    expect((await h.api.listLabels({})).labels.map((label) => label.gmailLabelId)).toEqual(ids);
    expect(h.up.gmail.calls).toHaveLength(before);
  });

  it('undo of P1 removes its label while preserving INBOX and UNREAD', async () => {
    const id = 'abc0000000000201';
    await classified(id, 'p1');
    const entry = (await h.api.listLedgerEntries({})).ledgerEntries.find((row) => row.messageId === id);
    expect(entry).toMatchObject({ label: 'labels/p1', archived: false, undoable: true });
    await h.api.undoLedgerEntry({ name: entry?.name ?? '', requestId: op() });
    expect(gmailLabels(h, id)).toEqual(['CATEGORY_UPDATES', 'INBOX', 'UNREAD']);
  });

  it('undo of an archived priority restores INBOX and leaves UNREAD intact', async () => {
    const id = 'abc0000000000202';
    await classified(id, 'p2');
    const entry = (await h.api.listLedgerEntries({})).ledgerEntries.find((row) => row.messageId === id);
    expect(entry).toMatchObject({ label: 'labels/p2', archived: true, undoable: true });
    await h.api.undoLedgerEntry({ name: entry?.name ?? '', requestId: op() });
    expect(gmailLabels(h, id)).toEqual(['CATEGORY_UPDATES', 'INBOX', 'UNREAD']);
  });

  it('leaves an already prioritized unread reply unchanged during ordinary processing', async () => {
    const id = 'abc0000000000203';
    const p3 = h.up.gmail.labelIdByName('P3') ?? '';
    const calls = h.up.claude.calls.length;
    deliver(h, { ...MAILS.bankEn, id, labels: ['INBOX', 'UNREAD', p3] }, now + MINUTE);
    now += HOUR;
    await h.step(now);
    expect(await decision(h, id)).toBeUndefined();
    expect(h.up.claude.calls).toHaveLength(calls);
    expect(gmailLabels(h, id)).toEqual(['INBOX', 'UNREAD', p3].sort());
    expect((await h.api.listLedgerEntries({})).ledgerEntries.some((row) => row.messageId === id)).toBe(false);
  });

  it('records a current Gmail priority correction, leaving historical examples intact', async () => {
    const id = 'abc0000000000204';
    await classified(id, 'p2');
    // Historical rows stay stored in SQLite untouched by live verdicts and withdrawals.
    await h.sql(
      `INSERT INTO examples (id, label_id, summary, origin, message_id, create_time) VALUES ('ex-historical', 'p2', 'Synthetic summary', 'confirmation', ?, ?)`,
      id,
      now,
    );
    const p2 = h.up.gmail.labelIdByName('P2') ?? '';
    const p3 = h.up.gmail.labelIdByName('P3') ?? '';
    h.up.gmail.ownerModify(id, [p3], [p2]);
    now += HOUR;
    await h.step(now);
    expect(await decision(h, id)).toMatchObject({ verdict: 'corrected', verdict_label: 'p3', verdict_source: 'gmail' });
    expect(await h.sql(`SELECT id, label_id FROM examples WHERE message_id = ?`, id)).toEqual([
      { id: 'ex-historical', label_id: 'p2' },
    ]);
    const report = await h.api.getLabelReport({ name: 'labelReport' });
    expect(report.labels.find((row) => row.label === 'labels/p2')?.gmailCorrectionCount).toBeGreaterThan(0);
    // Returning to the applied label withdraws this correction without altering stored historical rows.
    h.up.gmail.ownerModify(id, [p2], [p3]);
    now += HOUR;
    await h.step(now);
    expect(await decision(h, id)).toMatchObject({ verdict: null });
    expect(await h.sql(`SELECT id, label_id FROM examples WHERE message_id = ?`, id)).toEqual([
      { id: 'ex-historical', label_id: 'p2' },
    ]);
  });

  it('a range undo filtered to one priority affects only its ledger entries', async () => {
    const second = 'abc0000000000205';
    const fourth = 'abc0000000000206';
    await classified(second, 'p2');
    await classified(fourth, 'p4');
    const otherBefore = await h.sql(`SELECT id, state FROM ledger WHERE label_id != 'p2' ORDER BY id`);
    await h.api.undoLedgerEntries({
      label: 'labels/p2',
      startTime: timestampFromMs(T0 - DAY),
      endTime: timestampFromMs(T0 + DAY),
      requestId: op(),
    });
    expect(gmailLabels(h, second)).toContain('INBOX');
    expect(gmailLabels(h, fourth)).not.toContain('INBOX');
    expect(gmailLabels(h, fourth)).toContain(h.up.gmail.labelIdByName('P4'));
    expect(await h.sql(`SELECT id, state FROM ledger WHERE label_id != 'p2' ORDER BY id`)).toEqual(otherBefore);
    expect(
      modifies(h).every(
        (call) => !call.body.includes('SPAM') && !call.body.includes('TRASH') && !call.body.includes('UNREAD'),
      ),
    ).toBe(true);
  });

  it('a range undo goes on below what it tried: twenty mails gone from Gmail do not hold up the one before them', async () => {
    const id = 'abc0000000000219';
    await classified(id, 'p3');
    const p3 = h.up.gmail.labelIdByName('P3') ?? '';
    for (let n = 0; n < 20; n++)
      await h.sql(
        `INSERT INTO ledger (id, message_id, label_id, gmail_label_id, archived, origin, state, create_time)
         VALUES (?, ?, 'p3', ?, 1, 'auto', 'applied', ?)`,
        `zz${String(n).padStart(2, '0')}`,
        `def00000000002${String(n).padStart(2, '0')}`,
        p3,
        now,
      );
    const range = { label: 'labels/p3', startTime: timestampFromMs(T0 - DAY), endTime: timestampFromMs(T0 + 2 * DAY) };
    const first = await h.api.undoLedgerEntries({ ...range, requestId: op() });
    expect(first).toMatchObject({ undoneCount: 0, failedCount: 20 });
    expect(first.remainingCount).toBeGreaterThan(0);
    const next = await h.api.undoLedgerEntries({ ...range, resumeToken: first.nextResumeToken, requestId: op() });
    expect(next).toMatchObject({ failedCount: 0, remainingCount: 0, nextResumeToken: '' });
    expect(next.undoneCount).toBe(first.remainingCount);
    expect(gmailLabels(h, id)).toContain('INBOX');
    await h.sql(`DELETE FROM ledger WHERE id LIKE 'zz%'`);
  });

  it('answers a repeated undo request with its first answer and no second write; a later undo is NOT_UNDOABLE', async () => {
    const id = 'abc0000000000207';
    await classified(id, 'p3');
    const entry = (await h.api.listLedgerEntries({})).ledgerEntries.find((row) => row.messageId === id);
    const name = entry?.name ?? '';
    const requestId = op();
    const first = await h.api.undoLedgerEntry({ name, requestId });
    expect(first).toMatchObject({ undoable: false });
    expect(gmailLabels(h, id)).toEqual(['CATEGORY_UPDATES', 'INBOX', 'UNREAD']);
    const writes = modifies(h).length;
    // A retry after a lost response replays the answer; Gmail is not asked again.
    expect(await h.api.undoLedgerEntry({ name, requestId })).toEqual(first);
    expect(modifies(h)).toHaveLength(writes);
    // Another request for the undone entry is refused before any Gmail request.
    expect(reasonOf(await rejection(h.api.undoLedgerEntry({ name, requestId: op() })))).toBe('NOT_UNDOABLE');
    expect(modifies(h)).toHaveLength(writes);
    expect(gmailLabels(h, id)).toEqual(['CATEGORY_UPDATES', 'INBOX', 'UNREAD']);
    expect(await h.sql(`SELECT state FROM ledger WHERE message_id = ?`, id)).toEqual([{ state: 'undone' }]);
  });
});
