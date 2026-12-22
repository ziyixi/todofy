/** Fixed priority identities, optional Gmail feedback, and ledger undo in real workerd. */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { create } from '@ziyixi/proto/protobuf';
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import { Label_GmailState, LabelSchema } from '@ziyixi/proto/mailsort/ui/v2/label_pb';
import { MailFlow_Outcome, MailFlow_Stage } from '@ziyixi/proto/mailsort/ui/v2/flow_pb';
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
    expect(
      labels.every(
        (label) =>
          label.enabled &&
          !label.trustImplying &&
          label.trustedDomains.length === 0 &&
          label.gmailState === Label_GmailState.LINKED,
      ),
    ).toBe(true);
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

  it('rejects old label CRUD, sync and trusted-domain controls after setup', async () => {
    const p1 = await h.api.getLabel({ name: 'labels/p1' });
    const requests = [
      () =>
        h.api.createLabel({
          labelId: 'extra',
          label: create(LabelSchema, { displayName: 'Extra', description: 'extra' }),
          requestId: op(),
        }),
      () =>
        h.api.updateLabel({
          label: { ...p1, displayName: 'Custom' },
          updateMask: { paths: ['display_name'] },
          requestId: op(),
        }),
      () =>
        h.api.updateLabel({
          label: { ...p1, keepInInbox: false },
          updateMask: { paths: ['keep_in_inbox'] },
          requestId: op(),
        }),
      () => h.api.deleteLabel({ name: p1.name, etag: p1.etag, requestId: op() }),
      () => h.api.syncLabels({ requestId: op() }),
      () => h.api.removeTrustedDomain({ name: p1.name, domain: 'broker.example.com', etag: p1.etag, requestId: op() }),
    ];
    const before = h.up.gmail.calls.length;
    for (const request of requests) expect(reasonOf(await rejection(request()))).toBe('BAD_REQUEST');
    expect(h.up.gmail.calls).toHaveLength(before);
    expect((await h.api.listLabels({})).labels).toHaveLength(4);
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

  it('records a current Gmail priority correction with flow counters, without a learning example', async () => {
    const id = 'abc0000000000204';
    await classified(id, 'p2');
    // A historical example of the same mail is neither moved nor deleted by the new verdict; withdrawing it deletes it.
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
    expect((await h.api.listExamples({ label: 'labels/p3' })).examples).toEqual([]);
    expect((await h.api.getLabel({ name: 'labels/p3' })).trustedDomains).toEqual([]);
    const flow = await h.api.getMailFlow({ name: 'mailFlows/today' });
    expect(
      flow.counts.find(
        (row) =>
          row.stage === MailFlow_Stage.CLAUDE &&
          row.outcome === MailFlow_Outcome.CORRECTED &&
          row.label === 'labels/p2',
      )?.mailCount,
    ).toBeGreaterThan(0);
    const report = await h.api.getLabelReport({ name: 'labelReport' });
    expect(report.labels.find((row) => row.label === 'labels/p2')?.gmailCorrectionCount).toBeGreaterThan(0);
    // Returning to the applied label withdraws this correction and the mail's historical example.
    h.up.gmail.ownerModify(id, [p2], [p3]);
    now += HOUR;
    await h.step(now);
    expect(await decision(h, id)).toMatchObject({ verdict: null });
    expect(await h.sql(`SELECT id FROM examples WHERE message_id = ?`, id)).toEqual([]);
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

  it('a legacy review answer moves the mail to the chosen priority once; a replay, a second answer and a skip write nothing', async () => {
    const id = 'abc0000000000208';
    await classified(id, 'p2');
    const review = async (reviewId: string, messageId: string) =>
      h.sql(
        `INSERT INTO review (id, message_id, kind, state, suggested_label, decider, subject, sender, receive_time, create_time)
         VALUES (?, ?, 'suggestion', 'pending', 'p2', 'claude', 'Synthetic statement', 'bank.example.com', ?, ?)`,
        reviewId,
        messageId,
        now - HOUR,
        now - HOUR,
      );
    await review('rv-legacy-1', id);
    const p2 = h.up.gmail.labelIdByName('P2') ?? '';
    const p4 = h.up.gmail.labelIdByName('P4') ?? '';
    const before = modifies(h).length;
    // The answer comes after the pass: the same clock would give both ledger rows one create_time, in either order.
    now += MINUTE;
    await h.clock(now);
    const requestId = op();
    const answer = await h.api.resolveReviewItem({ name: 'reviewItems/rv-legacy-1', label: 'labels/p4', requestId });
    expect(answer).toMatchObject({ resolvedLabel: 'labels/p4' });
    // The standing P2 is undone and P4 written: the mail stays archived, unread, with its other labels.
    expect(gmailLabels(h, id)).toEqual(['CATEGORY_UPDATES', p4, 'UNREAD'].sort());
    expect(gmailLabels(h, id)).not.toContain(p2);
    expect(
      // Both rows carry the same clock time and random IDs: order by label, not by time and ID.
      await h.sql(`SELECT label_id, origin, state FROM ledger WHERE message_id = ? ORDER BY label_id`, id),
    ).toEqual([
      { label_id: 'p2', origin: 'auto', state: 'undone' },
      { label_id: 'p4', origin: 'owner', state: 'applied' },
    ]);
    expect(await decision(h, id)).toMatchObject({
      verdict: 'corrected',
      verdict_label: 'p4',
      verdict_source: 'review',
    });
    const writes = modifies(h).length;
    expect(writes).toBeGreaterThan(before);

    // The same request again answers the first answer without another Gmail write or ledger row.
    expect(await h.api.resolveReviewItem({ name: 'reviewItems/rv-legacy-1', label: 'labels/p4', requestId })).toEqual(
      answer,
    );
    // A new answer for the resolved item is refused.
    expect(
      reasonOf(
        await rejection(
          h.api.resolveReviewItem({ name: 'reviewItems/rv-legacy-1', label: 'labels/p1', requestId: op() }),
        ),
      ),
    ).toBe('ALREADY_RESOLVED');
    expect(modifies(h)).toHaveLength(writes);
    expect(await h.sql(`SELECT count(*) AS n FROM ledger WHERE message_id = ?`, id)).toEqual([{ n: 2 }]);

    // Skipping another legacy item changes its state alone: no Gmail request, no ledger row, no verdict.
    const other = 'abc0000000000209';
    await classified(other, 'p3');
    await review('rv-legacy-2', other);
    const skipWrites = modifies(h).length;
    const labelsBefore = gmailLabels(h, other);
    await h.api.skipReviewItem({ name: 'reviewItems/rv-legacy-2', requestId: op() });
    expect(await h.sql(`SELECT state FROM review WHERE id = 'rv-legacy-2'`)).toEqual([{ state: 'skipped' }]);
    expect(modifies(h)).toHaveLength(skipWrites);
    expect(gmailLabels(h, other)).toEqual(labelsBefore);
    expect(await decision(h, other)).toMatchObject({ verdict: null });
    expect(await h.sql(`SELECT count(*) AS n FROM ledger WHERE message_id = ?`, other)).toEqual([{ n: 1 }]);
  });

  it('deletes a historical example once per request ID, leaving the others; an unknown one is NOT_FOUND', async () => {
    for (const [exampleId, messageId] of [
      ['ex-delete-a', 'abc000000000020a'],
      ['ex-delete-b', 'abc000000000020b'],
    ] as const)
      await h.sql(
        `INSERT INTO examples (id, label_id, summary, origin, message_id, create_time) VALUES (?, 'p4', 'Synthetic summary', 'correction', ?, ?)`,
        exampleId,
        messageId,
        now,
      );
    const requestId = op();
    await h.api.deleteExample({ name: 'examples/ex-delete-a', requestId });
    expect(await h.sql(`SELECT id FROM examples WHERE id LIKE 'ex-delete-%' ORDER BY id`)).toEqual([
      { id: 'ex-delete-b' },
    ]);
    // A retry after a lost response succeeds again; a new request for the deleted one is NOT_FOUND.
    await h.api.deleteExample({ name: 'examples/ex-delete-a', requestId });
    expect(reasonOf(await rejection(h.api.deleteExample({ name: 'examples/ex-delete-a', requestId: op() })))).toBe(
      'NOT_FOUND',
    );
    expect(reasonOf(await rejection(h.api.getExample({ name: 'examples/ex-delete-a' })))).toBe('NOT_FOUND');
    expect((await h.api.getExample({ name: 'examples/ex-delete-b' })).summary).toBe('Synthetic summary');
  });
});
