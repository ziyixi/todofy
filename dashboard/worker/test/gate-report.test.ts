/**
 * How a repair ended (src/guardrails/gate-repair.ts fixReport, docs/design.md §14) on HomeState's real schema in
 * node:sqlite: the four results with what each makes of the item, a report that is not one, one that comes late or after
 * the owner's word, and an explanation that another failed job outgrew. The locks are gate-tickets.test.ts's.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { RETRY_REST_MS } from '../src/guardrails/gate-repair.ts';
import type { Item } from '../src/items/schema.ts';
import { closeStores } from './backup-fixture.ts';
import { audit, DAY, HOUR, MINUTE, NOW, type Harness } from './guardrails-fixture.ts';
import {
  ASK,
  asked,
  audited,
  code,
  command,
  COMMIT,
  decide,
  EXPLAINED,
  FAILED,
  fresh,
  itemOf,
  MERGED,
  merges,
  opened,
  params,
  ready,
  report,
  tick,
  ticket,
  tickets,
} from './guardrails-steps.ts';
import type { JsonObject } from './ops-policy-fixture.ts';

afterEach(closeStores);

const LOCK = 95 * MINUTE;
/** When the reports of these tests come. */
const TOLD = NOW + MINUTE;
const summary = { text: MERGED.summary, agent_authored: true };

/** An item the run was handed at NOW, and its answer to `fields` at TOLD. */
async function reported(fields: JsonObject, itemCode = 'synthetic_slow') {
  const h = await ready(merges(9));
  const item = opened(h, itemCode);
  const outcome = await report(h, await ticket(h), fields, TOLD);
  return { h, item: fresh(h, item), outcome };
}

describe('the four results of a repair', () => {
  it('merged: the item waits for its condition to go, and the run keeps it', async () => {
    const { h, item, outcome } = await reported(MERGED);
    expect(outcome).toEqual({ ok: true, item: { id: item.id, etag: item.etag, state: 'fixed_pending_verify' } });
    expect(item).toMatchObject({ state_at: TOLD, handler: 'claude', retry_at: null, active: true });
    expect(item.report).toEqual({ at: TOLD, result: 'merged', summary, pull_request: 41 });
    expect(params(h, 'fix_merged')).toEqual([{ commit: COMMIT, pull_request: 41 }]);
    expect(await tickets(h, NOW + HOUR)).toEqual([]);
  });

  it('merged, for a question of the owner’s: it is done, since it has no condition to go', async () => {
    const h = await ready(merges(9));
    await command(h, 1, { kind: 'owner_question', app: 'mail-hero', note: '合成：为什么慢' });
    tick(h, NOW);
    const held = await ticket(h);
    expect(code(await report(h, held, MERGED, TOLD))).toBe('ok');
    tick(h, NOW + HOUR);
    expect(fresh(h, held.item)).toMatchObject({ state: 'closed', handler: null, report: { result: 'merged' } });
  });

  it('explained: nobody has the item until its days are over, and one that is still there is new again', async () => {
    const { h, item } = await reported(EXPLAINED);
    const until = TOLD + 3 * DAY;
    expect(item).toMatchObject({
      state: 'harmless',
      handler: null,
      harmless_until: until,
      reason: 'handed_off',
      retry_at: null,
    });
    expect(item.report).toEqual({ at: TOLD, result: 'explained', summary });
    expect(params(h, 'fix_explained')).toEqual([{ reason: 'handed_off', until }]);
    tick(h, until - MINUTE, ['synthetic_slow']);
    expect(fresh(h, item).state).toBe('harmless');
    tick(h, until, ['synthetic_slow']);
    expect(fresh(h, item)).toMatchObject({ state: 'new', handler: 'claude', report: null, openings: [NOW, until] });
  });

  it('failed: the run gets it again after a day', async () => {
    const { h, item } = await reported({ ...FAILED, pull_request: 7 });
    expect(item).toMatchObject({ state: 'new', handler: 'claude', retry_at: TOLD + RETRY_REST_MS });
    expect(item.report).toEqual({ at: TOLD, result: 'failed', summary, pull_request: 7 });
    expect(params(h, 'fix_failed')).toEqual([{ pull_request: 7 }]);
    const again = await ticket(h, TOLD + RETRY_REST_MS);
    expect(again.item.report?.result).toBe('failed');
  });

  it('ask: the item is the owner’s, with the question or the smallest step', async () => {
    for (const ask of ['money', 'access', 'delete', 'login', 'step']) {
      const { h, item } = await reported({ ...ASK, ask });
      expect(item, ask).toMatchObject({ state: 'new', handler: 'owner', retry_at: null });
      expect(item.report).toEqual({
        at: TOLD,
        result: 'ask',
        summary,
        ask,
        step: { text: ASK.step, agent_authored: true },
      });
      expect(params(h, 'ask')).toEqual([{ ask }]);
      expect(await tickets(h, NOW + DAY)).toEqual([]);
    }
  });

  it('never put the words of a report into the audit', async () => {
    for (const fields of [MERGED, EXPLAINED, FAILED, ASK]) {
      const { h } = await reported(fields);
      expect(JSON.stringify(audit(h))).not.toMatch(/wrong table|合成/u);
    }
  });
});

