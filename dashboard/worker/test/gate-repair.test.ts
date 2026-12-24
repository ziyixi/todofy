/**
 * What Home does by itself with an open item (src/guardrails/gate-repair.ts repair, docs/design.md §11 and §14) on
 * HomeState's real schema in node:sqlite: who has the item by its error's card, the card's operation and why it does not
 * run, its tries, its end and whether it helped, a repair that shows nothing in its time, an error that keeps coming
 * back, and when Home may close an item.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Item } from '../src/items/schema.ts';
import { POLICY_MISSING } from '../src/ops-policy.ts';
import { REGISTRY } from '../src/registry.ts';
import { HOME_SOURCES } from '../src/signal-cards.ts';
import { closeStores } from './backup-fixture.ts';
import { DAY, harness, HOUR, MINUTE, newItem, NOW, request, setSwitches, type Harness } from './guardrails-fixture.ts';
import {
  ASK,
  audited,
  cameBack,
  code,
  command,
  decide,
  EXPLAINED,
  FAILED,
  finish,
  fresh,
  itemOf,
  MERGED,
  opened,
  policyOf,
  queueStep,
  ready,
  report,
  runsOf,
  tick,
  ticket,
  tickets,
} from './guardrails-steps.ts';
import { at, listAt, type JsonObject } from './ops-policy-fixture.ts';

afterEach(closeStores);

/** Who has the item and its state. */
const held = (item: Item): [string | null, string] => [item.handler, item.state];

/** The operations Home started for the item, the oldest first, as `<app>:<operation>`. */
const started = (h: Harness, item: Item): string[] =>
  runsOf(h, item)
    .map((run) => `${run.app}:${run.op}`)
    .reverse();

describe('who has an error', () => {
  it("is what its card says: Home's operation, the repair run or the owner; nobody for one that passes", async () => {
    const h = await ready();
    tick(h, NOW, ['synthetic_down', 'synthetic_slow', 'synthetic_late', 'synthetic_login', 'synthetic_passing']);
    expect(held(itemOf(h, 'synthetic_down'))).toEqual(['claude', 'new']);
    expect(held(itemOf(h, 'synthetic_slow'))).toEqual(['claude', 'new']);
    expect(held(itemOf(h, 'synthetic_late'))).toEqual(['home', 'in_progress']);
    expect(held(itemOf(h, 'synthetic_login'))).toEqual(['owner', 'new']);
    expect(h.items.find('mail-hero', 'synthetic_passing')).toBeNull();
  });

  it('is nobody while the error follows from another, and the repair run an hour after that one went', async () => {
    const h = await ready();
    tick(h, NOW, ['synthetic_down', 'synthetic_echo']);
    const echo = itemOf(h, 'synthetic_echo');
    expect(echo).toMatchObject({ handler: null, cause: 'mail-hero/synthetic_down' });
    const down = itemOf(h, 'synthetic_down');
    // The cause's ticket names what goes with it.
    expect(h.guard.agentItem('ops', down.id)).toMatchObject({ ok: true, joined: [{ id: echo.id }] });
    tick(h, NOW + HOUR, ['synthetic_echo']);
    expect(itemOf(h, 'synthetic_echo')).toEqual({ ...echo, last_seen: NOW + HOUR });
    tick(h, NOW + 2 * HOUR, ['synthetic_echo']);
    expect(itemOf(h, 'synthetic_echo')).toMatchObject({ handler: 'claude', cause: null });
  });

  it('is found out for every other item when one fails, which the rules answer', async () => {
    const h = await ready();
    tick(h, NOW, ['synthetic_down', 'synthetic_slow']);
    for (const itemCode of ['synthetic_down', 'synthetic_slow'])
      h.items.update(itemOf(h, itemCode), { handler: 'home' });
    const broken = itemOf(h, 'synthetic_down').number;
    const update = h.items.update.bind(h.items);
    vi.spyOn(h.items, 'update').mockImplementation((item, changes) => {
      if (item.number === broken) throw new Error('synthetic');
      return update(item, changes);
    });
    expect(h.guard.repair(NOW)).toBe(false);
    expect([itemOf(h, 'synthetic_down').handler, itemOf(h, 'synthetic_slow').handler]).toEqual(['home', 'claude']);
    vi.restoreAllMocks();
    expect(h.guard.repair(NOW)).toBe(true);
    expect(itemOf(h, 'synthetic_down').handler).toBe('claude');
  });

  it('stays whoever began to repair it when a cause appears meanwhile, so nothing starts twice', async () => {
    const h = await ready();
    const stale = opened(h, 'synthetic_stale');
    expect(held(stale)).toEqual(['home', 'in_progress']);
    tick(h, NOW + HOUR, ['synthetic_down', 'synthetic_stale']);
    expect(fresh(h, stale)).toMatchObject({ handler: 'home', state: 'in_progress', cause: 'mail-hero/synthetic_down' });
    tick(h, NOW + 2 * HOUR, ['synthetic_down', 'synthetic_stale']);
    expect(runsOf(h, stale)).toHaveLength(1);
    expect(held(fresh(h, stale))).toEqual(['home', 'in_progress']);
  });
});

