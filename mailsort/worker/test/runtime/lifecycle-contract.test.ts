/**
 * One mail's lifecycle against contracts/mailsort-lifecycle-v1 (built by Lean, so Bazel passes the path): the first
 * pass, then the owner's Gmail changes, review answers and skips, undos, repeated requests, mode changes and passes,
 * with every answer and the mail after it (decision, ledger, review item, Gmail labels and Inbox) as the contract says.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { Mode } from '@ziyixi/proto/mailsort/ui/v2/status_pb';
import { MAILS } from '../fakes/fixtures.ts';
import { HOUR, MINUTE, op, reasonOf, startHarness, T0, type Harness } from './harness.ts';
import { checkGoogleCalls, deliver, failModifies, setMode } from './helpers.ts';

type Label = 'p1' | 'p2' | 'p3' | 'p4';
type Event =
  | { event: 'pass' | 'skip' | 'again' }
  | { event: 'move' | 'answer'; label: Label | null }
  | { event: 'review'; label: Label }
  | { event: 'mode'; mode: 'live' | 'shadow' }
  | { event: 'undo'; row: number };
interface ModelMail {
  outcome: string;
  verdict: { verdict: string; label: Label | null; source: string } | null;
  rows: { label: Label; origin: string; state: string; superseded: boolean }[];
  item: { state: string; resolved: Label | null } | null;
  gmail: Label[];
  inbox: boolean;
  current: Label[];
}
interface Case {
  mode: 'live' | 'shadow';
  label: Label;
  fails: boolean;
  events: Event[];
  start: ModelMail;
  after: { answer: string; mail: ModelMail }[];
}

const CASES_PATH = process.env.MAILSORT_LIFECYCLE_CASES;
const contract = CASES_PATH
  ? (JSON.parse(
      readFileSync(resolve(process.env.TEST_SRCDIR ?? '', process.env.TEST_WORKSPACE ?? '', CASES_PATH), 'utf8'),
    ) as { contract: string; cases: Case[] })
  : undefined;
const LABELS: Label[] = ['p1', 'p2', 'p3', 'p4'];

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

const gmailId = (label: Label) => h.up.gmail.labelIdByName(label.toUpperCase()) ?? '';

async function mailOf(id: string, item: string): Promise<ModelMail> {
  const [decision] = await h.sql<{
    outcome: string;
    verdict: string | null;
    verdict_label: Label | null;
    verdict_source: string | null;
    current_labels: string;
  }>(`SELECT outcome, verdict, verdict_label, verdict_source, current_labels FROM decisions WHERE message_id = ?`, id);
  const rows = await h.sql<{ label_id: Label; origin: string; state: string; superseded: number }>(
    `SELECT label_id, origin, state, superseded FROM ledger WHERE message_id = ? ORDER BY create_time, id`,
    id,
  );
  const [review] = await h.sql<{ state: string; resolved_label: Label | null }>(
    `SELECT state, resolved_label FROM review WHERE id = ?`,
    item,
  );
  const labels = h.up.gmail.messages.get(id)?.labelIds ?? new Set<string>();
  return {
    outcome: decision?.outcome ?? 'none',
    verdict:
      decision?.verdict == null
        ? null
        : { verdict: decision.verdict, label: decision.verdict_label, source: decision.verdict_source ?? '' },
    rows: rows.map((row) => ({
      label: row.label_id,
      origin: row.origin,
      state: row.state,
      superseded: row.superseded === 1,
    })),
    item: review === undefined ? null : { state: review.state, resolved: review.resolved_label },
    gmail: LABELS.filter((label) => labels.has(gmailId(label))),
    inbox: labels.has('INBOX'),
    current: JSON.parse(decision?.current_labels ?? '[]') as Label[],
  };
}

/** The contract's answer for a call: ok, or the reason it was refused. */
async function answerOf(call: Promise<unknown>): Promise<string> {
  try {
    await call;
    return 'ok';
  } catch (error) {
    return reasonOf(error) ?? String(error);
  }
}

/** One trace's mail and its API calls: each call and its repeat carry the same request ID. */
class Trace {
  private last: (requestId: string) => Promise<unknown> = () => Promise.resolve();
  private lastId = '';
  readonly id: string;
  readonly item: string;
  constructor(id: string, item: string) {
    this.id = id;
    this.item = item;
  }