describe('a report that is not one', () => {
  const WRONG: readonly [string, JsonObject][] = [
    ['no result of the four', { ...MERGED, result: 'closed' }],
    ['no summary', { result: 'failed' }],
    ['an empty summary', { ...FAILED, summary: ' ' }],
    ['a summary with characters nobody sees', { ...FAILED, summary: 'fine\u202e' }],
    ['a summary past its bound', { ...FAILED, summary: 'a'.repeat(1001) }],
    ['a merge without its commit', { result: 'merged', summary: 'a', pull_request: 1 }],
    ['a merge without its pull request', { result: 'merged', summary: 'a', commit: COMMIT }],
    ['a pull request that is no number of one', { ...MERGED, pull_request: 0 }],
    ['an explanation without a reason', { result: 'explained', summary: 'a', days: 1 }],
    ['a reason nobody knows', { ...EXPLAINED, reason: 'fine_now' }],
    ['an explanation without days', { result: 'explained', summary: 'a', reason: 'expected' }],
    ['an explanation past the policy’s bound of six days', { ...EXPLAINED, days: 7 }],
    ['an explanation that ended before it began', { ...EXPLAINED, days: -1 }],
    ['a question without a kind', { result: 'ask', summary: 'a', step: 'b' }],
    ['a question without a step', { result: 'ask', summary: 'a', ask: 'step' }],
    ['a kind nobody may ask for', { ...ASK, ask: 'password' }],
    ['a step past its bound', { ...ASK, step: 'a'.repeat(201) }],
  ];

  it('changes nothing, and the lock still takes the right one', async () => {
    const h = await ready();
    const item = opened(h, 'synthetic_slow');
    const held = await ticket(h);
    const before = fresh(h, item);
    for (const [name, fields] of WRONG) {
      const outcome = await report(h, held, fields);
      expect(outcome, name).toEqual({ ok: false, code: 'invalid_input' });
      expect(fresh(h, item), name).toEqual(before);
    }
    expect(audit(h).filter((row) => row.result === 'invalid_input')).toHaveLength(WRONG.length);
    expect(code(await report(h, held, MERGED))).toBe('ok');
  });

  it('writes nothing at all when its item, lock or token is none', async () => {
    const h = await ready();
    opened(h, 'synthetic_slow');
    const { item, lock } = await ticket(h);
    const rows = audit(h).length;
    const good = { item_id: item.id, lock_id: lock.lock_id, token: lock.token, ...MERGED };
    const bad: readonly unknown[] = [
      null,
      'merged',
      [good],
      { ...good, item_id: 'item 1' },
      { ...good, item_id: 1 },
      { ...good, lock_id: '' },
      { ...good, lock_id: { value: lock.lock_id } },
      { ...good, token: undefined },
      { ...good, token: lock.token.toUpperCase() },
      { ...good, token: `${lock.token}0` },
    ];
    for (const input of bad)
      expect(code(await h.guard.fixReport('ops', input as never, TOLD)), JSON.stringify(input)).toBe('invalid_input');
    for (const via of ['ops_owner', 'home'] as const)
      expect(code(await h.guard.fixReport(via, good as never, TOLD)), via).toBe('connection_not_allowed');
    expect(audit(h)).toHaveLength(rows);
  });
});