describe("the operation of an error's card", () => {
  it('waits for one that a release before the cards still had under way for the item', async () => {
    const h = await ready();
    const item = opened(h, 'synthetic_late');
    // As the move leaves it (src/items/move.ts): the item new again, its operation not.
    h.items.update(item, { state: 'new' });
    tick(h, NOW + HOUR, ['synthetic_late']);
    expect(held(fresh(h, item))).toEqual(['home', 'new']);
    expect(runsOf(h, item)).toHaveLength(1);
    finish(h, item, NOW + HOUR, { state: 'failed', code: 'busy' });
    tick(h, NOW + 2 * HOUR, ['synthetic_late']);
    expect(held(fresh(h, item))).toEqual(['home', 'in_progress']);
    expect(runsOf(h, item)).toHaveLength(2);
  });

  it('starts once, as a run of the agent, and is sent by the queue', async () => {
    const h = await ready();
    const item = opened(h, 'synthetic_late');
    const [run] = runsOf(h, item);
    expect(run).toMatchObject({
      via: 'ops',
      app: 'mail-hero',
      op: 'backup_now',
      tier: 'T1',
      state: 'queued',
      until: null,
    });
    // A lease is a repair run's; Home's own act has a request id.
    expect([run?.lease_id, run?.request_id]).toEqual([null, expect.stringMatching(/^h-/)]);
    expect(audited(h)).toEqual([
      ['run_op', 'ok'],
      ['backup_now', 'queued'],
    ]);
    // Nothing more starts while it is under way.
    tick(h, NOW + 30 * MINUTE, ['synthetic_late']);
    expect(runsOf(h, item)).toHaveLength(1);
    expect(held(fresh(h, item))).toEqual(['home', 'in_progress']);
    expect(await queueStep(h, NOW + 30 * MINUTE)).toEqual([run?.run_id]);
  });

  it("takes a timed operation's end from its declaration, and expects its signals until then", async () => {
    const h = await ready();
    const item = opened(h, 'synthetic_load');
    const until = NOW + 36 * HOUR;
    expect(runsOf(h, item)).toMatchObject([{ op: 'shed', until }]);
    expect(item.expects.map((entry) => [entry.app, entry.code, entry.until])).toEqual([
      ['mail-hero', 'guard_shed', until],
      ['dashboard', 'guard_shed', until],
    ]);
  });

  it("is Home's for a card of any app's, or one that names Home, and the app's own otherwise", async () => {
    const h = await ready();
    const ran = (itemCode: string) => started(h, opened(h, itemCode));
    expect(ran('synthetic_unread')).toEqual(['home:refresh']);
    expect(ran('synthetic_stale')).toEqual(['home:refresh']);
    expect(ran('synthetic_late')).toEqual(['mail-hero:backup_now']);
  });

  it('is one Home can start, for every card of the registry that names one', async () => {
    const h = await ready((value) => {
      // The policy offers every T1 operation the registry declares, as often as the cards ask.
      const caps = at(policyOf(value), 'agent_caps');
      Object.assign(caps, { ops_per_app_per_day: 999, t1_per_day: 999 });
      const listed = listAt(value, 'ops');
      for (const op of REGISTRY.operations.filter((entry) => entry.tier === 'T1')) {
        const known = listed.find((entry) => at(entry).app === op.entry && at(entry).op === op.id);
        const offered = { agent_per_day: 999, app: op.entry, effects: [], op: op.id, tier: 'T1', undo: op.undo };
        const timed = op.until_max_hours === null ? {} : { until_max_hours: op.until_max_hours };
        if (known === undefined) listed.push({ ...offered, ...timed });
        else at(known).agent_per_day = 999;
      }
    });
    const cards = REGISTRY.signals.filter((card) => card.repair === 'op');
    expect(cards.length).toBeGreaterThan(20);
    const wrong = cards.flatMap((card) => {
      const item = newItem(h, card.code, { app: card.source === '*' ? 'links' : card.source });
      h.guard.repair(NOW);
      const from = card.op_app ?? card.source;
      const wanted = `${HOME_SOURCES.includes(from) ? 'home' : from}:${card.op ?? ''}`;
      const [run] = started(h, item);
      return run === wanted ? [] : [[card.source, card.code, run ?? 'none']];
    });
    expect(wrong).toEqual([]);
  });

  it('never runs a T2 or a planned one, nor one whose object the item lacks: the repair run has the item', async () => {
    const h = await ready();
    tick(h, NOW, ['synthetic_held', 'synthetic_stuck', { source: 'dashboard', code: 'synthetic_drift' }]);
    const items = h.items.open();
    expect(items.map(held)).toEqual(items.map(() => ['claude', 'new']));
    expect(items).toHaveLength(3);
    expect(h.readRows('SELECT op FROM ops_runs')).toEqual([]);
    // With an object of its own the operation acts on exactly that one.
    const item = newItem(h, 'synthetic_stuck', { object: 'batch-7' });
    h.guard.repair(NOW);
    expect(runsOf(h, item)).toMatchObject([{ op: 'synthetic_retry', target: 'batch-7' }]);
  });

  it("stays within the day's caps: of the app, of all T1, and of the operation; the next day has new ones", async () => {
    const caps = (edit: (value: JsonObject) => void) => ready(edit);
    const late = (h: Harness, n: number, now = NOW): Item => {
      const item = newItem(h, 'synthetic_late', { object: `batch-${String(n)}` }, now);
      h.guard.repair(now);
      return fresh(h, item);
    };
    const app = await caps(() => undefined);
    expect([1, 2, 3].map((n) => held(late(app, n))[0])).toEqual(['home', 'home', 'claude']);
    expect(held(late(app, 4, NOW + DAY))[0]).toBe('home');
    const all = await caps((value) => {
      at(policyOf(value), 'agent_caps').t1_per_day = 1;
    });
    // Home's own operation counts towards the day's T1 as an app's does.
    expect(held(opened(all, 'synthetic_unread'))).toEqual(['home', 'in_progress']);
    expect(held(late(all, 1))[0]).toBe('claude');
    const one = await caps((value) => {
      at(listAt(value, 'ops')[0] ?? null).agent_per_day = 1;
    });
    expect([1, 2].map((n) => held(late(one, n))[0])).toEqual(['home', 'claude']);
  });

  it("does not run again what the owner undid within the policy's hours", async () => {
    const h = await ready();
    const [shed] = runsOf(h, opened(h, 'synthetic_load'));
    expect(code(await command(h, 1, { kind: 'undo', change_id: shed?.run_id ?? '' }))).toBe('ok');
    // Another object's item, on the next UTC day, so the caps are new; the fixture blocks 30 hours.
    const item = newItem(h, 'synthetic_load', { object: 'batch-7' }, NOW + 20 * HOUR);
    const handler = (now: number) => {
      h.guard.repair(now);
      return fresh(h, item).handler;
    };
    expect(handler(NOW + 20 * HOUR)).toBe('claude');
    expect(handler(NOW + 30 * HOUR)).toBe('claude');
    expect(handler(NOW + 30 * HOUR + 1)).toBe('home');
  });
});

