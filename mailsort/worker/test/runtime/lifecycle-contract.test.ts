/**
 * One mail's lifecycle against contracts/mailsort-lifecycle-v2 (built by Lean): the first pass, then the owner's Gmail
 * changes, undos, repeated requests, mode changes and passes, with every answer and the mail after it (decision,
 * ledger, Gmail labels and Inbox) as the contract says.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { Mode } from '@ziyixi/proto/mailsort/ui/v2/status_pb';
import { MAILS } from '../fakes/fixtures.ts';
import { HOUR, MINUTE, op, reasonOf, startHarness, T0, type Harness } from './harness.ts';
import { checkGoogleCalls, deliver, failModifies, setMode } from './helpers.ts';

type Label = 'p1' | 'p2' | 'p3' | 'p4';
type Event =
  | { event: 'pass' | 'again' }
  | { event: 'move'; label: Label | null }
  | { event: 'mode'; mode: 'live' | 'shadow' }
  | { event: 'undo'; row: number };
interface ModelMail {
  outcome: string;
  verdict: { verdict: string; label: Label | null; source: string } | null;
  rows: { label: Label; origin: string; state: string; superseded: boolean }[];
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

const contract = JSON.parse(
  readFileSync(join(import.meta.dirname, '../../../../contracts/mailsort-lifecycle-v2/cases.json'), 'utf8'),
) as { contract: string; cases: Case[] };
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

async function mailOf(id: string): Promise<ModelMail> {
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
  constructor(id: string) {
    this.id = id;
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
      case 'undo':
        return this.undo(event.row);
      case 'again':
        return this.again();
    }
  }
}

/** Plays one mail's trace from its first pass, comparing each answer and the mail after it. */
async function play(c: Case, index: number): Promise<void> {
  const trace = new Trace(`ce${index.toString(16).padStart(14, '0')}`);
  await setMode(h, c.mode === 'live' ? Mode.LIVE : Mode.SHADOW);
  h.up.claude.bucket = c.label.toUpperCase() as 'P1' | 'P2' | 'P3' | 'P4';
  const failing = c.fails ? failModifies(h, 503) : null;
  deliver(h, { ...MAILS.bankEn, id: trace.id }, now + MINUTE);
  now += HOUR;
  await h.step(now);
  failing?.off();
  expect(await mailOf(trace.id), 'after the first pass').toEqual(c.start);
  for (const [step, event] of c.events.entries()) {
    const answer = await trace.play(event);
    const expected = c.after[step];
    const what = `event ${String(step)} ${JSON.stringify(event)}`;
    expect(answer, what).toBe(expected?.answer);
    expect(await mailOf(trace.id), `after ${what}`).toEqual(expected?.mail);
  }
  // A write this trace left waiting would be retried by the next trace's passes: it ends here.
  await h.sql(`UPDATE ledger SET state = 'failed' WHERE message_id = ? AND state = 'intended'`, trace.id);
  checkGoogleCalls(h);
}

test('the contract exports cases', () => {
  expect(contract.contract).toBe('mailsort-lifecycle-v2');
  expect(contract.cases.length).toBeGreaterThan(0);
});

for (const [index, c] of contract.cases.entries())
  test(`case ${String(index)}: ${c.mode} ${c.label}${c.fails ? ' (first write fails)' : ''} ${c.events
    .map((event) => event.event)
    .join(', ')}`, async () => {
    await play(c, index);
  });