describe('a report that comes late', () => {
  /** An item whose lock ran out before its run reported, taken back by Home at `now`. */
  async function lapsed(
    times: 1 | 2,
  ): Promise<{ h: Harness; item: Item; now: number; held: Awaited<ReturnType<typeof ticket>> }> {
    const h = await ready(merges(9));
    const item = opened(h, 'synthetic_slow');
    let held = await ticket(h);
    let now = NOW + LOCK;
    tick(h, now, ['synthetic_slow']);
    if (times === 2) {
      held = await ticket(h, now);
      now += LOCK;
      tick(h, now, ['synthetic_slow']);
    }
    return { h, item: fresh(h, item), now, held };
  }

  it('is taken with every result while no newer handout was', async () => {
    for (const [fields, state] of [
      [MERGED, 'fixed_pending_verify'],
      [EXPLAINED, 'harmless'],
      [FAILED, 'new'],
      [ASK, 'new'],
    ] as const) {
      const { h, item, now, held } = await lapsed(1);
      expect(item.state).toBe('new');
      expect(code(await report(h, held, fields, now + MINUTE)), fields.result).toBe('ok');
      expect(fresh(h, item), fields.result).toMatchObject({ state, report: { result: fields.result } });
      expect(
        audited(h)
          .slice(-2)
          .map(([op]) => op),
      ).toEqual([
        'take',
        { merged: 'fix_merged', explained: 'fix_explained', failed: 'fix_failed', ask: 'ask' }[fields.result],
      ]);
    }
  });

  it('changes nothing when it is refused: the item keeps its rest and gets no lock', async () => {
    const { h, item, now, held } = await lapsed(2);
    expect(item.retry_at).toBe(now + RETRY_REST_MS);
    expect(code(await report(h, held, { ...EXPLAINED, days: 30 }, now + MINUTE))).toBe('invalid_input');
    expect(fresh(h, item)).toEqual(item);
    expect(await tickets(h, now + HOUR)).toEqual([]);
    expect(code(await report(h, held, MERGED, now + 2 * HOUR))).toBe('ok');
    expect(fresh(h, item).state).toBe('fixed_pending_verify');
  });

  it('is taken of an item that went behind its cause meanwhile', async () => {
    const h = await ready(merges(9));
    const item = opened(h, 'synthetic_echo');
    const held = await ticket(h);
    const now = NOW + LOCK;
    tick(h, now, ['synthetic_echo', 'synthetic_down']);
    tick(h, now + MINUTE, ['synthetic_echo', 'synthetic_down']);
    expect(fresh(h, item)).toMatchObject({ state: 'new', handler: null, cause: 'mail-hero/synthetic_down' });
    expect(code(await report(h, held, MERGED, now + HOUR))).toBe('ok');
    expect(fresh(h, item)).toMatchObject({ state: 'fixed_pending_verify', report: { result: 'merged' } });
  });

  it('may be a question, and its answer ends the rest too', async () => {
    const { h, item, now, held } = await lapsed(2);
    expect(code(await report(h, held, { ...ASK, ask: 'money' }, now + MINUTE))).toBe('ok');
    expect(code(await decide(h, item, 1, { kind: 'answer', yes: true }, { now: now + HOUR }))).toBe('ok');
    expect(await tickets(h, now + HOUR)).toHaveLength(1);
  });
});

describe('a report after the owner’s word', () => {
  it('does not undo a close or a shelve', async () => {
    for (const [decision, state] of [
      [{ kind: 'close', reason: 'synthetic' }, 'closed'],
      [{ kind: 'shelve', until: NOW + 2 * DAY }, 'shelved'],
    ] as const) {
      const h = await ready();
      const item = opened(h, 'synthetic_slow');
      const held = await ticket(h);
      expect(code(await decide(h, item, 1, decision, { now: TOLD }))).toBe('ok');
      const after = fresh(h, item);
      expect(after).toMatchObject({ state, handler: null });
      for (const fields of [MERGED, EXPLAINED, FAILED, ASK])
        expect(code(await report(h, held, fields, NOW + HOUR)), fields.result).toBe('invalid_transition');
      expect(fresh(h, item)).toEqual(after);
    }
  });

  it('may ask again after an answer, and only the new question is open then', async () => {
    const h = await ready(merges(9));
    const item = await asked(h, 'money');
    expect(code(await decide(h, item, 1, { kind: 'answer', yes: true }))).toBe('ok');
    const held = await ticket(h, NOW + HOUR);
    expect(code(await report(h, held, { ...ASK, ask: 'delete' }, NOW + 2 * HOUR))).toBe('ok');
    const again = fresh(h, item);
    expect(again).toMatchObject({ handler: 'owner', report: { ask: 'delete' } });
    // The yes to the first question is no yes to this one.
    expect(again.report?.answer).toBeUndefined();
  });
});

describe('an explanation of failed jobs', () => {
  const failed = (...jobs: string[]) => [
    {
      source: 'fleet',
      code: 'workload_job_failed',
      metrics: Object.fromEntries(jobs.map((job) => [`job_${job}`, 1])),
    },
  ];

  it('covers the jobs the run was handed: one that failed since opens the item again', async () => {
    for (const [later, state] of [
      [['a'], 'harmless'],
      [['a', 'b'], 'new'],
    ] as const) {
      const h = await ready(merges(9));
      // The card waits half an hour before the item opens.
      tick(h, NOW - HOUR, failed('a'));
      tick(h, NOW, failed('a'));
      const held = await ticket(h);
      expect(held.item.code).toBe('workload_job_failed');
      tick(h, NOW + 5 * MINUTE, failed(...later));
      expect(code(await report(h, held, EXPLAINED, NOW + HOUR))).toBe('ok');
      expect(itemOf(h, 'workload_job_failed', 'fleet').state, later.join()).toBe(state);
    }
  });
});