describe('the stop switch', () => {
  it("keeps Home's operation waiting, and one accepted before it from ever leaving", async () => {
    const h = await harness();
    setSwitches(h, 'read_only', 'allow');
    const item = opened(h, 'synthetic_late');
    // It is still the operation's, not the repair run's: nothing repairs while the switch is down.
    expect(held(item)).toEqual(['home', 'new']);
    expect(runsOf(h, item)).toEqual([]);
    setSwitches(h, 'allow_t1', 'allow');
    tick(h, NOW + 30 * MINUTE, ['synthetic_late']);
    expect(held(fresh(h, item))).toEqual(['home', 'in_progress']);
    setSwitches(h, 'off', 'allow');
    expect(await queueStep(h, NOW + 31 * MINUTE)).toEqual([]);
    expect(runsOf(h, item)).toMatchObject([{ state: 'refused', code: 'agent_off', sends: 0 }]);
    tick(h, NOW + HOUR, ['synthetic_late']);
    expect(held(fresh(h, item))).toEqual(['home', 'new']);
    expect(runsOf(h, item)).toHaveLength(1);
  });

  it('holds under a draft policy too, and without a valid one no operation is anybody’s', async () => {
    const h = await ready((value) => {
      value.status = 'draft';
    });
    expect(held(opened(h, 'synthetic_late'))).toEqual(['home', 'new']);
    h.state = POLICY_MISSING;
    tick(h, NOW + HOUR, ['synthetic_late']);
    expect(held(itemOf(h, 'synthetic_late'))).toEqual(['claude', 'new']);
    expect(h.guard.repairsWaiting(NOW + HOUR)).toBeNull();
    expect(h.readRows('SELECT op FROM ops_runs')).toEqual([]);
  });
});