  async call(run: (requestId: string) => Promise<unknown>): Promise<string> {
    now += MINUTE;
    await h.clock(now);
    this.last = run;
    this.lastId = op();
    return answerOf(run(this.lastId));
  }

  async again(): Promise<string> {
    now += MINUTE;
    await h.clock(now);
    return answerOf(this.last(this.lastId));
  }

  /** The owner in Gmail: the mail's priority labels become exactly `label`. */
  move(label: Label | null): void {
    const labels = h.up.gmail.messages.get(this.id)?.labelIds ?? new Set<string>();
    const add = label === null || labels.has(gmailId(label)) ? [] : [gmailId(label)];
    const remove = LABELS.filter((other) => other !== label && labels.has(gmailId(other))).map(gmailId);
    h.up.gmail.ownerModify(this.id, add, remove);
  }

  async review(label: Label): Promise<void> {
    await h.sql(
      `INSERT INTO review (id, message_id, kind, state, suggested_label, decider, subject, sender, receive_time, create_time)
       VALUES (?, ?, 'suggestion', 'pending', ?, 'claude', 'Synthetic statement', 'bank.example.com', ?, ?)`,
      this.item,
      this.id,
      label,
      now,
      now,
    );
  }

  async undo(row: number): Promise<string> {
    const rows = await h.sql<{ id: string }>(
      `SELECT id FROM ledger WHERE message_id = ? ORDER BY create_time, id`,
      this.id,
    );
    const name = `ledgerEntries/${rows[row]?.id ?? 'missing'}`;
    return this.call((requestId) => h.api.undoLedgerEntry({ name, requestId }));
  }

  /** Plays one event; answers the call's answer ('ok' for what is not a call). */
  async play(event: Event): Promise<string> {
    const name = `reviewItems/${this.item}`;
    switch (event.event) {
      case 'pass':
        now += HOUR;
        await h.step(now);
        return 'ok';
      case 'move':
        this.move(event.label);
        return 'ok';
      case 'mode':
        await setMode(h, event.mode === 'live' ? Mode.LIVE : Mode.SHADOW);
        return 'ok';
      case 'review':
        await this.review(event.label);
        return 'ok';
      case 'answer': {
        const label = event.label === null ? '' : `labels/${event.label}`;
        return this.call((requestId) => h.api.resolveReviewItem({ name, label, requestId }));
      }
      case 'skip':
        return this.call((requestId) => h.api.skipReviewItem({ name, requestId }));
      case 'undo':
        return this.undo(event.row);
      case 'again':
        return this.again();
    }
  }
}

/** Plays one mail's trace from its first pass, comparing each answer and the mail after it. */
async function play(c: Case, index: number): Promise<void> {
  const trace = new Trace(`ce${index.toString(16).padStart(14, '0')}`, `rv-lifecycle-${String(index)}`);
  await setMode(h, c.mode === 'live' ? Mode.LIVE : Mode.SHADOW);
  h.up.claude.bucket = c.label.toUpperCase() as 'P1' | 'P2' | 'P3' | 'P4';
  const failing = c.fails ? failModifies(h, 503) : null;
  deliver(h, { ...MAILS.bankEn, id: trace.id }, now + MINUTE);
  now += HOUR;
  await h.step(now);
  failing?.off();
  expect(await mailOf(trace.id, trace.item), 'after the first pass').toEqual(c.start);
  for (const [step, event] of c.events.entries()) {
    const answer = await trace.play(event);
    const expected = c.after[step];
    const what = `event ${String(step)} ${JSON.stringify(event)}`;
    expect(answer, what).toBe(expected?.answer);
    expect(await mailOf(trace.id, trace.item), `after ${what}`).toEqual(expected?.mail);
  }
  // A write this trace left waiting would be retried by the next trace's passes: it ends here.
  await h.sql(`UPDATE ledger SET state = 'failed' WHERE message_id = ? AND state = 'intended'`, trace.id);
  checkGoogleCalls(h);
}

test('the contract exports cases', () => {
  expect(contract?.contract).toBe('mailsort-lifecycle-v1');
  expect(contract?.cases.length).toBeGreaterThan(0);
});

for (const [index, c] of (contract?.cases ?? []).entries())
  test(`case ${String(index)}: ${c.mode} ${c.label}${c.fails ? ' (first write fails)' : ''} ${c.events
    .map((event) => event.event)
    .join(', ')}`, async () => {
    await play(c, index);
  });