describe('how an operation ended', () => {
  it('waits for the condition to go once it did its part, and closes the item when it stayed away', async () => {
    const h = await ready();
    const item = opened(h, 'synthetic_late');
    finish(h, item, NOW + 5 * MINUTE);
    tick(h, NOW + 30 * MINUTE);
    expect(fresh(h, item)).toMatchObject({ state: 'fixed_pending_verify', handler: 'home', active: false });
    expect(h.guard.agentItem('ops', item.id)).toMatchObject({
      ok: true,
      runs: [{ op: 'backup_now', verify: 'passed' }],
    });
    tick(h, NOW + 7 * HOUR);
    expect(fresh(h, item)).toMatchObject({ state: 'closed', reason: 'recovered', handler: null });
  });

  it('runs once more when the condition is still there, then leaves it to the repair run', async () => {
    const h = await ready((value) => {
      // Neither the app's day nor the operation's is what stops a third try.
      at(policyOf(value), 'agent_caps').ops_per_app_per_day = 9;
      at(listAt(value, 'ops')[0] ?? null).agent_per_day = 9;
    });
    const item = opened(h, 'synthetic_late');
    finish(h, item, NOW + 5 * MINUTE);
    tick(h, NOW + 30 * MINUTE, ['synthetic_late']);
    expect(held(fresh(h, item))).toEqual(['home', 'fixed_pending_verify']);
    // Read again after it ended: it did not help, and the second try starts in the same tick.
    tick(h, NOW + HOUR, ['synthetic_late']);
    expect(held(fresh(h, item))).toEqual(['home', 'in_progress']);
    expect(runsOf(h, item)).toHaveLength(2);
    finish(h, item, NOW + HOUR + MINUTE, { state: 'failed', code: 'busy' });
    tick(h, NOW + 2 * HOUR, ['synthetic_late']);
    expect(held(fresh(h, item))).toEqual(['claude', 'new']);
    expect(audited(h, 'op_done', 'verify_failed', 'op_failed')).toEqual([
      ['op_done', 'ok'],
      ['verify_failed', 'ok'],
      ['op_failed', 'ok'],
    ]);
    expect(await ticket(h, NOW + 2 * HOUR)).toMatchObject({
      why: 'op_failed',
      runs: [
        { state: 'failed', code: 'busy', verify: 'run_failed' },
        { state: 'succeeded', verify: 'failed' },
      ],
    });
  });

  it('goes to the second try at once when the run was refused or lost', async () => {
    for (const state of ['refused', 'lost'] as const) {
      const h = await ready();
      const item = opened(h, 'synthetic_late');
      finish(h, item, NOW + MINUTE, { state, code: 'busy', started_at: null });
      tick(h, NOW + 30 * MINUTE, ['synthetic_late']);
      expect(
        runsOf(h, item).map((run) => run.state),
        state,
      ).toEqual(['queued', state]);
    }
  });

  it('counts the tries of 30 days, across a close and a return', async () => {
    const h = await ready();
    const item = opened(h, 'synthetic_late');
    const run = (now: number) => {
      finish(h, item, now + MINUTE);
      tick(h, now + HOUR);
      tick(h, now + 8 * HOUR);
      expect(fresh(h, item).state).toBe('closed');
    };
    run(NOW);
    tick(h, NOW + 2 * DAY, ['synthetic_late']);
    run(NOW + 2 * DAY);
    expect(runsOf(h, item)).toHaveLength(2);
    // The first try is 30 days back and the second is not: one is left.
    tick(h, NOW + 31 * DAY, ['synthetic_late']);
    expect(held(fresh(h, item))).toEqual(['home', 'in_progress']);
    run(NOW + 31 * DAY);
    // Two openings only within the window, but two tries as well.
    tick(h, NOW + 31.5 * DAY, ['synthetic_late']);
    expect(held(fresh(h, item))[0]).toBe('claude');
    expect(runsOf(h, item)).toHaveLength(3);
  });

  it('gives up waiting for a reading of an app that cannot be read, after the time a repair has to show', async () => {
    for (const [itemCode, hours] of [
      ['synthetic_load', 3],
      ['synthetic_late', 24],
    ] as const) {
      const h = await ready();
      const item = opened(h, itemCode);
      finish(h, item, NOW + MINUTE);
      const unread = (now: number) => {
        tick(h, now, [itemCode], NOW);
      };
      unread(NOW + 30 * MINUTE);
      const since = fresh(h, item).state_at;
      unread(since + hours * HOUR - MINUTE);
      expect(fresh(h, item).state, itemCode).toBe('fixed_pending_verify');
      unread(since + hours * HOUR);
      expect(fresh(h, item), itemCode).toMatchObject({ state: 'in_progress', handler: 'home' });
      expect(runsOf(h, item), itemCode).toHaveLength(2);
    }
  });

  it("judges an unreachable app by a failed reading too, which is the condition's own", async () => {
    const h = await ready();
    const item = newItem(h, 'app_unreachable');
    h.guard.repair(NOW);
    expect(started(h, item)).toEqual(['home:refresh']);
    finish(h, item, NOW + MINUTE);
    const unread = (now: number) => {
      tick(h, now, ['app_unreachable'], NOW - HOUR);
    };
    unread(NOW + 30 * MINUTE);
    const view = h.guard.agentItem('ops', item.id);
    expect(view).toMatchObject({ ok: true, runs: [{ verify: 'failed' }] });
    unread(NOW + HOUR);
    expect(runsOf(h, item)).toHaveLength(2);
  });
});

describe('a merged fix', () => {
  it('has three hours to show for something missing now, a day for anything else, then is open again', async () => {
    for (const [itemCode, hours] of [
      ['synthetic_down', 3],
      ['synthetic_slow', 24],
    ] as const) {
      const h = await ready();
      const item = opened(h, itemCode);
      const merged = NOW + MINUTE;
      expect(code(await report(h, await ticket(h), MERGED, merged))).toBe('ok');
      tick(h, merged + hours * HOUR - MINUTE, [itemCode]);
      expect(held(fresh(h, item)), itemCode).toEqual(['claude', 'fixed_pending_verify']);
      tick(h, merged + hours * HOUR, [itemCode]);
      expect(fresh(h, item), itemCode).toMatchObject({ state: 'new', handler: 'claude', report: { result: 'merged' } });
    }
  });

  it('closes its item once the condition stayed away for six hours', async () => {
    const h = await ready();
    const item = opened(h, 'synthetic_slow');
    await report(h, await ticket(h), MERGED);
    tick(h, NOW + HOUR);
    tick(h, NOW + 7 * HOUR - MINUTE);
    expect(fresh(h, item).state).toBe('fixed_pending_verify');
    tick(h, NOW + 7 * HOUR);
    expect(fresh(h, item)).toMatchObject({ state: 'closed', handler: null, report: { result: 'merged' } });
  });
});

describe('an error that keeps coming back', () => {
  it('is the repair run’s at its third opening, though its operation is ready, until somebody looked at the cause', async () => {
    const h = await harness();
    // Its operation never ran the first two times, so both its tries are left.
    setSwitches(h, 'read_only', 'allow');
    cameBack(h, 'synthetic_late', 2, NOW - 10 * HOUR);
    tick(h, NOW - 9 * HOUR);
    tick(h, NOW - 3 * HOUR);
    setSwitches(h, 'allow_t1', 'allow');
    const item = opened(h, 'synthetic_late');
    expect(held(item)).toEqual(['claude', 'new']);
    expect(runsOf(h, item)).toEqual([]);
    // It went away by itself, and stays open for the root cause.
    tick(h, NOW + HOUR);
    tick(h, NOW + 8 * HOUR);
    expect(held(fresh(h, item))).toEqual(['claude', 'new']);
    const found = await ticket(h, NOW + 8 * HOUR);
    expect(found).toMatchObject({ why: 'recurs', item: { active: false } });
    // No repair may hold it when it closes.
    tick(h, NOW + 9 * HOUR);
    expect(fresh(h, item).state).toBe('in_progress');
    expect(code(await report(h, found, MERGED, NOW + 9 * HOUR))).toBe('ok');
    tick(h, NOW + 9.5 * HOUR);
    expect(fresh(h, item).state).toBe('closed');
  });

  it('stays the owner’s while only their step helps, then is the repair run’s once it is gone', async () => {
    const h = await ready();
    const item = cameBack(h, 'synthetic_login', 3);
    expect(held(item)).toEqual(['owner', 'new']);
    tick(h, NOW + HOUR);
    expect(held(fresh(h, item))).toEqual(['claude', 'new']);
    expect(await ticket(h, NOW + HOUR)).toMatchObject({ why: 'recurs' });
    // One that came back only once more closes by itself.
    const twice = await ready();
    const other = cameBack(twice, 'synthetic_login', 2);
    tick(twice, NOW + HOUR);
    expect(held(fresh(twice, other))).toEqual(['owner', 'new']);
    tick(twice, NOW + 7 * HOUR);
    expect(fresh(twice, other).state).toBe('closed');
  });
});

describe('a step the owner took', () => {
  it('is looked at again like a repair: gone closes the item, still there opens it for the owner again', async () => {
    const h = await ready();
    const item = opened(h, 'synthetic_login');
    expect(code(await decide(h, item, 1, { kind: 'owner_done' }, { now: NOW + MINUTE }))).toBe('ok');
    expect(held(fresh(h, item))).toEqual(['owner', 'fixed_pending_verify']);
    tick(h, NOW + DAY, ['synthetic_login']);
    expect(fresh(h, item).state).toBe('fixed_pending_verify');
    tick(h, NOW + DAY + MINUTE, ['synthetic_login']);
    expect(held(fresh(h, item))).toEqual(['owner', 'new']);
  });

  it('that helped for the third time leaves why it keeps coming back to the repair run', async () => {
    const h = await ready();
    const item = cameBack(h, 'synthetic_login', 3);
    expect(code(await decide(h, item, 1, { kind: 'owner_done' }, { now: NOW + MINUTE }))).toBe('ok');
    tick(h, NOW + HOUR);
    expect(held(fresh(h, item))).toEqual(['claude', 'new']);
    expect(await ticket(h, NOW + HOUR)).toMatchObject({ why: 'recurs' });
  });
});

describe('what Home closes', () => {
  it('is never an item a repair holds, whose condition is there, or an owner’s question', async () => {
    const h = await ready();
    const item = opened(h, 'synthetic_slow');
    const now = NOW + HOUR;
    expect(h.guard.closable(fresh(h, item), now)).toBe(false);
    const taken = await ticket(h);
    tick(h, now);
    expect(fresh(h, item)).toMatchObject({ active: false, state: 'in_progress' });
    expect(h.guard.closable(fresh(h, item), now)).toBe(false);
    expect(code(await report(h, taken, FAILED, now))).toBe('ok');
    expect(h.guard.closable(fresh(h, item), now)).toBe(true);
    const asked = await h.guard.command(
      'ops_owner',
      { request_id: request(1), command: { kind: 'owner_question', app: 'mail-hero', note: '合成：为什么慢' } },
      now,
    );
    if (!asked.ok || asked.item === undefined) throw new Error('no synthetic question');
    const question = h.items.open().find((entry) => entry.id === asked.item?.id);
    if (question === undefined) throw new Error('no synthetic question');
    expect(question.active).toBe(false);
    expect(h.guard.closable(question, now)).toBe(false);
  });

  it('is one that keeps coming back only after a report on it, whatever the report said', async () => {
    const h = await ready((value) => {
      at(policyOf(value), 'fix_run').merges_per_day = 9;
    });
    for (const told of [FAILED, ASK]) {
      const itemCode = told === FAILED ? 'synthetic_slow' : 'synthetic_down';
      const item = cameBack(h, itemCode, 3);
      tick(h, NOW + HOUR);
      expect(h.guard.closable(fresh(h, item), NOW + HOUR), itemCode).toBe(false);
      const [first] = (await tickets(h, NOW + HOUR)).filter((entry) => entry.item.id === item.id);
      if (first === undefined) throw new Error('no synthetic ticket');
      expect(code(await report(h, first, told, NOW + HOUR))).toBe('ok');
      expect(h.guard.closable(fresh(h, item), NOW + HOUR), itemCode).toBe(true);
    }
    expect(EXPLAINED.result).toBe('explained');
  });
});
