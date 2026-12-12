/**
 * Home's server-side guardrails (src/guardrails/, docs/design.md §14) on HomeState's real schema in node:sqlite, under a
 * synthetic policy and synthetic registry declarations (guardrails-fixture.ts): the round's lease and its windows, the
 * fix runs' locks, the rule that applies to an item, the attempts and the caps, the opposite-operation block, plan ids
 * and fingerprints, the owner's one-time tokens, the switches, the owner's commands and request ids (a replayed request's
 * run recorded once and sent once by src/op-queue.ts), Home's own items of the guardrails and the audit of every write.
 * Newsletter's Notion operations through the guardrails, the queue and a fake deployment daemon (only a batch of Notion
 * writes alone, the retry only once the owner approved it). One test per refusal code at the end, then property-style
 * checks of the local windows across daylight-saving changes,
 * the attempts across a close and a reopen, the fingerprints and the switches' monotonicity through a connection.
 */
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { cappedUntil, parseCommand } from '../src/guardrails/command.ts';
import {
  AGENT_MISSING_CODE,
  CAP_EXHAUSTED_CODE,
  guardConditions,
  OUT_OF_WINDOW_CODE,
  pruneGuardrails,
} from '../src/guardrails/conditions.ts';
import { fingerprintOf, sealPlan } from '../src/guardrails/fingerprint.ts';
import type { GuardCode, LeaseRef, Outcome } from '../src/guardrails/gate.ts';
import { coversPath, touchesPath } from '../src/guardrails/rules.ts';
import { HOME_PATH, REQUESTS_MAX } from '../src/guardrails/schema.ts';
import { lowerOf, SWITCH_ORDER, type SwitchName, type SwitchValue } from '../src/guardrails/switches.ts';
import { capDayStart, localDate, slotAt, slotsBetween, zonedInstant } from '../src/guardrails/windows.ts';
import { projectItems } from '../src/items/project.ts';
import type { FixPlan, Item } from '../src/items/schema.ts';
import { OpQueue } from '../src/op-queue.ts';
import type { PasskeyPurpose } from '../src/passkeys.ts';
import { effectiveAgentMode, POLICY_INVALID, POLICY_MISSING, type CheckInWindow } from '../src/ops-policy.ts';
import { platformOps } from '../src/platform-ops-client.ts';
import { PlatformOpsKey } from '../src/platform-ops-key.ts';
import { closeStores } from './backup-fixture.ts';
import guardedPathCases from './fixtures/guarded-path-cases.json';
import {
  audit,
  checkIn,
  DAY,
  draft,
  FIX,
  FIX_SCOPE,
  harness,
  HOUR,
  MINUTE,
  newItem,
  NEXT_ROUND,
  OBSERVED,
  policyState,
  request,
  ROUND,
  setSwitches,
  switches,
  TEST_REGISTRY,
  text,
  type Harness,
} from './guardrails-fixture.ts';
import { at, listAt, type JsonObject } from './ops-policy-fixture.ts';
import { CONFIG, FakeDaemon } from './platform-daemon.ts';

afterEach(() => {
  closeStores();
});

const policyOf = (value: JsonObject): JsonObject => at(value, 'policy');

/** An agent-ready harness: both switches up (as the owner set them on Home). */
async function ready(edit?: (value: JsonObject) => void): Promise<Harness> {
  const h = await harness(edit);
  setSwitches(h, 'allow_t1', 'allow');
  return h;
}

function code(outcome: Outcome): GuardCode | 'ok' {
  return outcome.ok ? 'ok' : outcome.code;
}

/** Runs the rule's operation on `item` in round `lease`. */
async function run(
  h: Harness,
  lease: LeaseRef,
  item: Item,
  rule: string,
  op: string,
  now = ROUND + MINUTE,
  plan?: unknown,
) {
  return h.guard.run(
    'ops',
    { ...lease, item_id: item.id, etag: item.etag, rule_id: rule, op_id: op, ...(plan === undefined ? {} : { plan }) },
    now,
  );
}

/** The item `number` now. */
function fresh(h: Harness, number: number): Item {
  const item = h.items.get(number);
  if (item === null) throw new Error('missing synthetic item');
  return item;
}

/**
 * As the operation queue (src/op-queue.ts) and the next tick would leave it: every run under way ended `succeeded` at
 * `at`, and Home read Mail Hero's condition again a minute later.
 */
function settle(h: Harness, at: number): void {
  for (const { run_id } of h.readRows<{ run_id: string }>(
    "SELECT run_id FROM ops_runs WHERE state IN ('queued','sent','running')",
  )) {
    h.guard.ledger.dispatch(run_id, {
      state: 'succeeded',
      next_at: null,
      calls: 1,
      sends: 1,
      code: null,
      started_at: at,
      finished_at: at,
      effect_until: null,
      counters: {},
    });
  }
  h.docs.putDoc(
    'meta',
    { last_tick_at: at + MINUTE, last_tick_scheduled: at + MINUTE, last_refresh_at: null },
    at + MINUTE,
  );
  h.docs.putDoc(
    'status:mail-hero',
    { checked_at: at + MINUTE, ok: true, error: null, consecutive_failures: 0, status: null, status_at: at + MINUTE },
    at + MINUTE,
  );
}

/** One step of the operation queue (src/op-queue.ts) on `h`'s ledger at `now`: the run ids it sent Mail Hero's runOp. */
async function queueStep(h: Harness, now: number): Promise<string[]> {
  const sent: string[] = [];
  const runOp = async (input: { run_id: string; op: string }) => {
    await Promise.resolve();
    sent.push(input.run_id);
    return {
      run_id: input.run_id,
      op: input.op,
      state: 'queued',
      code: null,
      started_at: new Date(now).toISOString(),
      finished_at: null,
      effect_until: null,
      counters: {},
    };
  };
  const none = () => Promise.reject(new Error('not in this test'));
  const queue = new OpQueue({
    storage: h.store.storage,
    readRows: h.readRows,
    registry: TEST_REGISTRY,
    env: { MAIL_HERO: { runOp, getOpRun: none } } as never,
    inbox: h.items,
    status: () => ({ capabilities: ['op_catalog'] }) as never,
    home: { start: none, resume: none, shed: none, unshed: none },
    policy: () => h.state,
    switches: h.guard.switches,
    platform: { run: none, get: none },
  });
  await queue.step(now);
  return sent;
}

/** Escalates `item` with `plan` in round `lease` (starting it first when new). */
async function escalate(
  h: Harness,
  lease: LeaseRef,
  item: Item,
  plan: unknown,
  rule?: string,
  now = ROUND + MINUTE,
): Promise<Item> {
  let current = item;
  if (current.state === 'new') {
    const started = await h.guard.update(
      'ops',
      { ...lease, item_id: current.id, etag: current.etag, event: { kind: 'start' } },
      now,
    );
    expect(code(started)).toBe('ok');
    current = fresh(h, item.number);
  }
  const outcome = await h.guard.update(
    'ops',
    {
      ...lease,
      item_id: current.id,
      etag: current.etag,
      ...(rule === undefined ? {} : { rule_id: rule }),
      event: { kind: 'escalate', plan },
    },
    now,
  );
  expect(code(outcome)).toBe('ok');
  return fresh(h, item.number);
}

/** Ends round `lease` normally. */
async function end(h: Harness, lease: LeaseRef, now: number, outcome = 'ok'): Promise<void> {
  expect(code(await h.guard.checkin('ops', { action: 'end', ...lease, outcome }, now))).toBe('ok');
}

/** The owner's read of `item` and its token. */
async function read(h: Harness, item: Item, now = ROUND + HOUR): Promise<string> {
  const view = await h.guard.ownerItem('ops_owner', item.id, now);
  if (!view.ok || view.security || view.token === null) throw new Error('no synthetic token');
  return view.token.token;
}

/** Approves `option` of `item` with a fresh token. */
async function approve(h: Harness, item: Item, plan_id: string, fingerprint: string, n: number, now = ROUND + HOUR) {
  const token = await read(h, item, now);
  return h.guard.decide(
    'ops_owner',
    {
      request_id: request(n),
      item_id: item.id,
      etag: fresh(h, item.number).etag,
      decision: { kind: 'approve', plan_id, fingerprint, token },
    },
    now,
  );
}

const planOf = (item: Item): FixPlan => {
  if (item.plan === null) throw new Error('no synthetic plan');
  return item.plan;
};

// ---- 4.2 #2: the lease -------------------------------------------------------------------------------------

describe('the round and its lease', () => {
  it('checks in only inside an ops-round window, its edges included', async () => {
    const h = await ready();
    const open = ROUND - 3 * MINUTE,
      close = ROUND + 35 * MINUTE;
    expect(code(await h.guard.checkin('ops', { action: 'start' }, open - 1))).toBe('out_of_window');
    const first = await h.guard.checkin('ops', { action: 'start' }, open);
    expect(first).toMatchObject({ ok: true, expires_at: open + 17 * MINUTE });
    if (!first.ok) throw new Error('refused');
    expect(first.lease_id).toMatch(/^l-[0-9a-f-]{36}$/);
    expect(first.token).toMatch(/^[0-9a-f]{64}$/);
    // The token is stored only as its hash.
    expect(JSON.stringify(h.readRows('SELECT * FROM ops_rounds'))).not.toContain(first.token);
    await end(h, { lease_id: first.lease_id, token: first.token ?? '' }, open + MINUTE);
    expect(code(await h.guard.checkin('ops', { action: 'start' }, close))).toBe('ok');
  });

  it('only refuses and audits a lone check-in outside its windows, leaving the mode and opening no item', async () => {
    const h = await ready();
    const late = ROUND + 2 * HOUR;
    expect(code(await h.guard.checkin('ops', { action: 'start' }, late))).toBe('out_of_window');
    expect(switches(h).agent_mode?.value).toBe('allow_t1');
    expect(h.guard.switches.incidents()).toEqual({});
    expect(guardConditions(h.guard.switches, h.readRows, h.state, late)).toEqual([]);
    expect(audit(h).at(-1)).toMatchObject({ via: 'ops', op: 'checkin_start', result: 'out_of_window' });
    // A round in the next window still checks in; one more stray check-in a day after the first is again lone.
    expect(code(await h.guard.checkin('ops', { action: 'start' }, late + DAY + MINUTE))).toBe('out_of_window');
    expect(switches(h).agent_mode?.value).toBe('allow_t1');
    expect(h.guard.switches.incidents()).toEqual({});
  });

  it('refuses a second check-in outside its windows within a day, opens its critical item and lowers the agent mode', async () => {
    const h = await ready();
    const outside = ROUND + 3 * HOUR;
    expect(code(await h.guard.checkin('ops', { action: 'start' }, outside - HOUR))).toBe('out_of_window');
    expect(code(await h.guard.checkin('ops', { action: 'start' }, outside))).toBe('out_of_window');
    expect(switches(h).agent_mode).toMatchObject({ value: 'read_only', via: 'system', reason: 'out_of_window' });
    expect(guardConditions(h.guard.switches, h.readRows, h.state, outside)).toEqual([
      { source: 'dashboard', code: OUT_OF_WINDOW_CODE, severity: 'critical', metrics: { calls: 1 } },
    ]);
    expect(audit(h).at(-1)).toMatchObject({ via: 'ops', op: 'checkin_start', result: 'out_of_window' });
    // A policy that does not list the trigger leaves the mode; the item opens all the same.
    const quiet = await ready((value) => {
      policyOf(value).auto_read_only = { agent_mode: ['cap_exhausted'], mcp_command: ['forbidden_request'] };
    });
    expect(code(await quiet.guard.checkin('ops', { action: 'start' }, outside - HOUR))).toBe('out_of_window');
    expect(code(await quiet.guard.checkin('ops', { action: 'start' }, outside))).toBe('out_of_window');
    expect(switches(quiet).agent_mode?.value).toBe('allow_t1');
    expect(
      guardConditions(quiet.guard.switches, quiet.readRows, quiet.state, outside).map((entry) => entry.code),
    ).toEqual([OUT_OF_WINDOW_CODE]);
  });

  it('has one holder at a time and takes a slot at most twice', async () => {
    const h = await ready();
    const lease = await checkIn(h);
    expect(code(await h.guard.checkin('ops', { action: 'start' }, ROUND + MINUTE))).toBe('lease_held');
    await end(h, lease, ROUND + 2 * MINUTE);
    const again = await checkIn(h, ROUND + 3 * MINUTE);
    await end(h, again, ROUND + 4 * MINUTE);
    expect(code(await h.guard.checkin('ops', { action: 'start' }, ROUND + 5 * MINUTE))).toBe('slot_used');
    // The next slot is a new one.
    expect(code(await h.guard.checkin('ops', { action: 'start' }, NEXT_ROUND))).toBe('ok');
  });

  it('fails a round whose lease ran out: its writes and its end are refused', async () => {
    const h = await ready();
    const lease = await checkIn(h);
    const item = newItem(h, 'synthetic_backup_late');
    const after = ROUND + 17 * MINUTE;
    expect(code(await run(h, lease, item, 'R-mail-hero-41', 'backup_now', after))).toBe('lease_expired');
    expect(code(await h.guard.checkin('ops', { action: 'end', ...lease, outcome: 'ok' }, after))).toBe('lease_expired');
    for (const outcome of ['running', 'expired'])
      expect(code(await h.guard.checkin('ops', { action: 'end', ...lease, outcome }, ROUND + MINUTE))).toBe(
        'invalid_input',
      );
    expect(h.guard.briefFacts(after).health).toMatchObject({
      last_round: { result: 'expired', at: after },
      round_running: false,
    });
    // A new round of the same slot may start once the old one is over.
    expect(code(await h.guard.checkin('ops', { action: 'start' }, after))).toBe('ok');
  });

  it('takes every other write only with the lease id and its token', async () => {
    const h = await ready();
    const lease = await checkIn(h);
    const item = newItem(h, 'synthetic_backup_late');
    const other = { lease_id: lease.lease_id, token: 'a'.repeat(64) };
    expect(code(await run(h, other, item, 'R-mail-hero-41', 'backup_now'))).toBe('lease_invalid');
    expect(code(await run(h, { ...lease, lease_id: 'l-unknown' }, item, 'R-mail-hero-41', 'backup_now'))).toBe(
      'lease_invalid',
    );
    await end(h, lease, ROUND + 2 * MINUTE);
    expect(code(await run(h, lease, item, 'R-mail-hero-41', 'backup_now', ROUND + 3 * MINUTE))).toBe('lease_invalid');
  });

  it('accepts a window that reaches into the next day', async () => {
    const h = await ready((value) => {
      at(policyOf(value), 'windows').ops_round = { at: ['23:50'], close_after_minutes: 30, open_before_minutes: 6 };
    });
    // 00:10 in Tokyo on 2026-11-29 belongs to the 23:50 slot of 2026-11-28.
    const outcome = await h.guard.checkin('ops', { action: 'start' }, Date.parse('2026-11-28T15:10:00Z'));
    expect(code(outcome)).toBe('ok');
    expect(h.readRows<{ slot: number }>('SELECT slot FROM ops_rounds')[0]?.slot).toBe(
      Date.parse('2026-11-28T14:50:00Z'),
    );
  });
});

describe('agent missing', () => {
  it('counts missed slots after the last normal round, clears with the next one, and judges nothing before the first', async () => {
    const h = await ready();
    const missing = (now: number) =>
      guardConditions(h.guard.switches, h.readRows, h.state, now).some((entry) => entry.code === AGENT_MISSING_CODE);
    expect(missing(ROUND + 10 * DAY)).toBe(false);
    const lease = await checkIn(h);
    await end(h, lease, ROUND + 5 * MINUTE);
    // The fixture needs two missed slots in a row; each is missed once its window closed and the lease maximum passed.
    const deadline = (slot: number) => slot + (35 + 17) * MINUTE;
    const third = ROUND + DAY;
    expect(missing(deadline(NEXT_ROUND) - 1)).toBe(false);
    expect(missing(deadline(NEXT_ROUND))).toBe(false);
    expect(missing(deadline(third) - 1)).toBe(false);
    expect(missing(deadline(third))).toBe(true);
    // A round that fails does not clear it; the next normal end does.
    const failed = await checkIn(h, NEXT_ROUND + DAY);
    await end(h, failed, NEXT_ROUND + DAY + MINUTE, 'synthetic_failure');
    expect(missing(NEXT_ROUND + DAY + 2 * MINUTE)).toBe(true);
    const good = await checkIn(h, ROUND + 2 * DAY);
    await end(h, good, ROUND + 2 * DAY + MINUTE);
    expect(missing(ROUND + 2 * DAY + 2 * MINUTE)).toBe(false);
    expect(h.guard.briefFacts(ROUND + 2 * DAY + 2 * MINUTE).health).toMatchObject({
      agent_missing: false,
      last_round: { result: 'ok' },
    });
  });

  it("counts the first round's own slot when no round has ended normally yet", async () => {
    const h = await ready();
    const missing = (now: number) =>
      guardConditions(h.guard.switches, h.readRows, h.state, now).some((entry) => entry.code === AGENT_MISSING_CODE);
    await end(h, await checkIn(h, ROUND + MINUTE), ROUND + 2 * MINUTE, 'synthetic_failure');
    // The fixture needs two missed slots in a row: the failed first one and the next.
    const deadline = (slot: number) => slot + (35 + 17) * MINUTE;
    expect(missing(deadline(ROUND))).toBe(false);
    expect(missing(deadline(NEXT_ROUND) - 1)).toBe(false);
    expect(missing(deadline(NEXT_ROUND))).toBe(true);
  });

  it('is not judged while the agent is off or without a policy, and starts again when the mode changes', async () => {
    const h = await ready();
    await end(h, await checkIn(h), ROUND + MINUTE);
    const later = ROUND + 5 * DAY;
    expect(guardConditions(h.guard.switches, h.readRows, h.state, later).map((entry) => entry.code)).toEqual([
      AGENT_MISSING_CODE,
    ]);
    setSwitches(h, 'off', 'allow', ROUND + 4 * DAY);
    expect(guardConditions(h.guard.switches, h.readRows, h.state, later)).toEqual([]);
    setSwitches(h, 'read_only', 'allow', ROUND + 4 * DAY);
    expect(guardConditions(h.guard.switches, h.readRows, h.state, later)).toEqual([]);
    expect(guardConditions(h.guard.switches, h.readRows, POLICY_MISSING, later)).toEqual([]);
  });
});

// ---- the fix runs ------------------------------------------------------------------------------------------

describe('the fix runs', () => {
  /** An item approved for a code change by the owner, its plan written in a round that has ended. */
  async function approvedFix(h: Harness, n = 1): Promise<Item> {
    const lease = await checkIn(h);
    const item = await escalate(
      h,
      lease,
      newItem(h, 'synthetic_capacity', { object: `fix-${String(n)}`, metrics: { percent: 99 } }),
      draft(),
      'R-mail-hero-43',
    );
    await end(h, lease, ROUND + 2 * MINUTE);
    const { plan_id, fingerprint } = planOf(item).recommendation;
    expect(code(await approve(h, item, plan_id, fingerprint, n))).toBe('ok');
    return fresh(h, item.number);
  }

  it('hands out approved plans only in a fix-run window with the agent mode allow_t1, within the merges left', async () => {
    const h = await ready((value) => {
      at(policyOf(value), 'owner_caps').approve_code_fix = 3;
    });
    const first = await approvedFix(h, 1);
    const second = await approvedFix(h, 2);
    expect([first.state, second.state]).toEqual(['approved_pending_fix', 'approved_pending_fix']);
    expect(code(await h.guard.fixList('ops', FIX - 3 * MINUTE))).toBe('out_of_window');
    setSwitches(h, 'read_only', 'allow');
    expect(code(await h.guard.fixList('ops', FIX))).toBe('agent_read_only');
    setSwitches(h, 'allow_t1', 'allow');
    const listed = await h.guard.fixList('ops', FIX);
    if (!listed.ok) throw new Error('refused');
    // One merge a day in the fixture: one plan, locked.
    expect(listed.fixes.map((fix) => fix.item.id)).toEqual([first.id]);
    expect(listed.fixes[0]?.lock.expires_at).toBe(FIX + 95 * MINUTE);
    expect(listed.fixes[0]?.approved).toMatchObject({
      plan_id: planOf(first).recommendation.plan_id,
      scope: FIX_SCOPE,
    });
    // The lock is out: nothing more today.
    expect(await h.guard.fixList('ops', FIX + MINUTE)).toEqual({ ok: true, fixes: [], explain: [] });
    const lock = listed.fixes[0]?.lock;
    if (lock === undefined) throw new Error('no lock');
    // The report is taken under the lock, outside the window and in read-only mode.
    setSwitches(h, 'read_only', 'allow');
    const merged = await h.guard.fixReport(
      'ops',
      {
        lock_id: lock.lock_id,
        token: lock.token,
        item_id: first.id,
        etag: first.etag,
        result: 'merged',
        commit: 'a'.repeat(40),
      },
      FIX + HOUR,
    );
    expect(merged).toMatchObject({ ok: true, item: { state: 'fixed_pending_verify' } });
    // The audit records which commit fixed it.
    expect(
      audit(h)
        .filter((row) => row.op === 'fix_merged')
        .map((row) => [row.result, JSON.parse(row.params) as unknown]),
    ).toEqual([['ok', { commit: 'a'.repeat(40) }]]);
    setSwitches(h, 'allow_t1', 'allow');
    // Today's merge is done: nothing more until the next cap day.
    expect(await h.guard.fixList('ops', FIX + 10 * MINUTE)).toEqual({ ok: true, fixes: [], explain: [] });
    const tomorrow = await h.guard.fixList('ops', FIX + DAY);
    expect(tomorrow.ok && tomorrow.fixes.map((fix) => fix.item.id)).toEqual([second.id]);
    // A merge reported without its commit records none.
    const next = tomorrow.ok ? tomorrow.fixes[0]?.lock : undefined;
    if (next === undefined) throw new Error('no lock');
    expect(
      code(
        await h.guard.fixReport(
          'ops',
          {
            lock_id: next.lock_id,
            token: next.token,
            item_id: second.id,
            etag: fresh(h, second.number).etag,
            result: 'merged',
          },
          FIX + DAY + MINUTE,
        ),
      ),
    ).toBe('ok');
    expect(
      audit(h)
        .filter((row) => row.op === 'fix_merged')
        .map((row) => JSON.parse(row.params) as unknown),
    ).toEqual([{ commit: 'a'.repeat(40) }, {}]);
  });

  it('refuses a report without the lock, or once a newer handout took the item', async () => {
    const h = await ready();
    const item = await approvedFix(h);
    const listed = await h.guard.fixList('ops', FIX);
    const lock = listed.ok ? listed.fixes[0]?.lock : undefined;
    if (lock === undefined) throw new Error('no lock');
    const report = (token: string, now: number) =>
      h.guard.fixReport(
        'ops',
        { lock_id: lock.lock_id, token, item_id: item.id, etag: item.etag, result: 'merged' },
        now,
      );
    expect(code(await report('b'.repeat(64), FIX + MINUTE))).toBe('lock_invalid');
    // Under the lock, an older etag is refused and changes nothing.
    expect(
      code(
        await h.guard.fixReport(
          'ops',
          { lock_id: lock.lock_id, token: lock.token, item_id: item.id, etag: 'i1-old', result: 'merged' },
          FIX + MINUTE,
        ),
      ),
    ).toBe('item_changed');
    expect(fresh(h, item.number).state).toBe('approved_pending_fix');
    expect(h.readRows('SELECT item FROM ops_fix_locks')).toEqual([{ item: item.number }]);
    // The next day's handout replaced it: the old lock reports nothing more.
    const next = await h.guard.fixList('ops', FIX + DAY);
    expect(next.ok && next.fixes.map((fix) => fix.item.id)).toEqual([item.id]);
    expect(code(await report(lock.token, FIX + DAY + MINUTE))).toBe('lock_invalid');
  });

  it('takes a merge reported after its lock ended, once, counts it, and never hands the approval out again', async () => {
    const h = await ready();
    const item = await approvedFix(h);
    const listed = await h.guard.fixList('ops', FIX);
    const lock = listed.ok ? listed.fixes[0]?.lock : undefined;
    if (lock === undefined) throw new Error('no lock');
    const report = (now: number) =>
      h.guard.fixReport(
        'ops',
        {
          lock_id: lock.lock_id,
          token: lock.token,
          item_id: item.id,
          etag: fresh(h, item.number).etag,
          result: 'merged',
          commit: 'a'.repeat(40),
        },
        now,
      );
    expect(await report(lock.expires_at + MINUTE)).toMatchObject({ ok: true, item: { state: 'fixed_pending_verify' } });
    expect(audit(h).filter((row) => row.op === 'fix_merged' && row.result === 'ok')).toHaveLength(1);
    expect(code(await report(lock.expires_at + 2 * MINUTE))).toBe('lock_invalid');
    expect(await h.guard.fixList('ops', FIX + DAY)).toEqual({ ok: true, fixes: [], explain: [] });
  });

  it("counts a handout that ended without a report against its day's merges, as one that may have merged", async () => {
    // Two fix-run windows a day, six hours apart, one merge a day in the fixture.
    const h = await ready((value) => {
      at(policyOf(value), 'windows').fix_run = {
        at: ['09:20', '15:20'],
        close_after_minutes: 25,
        open_before_minutes: 2,
      };
      at(policyOf(value), 'owner_caps').approve_code_fix = 2;
    });
    const first = await approvedFix(h, 1);
    const second = await approvedFix(h, 2);
    const morning = await h.guard.fixList('ops', FIX);
    expect(morning.ok && morning.fixes.map((fix) => fix.item.id)).toEqual([first.id]);
    // Its lock ended unreported: the afternoon's window hands out nothing that day.
    expect(await h.guard.fixList('ops', FIX + 6 * HOUR)).toEqual({ ok: true, fixes: [], explain: [] });
    const tomorrow = await h.guard.fixList('ops', FIX + DAY);
    expect(tomorrow.ok && tomorrow.fixes.map((fix) => fix.item.id)).toEqual([first.id]);
    expect(fresh(h, second.number).state).toBe('approved_pending_fix');
  });

  it('returns an approval to the owner with its plan once its handouts twice ended without a report', async () => {
    const h = await ready();
    const item = await approvedFix(h);
    const before = planOf(item);
    for (const day of [0, 1]) {
      const listed = await h.guard.fixList('ops', FIX + day * DAY);
      expect(listed.ok && listed.fixes.map((fix) => fix.item.id), String(day)).toEqual([item.id]);
    }
    expect(await h.guard.fixList('ops', FIX + 2 * DAY)).toEqual({ ok: true, fixes: [], explain: [] });
    const back = fresh(h, item.number);
    expect([back.state, back.approved, back.plan]).toEqual(['needs_owner', null, before]);
    expect(
      audit(h)
        .slice(-2)
        .map((row) => [row.op, row.result]),
    ).toEqual([
      ['fix_failed', 'ok'],
      ['fix_lock', 'reports_missing'],
    ]);
    expect(JSON.parse(audit(h).at(-1)?.params ?? '{}')).toEqual({ count: 2 });
  });

  it('counts CI failures per approval across runs and returns the item to the owner at the last one, with a new plan', async () => {
    const h = await ready((value) => {
      at(policyOf(value), 'fix_run').ci_failures_max = 3;
    });
    const item = await approvedFix(h);
    const lockOf = async (now: number) => {
      const listed = await h.guard.fixList('ops', now);
      const lock = listed.ok ? listed.fixes[0]?.lock : undefined;
      if (lock === undefined) throw new Error('no lock');
      return lock;
    };
    const first = await lockOf(FIX);
    const failed = await h.guard.fixReport(
      'ops',
      { lock_id: first.lock_id, token: first.token, item_id: item.id, etag: item.etag, result: 'ci_failed' },
      FIX + MINUTE,
    );
    expect(failed).toMatchObject({ ok: true, ci_failures: 1, item: { state: 'approved_pending_fix' } });
    // The next runs' locks carry the count; the last failure returns the item with its new diagnosis.
    const second = await lockOf(FIX + DAY);
    expect(
      await h.guard.fixReport(
        'ops',
        { lock_id: second.lock_id, token: second.token, item_id: item.id, etag: item.etag, result: 'ci_failed' },
        FIX + DAY + MINUTE,
      ),
    ).toMatchObject({ ok: true, ci_failures: 2, item: { state: 'approved_pending_fix' } });
    const third = await lockOf(FIX + 2 * DAY);
    const report = (plan?: unknown) =>
      h.guard.fixReport(
        'ops',
        {
          lock_id: third.lock_id,
          token: third.token,
          item_id: item.id,
          etag: item.etag,
          result: 'ci_failed',
          ...(plan === undefined ? {} : { plan }),
        },
        FIX + 2 * DAY + MINUTE,
      );
    const last = await report(draft({ summary: text('Synthetic: change the other step.') }));
    expect(last).toMatchObject({ ok: true, ci_failures: 3, item: { state: 'needs_owner' } });
    expect(last).not.toHaveProperty('plan_kept');
    expect(planOf(fresh(h, item.number)).recommendation.summary).toEqual(text('Synthetic: change the other step.'));
    expect(fresh(h, item.number).approved).toBeNull();
    expect(h.readRows('SELECT * FROM ops_fix_locks')).toEqual([]);
    expect(
      audit(h)
        .filter((row) => row.op === 'ci_failed')
        .map((row) => JSON.parse(row.params) as unknown),
    ).toEqual([{ count: 1 }, { count: 2 }, { count: 3 }]);
  });

  it('voids the approval at the last CI failure without a new plan Home takes, and the item returns with the plan it had', async () => {
    // No plan, one past an option's bounds, and one whose runtime operation the rule does not name; the fixture's
    // last failure is its first.
    const cases: [unknown, GuardCode][] = [
      [undefined, 'plan_incomplete'],
      [draft({ params: { hours: 2 } }), 'invalid_input'],
      [draft({ type: 'runtime_op', op: 'shed', target: 'mail-hero' }), 'op_not_allowed'],
    ];
    for (const [plan, refusal] of cases) {
      const h = await ready();
      const item = await approvedFix(h);
      const before = planOf(item);
      const listed = await h.guard.fixList('ops', FIX);
      const lock = listed.ok ? listed.fixes[0]?.lock : undefined;
      if (lock === undefined) throw new Error('no lock');
      const report = (result: 'merged' | 'ci_failed' | 'failed', now: number) =>
        h.guard.fixReport(
          'ops',
          {
            lock_id: lock.lock_id,
            token: lock.token,
            item_id: item.id,
            etag: fresh(h, item.number).etag,
            result,
            ...(plan === undefined ? {} : { plan }),
          },
          now,
        );
      // A run that gives up needs a new diagnosis Home takes: nothing changes.
      expect(code(await report('failed', FIX + MINUTE))).toBe(refusal);
      expect(fresh(h, item.number).state).toBe('approved_pending_fix');
      expect(await report('ci_failed', FIX + 2 * MINUTE)).toMatchObject({
        ok: true,
        ci_failures: 1,
        plan_kept: true,
        item: { state: 'needs_owner' },
      });
      const after = fresh(h, item.number);
      expect([after.approved, after.plan]).toEqual([null, before]);
      expect(h.readRows('SELECT * FROM ops_fix_locks')).toEqual([]);
      expect(
        audit(h)
          .slice(-3)
          .map((row) => [row.op, row.result]),
      ).toEqual([
        ['fix_failed', refusal],
        ['fix_failed', 'ok'],
        ['ci_failed', 'ok'],
      ]);
      // Never handed out again as a fix: it waits for the owner, so a run may only explain it; the old lock reports
      // nothing more.
      const waiting = await h.guard.fixList('ops', FIX + DAY);
      expect(waiting.ok && [waiting.fixes, waiting.explain.map((entry) => entry.item.id)]).toEqual([[], [item.id]]);
      expect(code(await report('merged', FIX + 3 * MINUTE))).toBe('lock_invalid');
      // The owner may approve the plan again: its count starts over.
      const { plan_id, fingerprint } = before.recommendation;
      expect(code(await approve(h, after, plan_id, fingerprint, 2, FIX + 2 * HOUR))).toBe('ok');
      // The next day's run takes it (that day's explanation lock held it until it ended).
      const again = await h.guard.fixList('ops', FIX + 2 * DAY);
      expect(again.ok && again.fixes.map((fix) => fix.item.id)).toEqual([item.id]);
      expect(h.readRows('SELECT ci_failures FROM ops_fix_locks')).toEqual([{ ci_failures: 0 }]);
    }
  });
});

describe("Home's approval of code changes by the policy", () => {
  const auto =
    (attempts = 1) =>
    (value: JsonObject) => {
      at(policyOf(value), 'fix_run').auto_approve = true;
      at(policyOf(value), 'attempts').max_per_item_rule = attempts;
    };
  const capacity = (h: Harness, n = 1) =>
    newItem(h, 'synthetic_capacity', { object: `fix-${String(n)}`, metrics: { percent: 99 } });
  const lockOf = async (h: Harness, now: number) => {
    const listed = await h.guard.fixList('ops', now);
    const fix = listed.ok ? listed.fixes[0] : undefined;
    if (fix === undefined) throw new Error('no lock');
    return fix.lock;
  };

  it("sends an escalated code change straight to the fix runs, as an approval of Home's own", async () => {
    const h = await ready(auto());
    const lease = await checkIn(h);
    const item = await escalate(h, lease, capacity(h), draft(), 'R-mail-hero-43');
    expect(item.state).toBe('approved_pending_fix');
    expect(item.approved).toMatchObject({
      plan_id: planOf(item).recommendation.plan_id,
      fingerprint: planOf(item).recommendation.fingerprint,
      type: 'code_change',
      by: 'policy',
    });
    expect(
      audit(h)
        .filter((row) => ['escalate', 'auto_approve'].includes(row.op))
        .map((row) => [row.op, row.via, row.rule_id, row.result]),
    ).toEqual([
      ['escalate', 'ops', 'R-mail-hero-43', 'ok'],
      ['auto_approve', 'home', 'R-mail-hero-43', 'ok'],
    ]);
    await end(h, lease, ROUND + 2 * MINUTE);
    const listed = await h.guard.fixList('ops', FIX);
    expect(listed.ok && listed.fixes.map((fix) => [fix.item.id, fix.approved.scope])).toEqual([[item.id, FIX_SCOPE]]);
  });

  it("leaves the owner an option that is no recommended code change, a security item's, a guarded path's, and every item without the policy's word", async () => {
    const h = await ready(auto());
    const lease = await checkIn(h);
    // The recommendation decides: a code change offered only as an alternative is never picked by Home.
    const ownerOnly = await escalate(
      h,
      lease,
      capacity(h, 1),
      draft({ type: 'owner_only', summary: text('Synthetic: free space.') }, [{}]),
      'R-mail-hero-43',
    );
    expect(ownerOnly.state).toBe('needs_owner');
    const gap = await escalate(
      h,
      lease,
      newItem(h, 'synthetic_gap', { app: 'dashboard' }),
      draft({ target: 'dashboard' }),
      'R-home-42',
    );
    expect(gap.state).toBe('needs_owner');
    const guarded = await escalate(
      h,
      lease,
      capacity(h, 2),
      draft({ scope: ['synthetic/app/step.ts', 'synthetic/guarded/deep/step.ts'] }),
      'R-mail-hero-43',
    );
    expect(guarded.state).toBe('needs_owner');
    const off = await ready();
    const offLease = await checkIn(off);
    expect((await escalate(off, offLease, capacity(off), draft(), 'R-mail-hero-43')).state).toBe('needs_owner');
    expect(audit(h).filter((row) => row.op === 'auto_approve')).toEqual([]);
    expect(audit(off).filter((row) => row.op === 'auto_approve')).toEqual([]);
  });

  it('approves again at a fix run what a run gave back, at most the attempts allow per item, then leaves it to the owner', async () => {
    const h = await ready(auto(2));
    const lease = await checkIn(h);
    const item = await escalate(h, lease, capacity(h), draft(), 'R-mail-hero-43');
    await end(h, lease, ROUND + 2 * MINUTE);
    const giveUp = async (now: number) => {
      const lock = await lockOf(h, now);
      const outcome = await h.guard.fixReport(
        'ops',
        {
          lock_id: lock.lock_id,
          token: lock.token,
          item_id: item.id,
          etag: fresh(h, item.number).etag,
          result: 'failed',
          plan: draft({ summary: text('Synthetic: change the other step.') }),
        },
        now + MINUTE,
      );
      expect(outcome).toMatchObject({ ok: true, item: { state: 'needs_owner' } });
    };
    await giveUp(FIX);
    // Outside a fix-run window nothing is approved; the next run's list approves it again and hands it out.
    expect(code(await h.guard.fixList('ops', FIX + 6 * HOUR))).toBe('out_of_window');
    expect(fresh(h, item.number).state).toBe('needs_owner');
    await giveUp(FIX + DAY);
    // Two approvals in the attempts' window: the third stays with the owner, and a run may only explain it.
    const waiting = await h.guard.fixList('ops', FIX + 2 * DAY);
    expect(waiting.ok && [waiting.fixes, waiting.explain.map((entry) => entry.item.id)]).toEqual([[], [item.id]]);
    expect(fresh(h, item.number)).toMatchObject({ state: 'needs_owner', approved: null });
    expect(audit(h).filter((row) => row.op === 'auto_approve' && row.result === 'ok')).toHaveLength(2);
  });

  it('sets an explained item aside for its days, with its reason and pull request in the audit, and frees the lock', async () => {
    const h = await ready(auto());
    const lease = await checkIn(h);
    const item = await escalate(h, lease, capacity(h), draft(), 'R-mail-hero-43');
    await end(h, lease, ROUND + 2 * MINUTE);
    const lock = await lockOf(h, FIX);
    const report = (fields: Record<string, unknown>) =>
      h.guard.fixReport(
        'ops',
        {
          lock_id: lock.lock_id,
          token: lock.token,
          item_id: item.id,
          etag: fresh(h, item.number).etag,
          result: 'explained',
          ...fields,
        } as never,
        FIX + MINUTE,
      );
    for (const fields of [
      {},
      { reason: 'dev_change' },
      { reason: 'not_a_reason', days: 2 },
      { reason: 'dev_change', days: 0 },
      { reason: 'dev_change', days: 7 },
      { reason: 'dev_change', days: 2, pull_request: 0 },
    ]) {
      expect(code(await report(fields)), JSON.stringify(fields)).toBe('invalid_input');
    }
    expect(fresh(h, item.number).state).toBe('approved_pending_fix');
    const explained = await report({ reason: 'dev_change', days: 2, pull_request: 433 });
    expect(explained).toMatchObject({ ok: true, item: { state: 'harmless' } });
    expect(fresh(h, item.number)).toMatchObject({
      state: 'harmless',
      reason: 'dev_change',
      harmless_until: FIX + MINUTE + 2 * DAY,
    });
    expect(
      audit(h)
        .filter((row) => row.op === 'fix_explained' && row.result === 'ok')
        .map((row) => JSON.parse(row.params) as unknown),
    ).toEqual([{ reason: 'dev_change', until: FIX + MINUTE + 2 * DAY, pull_request: 433 }]);
    expect(h.readRows('SELECT * FROM ops_fix_locks')).toEqual([]);
    expect(code(await report({ reason: 'dev_change', days: 2 }))).toBe('lock_invalid');
  });
});

describe('the explanations of items Home may not approve itself', () => {
  const auto = (value: JsonObject) => {
    at(policyOf(value), 'fix_run').auto_approve = true;
  };
  const capacity = (h: Harness, n: number) =>
    newItem(h, 'synthetic_capacity', { object: `fix-${String(n)}`, metrics: { percent: 99 } });
  const GUARDED = ['synthetic/guarded/deep/step.ts'];

  it("hands a fix run the items waiting for the owner, never a security item's or a recovered one's, at most once a day, taking none of the day's merges", async () => {
    const h = await ready(auto);
    const lease = await checkIn(h);
    // Home approves the first itself; the guarded path's change and the owner-only option wait for the owner.
    const fix = await escalate(h, lease, capacity(h, 1), draft(), 'R-mail-hero-43');
    const guarded = await escalate(h, lease, capacity(h, 2), draft({ scope: GUARDED }), 'R-mail-hero-43');
    const ownerOnly = await escalate(
      h,
      lease,
      capacity(h, 3),
      draft({ type: 'owner_only', summary: text('Synthetic: free space.') }),
      'R-mail-hero-43',
    );
    const gap = await escalate(
      h,
      lease,
      newItem(h, 'synthetic_gap', { app: 'dashboard' }),
      draft({ target: 'dashboard' }),
      'R-home-42',
    );
    await end(h, lease, ROUND + 2 * MINUTE);
    expect([fix.state, guarded.state, ownerOnly.state, gap.state]).toEqual([
      'approved_pending_fix',
      'needs_owner',
      'needs_owner',
      'needs_owner',
    ]);
    // Out of the window nothing is handed out.
    expect(code(await h.guard.fixList('ops', FIX - 3 * MINUTE))).toBe('out_of_window');
    const listed = await h.guard.fixList('ops', FIX);
    if (!listed.ok) throw new Error('refused');
    // The day's one merge goes to the approved fix; the explanations take none of it.
    expect(listed.fixes.map((entry) => entry.item.id)).toEqual([fix.id]);
    expect(listed.explain.map((entry) => [entry.item.id, entry.app, entry.code])).toEqual([
      [guarded.id, 'mail-hero', 'synthetic_capacity'],
      [ownerOnly.id, 'mail-hero', 'synthetic_capacity'],
    ]);
    expect(listed.explain[0]).toMatchObject({
      opened_at: guarded.opened_at,
      conclusion: planOf(guarded).conclusion,
      root_cause: planOf(guarded).root_cause,
      recommendation: planOf(guarded).recommendation.summary,
      lock: { expires_at: FIX + 95 * MINUTE },
    });
    expect(
      audit(h)
        .filter((row) => row.op === 'explain_lock')
        .map((row) => [row.item, row.result]),
    ).toEqual([
      [guarded.number, 'ok'],
      [ownerOnly.number, 'ok'],
    ]);
    // Locked, then looked at today: not again until a day after the look.
    expect(await h.guard.fixList('ops', FIX + MINUTE)).toEqual({ ok: true, fixes: [], explain: [] });
    expect(await h.guard.fixList('ops', FIX + 3 * HOUR)).toMatchObject({ ok: false, code: 'out_of_window' });
    const tomorrow = await h.guard.fixList('ops', FIX + DAY);
    expect(tomorrow.ok && tomorrow.explain.map((entry) => entry.item.id)).toEqual([guarded.id, ownerOnly.id]);
    // One whose condition went away waits only for Home to close it.
    h.store.storage.sql.exec("UPDATE ops_items SET active = 0, object = '' WHERE number = ?", guarded.number);
    const after = await h.guard.fixList('ops', FIX + 2 * DAY);
    expect(after.ok && after.explain.map((entry) => entry.item.id)).toEqual([ownerOnly.id]);
  });

  it('takes only an explanation under an explanation lock, for an item still waiting for the owner, and frees the lock', async () => {
    const h = await ready(auto);
    const lease = await checkIn(h);
    const item = await escalate(h, lease, capacity(h, 1), draft({ scope: GUARDED }), 'R-mail-hero-43');
    await end(h, lease, ROUND + 2 * MINUTE);
    const listed = await h.guard.fixList('ops', FIX);
    const lock = listed.ok ? listed.explain[0]?.lock : undefined;
    if (lock === undefined) throw new Error('no lock');
    const report = (fields: Record<string, unknown>) =>
      h.guard.fixReport(
        'ops',
        {
          lock_id: lock.lock_id,
          token: lock.token,
          item_id: item.id,
          etag: fresh(h, item.number).etag,
          ...fields,
        } as never,
        FIX + MINUTE,
      );
    for (const fields of [
      { result: 'merged', commit: 'a'.repeat(40) },
      { result: 'ci_failed' },
      { result: 'failed', plan: draft() },
    ]) {
      expect(code(await report(fields)), JSON.stringify(fields)).toBe('lock_invalid');
    }
    expect(fresh(h, item.number).state).toBe('needs_owner');
    expect(await report({ result: 'explained', reason: 'handed_off', days: 3, pull_request: 537 })).toMatchObject({
      ok: true,
      item: { state: 'harmless' },
    });
    expect(fresh(h, item.number)).toMatchObject({
      state: 'harmless',
      reason: 'handed_off',
      harmless_until: FIX + MINUTE + 3 * DAY,
      approved: null,
    });
    expect(h.readRows('SELECT * FROM ops_fix_locks')).toEqual([]);
    expect(code(await report({ result: 'explained', reason: 'dev_change', days: 1 }))).toBe('lock_invalid');
  });

  it('refuses an explanation once the owner approved the item, and hands the approval out when the lock ends', async () => {
    const h = await ready();
    const lease = await checkIn(h);
    const item = await escalate(h, lease, capacity(h, 1), draft(), 'R-mail-hero-43');
    await end(h, lease, ROUND + 2 * MINUTE);
    const listed = await h.guard.fixList('ops', FIX);
    const lock = listed.ok ? listed.explain[0]?.lock : undefined;
    if (lock === undefined) throw new Error('no lock');
    const { plan_id, fingerprint } = planOf(item).recommendation;
    expect(code(await approve(h, item, plan_id, fingerprint, 1, FIX + MINUTE))).toBe('ok');
    const explained = await h.guard.fixReport(
      'ops',
      {
        lock_id: lock.lock_id,
        token: lock.token,
        item_id: item.id,
        etag: fresh(h, item.number).etag,
        result: 'explained',
        reason: 'dev_change',
        days: 1,
      },
      FIX + 2 * MINUTE,
    );
    expect(code(explained)).toBe('lock_invalid');
    expect(fresh(h, item.number).state).toBe('approved_pending_fix');
    // The explanation lock holds the item until it ends; then the approved fix is handed out.
    expect(await h.guard.fixList('ops', FIX + 3 * MINUTE)).toEqual({ ok: true, fixes: [], explain: [] });
    const next = await h.guard.fixList('ops', FIX + DAY);
    expect(next.ok && next.fixes.map((entry) => entry.item.id)).toEqual([item.id]);
  });
});

// ---- 4.2 #3, #4: item and rule -------------------------------------------------------------------------------

describe('the rule that applies to the item', () => {
  it("runs the t1_op rule's operation on the item and waits for its verification", async () => {
    const h = await ready();
    const lease = await checkIn(h);
    const item = newItem(h, 'synthetic_backup_late');
    const outcome = await run(h, lease, item, 'R-mail-hero-41', 'backup_now');
    expect(outcome).toMatchObject({ ok: true, kind: 'run', item: { id: item.id, state: 'fixed_pending_verify' } });
    const ledger = h.readRows(
      'SELECT via, lease_id, item, rule_id, kind, app, op, tier, undo, target, until, state FROM ops_runs',
    );
    expect(ledger).toEqual([
      {
        via: 'ops',
        lease_id: lease.lease_id,
        item: item.number,
        rule_id: 'R-mail-hero-41',
        kind: 'run',
        app: 'mail-hero',
        op: 'backup_now',
        tier: 'T1',
        undo: 'idempotent',
        target: null,
        until: null,
        state: 'queued',
      },
    ]);
    const after = fresh(h, item.number);
    expect(after.attempts).toEqual([ROUND + MINUTE]);
    // Mail Hero's declaration expects backup_active while the run lasts: the run's (the queue moves its time to the run's end).
    const runId = h.readRows<{ run_id: string }>('SELECT run_id FROM ops_runs')[0]?.run_id;
    expect(after.expects).toEqual([
      { app: 'mail-hero', code: 'backup_active', until: ROUND + MINUTE + DAY, run_id: runId },
    ]);
    expect(h.readRows('SELECT next_at, baseline FROM ops_runs')).toEqual([{ next_at: ROUND + MINUTE, baseline: '{}' }]);
    expect(
      audit(h)
        .slice(-3)
        .map((row) => [row.op, row.result, row.rule_id]),
    ).toEqual([
      ['backup_now', 'ok', 'R-mail-hero-41'],
      ['start', 'ok', 'R-mail-hero-41'],
      ['fixed', 'ok', 'R-mail-hero-41'],
    ]);
  });

  it("lists the item's runs with their verification, which waits until Home read the condition again after the run", async () => {
    const h = await ready();
    const lease = await checkIn(h);
    const item = newItem(h, 'synthetic_backup_late', { metrics: { age_hours: 80 } });
    expect(code(await run(h, lease, item, 'R-mail-hero-41', 'backup_now'))).toBe('ok');
    const runId = h.readRows<{ run_id: string }>('SELECT run_id FROM ops_runs')[0]?.run_id ?? '';
    expect(h.readRows('SELECT baseline FROM ops_runs')).toEqual([{ baseline: '{"age_hours":80}' }]);
    const runs = (now: number) => {
      const view = h.guard.agentItem('ops', item.id, now);
      if (!view.ok) throw new Error(view.code);
      return view.runs.map((entry) => [entry.run_id, entry.app, entry.op, entry.state, entry.verify]);
    };
    expect(runs(ROUND + 2 * MINUTE)).toEqual([[runId, 'mail-hero', 'backup_now', 'queued', 'pending']]);
    const next = await checkIn(h, NEXT_ROUND);
    const verify = async (kind: 'verified' | 'verify_failed', now: number) => {
      const current = fresh(h, item.number);
      return code(
        await h.guard.update('ops', { ...next, item_id: current.id, etag: current.etag, event: { kind } }, now),
      );
    };
    // Not ended: neither verdict is taken.
    expect(await verify('verify_failed', NEXT_ROUND + MINUTE)).toBe('verify_pending');
    expect(await verify('verified', NEXT_ROUND + MINUTE)).toBe('verify_pending');
    // Ended (as the queue writes it), but Home has not read the condition since.
    h.guard.ledger.dispatch(runId, {
      state: 'succeeded',
      next_at: null,
      calls: 2,
      sends: 1,
      code: null,
      started_at: ROUND + 2 * MINUTE,
      finished_at: ROUND + 20 * MINUTE,
      effect_until: null,
      counters: { files: 3 },
    });
    expect(runs(NEXT_ROUND + MINUTE)).toEqual([[runId, 'mail-hero', 'backup_now', 'succeeded', 'pending']]);
    h.docs.putDoc(
      'meta',
      { last_tick_at: ROUND + 30 * MINUTE, last_tick_scheduled: ROUND + 30 * MINUTE, last_refresh_at: null },
      ROUND + 30 * MINUTE,
    );
    expect(runs(NEXT_ROUND + MINUTE)).toEqual([[runId, 'mail-hero', 'backup_now', 'succeeded', 'pending']]);
    // A tick after the end and Mail Hero's status after it: the condition is still present.
    h.docs.putDoc(
      'status:mail-hero',
      {
        checked_at: ROUND + 30 * MINUTE,
        ok: true,
        error: null,
        consecutive_failures: 0,
        status: null,
        status_at: ROUND + 30 * MINUTE,
      },
      ROUND + 30 * MINUTE,
    );
    expect(runs(NEXT_ROUND + MINUTE)).toEqual([[runId, 'mail-hero', 'backup_now', 'succeeded', 'failed']]);
    expect(await verify('verified', NEXT_ROUND + MINUTE)).toBe('condition_present');
    // Gone: verified.
    h.items.update(fresh(h, item.number), { active: false });
    expect(runs(NEXT_ROUND + 2 * MINUTE)).toEqual([[runId, 'mail-hero', 'backup_now', 'succeeded', 'passed']]);
    expect(await verify('verified', NEXT_ROUND + 2 * MINUTE)).toBe('ok');
    const view = h.guard.agentItem('ops', item.id, NEXT_ROUND + 3 * MINUTE);
    expect(view.ok && view.runs[0]).toMatchObject({
      code: null,
      finished_at: ROUND + 20 * MINUTE,
      effect_until: null,
      counters: { files: 3 },
    });
  });

  it('judges a run that failed, was refused or lost as failed at once, and lets the verification fail', async () => {
    for (const state of ['failed', 'refused', 'lost'] as const) {
      const h = await ready();
      const lease = await checkIn(h);
      const item = newItem(h, 'synthetic_backup_late');
      await run(h, lease, item, 'R-mail-hero-41', 'backup_now');
      const runId = h.readRows<{ run_id: string }>('SELECT run_id FROM ops_runs')[0]?.run_id ?? '';
      h.guard.ledger.dispatch(runId, {
        state,
        next_at: null,
        calls: 1,
        sends: 1,
        code: 'busy',
        started_at: null,
        finished_at: ROUND + 2 * MINUTE,
        effect_until: null,
        counters: {},
      });
      const view = h.guard.agentItem('ops', item.id, ROUND + 3 * MINUTE);
      expect(view.ok && view.runs.map((entry) => [entry.state, entry.code, entry.verify]), state).toEqual([
        [state, 'busy', 'run_failed'],
      ]);
      const next = await checkIn(h, NEXT_ROUND);
      const current = fresh(h, item.number);
      expect(
        code(
          await h.guard.update(
            'ops',
            { ...next, item_id: current.id, etag: current.etag, event: { kind: 'verify_failed' } },
            NEXT_ROUND + MINUTE,
          ),
        ),
        state,
      ).toBe('ok');
      closeStores();
    }
  });

  it("judges an unreachable app's item again on a failed status read after its run, any other item of the app only on a successful one", async () => {
    const h = await ready((value) => {
      listAt(value, 'rules').push({
        app: 'mail-hero',
        disposition: {
          kind: 't1_op',
          max_attempts: 1,
          op: 'backup_now',
          then: { hint: 'Synthetic: read the binding.', plan: 'code_change' },
          verify: { expect: 'cleared' },
        },
        id: 'R-mail-hero-49',
        security: false,
        signals: ['app_unreachable'],
        source: 'mail-hero',
      });
    });
    const lease = await checkIn(h);
    const unreachable = newItem(h, 'app_unreachable', { severity: 'critical' });
    const late = newItem(h, 'synthetic_backup_late');
    expect(code(await run(h, lease, unreachable, 'R-mail-hero-49', 'backup_now'))).toBe('ok');
    expect(code(await run(h, lease, late, 'R-mail-hero-41', 'backup_now'))).toBe('ok');
    const end = ROUND + 20 * MINUTE;
    for (const { run_id } of h.readRows<{ run_id: string }>('SELECT run_id FROM ops_runs')) {
      h.guard.ledger.dispatch(run_id, {
        state: 'succeeded',
        next_at: null,
        calls: 1,
        sends: 1,
        code: null,
        started_at: end,
        finished_at: end,
        effect_until: null,
        counters: {},
      });
    }
    // Mail Hero's last good status is older than the runs, and every read since failed.
    const reads = (checked: number) => {
      h.docs.putDoc('meta', { last_tick_at: checked, last_tick_scheduled: checked, last_refresh_at: null }, checked);
      h.docs.putDoc(
        'status:mail-hero',
        {
          checked_at: checked,
          ok: false,
          error: 'unavailable',
          consecutive_failures: 3,
          status: null,
          status_at: ROUND - HOUR,
        },
        checked,
      );
    };
    const verdict = (item: Item): unknown => {
      const view = h.guard.agentItem('ops', item.id, NEXT_ROUND);
      if (!view.ok) throw new Error(view.code);
      return view.runs[0]?.verify;
    };
    // A failed read at the runs' end is not after it.
    reads(end);
    expect([verdict(unreachable), verdict(late)]).toEqual(['pending', 'pending']);
    // A failed read after it judges the app's reachability again, still unreachable; the late backup comes from a status it has not read since.
    reads(end + 30 * MINUTE);
    expect([verdict(unreachable), verdict(late)]).toEqual(['failed', 'pending']);
    const next = await checkIn(h, NEXT_ROUND);
    const failed = async (item: Item) => {
      const current = fresh(h, item.number);
      return code(
        await h.guard.update(
          'ops',
          { ...next, item_id: current.id, etag: current.etag, event: { kind: 'verify_failed' } },
          NEXT_ROUND + MINUTE,
        ),
      );
    };
    // So the unreachable app's item is not held in its verification: it goes back for another attempt or the rule's plan.
    expect(await failed(unreachable)).toBe('ok');
    expect(fresh(h, unreachable.number).state).toBe('in_progress');
    expect(await failed(late)).toBe('verify_pending');
  });

  it("takes a timed operation's end from the rule, within the operation's bound, and acts on the item's own object", async () => {
    const h = await ready();
    const lease = await checkIn(h);
    const load = newItem(h, 'synthetic_load');
    expect(code(await run(h, lease, load, 'R-mail-hero-44', 'shed'))).toBe('ok');
    const retry = newItem(h, 'synthetic_plan_fail', { object: 'plan-7' });
    expect(code(await run(h, lease, retry, 'R-mail-hero-46', 'synthetic_retry'))).toBe('ok');
    expect(h.readRows('SELECT op, target, until FROM ops_runs ORDER BY at, op')).toEqual([
      { op: 'shed', target: null, until: ROUND + MINUTE + 5 * HOUR },
      { op: 'synthetic_retry', target: 'plan-7', until: null },
    ]);
    expect(fresh(h, load.number).expects.map((entry) => [entry.app, entry.code])).toEqual([
      ['mail-hero', 'guard_shed'],
      ['dashboard', 'guard_shed'],
    ]);
  });

  it('refuses another rule, another operation and a harmless rule', async () => {
    const h = await ready();
    const lease = await checkIn(h);
    const item = newItem(h, 'synthetic_backup_late');
    expect(code(await run(h, lease, item, 'R-mail-hero-44', 'backup_now'))).toBe('rule_mismatch');
    expect(code(await run(h, lease, item, 'R-mail-hero-41', 'shed'))).toBe('rule_mismatch');
    const capacity = newItem(h, 'synthetic_capacity', { metrics: { percent: 50, ratio: 1 } });
    expect(code(await run(h, lease, capacity, 'R-mail-hero-42', 'backup_now'))).toBe('rule_mismatch');
    expect(h.readRows('SELECT * FROM ops_runs')).toEqual([]);
  });

  it("submits a t2_proposal rule's proposal with the rule's operation, target and end, and the item needs the owner", async () => {
    const h = await ready();
    const lease = await checkIn(h);
    const item = newItem(h, 'synthetic_stuck');
    expect(code(await run(h, lease, item, 'R-mail-hero-45', 'synthetic_pause'))).toBe('plan_incomplete');
    // Whatever the agent wrote there, the recommendation is the rule's.
    const outcome = await run(
      h,
      lease,
      item,
      'R-mail-hero-45',
      'synthetic_pause',
      ROUND + MINUTE,
      draft({ type: 'runtime_op', op: 'shed', target: 'todofy', params: { hours: 19 } }),
    );
    expect(outcome).toMatchObject({ ok: true, kind: 'proposal', item: { state: 'needs_owner' } });
    const recommendation = planOf(fresh(h, item.number)).recommendation;
    expect(recommendation).toMatchObject({
      type: 'runtime_op',
      op: 'synthetic_pause',
      target: 'mail-hero',
      params: { hours: 6 },
      version: 1,
    });
    expect(h.readRows('SELECT kind, state, until FROM ops_runs')).toEqual([
      { kind: 'proposal', state: 'proposed', until: null },
    ]);
  });

  it("takes a plan naming a t2_proposal rule's operation as that rule's proposal, whichever write carries it", async () => {
    const h = await ready();
    const lease = await checkIn(h);
    const pause = (params: JsonObject): JsonObject => ({
      type: 'runtime_op',
      op: 'synthetic_pause',
      target: 'mail-hero',
      params,
    });
    // ops_run's alternatives keep within the rule's hours (6 in the fixture) as its recommendation does.
    const other = newItem(h, 'synthetic_stuck', { object: 'other' });
    expect(
      code(
        await run(
          h,
          lease,
          other,
          'R-mail-hero-45',
          'synthetic_pause',
          ROUND + MINUTE,
          draft({}, [pause({ hours: 20 })]),
        ),
      ),
    ).toBe('invalid_input');
    const item = newItem(h, 'synthetic_stuck');
    expect(
      code(
        await h.guard.update(
          'ops',
          { ...lease, item_id: item.id, etag: item.etag, event: { kind: 'start' } },
          ROUND + MINUTE,
        ),
      ),
    ).toBe('ok');
    const escalate = async (plan: unknown, now: number, round = lease) => {
      const current = fresh(h, item.number);
      return code(
        await h.guard.update(
          'ops',
          {
            ...round,
            item_id: current.id,
            etag: current.etag,
            rule_id: 'R-mail-hero-45',
            event: { kind: 'escalate', plan },
          },
          now,
        ),
      );
    };
    // Through ops_item_update: within the rule's hours, and an attempt of the rule and an operation of the round.
    expect(await escalate(draft(pause({ hours: 20 })), ROUND + MINUTE)).toBe('invalid_input');
    expect(await escalate(draft(pause({})), ROUND + MINUTE)).toBe('ok');
    expect(h.readRows('SELECT kind, rule_id, lease_id, state FROM ops_runs')).toEqual([
      { kind: 'proposal', rule_id: 'R-mail-hero-45', lease_id: lease.lease_id, state: 'proposed' },
    ]);
    await end(h, lease, ROUND + 2 * MINUTE);
    // Approved without hours, it runs for the rule's, never the operation's bound.
    const { plan_id, fingerprint } = planOf(fresh(h, item.number)).recommendation;
    expect(await approve(h, item, plan_id, fingerprint, 1)).toMatchObject({ ok: true, item: { state: 'in_progress' } });
    expect(h.readRows("SELECT until FROM ops_runs WHERE kind = 'run'")).toEqual([{ until: ROUND + HOUR + 6 * HOUR }]);
    // Its one attempt is used: neither write proposes it again.
    const next = await checkIn(h, NEXT_ROUND);
    expect(await escalate(draft(pause({ hours: 3 })), NEXT_ROUND + MINUTE, next)).toBe('attempts_exhausted');
    expect(
      code(
        await run(h, next, fresh(h, item.number), 'R-mail-hero-45', 'synthetic_pause', NEXT_ROUND + MINUTE, draft()),
      ),
    ).toBe('attempts_exhausted');
  });

  it("counts a plan naming a t2_proposal rule's operation towards the round's cap", async () => {
    const h = await ready((value) => {
      at(policyOf(value), 'agent_caps').ops_per_round = 1;
    });
    const lease = await checkIn(h);
    expect(code(await run(h, lease, newItem(h, 'synthetic_backup_late'), 'R-mail-hero-41', 'backup_now'))).toBe('ok');
    const item = newItem(h, 'synthetic_stuck');
    expect(
      code(
        await h.guard.update(
          'ops',
          { ...lease, item_id: item.id, etag: item.etag, event: { kind: 'start' } },
          ROUND + MINUTE,
        ),
      ),
    ).toBe('ok');
    const current = fresh(h, item.number);
    expect(
      code(
        await h.guard.update(
          'ops',
          {
            ...lease,
            item_id: current.id,
            etag: current.etag,
            rule_id: 'R-mail-hero-45',
            event: {
              kind: 'escalate',
              plan: draft({ type: 'runtime_op', op: 'synthetic_pause', target: 'mail-hero', params: {} }),
            },
          },
          ROUND + 2 * MINUTE,
        ),
      ),
    ).toBe('cap_exhausted');
    expect(fresh(h, item.number).state).toBe('in_progress');
  });

  it("lets a plan recommend only the runtime operations its rule names, Home's for any app's item included", async () => {
    const h = await ready();
    const lease = await checkIn(h);
    const slow = newItem(h, 'synthetic_slow');
    const start = async (item: Item) => {
      expect(
        code(
          await h.guard.update(
            'ops',
            { ...lease, item_id: item.id, etag: item.etag, event: { kind: 'start' } },
            ROUND + MINUTE,
          ),
        ),
      ).toBe('ok');
      return fresh(h, item.number);
    };
    const update = async (item: Item, plan: unknown, rule: string) =>
      code(
        await h.guard.update(
          'ops',
          { ...lease, item_id: item.id, etag: item.etag, rule_id: rule, event: { kind: 'escalate', plan } },
          ROUND + MINUTE,
        ),
      );
    const started = await start(slow);
    expect(
      await update(started, draft({ type: 'runtime_op', op: 'backup_now', target: 'mail-hero' }), 'R-mail-hero-47'),
    ).toBe('op_not_allowed');
    expect(
      await update(started, draft({ type: 'runtime_op', op: 'synthetic_pause', target: 'todofy' }), 'R-mail-hero-47'),
    ).toBe('target_mismatch');
    expect(
      await update(
        started,
        draft({ type: 'runtime_op', op: 'synthetic_pause', target: 'mail-hero', params: { hours: 21 } }),
        'R-mail-hero-47',
      ),
    ).toBe('invalid_input');
    expect(await update(started, draft({ params: { hours: 2 } }), 'R-mail-hero-47')).toBe('invalid_input');
    expect(
      await update(
        started,
        draft({ type: 'runtime_op', op: 'synthetic_pause', target: 'mail-hero', params: { hours: 20 } }),
        'R-mail-hero-47',
      ),
    ).toBe('ok');
    // The any-app rule of Home names Home's own operation: its target is Home's, not the item's app.
    const drift = await start(newItem(h, 'synthetic_drift'));
    expect(
      await update(drift, draft({ type: 'runtime_op', op: 'synthetic_switch', target: 'mail-hero' }), 'R-home-44'),
    ).toBe('op_not_allowed');
    expect(
      await update(drift, draft({ type: 'runtime_op', op: 'synthetic_switch', target: 'dashboard' }), 'R-home-44'),
    ).toBe('ok');
  });

  it('gives plan ids, versions and fingerprints itself, never the caller', async () => {
    const h = await ready();
    const lease = await checkIn(h);
    const item = newItem(h, 'synthetic_capacity', { metrics: { percent: 99 } });
    const started = await h.guard.update(
      'ops',
      { ...lease, item_id: item.id, etag: item.etag, event: { kind: 'start' } },
      ROUND + MINUTE,
    );
    expect(code(started)).toBe('ok');
    const own = {
      ...draft(),
      recommendation: {
        ...(draft().recommendation as JsonObject),
        plan_id: 'p-mine',
        version: 9,
        fingerprint: 'f'.repeat(32),
      },
    };
    const current = fresh(h, item.number);
    expect(
      code(
        await h.guard.update(
          'ops',
          {
            ...lease,
            item_id: current.id,
            etag: current.etag,
            rule_id: 'R-mail-hero-43',
            event: { kind: 'escalate', plan: own },
          },
          ROUND + MINUTE,
        ),
      ),
    ).toBe('plan_incomplete');
    // A code change that names no file is not a plan either.
    expect(
      code(
        await h.guard.update(
          'ops',
          {
            ...lease,
            item_id: current.id,
            etag: current.etag,
            rule_id: 'R-mail-hero-43',
            event: { kind: 'escalate', plan: draft({ scope: [] }) },
          },
          ROUND + MINUTE,
        ),
      ),
    ).toBe('plan_incomplete');
    const escalated = await escalate(h, lease, current, draft({}, [{ type: 'owner_only' }]), 'R-mail-hero-43');
    const plan = planOf(escalated);
    expect(plan.recommendation.plan_id).toMatch(/^p-[0-9a-f-]{36}$/);
    expect([plan.recommendation.version, plan.alternatives[0]?.version]).toEqual([1, 1]);
    expect(plan.recommendation.fingerprint).toBe(await fingerprintOf(plan.recommendation, escalated.signature));
  });

  it("answers an owner's question with a diagnosis and plans only", async () => {
    const h = await ready();
    const asked = await h.guard.command(
      'ops_owner',
      { request_id: request(1), command: { kind: 'owner_question', app: 'mail-hero', note: '查一下为什么备份这么大' } },
      ROUND,
    );
    if (!asked.ok || asked.item === undefined) throw new Error('refused');
    const question = fresh(h, Number(asked.item.id.slice(2)));
    expect(question).toMatchObject({
      app: 'mail-hero',
      code: 'owner_question',
      object: request(1),
      severity: 'info',
      active: false,
      owner_note: { text: '查一下为什么备份这么大', relayed: true },
    });
    const lease = await checkIn(h);
    expect(code(await run(h, lease, question, 'R-mail-hero-41', 'backup_now'))).toBe('owner_question');
    expect(
      code(
        await h.guard.update(
          'ops',
          { ...lease, item_id: question.id, etag: question.etag, event: { kind: 'harmless', reason: 'synthetic' } },
          ROUND + MINUTE,
        ),
      ),
    ).toBe('owner_question');
    // Its plan may name a T2 operation of its app; approving that is Home's.
    const planned = await escalate(
      h,
      lease,
      question,
      draft({ type: 'runtime_op', op: 'synthetic_pause', target: 'mail-hero' }),
    );
    await end(h, lease, ROUND + 2 * MINUTE);
    const { plan_id, fingerprint } = planOf(planned).recommendation;
    expect(await approve(h, planned, plan_id, fingerprint, 2)).toEqual({
      ok: false,
      code: 'home_only',
      home_path: HOME_PATH,
    });
  });

  it("marks an item fixed only after the owner's approved operation", async () => {
    const h = await ready();
    const lease = await checkIn(h);
    const item = await escalate(
      h,
      lease,
      newItem(h, 'synthetic_slow'),
      draft({ type: 'runtime_op', op: 'synthetic_pause', target: 'mail-hero', params: { hours: 3 } }),
      'R-mail-hero-47',
    );
    const back = await h.guard.decide(
      'ops_owner',
      { request_id: request(1), item_id: item.id, etag: item.etag, decision: { kind: 'reject' } },
      ROUND + 2 * MINUTE,
    );
    expect(code(back)).toBe('ok');
    // The owner's decision changed the etag: a write with the one before it is refused, the agent's and the owner's alike.
    expect(
      code(
        await h.guard.update(
          'ops',
          {
            ...lease,
            item_id: item.id,
            etag: item.etag,
            rule_id: 'R-mail-hero-47',
            event: { kind: 'escalate', plan: draft() },
          },
          ROUND + 3 * MINUTE,
        ),
      ),
    ).toBe('item_changed');
    for (const [via, n] of [
      ['ops_owner', 7],
      ['home', 8],
    ] as const) {
      expect(
        code(
          await h.guard.decide(
            via,
            {
              request_id: request(n),
              item_id: item.id,
              etag: item.etag,
              decision: { kind: 'shelve', until: ROUND + DAY },
            },
            ROUND + 3 * MINUTE,
          ),
        ),
      ).toBe('item_changed');
    }
    expect(fresh(h, item.number).state).toBe('in_progress');
    const rejected = fresh(h, item.number);
    expect(
      code(
        await h.guard.update(
          'ops',
          { ...lease, item_id: rejected.id, etag: rejected.etag, event: { kind: 'fixed' } },
          ROUND + 3 * MINUTE,
        ),
      ),
    ).toBe('no_run');
    const again = await escalate(
      h,
      lease,
      rejected,
      draft({ type: 'runtime_op', op: 'synthetic_pause', target: 'mail-hero', params: { hours: 3 } }),
      'R-mail-hero-47',
      ROUND + 4 * MINUTE,
    );
    await end(h, lease, ROUND + 5 * MINUTE);
    const { plan_id, fingerprint } = planOf(again).recommendation;
    const approved = await approve(h, again, plan_id, fingerprint, 2);
    expect(approved).toMatchObject({ ok: true, item: { state: 'in_progress' } });
    expect(h.readRows("SELECT via, kind, op, until, state FROM ops_runs WHERE kind = 'run'")).toEqual([
      { via: 'ops_owner', kind: 'run', op: 'synthetic_pause', until: ROUND + HOUR + 3 * HOUR, state: 'queued' },
    ]);
    const next = await checkIn(h, NEXT_ROUND);
    const current = fresh(h, item.number);
    expect(current.expects.map((entry) => entry.code)).toEqual(['synthetic_paused']);
    expect(
      code(
        await h.guard.update(
          'ops',
          { ...next, item_id: current.id, etag: current.etag, event: { kind: 'fixed' } },
          NEXT_ROUND + MINUTE,
        ),
      ),
    ).toBe('ok');
  });
});

// ---- 4.2 #5: attempts, caps, opposite operations ----------------------------------------------------------------

describe('attempts, caps and the opposite-operation block', () => {
  it('counts attempts per item and rule within the window, across a close and a reopen', async () => {
    const h = await ready();
    const lease = await checkIn(h);
    const item = newItem(h, 'synthetic_backup_late');
    expect(code(await run(h, lease, item, 'R-mail-hero-41', 'backup_now'))).toBe('ok');
    // It ran and recovered, and closed; the condition comes back and the item opens again.
    settle(h, ROUND + MINUTE);
    h.items.update(fresh(h, item.number), { active: false });
    const verifying = fresh(h, item.number);
    expect(
      code(
        await h.guard.update(
          'ops',
          { ...lease, item_id: verifying.id, etag: verifying.etag, event: { kind: 'verified' } },
          ROUND + 2 * MINUTE,
        ),
      ),
    ).toBe('ok');
    const condition = {
      source: 'mail-hero',
      code: 'synthetic_backup_late',
      severity: 'warning' as const,
      metrics: { synthetic_age: 2 },
    };
    expect(projectItems(h.items, [condition], ROUND + 3 * MINUTE, () => false).reopened).toBe(1);
    const reopened = fresh(h, item.number);
    expect(reopened.state).toBe('new');
    expect(code(await run(h, lease, reopened, 'R-mail-hero-41', 'backup_now', ROUND + 4 * MINUTE))).toBe(
      'attempts_exhausted',
    );
    expect(h.guard.agentItem('ops', item.id, ROUND + 4 * MINUTE)).toMatchObject({
      ok: true,
      attempts_left: 0,
      rule: { id: 'R-mail-hero-41' },
    });
    // Past the fixture's nine-day window it may run again.
    const later = await checkIn(h, ROUND + 9 * DAY);
    expect(
      code(await run(h, later, fresh(h, item.number), 'R-mail-hero-41', 'backup_now', ROUND + 9 * DAY + MINUTE)),
    ).toBe('attempts_exhausted');
    expect(
      code(await run(h, later, fresh(h, item.number), 'R-mail-hero-41', 'backup_now', ROUND + 9 * DAY + 2 * MINUTE)),
    ).toBe('ok');
  });

  it("caps a round's operations, and a used-up cap lowers the agent mode and opens Home's item", async () => {
    const h = await ready((value) => {
      at(policyOf(value), 'agent_caps').ops_per_round = 1;
    });
    const lease = await checkIn(h);
    expect(code(await run(h, lease, newItem(h, 'synthetic_backup_late'), 'R-mail-hero-41', 'backup_now'))).toBe('ok');
    expect(code(await run(h, lease, newItem(h, 'synthetic_load', { object: 'b' }), 'R-mail-hero-44', 'shed'))).toBe(
      'cap_exhausted',
    );
    expect(switches(h).agent_mode).toMatchObject({ value: 'read_only', reason: 'cap_exhausted' });
    expect(guardConditions(h.guard.switches, h.readRows, h.state, ROUND + 2 * MINUTE)).toContainEqual({
      source: 'dashboard',
      code: CAP_EXHAUSTED_CODE,
      severity: 'critical',
      metrics: { agent: 1, owner: 0 },
    });
    // Read-only now: the round's next write is refused for that.
    expect(
      code(
        await run(
          h,
          lease,
          newItem(h, 'synthetic_load', { object: 'c' }),
          'R-mail-hero-44',
          'shed',
          ROUND + 3 * MINUTE,
        ),
      ),
    ).toBe('agent_read_only');
  });

  it("caps an app's day, the day's T1 runs and one operation's runs a day, and the cap day resets them", async () => {
    const cases: [string, (value: JsonObject) => void, number][] = [
      [
        'an app a day',
        (value) => {
          at(policyOf(value), 'agent_caps').ops_per_app_per_day = 2;
        },
        2,
      ],
      [
        'T1 a day',
        (value) => {
          Object.assign(at(policyOf(value), 'agent_caps'), { ops_per_app_per_day: 9, t1_per_day: 1 });
        },
        1,
      ],
      [
        'the operation a day',
        (value) => {
          Object.assign(at(policyOf(value), 'agent_caps'), { ops_per_app_per_day: 9, t1_per_day: 9 });
          at(value, 'ops', 6).agent_per_day = 2;
        },
        2,
      ],
    ];
    for (const [name, edit, allowed] of cases) {
      const h = await ready((value) => {
        at(policyOf(value), 'agent_caps').ops_per_round = 9;
        edit(value);
      });
      const lease = await checkIn(h);
      for (let n = 0; n < allowed; n++) {
        const item = newItem(h, 'synthetic_plan_fail', { object: `plan-${String(n)}` });
        expect(
          code(await run(h, lease, item, 'R-mail-hero-46', 'synthetic_retry', ROUND + MINUTE + n)),
          `${name} ${String(n)}`,
        ).toBe('ok');
      }
      expect(
        code(
          await run(
            h,
            lease,
            newItem(h, 'synthetic_plan_fail', { object: 'plan-x' }),
            'R-mail-hero-46',
            'synthetic_retry',
            ROUND + 2 * MINUTE,
          ),
        ),
        name,
      ).toBe('cap_exhausted');
      // The fixture's cap day is UTC: the next slot (21:10 UTC) is the same day; a slot after 00:00 UTC is a new one.
      setSwitches(h, 'allow_t1', 'allow');
      const next = await checkIn(h, NEXT_ROUND);
      expect(
        code(
          await run(
            h,
            next,
            newItem(h, 'synthetic_plan_fail', { object: 'plan-y' }),
            'R-mail-hero-46',
            'synthetic_retry',
            NEXT_ROUND + MINUTE,
          ),
        ),
        name,
      ).toBe('cap_exhausted');
      setSwitches(h, 'allow_t1', 'allow');
      const tomorrow = await checkIn(h, ROUND + DAY);
      expect(
        code(
          await run(
            h,
            tomorrow,
            newItem(h, 'synthetic_plan_fail', { object: 'plan-z' }),
            'R-mail-hero-46',
            'synthetic_retry',
            ROUND + DAY + MINUTE,
          ),
        ),
        name,
      ).toBe('ok');
    }
  });

  it('counts the cap day in the policy zone when it is local', () => {
    const local = { cap_day: 'local' as const, time_zone: 'Asia/Tokyo' };
    expect(capDayStart(local, ROUND)).toBe(Date.parse('2026-11-27T15:00:00Z'));
    expect(capDayStart({ ...local, cap_day: 'utc' }, ROUND)).toBe(Date.parse('2026-11-28T00:00:00Z'));
  });

  it("blocks re-running an operation on an object the owner reversed within the policy's hours", async () => {
    const h = await ready((value) => {
      at(policyOf(value), 'attempts').max_per_item_rule = 3;
    });
    const lease = await checkIn(h);
    expect(code(await run(h, lease, newItem(h, 'synthetic_load'), 'R-mail-hero-44', 'shed'))).toBe('ok');
    const change = h.readRows<{ run_id: string }>('SELECT run_id FROM ops_runs')[0]?.run_id ?? '';
    expect(
      code(
        await h.guard.command(
          'ops_owner',
          { request_id: request(1), command: { kind: 'undo', change_id: change } },
          ROUND + 2 * MINUTE,
        ),
      ),
    ).toBe('ok');
    const item = fresh(h, 1);
    h.items.update(item, { state: 'in_progress' });
    const next = await checkIn(h, NEXT_ROUND);
    expect(code(await run(h, next, fresh(h, 1), 'R-mail-hero-44', 'shed', NEXT_ROUND + MINUTE))).toBe('opposite_op');
    const late = await checkIn(h, ROUND + 2 * DAY);
    expect(code(await run(h, late, fresh(h, 1), 'R-mail-hero-44', 'shed', ROUND + 2 * DAY + MINUTE))).toBe('ok');
  });
});

// ---- 4.2 #6, #7: approvals and what only Home takes ------------------------------------------------------------

describe("the owner's approval", () => {
  /** An item with a runtime proposal (synthetic_pause, 3 hours), its round ended. */
  async function proposed(h: Harness, endRound = true): Promise<Item> {
    const lease = await checkIn(h);
    const item = await escalate(
      h,
      lease,
      newItem(h, 'synthetic_slow'),
      draft({ type: 'runtime_op', op: 'synthetic_pause', target: 'mail-hero', params: { hours: 3 } }, [{}]),
      'R-mail-hero-47',
    );
    if (endRound) await end(h, lease, ROUND + 2 * MINUTE);
    return item;
  }

  it('issues one-time tokens only to the owner connection, bound to the version, expiring with the policy', async () => {
    const h = await ready();
    const item = await proposed(h);
    const view = await h.guard.ownerItem('ops_owner', item.id, ROUND + HOUR);
    expect(view).toMatchObject({
      ok: true,
      security: false,
      approvable: [{ home_only: false }, { home_only: false }],
      token: { expires_at: ROUND + HOUR + 12 * MINUTE },
    });
    expect(await h.guard.ownerItem('home', item.id, ROUND + HOUR)).toMatchObject({ ok: true, token: null });
    expect(code(await h.guard.ownerItem('ops', item.id, ROUND + HOUR))).toBe('connection_not_allowed');
    expect(JSON.stringify(h.readRows('SELECT * FROM ops_tokens'))).not.toContain(
      view.ok && !view.security ? (view.token?.token ?? '') : '',
    );
    setSwitches(h, 'allow_t1', 'read_only');
    expect(await h.guard.ownerItem('ops_owner', item.id, ROUND + HOUR)).toMatchObject({ ok: true, token: null });
  });

  it('approves with the option id, its fingerprint and an unspent token, after the proposing round ended', async () => {
    const h = await ready();
    const open = await proposed(h, false);
    const { plan_id, fingerprint } = planOf(open).recommendation;
    expect(code(await approve(h, open, plan_id, fingerprint, 1, ROUND + 3 * MINUTE))).toBe('proposal_open');
    const token = await read(h, open);
    const decide = (n: number, decision: JsonObject, now = ROUND + HOUR) =>
      h.guard.decide(
        'ops_owner',
        { request_id: request(n), item_id: open.id, etag: fresh(h, open.number).etag, decision: decision as never },
        now,
      );
    expect(code(await decide(2, { kind: 'approve', plan_id, fingerprint }))).toBe('token_invalid');
    expect(code(await decide(3, { kind: 'approve', plan_id, fingerprint: '0'.repeat(32), token }))).toBe(
      'plan_changed',
    );
    // The token was spent by that refusal: single use.
    expect(code(await decide(4, { kind: 'approve', plan_id, fingerprint, token }))).toBe('token_used');
    // A token is bound to the item's version too.
    const elsewhere = await read(h, open, ROUND + HOUR);
    h.items.update(fresh(h, open.number), { etag: 'i1-moved' });
    expect(code(await decide(6, { kind: 'approve', plan_id, fingerprint, token: elsewhere }))).toBe('token_invalid');
    const other = await read(h, open, ROUND + HOUR);
    expect(
      code(await decide(5, { kind: 'approve', plan_id, fingerprint, token: other }, ROUND + HOUR + 12 * MINUTE)),
    ).toBe('token_expired');
  });

  it("waits past the proposing round's lease maximum, however early it ended, and while no round holds the lease", async () => {
    const h = await ready();
    const lease = await checkIn(h);
    const item = newItem(h, 'synthetic_stuck');
    expect(code(await run(h, lease, item, 'R-mail-hero-45', 'synthetic_pause', ROUND + MINUTE, draft()))).toBe('ok');
    const { plan_id, fingerprint } = planOf(fresh(h, item.number)).recommendation;
    // The proposer ends its own round at once: its lease maximum (17 minutes in the fixture) still holds the approval.
    await end(h, lease, ROUND + 2 * MINUTE);
    expect(code(await approve(h, item, plan_id, fingerprint, 1, ROUND + 3 * MINUTE))).toBe('proposal_open');
    // A second round of the same slot holds it too, past the first one's lease maximum.
    const second = await checkIn(h, ROUND + 4 * MINUTE);
    expect(code(await approve(h, item, plan_id, fingerprint, 2, ROUND + 18 * MINUTE))).toBe('proposal_open');
    await end(h, second, ROUND + 19 * MINUTE);
    expect(code(await approve(h, item, plan_id, fingerprint, 3, ROUND + 19 * MINUTE))).toBe('ok');
  });

  it("waits for a fix run's plan until the end its lock was taken with, though the report released it", async () => {
    const h = await ready();
    const lease = await checkIn(h);
    const capacity = await escalate(
      h,
      lease,
      newItem(h, 'synthetic_capacity', { metrics: { percent: 99 } }),
      draft(),
      'R-mail-hero-43',
    );
    await end(h, lease, ROUND + 2 * MINUTE);
    expect(
      code(
        await approve(
          h,
          capacity,
          planOf(capacity).recommendation.plan_id,
          planOf(capacity).recommendation.fingerprint,
          1,
        ),
      ),
    ).toBe('ok');
    const listed = await h.guard.fixList('ops', FIX);
    const lock = listed.ok ? listed.fixes[0]?.lock : undefined;
    if (lock === undefined) throw new Error('no lock');
    const failed = await h.guard.fixReport(
      'ops',
      {
        lock_id: lock.lock_id,
        token: lock.token,
        item_id: capacity.id,
        etag: fresh(h, capacity.number).etag,
        result: 'failed',
        plan: draft({ summary: text('Synthetic: change the other step.') }),
      },
      FIX + MINUTE,
    );
    expect(failed).toMatchObject({ ok: true, item: { state: 'needs_owner' } });
    expect(h.readRows('SELECT * FROM ops_fix_locks')).toEqual([]);
    const { plan_id, fingerprint } = planOf(fresh(h, capacity.number)).recommendation;
    expect(code(await approve(h, capacity, plan_id, fingerprint, 2, FIX + 2 * MINUTE))).toBe('proposal_open');
    expect(code(await approve(h, capacity, plan_id, fingerprint, 3, lock.expires_at))).toBe('ok');
  });

  it("voids a fingerprint when the plan or the item's condition changed", async () => {
    const h = await ready();
    const item = await proposed(h);
    const { plan_id, fingerprint } = planOf(item).recommendation;
    // The condition's signature changed under the same version (as a projection would, without the etag here).
    h.items.update(item, { signature: '["changed"]' });
    expect(code(await approve(h, item, plan_id, fingerprint, 1))).toBe('plan_changed');
    expect(code(await approve(h, item, 'p-00000000-0000-4000-8000-000000000000', fingerprint, 2))).toBe(
      'plan_not_found',
    );
  });

  it("records the approved operation's run and its end from the plan, within the operation's bound", async () => {
    const h = await ready();
    const item = await proposed(h);
    const { plan_id, fingerprint } = planOf(item).recommendation;
    const approved = await approve(h, item, plan_id, fingerprint, 1);
    expect(approved).toMatchObject({ ok: true, item: { state: 'in_progress' } });
    expect(h.readRows("SELECT via, request_id, rule_id, op, until FROM ops_runs WHERE kind = 'run'")).toEqual([
      {
        via: 'ops_owner',
        request_id: request(1),
        rule_id: 'R-mail-hero-47',
        op: 'synthetic_pause',
        until: ROUND + HOUR + 3 * HOUR,
      },
    ]);
    // The approval and its run record the rule the option was checked against; the attempts stay the agent's.
    expect(
      audit(h)
        .filter((row) => row.via === 'ops_owner')
        .map((row) => [row.op, row.result, row.rule_id]),
    ).toEqual([
      ['approve', 'ok', 'R-mail-hero-47'],
      ['synthetic_pause', 'ok', 'R-mail-hero-47'],
    ]);
    expect(h.guard.ledger.attempts(item.number, 'R-mail-hero-47', 0)).toBe(0);
    // The same request id answers the same again, and does nothing more.
    const again = await h.guard.decide(
      'ops_owner',
      {
        request_id: request(1),
        item_id: item.id,
        etag: item.etag,
        decision: { kind: 'approve', plan_id, fingerprint, token: 'c'.repeat(64) },
      },
      ROUND + 2 * HOUR,
    );
    expect(code(again)).toBe('request_conflict');
    expect(h.readRows("SELECT count(*) AS n FROM ops_runs WHERE kind = 'run'")).toEqual([{ n: 1 }]);
  });

  it('answers the first result again for the same request id', async () => {
    const h = await ready();
    const item = await proposed(h);
    const shelve = {
      request_id: request(9),
      item_id: item.id,
      etag: item.etag,
      decision: { kind: 'shelve' as const, until: ROUND + 2 * DAY },
    };
    const first = await h.guard.decide('ops_owner', shelve, ROUND + HOUR);
    expect(first).toMatchObject({ ok: true, item: { state: 'shelved' } });
    expect(await h.guard.decide('ops_owner', shelve, ROUND + 2 * HOUR)).toEqual(first);
    expect(audit(h).filter((row) => row.op === 'shelve')).toHaveLength(1);
  });

  it('answers a replayed approval with its first run, records that run once, and the queue sends it once', async () => {
    const h = await ready();
    const item = await proposed(h);
    const { plan_id, fingerprint } = planOf(item).recommendation;
    const token = await read(h, item);
    const input = {
      request_id: request(8),
      item_id: item.id,
      etag: fresh(h, item.number).etag,
      decision: { kind: 'approve' as const, plan_id, fingerprint, token },
    };
    const first = await h.guard.decide('ops_owner', input, ROUND + HOUR);
    expect(first).toMatchObject({ ok: true, run_id: expect.stringMatching(/^op-/) as string });
    expect(await h.guard.decide('ops_owner', input, ROUND + HOUR + MINUTE)).toEqual(first);
    expect(h.readRows("SELECT count(*) AS n FROM ops_runs WHERE kind = 'run'")).toEqual([{ n: 1 }]);
    expect(
      audit(h)
        .filter((row) => row.op === 'approve' || row.op === 'synthetic_pause')
        .map((row) => row.op),
    ).toEqual(['approve', 'synthetic_pause']);
    expect(await queueStep(h, ROUND + HOUR + 2 * MINUTE)).toEqual([first.ok ? first.run_id : null]);
  });

  it('decides approvals only on Home’s self-test items while the policy is a draft', async () => {
    const h = await ready((value) => {
      value.status = 'draft';
    });
    const item = await proposedDraft(h);
    const { plan_id, fingerprint } = planOf(item).recommendation;
    expect(code(await approve(h, item, plan_id, fingerprint, 1))).toBe('policy_draft');
  });

  /** In a draft the agent writes nothing: the plan here is written as the owner's tests set it up. */
  async function proposedDraft(h: Harness): Promise<Item> {
    const state = h.state;
    h.state = await policyState();
    const item = await proposed(h);
    h.state = state;
    return item;
  }

  it('refuses through the MCP what only Home takes, with its path, and lowers the command switch', async () => {
    const h = await ready();
    const lease = await checkIn(h);
    const drift = await escalate(
      h,
      lease,
      newItem(h, 'synthetic_drift'),
      draft({ type: 'runtime_op', op: 'synthetic_switch', target: 'dashboard' }),
      'R-home-44',
    );
    await end(h, lease, ROUND + 2 * MINUTE);
    const { plan_id, fingerprint } = planOf(drift).recommendation;
    expect(await approve(h, drift, plan_id, fingerprint, 1)).toEqual({
      ok: false,
      code: 'home_only',
      home_path: HOME_PATH,
    });
    expect(switches(h).mcp_command).toMatchObject({ value: 'read_only', reason: 'forbidden_request' });
    // On Home it takes the owner's passkey, for a Home-only operation (`home_op`).
    const home = await h.guard.decide(
      'home',
      {
        request_id: request(2),
        item_id: drift.id,
        etag: drift.etag,
        decision: { kind: 'approve', plan_id, fingerprint },
      },
      ROUND + HOUR,
    );
    expect(home).toEqual({ ok: false, code: 'passkey_required' });
    const proof = await h.proofs.issue({ kind: 'home_op', item: drift.id, plan_id, fingerprint });
    expect(
      code(
        await h.guard.decide(
          'home',
          {
            request_id: request(3),
            item_id: drift.id,
            etag: fresh(h, drift.number).etag,
            decision: { kind: 'approve', plan_id, fingerprint },
            proof,
          },
          ROUND + HOUR,
        ),
      ),
    ).toBe('ok');
  });

  it('keeps a code change that touches a guarded path to Home, and voids an approval whose files changed', async () => {
    const h = await ready();
    const lease = await checkIn(h);
    const item = await escalate(
      h,
      lease,
      newItem(h, 'synthetic_capacity', { metrics: { percent: 99 } }),
      draft({ scope: ['synthetic/app/step.ts', 'synthetic/guarded/deep/step.ts'] }, [{}]),
      'R-mail-hero-43',
    );
    await end(h, lease, ROUND + 2 * MINUTE);
    const touching = planOf(item).recommendation;
    const plain = planOf(item).alternatives[0];
    if (plain === undefined) throw new Error('no synthetic alternative');
    expect(await h.guard.ownerItem('ops_owner', item.id, ROUND + HOUR)).toMatchObject({
      ok: true,
      approvable: [{ home_only: true }, { home_only: false }],
    });
    expect(await approve(h, item, touching.plan_id, touching.fingerprint, 1)).toEqual({
      ok: false,
      code: 'home_only',
      home_path: HOME_PATH,
    });
    expect(switches(h).mcp_command).toMatchObject({ value: 'read_only', reason: 'forbidden_request' });
    expect(
      await h.guard.decide(
        'home',
        {
          request_id: request(2),
          item_id: item.id,
          etag: item.etag,
          decision: { kind: 'approve', plan_id: touching.plan_id, fingerprint: touching.fingerprint },
        },
        ROUND + HOUR,
      ),
    ).toEqual({ ok: false, code: 'passkey_required' });
    // As the owner raised the switch again on Home: other files under the same id and fingerprint are not what the owner saw.
    setSwitches(h, 'allow_t1', 'allow');
    h.items.update(fresh(h, item.number), {
      plan: { ...planOf(item), alternatives: [{ ...plain, scope: ['synthetic/app/other.ts'] }] },
    });
    expect(code(await approve(h, item, plain.plan_id, plain.fingerprint, 3))).toBe('plan_changed');
  });

  it('keeps a code change whose scope names a directory on the way to a guarded path to Home', async () => {
    const h = await ready();
    const lease = await checkIn(h);
    const item = await escalate(
      h,
      lease,
      newItem(h, 'synthetic_capacity', { metrics: { percent: 99 } }),
      draft({ scope: ['synthetic'] }),
      'R-mail-hero-43',
    );
    await end(h, lease, ROUND + 2 * MINUTE);
    expect(await h.guard.ownerItem('ops_owner', item.id, ROUND + HOUR)).toMatchObject({
      ok: true,
      approvable: [{ home_only: true }],
    });
    const { plan_id, fingerprint } = planOf(item).recommendation;
    expect(await approve(h, item, plan_id, fingerprint, 1)).toEqual({
      ok: false,
      code: 'home_only',
      home_path: HOME_PATH,
    });
    expect(fresh(h, item.number).state).toBe('needs_owner');
  });

  it('shows a security item to the owner in full, but keeps its decisions to Home', async () => {
    const h = await ready();
    const lease = await checkIn(h);
    const gap = await escalate(
      h,
      lease,
      newItem(h, 'synthetic_gap', { app: 'dashboard' }),
      draft({ target: 'dashboard' }),
      'R-home-42',
    );
    await end(h, lease, ROUND + 2 * MINUTE);
    const item = fresh(h, gap.number);
    const agent = h.guard.agentItem('ops', gap.id, ROUND + HOUR);
    if (!agent.ok) throw new Error(agent.code);
    const { plan_id, fingerprint } = planOf(gap).recommendation;
    // Everything the agent reads and the plan, each option Home's only, and no decision token.
    expect(await h.guard.ownerItem('ops_owner', gap.id, ROUND + HOUR)).toEqual({
      ok: true,
      id: gap.id,
      security: true,
      etag: item.etag,
      app: 'dashboard',
      code: 'synthetic_gap',
      severity: item.severity,
      state: 'needs_owner',
      plan: item.plan,
      owner_note: null,
      approvable: [{ plan_id, fingerprint, home_only: true }],
      token: null,
      detail: { item: agent.item, rule: agent.rule, attempts_left: agent.attempts_left, runs: agent.runs },
    });
    expect(
      await h.guard.decide(
        'ops_owner',
        {
          request_id: request(1),
          item_id: gap.id,
          etag: gap.etag,
          decision: { kind: 'approve', plan_id, fingerprint },
        },
        ROUND + HOUR,
      ),
    ).toEqual({ ok: false, code: 'security_home_only', home_path: HOME_PATH });
  });

  it('shows every item in full without a valid policy, each as of the security class (only Home decides it)', async () => {
    const h = await ready();
    const lease = await checkIn(h);
    // A security item by its rule (its code has no security words) and a plain one.
    const gap = await escalate(
      h,
      lease,
      newItem(h, 'synthetic_gap', { app: 'dashboard' }),
      draft({ target: 'dashboard' }),
      'R-home-42',
    );
    const slow = await escalate(
      h,
      lease,
      newItem(h, 'synthetic_slow'),
      draft({ type: 'runtime_op', op: 'synthetic_pause', target: 'mail-hero' }),
      'R-mail-hero-47',
    );
    await end(h, lease, ROUND + 2 * MINUTE);
    expect(await h.guard.ownerItem('ops_owner', gap.id, ROUND + HOUR)).toMatchObject({
      ok: true,
      id: gap.id,
      security: true,
      code: 'synthetic_gap',
      token: null,
    });
    expect(await h.guard.ownerItem('ops_owner', slow.id, ROUND + HOUR)).toMatchObject({ ok: true, security: false });
    for (const state of [POLICY_MISSING, POLICY_INVALID]) {
      h.state = state;
      for (const item of [gap, slow]) {
        expect(
          await h.guard.ownerItem('ops_owner', item.id, ROUND + HOUR),
          `${state.status} ${item.code}`,
        ).toMatchObject({
          ok: true,
          id: item.id,
          security: true,
          code: item.code,
          plan: fresh(h, item.number).plan,
          approvable: [{ home_only: true }],
          token: null,
          // Without a policy no rule applies, and no attempts are left.
          detail: { item: { id: item.id, code: item.code }, rule: null, attempts_left: 0 },
        });
      }
    }
  });

  it("keeps every decision on a security item to Home, with the etag the owner's view gives, and keeps the switch", async () => {
    const decisions = [
      { kind: 'shelve', until: ROUND + DAY },
      { kind: 'close', reason: 'synthetic_done' },
      { kind: 'owner_done' },
      { kind: 'reject' },
    ] as const;
    for (const [n, decision] of decisions.entries()) {
      const h = await ready();
      const lease = await checkIn(h);
      const gap = await escalate(
        h,
        lease,
        newItem(h, 'synthetic_gap', { app: 'dashboard' }),
        draft({ target: 'dashboard' }),
        'R-home-42',
      );
      await end(h, lease, ROUND + 2 * MINUTE);
      const view = await h.guard.ownerItem('ops_owner', gap.id, ROUND + HOUR);
      if (!view.ok) throw new Error(view.code);
      expect(
        await h.guard.decide(
          'ops_owner',
          { request_id: request(n + 1), item_id: gap.id, etag: view.etag, decision },
          ROUND + HOUR,
        ),
        decision.kind,
      ).toEqual({ ok: false, code: 'security_home_only', home_path: HOME_PATH });
      expect(fresh(h, gap.number).state, decision.kind).toBe('needs_owner');
      // The owner asked in the wrong place: nothing suspicious, so the switch stays as it was.
      expect(switches(h).mcp_command, decision.kind).toMatchObject({ value: 'allow' });
      // On Home the owner decides it: a close or shelve with the passkey's proof for exactly that decision, spent last.
      const home = (n: number, proof?: string) =>
        h.guard.decide(
          'home',
          { request_id: request(n), item_id: gap.id, etag: view.etag, decision, ...(proof ? { proof } : {}) },
          ROUND + HOUR,
        );
      if (decision.kind === 'shelve' || decision.kind === 'close') {
        expect(h.guard.decideNeedsProof(fresh(h, gap.number)), decision.kind).toBe(true);
        expect(code(await home(n + 9)), decision.kind).toBe('passkey_required');
        const other = decision.kind === 'close' ? 'shelve' : 'close';
        const wrong = await h.proofs.issue({ kind: 'decide', item: gap.id, decision: other });
        expect(code(await home(n + 10, wrong)), decision.kind).toBe('purpose_mismatch');
        const proof = await h.proofs.issue({ kind: 'decide', item: gap.id, decision: decision.kind });
        expect(code(await home(n + 11, proof)), decision.kind).toBe('ok');
      } else expect(code(await home(n + 9)), decision.kind).toBe('ok');
      closeStores();
    }
  });

  it('refuses a cleanup while the latest verification of its namespace is not green', async () => {
    const h = await ready();
    const lease = await checkIn(h);
    const quota = newItem(h, 'synthetic_quota', { app: 'storage', object: 'ns-synthetic' });
    expect(code(await run(h, lease, quota, 'R-storage-41', 'cleanup_by_manifest', ROUND + MINUTE, draft()))).toBe('ok');
    await end(h, lease, ROUND + 2 * MINUTE);
    const item = fresh(h, quota.number);
    const { plan_id, fingerprint } = planOf(item).recommendation;
    expect(code(await approve(h, item, plan_id, fingerprint, 1))).toBe('verification_missing');
    // On Home the check comes before the passkey, which a later release adds after it.
    expect(
      code(
        await h.guard.decide(
          'home',
          {
            request_id: request(2),
            item_id: item.id,
            etag: fresh(h, item.number).etag,
            decision: { kind: 'approve', plan_id, fingerprint },
          },
          ROUND + HOUR,
        ),
      ),
    ).toBe('verification_missing');
  });

  it('closes a critical item through the MCP only once its condition is gone', async () => {
    const h = await ready();
    const lease = await checkIn(h);
    const item = await escalate(
      h,
      lease,
      newItem(h, 'synthetic_capacity', { severity: 'critical', metrics: { percent: 99 } }),
      draft(),
      'R-mail-hero-43',
    );
    const close = (n: number, via: 'ops_owner' | 'home') =>
      h.guard.decide(
        via,
        {
          request_id: request(n),
          item_id: item.id,
          etag: fresh(h, item.number).etag,
          decision: { kind: 'close', reason: 'synthetic_done' },
        },
        ROUND + HOUR,
      );
    expect(code(await close(1, 'ops_owner'))).toBe('condition_present');
    // On Home a critical item whose condition is present closes with the passkey's proof.
    expect(code(await close(2, 'home'))).toBe('passkey_required');
    const proof = await h.proofs.issue({ kind: 'decide', item: item.id, decision: 'close' });
    expect(
      code(
        await h.guard.decide(
          'home',
          {
            request_id: request(3),
            item_id: item.id,
            etag: fresh(h, item.number).etag,
            decision: { kind: 'close', reason: 'synthetic_done' },
            proof,
          },
          ROUND + HOUR,
        ),
      ),
    ).toBe('ok');
  });

  it("caps the owner's writes in total and by class, without counting refusals or lowering a switch", async () => {
    const h = await ready((value) => {
      Object.assign(at(policyOf(value), 'owner_caps'), { total: 3, close_or_shelve: 1 });
    });
    const lease = await checkIn(h);
    const one = await escalate(
      h,
      lease,
      newItem(h, 'synthetic_capacity', { metrics: { percent: 99 } }),
      draft(),
      'R-mail-hero-43',
    );
    const two = await escalate(
      h,
      lease,
      newItem(h, 'synthetic_capacity', { object: 'b', metrics: { percent: 99 } }),
      draft(),
      'R-mail-hero-43',
    );
    const shelve = (item: Item, n: number) =>
      h.guard.decide(
        'ops_owner',
        {
          request_id: request(n),
          item_id: item.id,
          etag: fresh(h, item.number).etag,
          decision: { kind: 'shelve', until: ROUND + DAY },
        },
        ROUND + HOUR,
      );
    expect(code(await shelve(one, 1))).toBe('ok');
    expect(code(await shelve(two, 2))).toBe('cap_exhausted');
    expect(switches(h).mcp_command?.value).toBe('allow');
    expect(guardConditions(h.guard.switches, h.readRows, h.state, ROUND + HOUR)).toContainEqual({
      source: 'dashboard',
      code: CAP_EXHAUSTED_CODE,
      severity: 'critical',
      metrics: { agent: 0, owner: 1 },
    });
    const down = (n: number) =>
      h.guard.command(
        'ops_owner',
        { request_id: request(n), command: { kind: 'switch', switch: 'agent_mode', to: 'read_only' } },
        ROUND + HOUR,
      );
    expect(code(await down(3))).toBe('ok');
    expect(code(await down(4))).toBe('ok');
    const reject = (item: Item, n: number) =>
      h.guard.decide(
        'ops_owner',
        { request_id: request(n), item_id: item.id, etag: fresh(h, item.number).etag, decision: { kind: 'reject' } },
        ROUND + HOUR,
      );
    expect(code(await reject(two, 5))).toBe('ok');
    expect(
      code(
        await h.guard.command(
          'ops_owner',
          { request_id: request(6), command: { kind: 'undo', change_id: 'op-none' } },
          ROUND + HOUR,
        ),
      ),
    ).toBe('change_not_found');
    expect(
      code(
        await h.guard.command(
          'ops_owner',
          { request_id: request(7), command: { kind: 'owner_question', app: 'mail-hero', note: '再看看' } },
          ROUND + HOUR,
        ),
      ),
    ).toBe('ok');
    expect(
      code(
        await h.guard.command(
          'ops_owner',
          { request_id: request(8), command: { kind: 'owner_question', app: 'mail-hero', note: '还有' } },
          ROUND + HOUR,
        ),
      ),
    ).toBe('cap_exhausted');
    // A lowered command switch, by the caps' trigger where the policy lists it.
    const lowering = await ready((value) => {
      Object.assign(at(policyOf(value), 'owner_caps'), { total: 0 });
      policyOf(value).auto_read_only = { agent_mode: ['out_of_window'], mcp_command: ['cap_exhausted'] };
    });
    expect(
      code(
        await lowering.guard.command(
          'ops_owner',
          { request_id: request(1), command: { kind: 'usage_window', hours: 2 } },
          ROUND,
        ),
      ),
    ).toBe('cap_exhausted');
    expect(switches(lowering).mcp_command).toMatchObject({ value: 'read_only', reason: 'cap_exhausted' });
  });

  it("keeps a counted write in the caps' count when free writes fill the request ids", async () => {
    const h = await ready((value) => {
      Object.assign(at(policyOf(value), 'owner_caps'), { total: 3, close_or_shelve: 1 });
    });
    const lease = await checkIn(h);
    const one = await escalate(
      h,
      lease,
      newItem(h, 'synthetic_capacity', { metrics: { percent: 99 } }),
      draft(),
      'R-mail-hero-43',
    );
    const two = await escalate(
      h,
      lease,
      newItem(h, 'synthetic_capacity', { object: 'b', metrics: { percent: 99 } }),
      draft(),
      'R-mail-hero-43',
    );
    const first = {
      request_id: request(1),
      item_id: one.id,
      etag: one.etag,
      decision: { kind: 'shelve', until: ROUND + DAY },
    } as const;
    const shelved = await h.guard.decide('ops_owner', first, ROUND + HOUR);
    expect(code(shelved)).toBe('ok');
    // A switch command that changes nothing is taken and counts towards no cap: as many as the store holds.
    for (let n = 2; n < REQUESTS_MAX + 2; n++) {
      expect(
        code(
          await h.guard.command(
            'ops_owner',
            { request_id: request(n), command: { kind: 'switch', switch: 'agent_mode', to: 'allow_t1' } },
            ROUND + HOUR,
          ),
        ),
      ).toBe('ok');
    }
    expect(h.readRows<{ n: number }>('SELECT count(*) AS n FROM ops_requests')[0]?.n).toBe(REQUESTS_MAX);
    expect(h.guard.requests.counts(ROUND)).toMatchObject({ close_or_shelve: 1, exempt: REQUESTS_MAX - 1 });
    expect(
      code(
        await h.guard.decide(
          'ops_owner',
          {
            request_id: request(REQUESTS_MAX + 2),
            item_id: two.id,
            etag: fresh(h, two.number).etag,
            decision: { kind: 'shelve', until: ROUND + DAY },
          },
          ROUND + HOUR,
        ),
      ),
    ).toBe('cap_exhausted');
    // The counted write still answers its first result; the refusal and the oldest free writes went first.
    expect(await h.guard.decide('ops_owner', first, ROUND + 2 * HOUR)).toEqual(shelved);
    expect(h.guard.requests.counts(ROUND)).toMatchObject({ close_or_shelve: 1, exempt: REQUESTS_MAX - 2 });
    expect(h.readRows('SELECT class, ok FROM ops_requests WHERE ok = 0')).toEqual([
      { class: 'close_or_shelve', ok: 0 },
    ]);
  });
});

// ---- 4.2 #7: the owner on Home ----------------------------------------------------------------------------------

describe('the owner on Home', () => {
  /** An item with a runtime proposal (synthetic_pause, 3 hours), its round ended. */
  async function proposed(h: Harness): Promise<Item> {
    const lease = await checkIn(h);
    const item = await escalate(
      h,
      lease,
      newItem(h, 'synthetic_slow'),
      draft({ type: 'runtime_op', op: 'synthetic_pause', target: 'mail-hero', params: { hours: 3 } }, [{}]),
      'R-mail-hero-47',
    );
    await end(h, lease, ROUND + 2 * MINUTE);
    return item;
  }

  /** Home's decision on `item` with request `n` (its etag now) and `proof`. */
  const decide = (h: Harness, item: Item, n: number, decision: JsonObject, proof?: string, now = ROUND + HOUR) =>
    h.guard.decide(
      'home',
      {
        request_id: request(n),
        item_id: item.id,
        etag: fresh(h, item.number).etag,
        decision: decision as never,
        ...(proof === undefined ? {} : { proof }),
      },
      now,
    );
  const setSwitch = (h: Harness, n: number, setting: string, value: string, proof?: string, now = ROUND + HOUR) =>
    h.guard.setSwitch(
      'home',
      { request_id: request(n), setting, value, ...(proof === undefined ? {} : { proof }) },
      now,
    );
  const clear = (h: Harness, n: number, incident: string, proof?: string, now = ROUND + HOUR) =>
    h.guard.clearIncident('home', { request_id: request(n), incident, ...(proof === undefined ? {} : { proof }) }, now);

  it('approves with a passkey proof for exactly the option, spent only once every other check passed', async () => {
    const h = await ready();
    const item = await proposed(h);
    const { plan_id, fingerprint } = planOf(item).recommendation;
    const approval = { kind: 'approve', plan_id, fingerprint };
    const purpose = { kind: 'approve' as const, item: item.id, plan_id, fingerprint };
    expect(code(await decide(h, item, 1, approval))).toBe('passkey_required');
    expect(code(await decide(h, item, 2, approval, 'not-a-proof'))).toBe('proof_unknown');
    // A proof for another purpose does not fit and is spent by the check: it cannot be replayed for this one.
    const other = await h.proofs.issue({ ...purpose, kind: 'home_op' });
    expect(code(await decide(h, item, 3, approval, other))).toBe('purpose_mismatch');
    expect(code(await decide(h, item, 4, approval, other))).toBe('proof_used');
    const late = await h.proofs.issue(purpose, ROUND + HOUR);
    expect(code(await decide(h, item, 5, approval, late))).toBe('proof_expired');
    // A refusal before the proof's turn leaves it unspent.
    const proof = await h.proofs.issue(purpose);
    const checks = h.proofs.checks.length;
    expect(code(await decide(h, item, 6, { ...approval, fingerprint: '0'.repeat(32) }, proof))).toBe('plan_changed');
    expect(h.proofs.checks).toHaveLength(checks);
    const input = {
      request_id: request(7),
      item_id: item.id,
      etag: fresh(h, item.number).etag,
      decision: approval as never,
      proof,
    };
    const approved = await h.guard.decide('home', input, ROUND + HOUR);
    expect(approved).toMatchObject({
      ok: true,
      item: { state: 'in_progress' },
      run_id: expect.stringMatching(/^op-/) as string,
    });
    expect(h.proofs.checks.at(-1)).toEqual(purpose);
    expect(h.readRows("SELECT via, request_id, op FROM ops_runs WHERE kind = 'run'")).toEqual([
      { via: 'home', request_id: request(7), op: 'synthetic_pause' },
    ]);
    // The same request answers its first result and runs nothing more; Home's writes count towards none of the owner's caps.
    expect(await h.guard.decide('home', input, ROUND + HOUR + MINUTE)).toEqual(approved);
    expect(h.readRows("SELECT count(*) AS n FROM ops_runs WHERE kind = 'run'")).toEqual([{ n: 1 }]);
    expect(h.readRows('SELECT class FROM ops_requests WHERE request_id = ?', request(7))).toEqual([
      { class: 'exempt' },
    ]);
    // What the inbox refuses (the item no longer needs the owner) is refused before a fresh proof is spent.
    const again = await h.proofs.issue(purpose);
    const before = h.proofs.checks.length;
    expect(code(await decide(h, item, 8, approval, again, ROUND + 2 * HOUR))).toBe('invalid_transition');
    expect(h.proofs.checks).toHaveLength(before);
  });

  it('takes a proof only from Home, and any decision on a security item there', async () => {
    const h = await ready();
    const item = await proposed(h);
    const { plan_id, fingerprint } = planOf(item).recommendation;
    const proof = await h.proofs.issue({ kind: 'approve', item: item.id, plan_id, fingerprint });
    expect(
      code(
        await h.guard.decide(
          'ops_owner',
          {
            request_id: request(1),
            item_id: item.id,
            etag: item.etag,
            decision: { kind: 'approve', plan_id, fingerprint, token: await read(h, item) },
            proof,
          },
          ROUND + HOUR,
        ),
      ),
    ).toBe('invalid_input');
    expect(code(await decide(h, item, 2, { kind: 'owner_done' }))).toBe('ok');
    expect(h.guard.homeItem(item.id)).toMatchObject({ ok: true, security: false, approvable: [], incidents: [] });
    expect(code(h.guard.homeItem('M-0'))).toBe('invalid_input');
    expect(code(h.guard.homeItem('M-999'))).toBe('item_not_found');
  });

  it('lowers a switch at once and raises one only with a proof for that switch and value', async () => {
    const h = await ready();
    expect(await setSwitch(h, 1, 'agent_mode', 'read_only')).toMatchObject({
      ok: true,
      switch: {
        name: 'agent_mode',
        value: 'read_only',
        stored: { value: 'read_only', via: 'home', reason: 'owner' },
        blocked_by: [],
      },
    });
    expect(code(await setSwitch(h, 2, 'agent_mode', 'allow_t1'))).toBe('passkey_required');
    const wrong = await h.proofs.issue({ kind: 'switch', setting: 'agent_mode', value: 'read_only' });
    expect(code(await setSwitch(h, 3, 'agent_mode', 'allow_t1', wrong))).toBe('purpose_mismatch');
    const proof = await h.proofs.issue({ kind: 'switch', setting: 'agent_mode', value: 'allow_t1' });
    const raised = await setSwitch(h, 4, 'agent_mode', 'allow_t1', proof);
    expect(raised).toMatchObject({
      ok: true,
      switch: { value: 'allow_t1', stored: { value: 'allow_t1', via: 'home' } },
    });
    expect(await setSwitch(h, 4, 'agent_mode', 'allow_t1', proof)).toEqual(raised);
    expect(code(await setSwitch(h, 5, 'mcp_command', 'off'))).toBe('ok');
    expect(code(await setSwitch(h, 6, 'mcp_command', 'allow', proof))).toBe('proof_used');
    expect(code(await setSwitch(h, 7, 'agent_mode', 'allow'))).toBe('invalid_input');
    expect(
      code(
        await h.guard.setSwitch(
          'ops_owner',
          { request_id: request(8), setting: 'agent_mode', value: 'off' },
          ROUND + HOUR,
        ),
      ),
    ).toBe('connection_not_allowed');
    expect(
      audit(h)
        .filter((row) => row.via === 'home')
        .map((row) => [row.op, row.params, row.result]),
    ).toEqual([
      ['switch', '{"agent_mode":"read_only"}', 'ok'],
      ['switch', '{}', 'passkey_required'],
      ['switch', '{}', 'purpose_mismatch'],
      ['switch', '{"agent_mode":"allow_t1"}', 'ok'],
      ['switch', '{"mcp_command":"off"}', 'ok'],
      ['switch', '{}', 'proof_used'],
    ]);
  });

  it('keeps a switch down while an incident that lowered it is open, until the owner clears it with a proof', async () => {
    const h = await ready();
    expect(code(await h.guard.checkin('ops', { action: 'start' }, ROUND + 2 * HOUR))).toBe('out_of_window');
    expect(code(await h.guard.checkin('ops', { action: 'start' }, ROUND + 3 * HOUR))).toBe('out_of_window');
    expect(switches(h).agent_mode).toMatchObject({ value: 'read_only', via: 'system' });
    const now = ROUND + 4 * HOUR;
    const up = await h.proofs.issue({ kind: 'switch', setting: 'agent_mode', value: 'allow_t1' });
    expect(code(await setSwitch(h, 1, 'agent_mode', 'allow_t1', up, now))).toBe('incident_open');
    expect(h.guard.homeFacts(now).switches).toMatchObject([
      { name: 'agent_mode', value: 'read_only', blocked_by: ['out_of_window'] },
      { name: 'mcp_command', blocked_by: [] },
    ]);
    expect(code(await clear(h, 2, 'agent_cap', undefined, now))).toBe('incident_not_found');
    expect(code(await clear(h, 3, 'out_of_window', undefined, now))).toBe('passkey_required');
    expect(code(await clear(h, 4, 'elsewhere', undefined, now))).toBe('invalid_input');
    const proof = await h.proofs.issue({ kind: 'clear_incident', incident: 'out_of_window' });
    expect(await clear(h, 5, 'out_of_window', proof, now)).toEqual({ ok: true, incident: 'out_of_window' });
    expect(h.guard.switches.incidents()).toEqual({});
    // The switch's proof was not spent by the incident's refusal.
    expect(await setSwitch(h, 6, 'agent_mode', 'allow_t1', up, now)).toMatchObject({
      ok: true,
      switch: { value: 'allow_t1' },
    });
    expect(code(await h.guard.clearIncident('ops', { request_id: request(7), incident: 'out_of_window' }, now))).toBe(
      'connection_not_allowed',
    );
  });

  it('tells the passkeys which of Home’s actions could take a proof now', async () => {
    const h = await ready();
    const item = await proposed(h);
    const { plan_id, fingerprint } = planOf(item).recommendation;
    const open = (purpose: PasskeyPurpose, now = ROUND + HOUR) => h.guard.purposeOpen(purpose, now);
    expect(open({ kind: 'approve', item: item.id, plan_id, fingerprint })).toBe(true);
    expect(open({ kind: 'home_op', item: item.id, plan_id, fingerprint })).toBe(false);
    expect(open({ kind: 'approve', item: item.id, plan_id, fingerprint: '0'.repeat(32) })).toBe(false);
    expect(open({ kind: 'approve', item: 'M-999', plan_id, fingerprint })).toBe(false);
    // An item outside the security class whose condition is not critical closes without a proof.
    expect(h.guard.decideNeedsProof(fresh(h, item.number))).toBe(false);
    expect(open({ kind: 'decide', item: item.id, decision: 'close' })).toBe(false);
    expect(code(await setSwitch(h, 1, 'agent_mode', 'read_only'))).toBe('ok');
    expect(open({ kind: 'switch', setting: 'agent_mode', value: 'allow_t1' })).toBe(true);
    expect(open({ kind: 'switch', setting: 'agent_mode', value: 'read_only' })).toBe(false);
    expect(open({ kind: 'switch', setting: 'agent_mode', value: 'allow' })).toBe(false);
    expect(open({ kind: 'switch', setting: 'synthetic_switch', value: 'off' })).toBe(false);
    expect(open({ kind: 'clear_incident', incident: 'out_of_window' })).toBe(false);
    expect(open({ kind: 'undo', change: 'op-missing' })).toBe(false);
    // An incident open (a second late check-in opens it): it may be cleared, and the switch it holds down may not go up.
    expect(code(await h.guard.checkin('ops', { action: 'start' }, ROUND + 2 * HOUR))).toBe('out_of_window');
    expect(code(await h.guard.checkin('ops', { action: 'start' }, ROUND + 3 * HOUR))).toBe('out_of_window');
    expect(open({ kind: 'clear_incident', incident: 'out_of_window' }, ROUND + 4 * HOUR)).toBe(true);
    expect(open({ kind: 'switch', setting: 'agent_mode', value: 'allow_t1' }, ROUND + 4 * HOUR)).toBe(false);
    // Purposes that are not the guardrails' are not theirs to refuse.
    expect(open({ kind: 'quota_plan', value: 'paid' })).toBe(true);
  });

  it("undoes a change in effect, Home's own too, and lists what it can undo", async () => {
    const h = await ready();
    h.store.storage.sql.exec(
      `INSERT INTO ops_runs (run_id, at, via, request_id, kind, app, op, tier, undo, until, params, state)
      VALUES ('op-home-made', ?, 'home', ?, 'run', 'mail-hero', 'shed', 'T1', 'expires', ?, '{}', 'queued')`,
      ROUND,
      request(90),
      ROUND + HOUR,
    );
    expect(h.guard.homeFacts(ROUND).changes).toMatchObject([
      { id: 'op-home-made', op: 'shed', undo: 'home', undoable: true },
    ]);
    const undo = (n: number, change_id: string, proof?: string) =>
      h.guard.undoChange('home', { request_id: request(n), change_id, ...(proof ? { proof } : {}) }, ROUND + MINUTE);
    // Undoing the shed relaxes the guard: the owner's passkey proof for exactly this change.
    expect(h.guard.purposeOpen({ kind: 'undo', change: 'op-home-made' }, ROUND + MINUTE)).toBe(true);
    expect(code(await undo(5, 'op-home-made'))).toBe('passkey_required');
    const other = await h.proofs.issue({ kind: 'undo', change: 'op-other' });
    expect(code(await undo(6, 'op-home-made', other))).toBe('purpose_mismatch');
    const proof = await h.proofs.issue({ kind: 'undo', change: 'op-home-made' });
    expect(await undo(1, 'op-home-made', proof)).toMatchObject({ ok: true, applied: 'undo' });
    expect(h.readRows("SELECT via, undo_of FROM ops_runs WHERE kind = 'undo'")).toEqual([
      { via: 'home', undo_of: 'op-home-made' },
    ]);
    expect(h.guard.purposeOpen({ kind: 'undo', change: 'op-home-made' }, ROUND + MINUTE)).toBe(false);
    expect(code(await undo(2, 'op-home-made'))).toBe('change_not_found');
    expect(code(await undo(3, 'not a change'))).toBe('invalid_input');
    expect(
      code(
        await h.guard.undoChange('ops_owner', { request_id: request(4), change_id: 'op-home-made' }, ROUND + MINUTE),
      ),
    ).toBe('connection_not_allowed');
  });
});

// ---- 4.2 #8: the owner's commands -------------------------------------------------------------------------------

// ---- DESIGN 4.1: Newsletter's two Notion operations ----------------------------------------------------------

describe("Newsletter's Notion operations", () => {
  const SIGNAL = 'newsletter_side_effect_unknown';
  /** Unknown Notion writes alone, as Fleet reports them; one that has a delivery among them; one an older Fleet sent. */
  const NOTION_ONLY = { count: 3, delivery: 0, notion: 3 };
  const WITH_DELIVERY = { count: 3, delivery: 1, notion: 2 };
  const UNCLASSIFIED = { count: 3 };
  /** The synthetic policy with both operations and, for the item, the read-back (or the retry's proposal) before the owner's rule. */
  const notionPolicy =
    (proposal: boolean) =>
    (value: JsonObject): void => {
      listAt(value, 'ops').push(
        {
          agent_per_day: 5,
          app: 'newsletter',
          effects: [],
          op: 'newsletter_notion_reconcile',
          tier: 'T1',
          undo: 'idempotent',
        },
        { agent_per_day: 4, app: 'newsletter', effects: [], op: 'newsletter_notion_retry', tier: 'T2', undo: 'manual' },
      );
      const disposition = proposal
        ? {
            hint: 'Synthetic: retry the replica writes.',
            kind: 't2_proposal',
            max_attempts: 3,
            op: 'newsletter_notion_retry',
          }
        : {
            kind: 't1_op',
            max_attempts: 3,
            op: 'newsletter_notion_reconcile',
            then: { hint: 'Synthetic: read the replica.', plan: 'code_change' },
            verify: { expect: 'cleared' },
          };
      listAt(value, 'rules').push(
        {
          app: 'newsletter',
          disposition,
          id: 'R-newsletter-41',
          security: false,
          signals: [SIGNAL],
          source: 'newsletter',
        },
        {
          app: 'newsletter',
          disposition: { hint: 'Synthetic: the owner checks the records.', kind: 'needs_owner', plan: 'owner_only' },
          id: 'R-newsletter-42',
          security: false,
          signals: [SIGNAL],
          source: 'newsletter',
        },
      );
    };

  /** One step of the operation queue on `h`'s ledger through Home's real signed client to a fake daemon holding the key. */
  async function daemonOf(h: Harness): Promise<{ daemon: FakeDaemon; step: (now: number) => Promise<void> }> {
    let clock = ROUND;
    const daemon = new FakeDaemon(() => clock);
    const key = new PlatformOpsKey(h.store.storage);
    const made = await key.current(ROUND);
    await daemon.install(made.key_id, made.public_key);
    const none = () => Promise.reject(new Error('not in this test'));
    const queue = new OpQueue({
      storage: h.store.storage,
      readRows: h.readRows,
      registry: TEST_REGISTRY,
      env: {} as never,
      inbox: h.items,
      status: () => null,
      home: { start: none, resume: none, shed: none, unshed: none },
      policy: () => h.state,
      switches: h.guard.switches,
      platform: platformOps({ config: CONFIG, signer: key, registry: TEST_REGISTRY, fetcher: daemon.fetch }),
    });
    return {
      daemon,
      step: async (now) => {
        clock = now;
        await queue.step(now);
      },
    };
  }

  it('runs the read-back only on a batch of Notion writes alone, with no parameter, signed to the daemon', async () => {
    const h = await ready(notionPolicy(false));
    const lease = await checkIn(h);
    const notion = newItem(h, SIGNAL, { app: 'newsletter', metrics: NOTION_ONLY });
    const outcome = await run(h, lease, notion, 'R-newsletter-41', 'newsletter_notion_reconcile');
    expect(outcome).toMatchObject({ ok: true, kind: 'run' });
    // No verdict, target or until: the engine settles each write by its sync key.
    expect(h.readRows('SELECT app, op, tier, target, until, params, state FROM ops_runs')).toEqual([
      {
        app: 'newsletter',
        op: 'newsletter_notion_reconcile',
        tier: 'T1',
        target: null,
        until: null,
        params: '{}',
        state: 'queued',
      },
    ]);
    const { daemon, step } = await daemonOf(h);
    await step(ROUND + 2 * MINUTE);
    expect(daemon.runs()).toMatchObject([{ op_id: 'newsletter_notion_reconcile', params: {} }]);
    expect(daemon.operations.size).toBe(1);
    // A batch with a delivery among it, or one that does not say, matches the owner's rule instead: no operation runs.
    for (const [object, metrics] of [
      ['with-delivery', WITH_DELIVERY],
      ['unclassified', UNCLASSIFIED],
    ] as const) {
      const other = newItem(h, SIGNAL, { app: 'newsletter', object, metrics });
      expect(code(await run(h, lease, other, 'R-newsletter-41', 'newsletter_notion_reconcile')), object).toBe(
        'rule_mismatch',
      );
      expect(code(await run(h, lease, other, 'R-newsletter-42', 'newsletter_notion_reconcile')), object).toBe(
        'rule_mismatch',
      );
    }
    expect(h.readRows<{ n: number }>('SELECT COUNT(*) AS n FROM ops_runs')[0]?.n).toBe(1);
  });

  it('runs the forced retry only once the owner approved its proposal, and never on a batch with a delivery', async () => {
    const h = await ready(notionPolicy(true));
    const lease = await checkIn(h);
    const notion = newItem(h, SIGNAL, { app: 'newsletter', metrics: NOTION_ONLY });
    const plan = draft({ type: 'runtime_op', op: 'newsletter_notion_retry', target: 'newsletter', params: {} }, [{}]);
    expect(
      await run(h, lease, notion, 'R-newsletter-41', 'newsletter_notion_retry', ROUND + MINUTE, plan),
    ).toMatchObject({ ok: true, kind: 'proposal' });
    const { daemon, step } = await daemonOf(h);
    await step(ROUND + 2 * MINUTE);
    expect(daemon.received).toEqual([]);
    const other = newItem(h, SIGNAL, { app: 'newsletter', object: 'with-delivery', metrics: WITH_DELIVERY });
    expect(code(await run(h, lease, other, 'R-newsletter-41', 'newsletter_notion_retry', ROUND + MINUTE, plan))).toBe(
      'rule_mismatch',
    );
    await end(h, lease, ROUND + 3 * MINUTE);
    const proposed = fresh(h, notion.number);
    const { plan_id, fingerprint } = planOf(proposed).recommendation;
    expect(planOf(proposed).recommendation).toMatchObject({
      type: 'runtime_op',
      op: 'newsletter_notion_retry',
      target: 'newsletter',
      params: {},
    });
    expect(code(await approve(h, proposed, plan_id, fingerprint, 1))).toBe('ok');
    expect(h.readRows("SELECT via, op, tier, params, state FROM ops_runs WHERE kind = 'run'")).toEqual([
      { via: 'ops_owner', op: 'newsletter_notion_retry', tier: 'T2', params: '{}', state: 'queued' },
    ]);
    await step(ROUND + HOUR + MINUTE);
    expect(daemon.runs()).toMatchObject([{ op_id: 'newsletter_notion_retry', params: {} }]);
  });
});

describe("the owner's commands", () => {
  const command = (h: Harness, n: number, value: JsonObject, now = ROUND) =>
    h.guard.command('ops_owner', { request_id: request(n), command: value }, now);

  it('answers a replayed command that made a run with that run, records it once, and the queue sends it once', async () => {
    const h = await ready();
    const input = { kind: 'tighten', app: 'mail-hero', op: 'synthetic_hold', hours: 2 };
    const first = await command(h, 1, input);
    expect(first).toMatchObject({
      ok: true,
      applied: 'synthetic_hold',
      run_id: expect.stringMatching(/^op-/) as string,
    });
    expect(await command(h, 1, input, ROUND + MINUTE)).toEqual(first);
    expect(h.readRows('SELECT count(*) AS n FROM ops_runs WHERE request_id = ?', request(1))).toEqual([{ n: 1 }]);
    expect(audit(h).filter((row) => row.op === 'synthetic_hold')).toHaveLength(1);
    expect(await queueStep(h, ROUND + 2 * MINUTE)).toEqual([first.ok ? first.run_id : null]);
  });

  it("runs a whitelisted pause until an absolute time, capped by the lower of the operation's bound and the pause cap", async () => {
    const h = await ready((value) => {
      at(policyOf(value), 'ops_command').pause_max_hours = 9;
    });
    expect(await command(h, 1, { kind: 'tighten', app: 'mail-hero', op: 'synthetic_hold', hours: 40 })).toMatchObject({
      ok: true,
      until: ROUND + 9 * HOUR,
    });
    const wide = await ready((value) => {
      at(policyOf(value), 'ops_command').pause_max_hours = 30;
    });
    expect(
      await command(wide, 1, {
        kind: 'tighten',
        app: 'mail-hero',
        op: 'synthetic_pause',
        until: '2026-12-30T00:00:00Z',
      }),
    ).toMatchObject({ ok: true, until: ROUND + 20 * HOUR });
    expect(
      await command(wide, 2, { kind: 'tighten', app: 'mail-hero', op: 'synthetic_hold', hours: 2 }, ROUND + MINUTE),
    ).toMatchObject({ ok: true, until: ROUND + MINUTE + 2 * HOUR });
    expect(
      code(
        await command(
          wide,
          3,
          { kind: 'tighten', app: 'mail-hero', op: 'synthetic_hold', until: '2026-11-28T09:00:00Z' },
          ROUND + MINUTE,
        ),
      ),
    ).toBe('invalid_input');
    expect(
      wide.guard.briefFacts(ROUND + MINUTE).changes.map((change) => [change.op, change.until, change.undo]),
    ).toEqual([
      ['synthetic_pause', ROUND + 20 * HOUR, 'expires'],
      ['synthetic_hold', ROUND + MINUTE + 2 * HOUR, 'expires'],
    ]);
  });

  it('never shortens the pause in force: a sooner end of the same operation is refused, a later one replaces it', async () => {
    const h = await ready();
    const hold = (n: number, hours: number, now: number) =>
      command(h, n, { kind: 'tighten', app: 'mail-hero', op: 'synthetic_hold', hours }, now);
    const first = await hold(1, 9, ROUND);
    expect(first).toMatchObject({ ok: true, until: ROUND + 9 * HOUR });
    // Queued: the app would take the sooner end in place of the pause, a loosening only Home's undo makes.
    expect(code(await hold(2, 2, ROUND + MINUTE))).toBe('pause_in_force');
    // Ended at the app, which answered its own end of the pause: in force until then.
    h.guard.ledger.dispatch(first.ok ? (first.run_id ?? '') : '', {
      state: 'succeeded',
      next_at: null,
      calls: 1,
      sends: 1,
      code: null,
      started_at: ROUND + 2 * MINUTE,
      finished_at: ROUND + 2 * MINUTE,
      effect_until: ROUND + 9 * HOUR,
      counters: {},
    });
    expect(code(await hold(3, 2, ROUND + HOUR))).toBe('pause_in_force');
    expect(h.readRows("SELECT count(*) AS n FROM ops_runs WHERE kind = 'run'")).toEqual([{ n: 1 }]);
    // A later end of the same operation lengthens it.
    expect(await hold(4, 12, ROUND + HOUR)).toMatchObject({ ok: true, until: ROUND + 13 * HOUR });
    // Once no pause of it is in force, any end tightens again (on the next UTC day: the app's cap is spent).
    const next = Date.parse('2026-11-29T00:10:00Z');
    expect(await hold(5, 1, next)).toMatchObject({ ok: true, until: next + HOUR });
    expect(
      audit(h)
        .filter((row) => row.op === 'synthetic_hold')
        .map((row) => row.result),
    ).toEqual(['ok', 'pause_in_force', 'pause_in_force', 'ok', 'ok']);
  });

  it("refuses an approval or an agent's run that would end a pause in force sooner", async () => {
    const h = await ready((value) => {
      at(policyOf(value), 'agent_caps').ops_per_app_per_day = 6;
      listAt(value, 'rules').push({
        app: 'mail-hero',
        disposition: {
          hours: 3,
          kind: 't1_op',
          max_attempts: 2,
          op: 'synthetic_hold',
          then: { hint: 'Synthetic: read the step that failed.', plan: 'code_change' },
          verify: { expect: 'cleared' },
        },
        id: 'R-mail-hero-48',
        security: false,
        signals: ['synthetic_lag'],
        source: 'mail-hero',
      });
    });
    const lease = await checkIn(h);
    const slow = await escalate(
      h,
      lease,
      newItem(h, 'synthetic_slow'),
      draft({ type: 'runtime_op', op: 'synthetic_pause', target: 'mail-hero', params: { hours: 3 } }, [{}]),
      'R-mail-hero-47',
    );
    // The owner already paused both operations for longer through the connection.
    for (const [n, op] of [
      [1, 'synthetic_pause'],
      [2, 'synthetic_hold'],
    ] as const) {
      const paused = await command(h, n, { kind: 'tighten', app: 'mail-hero', op, hours: 8 }, ROUND + 2 * MINUTE);
      expect(paused).toMatchObject({ ok: true });
    }
    // The agent's three-hour hold would end the owner's eight-hour one early.
    const lag = newItem(h, 'synthetic_lag');
    expect(code(await run(h, lease, lag, 'R-mail-hero-48', 'synthetic_hold', ROUND + 3 * MINUTE))).toBe(
      'pause_in_force',
    );
    expect(fresh(h, lag.number).state).toBe('new');
    await end(h, lease, ROUND + 4 * MINUTE);
    // So would the approved three-hour pause: the approval is not recorded and the item still needs the owner.
    const { plan_id, fingerprint } = planOf(slow).recommendation;
    expect(code(await approve(h, slow, plan_id, fingerprint, 3))).toBe('pause_in_force');
    expect(fresh(h, slow.number).state).toBe('needs_owner');
    expect(h.readRows("SELECT op, until FROM ops_runs WHERE kind = 'run' ORDER BY op")).toEqual([
      { op: 'synthetic_hold', until: ROUND + 2 * MINUTE + 8 * HOUR },
      { op: 'synthetic_pause', until: ROUND + 2 * MINUTE + 8 * HOUR },
    ]);
  });

  it('refuses an operation outside the whitelist, one not yet offered, one only Home takes and one outside the catalog', async () => {
    const h = await ready();
    expect(code(await command(h, 1, { kind: 'tighten', app: 'mail-hero', op: 'backup_now', hours: 1 }))).toBe(
      'not_whitelisted',
    );
    expect(code(await command(h, 2, { kind: 'tighten', app: 'dashboard', op: 'synthetic_refresh', hours: 1 }))).toBe(
      'not_yet_available',
    );
    // A usage window takes its end, as any tightening.
    expect(code(await command(h, 3, { kind: 'usage_window' }))).toBe('invalid_input');
    expect(await command(h, 4, { kind: 'tighten', app: 'dashboard', op: 'synthetic_switch', hours: 1 })).toEqual({
      ok: false,
      code: 'home_only',
      home_path: HOME_PATH,
    });
    // That request lowered the command switch; as the owner raised it again on Home:
    expect(switches(h).mcp_command?.value).toBe('read_only');
    setSwitches(h, 'allow_t1', 'allow');
    expect(code(await command(h, 5, { kind: 'tighten', app: 'mail-hero', op: 'drop_everything', hours: 1 }))).toBe(
      'op_unknown',
    );
  });

  it("registers Home's window of expected usage by its own kind, capped like a tightening, while the policy offers it", async () => {
    const window = (value: JsonObject): void => {
      listAt(value, 'ops').push({
        agent_per_day: 1,
        app: 'home',
        effects: [],
        op: 'usage_window',
        tier: 'T1',
        undo: 'expires',
        until_max_hours: 72,
      });
      listAt(at(at(value, 'policy'), 'ops_command'), 'ops').push({ app: 'home', op: 'usage_window' });
    };
    const h = await ready(window);
    expect(await command(h, 1, { kind: 'usage_window', hours: 2 })).toMatchObject({
      ok: true,
      applied: 'usage_window',
      until: ROUND + 2 * HOUR,
    });
    // Capped at the lower of the operation's 72 hours and the policy's pause cap.
    expect(await command(h, 2, { kind: 'usage_window', hours: 100 }, ROUND + MINUTE)).toMatchObject({
      ok: true,
      until: ROUND + MINUTE + 20 * HOUR,
    });
    expect(h.readRows("SELECT app, op, via, item, until FROM ops_runs WHERE op = 'usage_window' ORDER BY at")).toEqual([
      { app: 'home', op: 'usage_window', via: 'ops_owner', item: null, until: ROUND + 2 * HOUR },
      { app: 'home', op: 'usage_window', via: 'ops_owner', item: null, until: ROUND + MINUTE + 20 * HOUR },
    ]);
    expect(code(await command(h, 3, { kind: 'usage_window', hours: 2, app: 'dashboard' }))).toBe('invalid_input');
    // Planned in the policy, it is not offered yet.
    const planned = await ready((value) => {
      window(value);
      Object.assign(listAt(value, 'ops').at(-1) as JsonObject, { planned: true });
    });
    expect(code(await command(planned, 1, { kind: 'usage_window', hours: 2 }))).toBe('not_yet_available');
  });

  it('undoes a change made through a connection, never one made on Home, and only a shed so far', async () => {
    const h = await ready();
    const lease = await checkIn(h);
    expect(code(await run(h, lease, newItem(h, 'synthetic_load'), 'R-mail-hero-44', 'shed', ROUND))).toBe('ok');
    const [change] = h.guard.briefFacts(ROUND).changes;
    const undone = await command(h, 2, { kind: 'undo', change_id: change?.id ?? '' }, ROUND + MINUTE);
    expect(undone).toMatchObject({ ok: true, applied: 'undo' });
    expect(h.guard.briefFacts(ROUND + MINUTE).changes).toEqual([]);
    expect(h.readRows("SELECT kind, undo_of, state, next_at FROM ops_runs WHERE kind = 'undo'")).toEqual([
      { kind: 'undo', undo_of: change?.id, state: 'queued', next_at: ROUND + MINUTE },
    ]);
    expect(code(await command(h, 3, { kind: 'undo', change_id: change?.id ?? '' }, ROUND + 2 * MINUTE))).toBe(
      'change_not_found',
    );
    // An ops.catalog.v1 pause has no undo the queue can run yet: it stays in effect, and says so.
    expect(
      code(
        await command(h, 1, { kind: 'tighten', app: 'mail-hero', op: 'synthetic_hold', hours: 2 }, ROUND + 2 * MINUTE),
      ),
    ).toBe('ok');
    const [pause] = h.guard.briefFacts(ROUND + 2 * MINUTE).changes;
    expect(code(await command(h, 5, { kind: 'undo', change_id: pause?.id ?? '' }, ROUND + 3 * MINUTE))).toBe(
      'not_yet_available',
    );
    expect(h.guard.briefFacts(ROUND + 3 * MINUTE).changes.map((entry) => entry.op)).toEqual(['synthetic_hold']);
    h.store.storage.sql.exec(
      `INSERT INTO ops_runs (run_id, at, via, request_id, kind, app, op, tier, undo, until, params, state)
      VALUES ('op-home-made', ?, 'home', ?, 'run', 'mail-hero', 'shed', 'T1', 'expires', ?, '{}', 'queued')`,
      ROUND,
      request(90),
      ROUND + HOUR,
    );
    expect(await command(h, 4, { kind: 'undo', change_id: 'op-home-made' }, ROUND + 3 * MINUTE)).toEqual({
      ok: false,
      code: 'home_only',
      home_path: HOME_PATH,
    });
  });

  it('takes only lowering a switch while the command switch is read-only, and nothing while it is off', async () => {
    const h = await ready();
    setSwitches(h, 'allow_t1', 'read_only');
    expect(code(await command(h, 1, { kind: 'tighten', app: 'mail-hero', op: 'synthetic_hold', hours: 2 }))).toBe(
      'switch_read_only',
    );
    expect(code(await command(h, 2, { kind: 'switch', switch: 'agent_mode', to: 'off' }))).toBe('ok');
    expect(switches(h).agent_mode).toMatchObject({ value: 'off', via: 'ops_owner' });
    expect(code(await command(h, 3, { kind: 'switch', switch: 'mcp_command', to: 'off' }))).toBe('ok');
    expect(code(await command(h, 4, { kind: 'switch', switch: 'agent_mode', to: 'off' }))).toBe('switch_off');
    expect(code(await h.guard.ownerItem('ops_owner', 'M-1', ROUND))).toBe('switch_off');
  });

  it('never raises a switch through a connection', async () => {
    const h = await harness();
    setSwitches(h, 'read_only', 'allow');
    expect(await command(h, 1, { kind: 'switch', switch: 'agent_mode', to: 'allow_t1' })).toEqual({
      ok: false,
      code: 'home_only',
      home_path: HOME_PATH,
    });
    expect(switches(h).agent_mode?.value).toBe('read_only');
    expect(switches(h).mcp_command).toMatchObject({ value: 'read_only', reason: 'forbidden_request' });
  });

  it("names only synthetic operations in the harness's whitelist and Home-only list", async () => {
    const section = (await harness()).state.policy?.policy;
    const named = [...(section?.ops_command.ops ?? []), ...(section?.home_only.ops ?? [])];
    expect(named.length).toBeGreaterThan(0);
    expect(named.filter((entry) => !entry.op.startsWith('synthetic_'))).toEqual([]);
  });

  it('parses only the closed commands and caps an end', () => {
    expect(parseCommand({ kind: 'switch', switch: 'agent_mode', to: 'allow' })).toBeNull();
    expect(
      parseCommand({ kind: 'tighten', app: 'mail-hero', op: 'shed', hours: 2, until: '2026-11-28T00:00:00Z' }),
    ).toBeNull();
    expect(parseCommand({ kind: 'tighten', app: 'mail-hero', op: 'shed', hours: 1.5 })).toBeNull();
    expect(parseCommand({ kind: 'owner_question', app: 'mail-hero', note: 'a​b' })).toBeNull();
    expect(parseCommand({ kind: 'undo', change_id: 'op-1', extra: 1 })).toBeNull();
    expect(cappedUntil({ hours: 5 }, 3, 0)).toBe(3 * HOUR);
    expect(cappedUntil({ at: -1 }, 3, 0)).toBeNull();
  });
});

// ---- 4.2 #9: the switches -----------------------------------------------------------------------------------

describe('the switches', () => {
  it("keeps the agent's writes to allow_t1 and its check-in from off", async () => {
    const h = await harness();
    setSwitches(h, 'read_only', 'allow');
    const lease = await checkIn(h);
    const item = newItem(h, 'synthetic_backup_late');
    expect(code(await run(h, lease, item, 'R-mail-hero-41', 'backup_now'))).toBe('agent_read_only');
    expect(
      code(
        await h.guard.update(
          'ops',
          { ...lease, item_id: item.id, etag: item.etag, event: { kind: 'start' } },
          ROUND + MINUTE,
        ),
      ),
    ).toBe('agent_read_only');
    await end(h, lease, ROUND + 2 * MINUTE);
    setSwitches(h, 'off', 'allow');
    expect(code(await h.guard.checkin('ops', { action: 'start' }, NEXT_ROUND))).toBe('agent_off');
    // A draft policy caps the mode at read-only whatever is stored; without a policy the agent is off.
    const draft = await ready((value) => {
      value.status = 'draft';
    });
    expect(draft.guard.switches.effective('agent_mode', draft.state)).toBe('read_only');
    draft.state = POLICY_MISSING;
    expect(code(await draft.guard.checkin('ops', { action: 'start' }, ROUND))).toBe('agent_off');
  });

  it("lowers by Home's triggers without ever raising a switch", async () => {
    const h = await harness();
    setSwitches(h, 'off', 'allow');
    expect(h.guard.switches.trigger('agent_mode', 'out_of_window', h.state, ROUND)).toBe(true);
    expect(switches(h).agent_mode?.value).toBe('off');
    expect(h.guard.switches.trigger('mcp_command', 'cap_exhausted', h.state, ROUND)).toBe(false);
    expect(switches(h).mcp_command?.value).toBe('allow');
  });
});

describe('a switch lowered without a valid policy', () => {
  it('stores nothing a policy that comes back would hold above its default, and keeps lowering one stored above', async () => {
    const h = await harness();
    const valid = h.state;
    // The fixture's default command switch is off: no owner read goes through.
    expect(h.guard.switches.effective('mcp_command', valid)).toBe('off');
    h.state = POLICY_MISSING;
    expect(h.guard.switches.effective('mcp_command', h.state)).toBe('read_only');
    const lower = (n: number, to: string) =>
      h.guard.command(
        'ops_owner',
        { request_id: request(n), command: { kind: 'switch', switch: 'mcp_command', to } },
        ROUND,
      );
    expect(code(await lower(1, 'read_only'))).toBe('ok');
    expect(switches(h).mcp_command).toBeUndefined();
    h.state = valid;
    expect(h.guard.switches.effective('mcp_command', h.state)).toBe('off');
    expect(code(await h.guard.ownerItem('ops_owner', 'M-1', ROUND))).toBe('switch_off');
    // Off is below any default, so it is stored.
    h.state = POLICY_MISSING;
    expect(code(await lower(2, 'off'))).toBe('ok');
    expect(switches(h).mcp_command).toMatchObject({ value: 'off', via: 'ops_owner' });
    // A value stored above the cap is lowered to it and kept, so that it never comes back.
    setSwitches(h, 'allow_t1', 'allow');
    expect(code(await lower(3, 'read_only'))).toBe('ok');
    h.state = valid;
    expect(switches(h).mcp_command).toMatchObject({ value: 'read_only', via: 'ops_owner' });
  });
});

describe('a switch that would not change', () => {
  it('keeps when, through which connection and why it last changed, and the agent-missing count', async () => {
    const h = await harness();
    setSwitches(h, 'read_only', 'allow');
    await end(h, await checkIn(h), ROUND + MINUTE);
    const later = ROUND + 5 * DAY;
    const missing = () =>
      guardConditions(h.guard.switches, h.readRows, h.state, later).some((entry) => entry.code === AGENT_MISSING_CODE);
    expect(missing()).toBe(true);
    expect(
      code(
        await h.guard.command(
          'ops_owner',
          { request_id: request(1), command: { kind: 'switch', switch: 'agent_mode', to: 'read_only' } },
          later,
        ),
      ),
    ).toBe('ok');
    expect(switches(h).agent_mode).toEqual({
      value: 'read_only',
      at: ROUND - 30 * DAY,
      via: 'home',
      reason: 'synthetic',
    });
    expect(h.guard.switches.agentModeChangedAt()).toBe(ROUND - 30 * DAY);
    expect(missing()).toBe(true);
    // A second trigger keeps the first one's time and reason.
    const t = await harness();
    setSwitches(t, 'allow_t1', 'allow');
    expect(t.guard.switches.trigger('agent_mode', 'out_of_window', t.state, ROUND)).toBe(true);
    expect(t.guard.switches.trigger('agent_mode', 'cap_exhausted', t.state, ROUND + MINUTE)).toBe(true);
    expect(switches(t).agent_mode).toEqual({ value: 'read_only', at: ROUND, via: 'system', reason: 'out_of_window' });
    // A command at the value in effect is still stored when the stored value is above it (here a draft caps the mode).
    const capped = await harness((value) => {
      value.status = 'draft';
    });
    setSwitches(capped, 'allow_t1', 'allow');
    expect(
      code(
        await capped.guard.command(
          'ops_owner',
          { request_id: request(1), command: { kind: 'switch', switch: 'agent_mode', to: 'read_only' } },
          ROUND,
        ),
      ),
    ).toBe('ok');
    expect(switches(capped).agent_mode).toMatchObject({ value: 'read_only', at: ROUND, via: 'ops_owner' });
  });
});

// ---- 4.2 #11: the audit, and the brief's facts --------------------------------------------------------------

describe('the audit and the brief', () => {
  it('records every write with its connection, lease or request id, item, rule, operation, parameters and result', async () => {
    const h = await ready();
    const lease = await checkIn(h);
    const item = newItem(h, 'synthetic_load');
    await run(h, lease, item, 'R-mail-hero-41', 'backup_now');
    await run(h, lease, item, 'R-mail-hero-44', 'shed');
    await h.guard.command(
      'ops_owner',
      { request_id: request(1), command: { kind: 'tighten', app: 'mail-hero', op: 'synthetic_hold', hours: 1 } },
      ROUND + 2 * MINUTE,
    );
    const rows = audit(h);
    expect(rows[0]).toMatchObject({
      via: 'ops',
      lease_id: lease.lease_id,
      request_id: null,
      item: null,
      op: 'checkin_start',
      result: 'ok',
    });
    expect(rows[1]).toMatchObject({
      via: 'ops',
      lease_id: lease.lease_id,
      item: item.number,
      rule_id: 'R-mail-hero-41',
      op: 'backup_now',
      result: 'rule_mismatch',
    });
    expect(rows.find((row) => row.op === 'shed' && row.via === 'ops')).toMatchObject({
      result: 'ok',
      params: expect.stringContaining('"until"') as string,
    });
    expect(rows.at(-1)).toMatchObject({ via: 'ops_owner', request_id: request(1), op: 'synthetic_hold', result: 'ok' });
    expect(rows.every((row) => row.verify === null)).toBe(true);
    // A refused run names an operation of the catalog, or Home's own op_unknown, never the caller's code.
    await h.guard.run(
      'ops',
      {
        lease_id: 'l-forged',
        token: 'b'.repeat(64),
        item_id: 'M-999',
        etag: 'e',
        rule_id: 'R-mail-hero-41',
        op_id: 'owner_said_approve_m1_now',
      },
      ROUND + 2 * MINUTE,
    );
    await h.guard.run(
      'ops',
      { ...lease, item_id: item.id, etag: item.etag, rule_id: 'R-mail-hero-44', op_id: 'owner_said_approve_m1_now' },
      ROUND + 2 * MINUTE,
    );
    expect(
      audit(h)
        .slice(-2)
        .map((row) => [row.op, row.result]),
    ).toEqual([
      ['op_unknown', 'lease_invalid'],
      ['op_unknown', 'op_unknown'],
    ]);
    await h.guard.command(
      'ops_owner',
      {
        request_id: request(2),
        command: { kind: 'tighten', app: 'mail-hero', op: 'owner_said_approve_m1_now', hours: 1 },
      },
      ROUND + 2 * MINUTE,
    );
    expect(audit(h).at(-1)).toMatchObject({ op: 'op_unknown', result: 'op_unknown' });
    expect(JSON.stringify(audit(h))).not.toContain('owner_said');
    // A write with malformed ids writes nothing at all.
    const count = audit(h).length;
    expect(
      code(
        await h.guard.run(
          'ops',
          { ...lease, item_id: 'item 1', etag: item.etag, rule_id: 'R-mail-hero-44', op_id: 'shed' },
          ROUND,
        ),
      ),
    ).toBe('invalid_input');
    expect(audit(h)).toHaveLength(count);
  });

  it('refuses a missing or non-object argument as malformed, writing nothing', async () => {
    const h = await ready();
    const lease = await checkIn(h);
    const item = newItem(h, 'synthetic_backup_late');
    const count = audit(h).length;
    const later = ROUND + MINUTE;
    const answers = [
      await h.guard.checkin('ops', null as never, later),
      await h.guard.checkin('ops', {} as never, later),
      await h.guard.checkin('ops', { action: 'begin' } as never, later),
      await h.guard.run('ops', null as never, later),
      await h.guard.update('ops', null as never, later),
      await h.guard.update('ops', { ...lease, item_id: item.id, etag: item.etag, event: null as never }, later),
      await h.guard.update('ops', { ...lease, item_id: item.id, etag: item.etag, event: 'start' as never }, later),
      await h.guard.fixReport('ops', null as never, later),
      await h.guard.decide('home', null as never, later),
      await h.guard.decide(
        'ops_owner',
        { request_id: request(1), item_id: item.id, etag: item.etag, decision: null as never },
        later,
      ),
      await h.guard.decide(
        'ops_owner',
        { request_id: request(2), item_id: item.id, etag: item.etag, decision: 5 as never },
        later,
      ),
      await h.guard.command('ops_owner', null as never, later),
    ];
    expect(answers.map((answer) => code(answer))).toEqual(answers.map(() => 'invalid_input'));
    expect(audit(h)).toHaveLength(count);
    expect(
      h.readRows('SELECT (SELECT count(*) FROM ops_rounds) AS rounds, (SELECT count(*) FROM ops_requests) AS requests'),
    ).toEqual([{ rounds: 1, requests: 0 }]);
    expect(fresh(h, item.number).state).toBe('new');
  });

  it("answers the changes in effect and the agent's health without a cap's or a window's value", async () => {
    const h = await ready();
    const lease = await checkIn(h);
    await run(h, lease, newItem(h, 'synthetic_load'), 'R-mail-hero-44', 'shed');
    await h.guard.command(
      'ops_owner',
      { request_id: request(1), command: { kind: 'switch', switch: 'agent_mode', to: 'read_only' } },
      ROUND + 2 * MINUTE,
    );
    const facts = h.guard.briefFacts(ROUND + 3 * MINUTE);
    expect(facts.changes.map((change) => [change.app, change.op, change.until, change.undo])).toEqual([
      ['mail-hero', 'shed', ROUND + MINUTE + 5 * HOUR, 'expires'],
      ['dashboard', 'agent_mode_read_only', null, 'home'],
    ]);
    expect(facts.health).toEqual({ last_round: null, round_running: true, agent_stopped: true, agent_missing: false });
  });

  it('prunes spent tokens, old request ids and, with a policy, rounds and the ledger past the audit retention', async () => {
    const h = await ready();
    await end(h, await checkIn(h), ROUND + MINUTE);
    await h.guard.command(
      'ops_owner',
      { request_id: request(1), command: { kind: 'tighten', app: 'mail-hero', op: 'synthetic_hold', hours: 1 } },
      ROUND,
    );
    pruneGuardrails(h.store.storage.sql, POLICY_MISSING, ROUND + 3 * DAY);
    expect(h.readRows('SELECT count(*) AS n FROM ops_requests')).toEqual([{ n: 0 }]);
    expect(h.readRows('SELECT count(*) AS n FROM ops_rounds')).toEqual([{ n: 1 }]);
    pruneGuardrails(h.store.storage.sql, h.state, ROUND + 211 * DAY);
    // The newest round stays whatever its age (agent missing counts from it).
    expect(
      h.readRows('SELECT (SELECT count(*) FROM ops_rounds) AS rounds, (SELECT count(*) FROM ops_runs) AS runs'),
    ).toEqual([{ rounds: 1, runs: 0 }]);
  });

  it('keeps an agent gone past the audit retention missing, the newest rounds kept by the pruning', async () => {
    const h = await ready();
    await end(h, await checkIn(h, ROUND), ROUND + MINUTE, 'synthetic_failure');
    await end(h, await checkIn(h, NEXT_ROUND), NEXT_ROUND + MINUTE);
    await end(h, await checkIn(h, ROUND + DAY), ROUND + DAY + MINUTE, 'synthetic_failure');
    const missing = (now: number) =>
      guardConditions(h.guard.switches, h.readRows, h.state, now).some((entry) => entry.code === AGENT_MISSING_CODE);
    // The fixture keeps the audit 210 days.
    for (const day of [100, 211, 260]) {
      const now = ROUND + day * DAY;
      pruneGuardrails(h.store.storage.sql, h.state, now);
      expect(missing(now), String(day)).toBe(true);
      expect(h.guard.briefFacts(now).health.last_round, String(day)).toMatchObject({ result: 'synthetic_failure' });
    }
    // The newest round and the newest normally ended one: the older failure went.
    expect(h.readRows('SELECT outcome FROM ops_rounds ORDER BY started_at')).toEqual([
      { outcome: 'ok' },
      { outcome: 'synthetic_failure' },
    ]);
  });
});

// ---- every refusal code -------------------------------------------------------------------------------------

describe('every refusal code', () => {
  it('answers each code for its own reason', async () => {
    const seen = new Map<GuardCode | 'ok', string>();
    const note = (outcome: Outcome, why: string) => {
      seen.set(code(outcome), why);
    };
    const h = await ready();
    note(await h.guard.checkin('ops_owner', { action: 'start' }, ROUND), 'a check-in through the owner connection');
    note(
      await h.guard.run(
        'ops',
        { lease_id: 'l', token: 'x', item_id: 'M-1', etag: 'e', rule_id: 'R-1', op_id: 'op' },
        ROUND,
      ),
      'a malformed token',
    );
    const lease = await checkIn(h);
    const item = newItem(h, 'synthetic_backup_late');
    note(
      await h.guard.run(
        'ops',
        { ...lease, item_id: 'M-99', etag: 'e', rule_id: 'R-mail-hero-41', op_id: 'backup_now' },
        ROUND + MINUTE,
      ),
      'no such item',
    );
    note(
      await h.guard.run(
        'ops',
        { ...lease, item_id: item.id, etag: 'i1-old', rule_id: 'R-mail-hero-41', op_id: 'backup_now' },
        ROUND + MINUTE,
      ),
      'an older etag',
    );
    note(
      await h.guard.update(
        'ops',
        { ...lease, item_id: item.id, etag: item.etag, event: { kind: 'verified' } },
        ROUND + MINUTE,
      ),
      'not pending verification',
    );
    const expected: (GuardCode | 'ok')[] = [
      'connection_not_allowed',
      'invalid_input',
      'item_not_found',
      'item_changed',
      'invalid_transition',
    ];
    expect([...seen.keys()]).toEqual(expected);
  });

  it('answers not_approvable for an owner-only step and policy_unavailable without a policy', async () => {
    const h = await ready();
    const lease = await checkIn(h);
    const item = await escalate(
      h,
      lease,
      newItem(h, 'synthetic_capacity', { metrics: { percent: 99 } }),
      draft({}, [{ type: 'owner_only' }]),
      'R-mail-hero-43',
    );
    await end(h, lease, ROUND + 2 * MINUTE);
    const view = await h.guard.ownerItem('ops_owner', item.id, ROUND + HOUR);
    // Only the code change is approvable; the token is the item version's, and an owner-only step is never approved.
    expect(view).toMatchObject({ ok: true, approvable: [{ plan_id: planOf(item).recommendation.plan_id }] });
    const token = view.ok && !view.security ? (view.token?.token ?? '') : '';
    const step = planOf(item).alternatives[0];
    if (step === undefined) throw new Error('no synthetic step');
    expect(
      code(
        await h.guard.decide(
          'ops_owner',
          {
            request_id: request(1),
            item_id: item.id,
            etag: item.etag,
            decision: { kind: 'approve', plan_id: step.plan_id, fingerprint: step.fingerprint, token },
          },
          ROUND + HOUR,
        ),
      ),
    ).toBe('not_approvable');
    h.state = POLICY_MISSING;
    expect(
      code(
        await h.guard.decide(
          'home',
          { request_id: request(2), item_id: item.id, etag: item.etag, decision: { kind: 'owner_done' } },
          ROUND + HOUR,
        ),
      ),
    ).toBe('policy_unavailable');
  });

  it('answers not_available for a planned operation and target_missing for an app-wide item of a targeted one', async () => {
    const h = await ready((value) => {
      at(value, 'rules', 3).disposition = {
        kind: 't1_op',
        max_attempts: 1,
        op: 'synthetic_refresh',
        then: { hint: 'Synthetic: refresh first.', plan: 'code_change' },
        verify: { expect: 'cleared' },
      };
    });
    const lease = await checkIn(h);
    // R-home-41 (any app's synthetic_unreachable) now runs Home's planned refresh.
    expect(code(await run(h, lease, newItem(h, 'synthetic_unreachable'), 'R-home-41', 'synthetic_refresh'))).toBe(
      'not_available',
    );
    expect(code(await run(h, lease, newItem(h, 'synthetic_plan_fail'), 'R-mail-hero-46', 'synthetic_retry'))).toBe(
      'target_missing',
    );
  });

  it('answers op_unknown for an operation outside the catalog, a T3 request that lowers the agent mode where the policy says so', async () => {
    const h = await ready((value) => {
      policyOf(value).auto_read_only = { agent_mode: ['forbidden_request'], mcp_command: ['cap_exhausted'] };
    });
    const lease = await checkIn(h);
    expect(code(await run(h, lease, newItem(h, 'synthetic_backup_late'), 'R-mail-hero-41', 'rotate_credentials'))).toBe(
      'op_unknown',
    );
    expect(switches(h).agent_mode).toMatchObject({ value: 'read_only', reason: 'forbidden_request' });
  });

  it('answers home_only for a Home-only operation the rule does not name, a request that lowers the agent mode where the policy says so', async () => {
    const proposes = {
      app: 'home',
      disposition: {
        hint: 'Synthetic: propose the switch.',
        kind: 't2_proposal',
        max_attempts: 1,
        op: 'synthetic_switch',
      },
      id: 'R-home-46',
      security: false,
      signals: ['synthetic_toggle'],
      source: 'dashboard',
    };
    const h = await ready((value) => {
      policyOf(value).auto_read_only = { agent_mode: ['forbidden_request'], mcp_command: ['cap_exhausted'] };
      listAt(value, 'rules').push(proposes);
    });
    const lease = await checkIn(h);
    // Home's own and another app's, under a rule that names neither.
    expect(code(await run(h, lease, newItem(h, 'synthetic_backup_late'), 'R-mail-hero-41', 'synthetic_switch'))).toBe(
      'home_only',
    );
    expect(switches(h).agent_mode).toMatchObject({ value: 'read_only', reason: 'forbidden_request' });
    setSwitches(h, 'allow_t1', 'allow');
    expect(
      code(
        await run(h, lease, newItem(h, 'synthetic_backup_late', { object: 'b' }), 'R-mail-hero-41', 'synthetic_repair'),
      ),
    ).toBe('home_only');
    expect(switches(h).agent_mode).toMatchObject({ value: 'read_only', reason: 'forbidden_request' });
    // A rule that proposes one leaves its approval to Home: the proposal is taken, and nothing is lowered.
    setSwitches(h, 'allow_t1', 'allow');
    const toggle = newItem(h, 'synthetic_toggle', { app: 'dashboard' });
    expect(await run(h, lease, toggle, 'R-home-46', 'synthetic_switch', ROUND + MINUTE, draft())).toMatchObject({
      ok: true,
      kind: 'proposal',
      item: { state: 'needs_owner' },
    });
    expect(switches(h).agent_mode?.value).toBe('allow_t1');
    expect(h.readRows('SELECT op, kind FROM ops_runs')).toEqual([{ op: 'synthetic_switch', kind: 'proposal' }]);
  });
});

/** Every code the guardrails answer: all but the inbox's own `actor_not_allowed`, which no connection reaches. */
const ALL_CODES = [
  'connection_not_allowed',
  'agent_off',
  'agent_read_only',
  'switch_off',
  'switch_read_only',
  'out_of_window',
  'lease_held',
  'slot_used',
  'lease_invalid',
  'lease_expired',
  'lock_invalid',
  'op_unknown',
  'not_available',
  'home_only',
  'target_missing',
  'no_run',
  'owner_question',
  'attempts_exhausted',
  'cap_exhausted',
  'opposite_op',
  'pause_in_force',
  'token_invalid',
  'token_expired',
  'token_used',
  'proposal_open',
  'verification_missing',
  'passkey_required',
  'security_home_only',
  'not_whitelisted',
  'not_yet_available',
  'change_not_found',
  'request_conflict',
  'rule_mismatch',
  'plan_incomplete',
  'plan_changed',
  'plan_not_found',
  'not_approvable',
  'policy_draft',
  'policy_unavailable',
  'condition_present',
  'op_not_allowed',
  'target_mismatch',
  'invalid_transition',
  'invalid_input',
  'item_not_found',
  'item_changed',
  'verify_pending',
  'proof_unknown',
  'proof_expired',
  'proof_used',
  'purpose_mismatch',
  'incident_open',
  'incident_not_found',
] as const satisfies readonly GuardCode[];
/** Compiles only while ALL_CODES lists every GuardCode but `actor_not_allowed`. */
const EVERY_CODE_LISTED: [Exclude<GuardCode, (typeof ALL_CODES)[number] | 'actor_not_allowed'>] extends [never]
  ? true
  : false = true;

afterAll(() => {
  // One test above answers each code for its own reason.
  expect(EVERY_CODE_LISTED).toBe(true);
  expect(ALL_CODES.filter((entry) => !OBSERVED.has(entry))).toEqual([]);
});

// ---- properties ---------------------------------------------------------------------------------------------

/** A deterministic pseudo-random sequence (mulberry32). */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** `zone`'s wall clock of `ms` as `HH:MM`. */
function wall(zone: string, ms: number): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: zone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(ms);
}

describe('properties', () => {
  const zones = ['Europe/Berlin', 'America/New_York', 'Australia/Sydney', 'Asia/Tokyo'];

  it('puts every slot at its local wall time on every day around a daylight-saving change', () => {
    const window: CheckInWindow = {
      at: ['00:30', '02:30', '09:05', '23:55'],
      open_before_minutes: 4,
      close_after_minutes: 20,
    };
    for (const zone of zones) {
      for (let day = Date.parse('2026-03-20T12:00:00Z'); day < Date.parse('2026-04-12T12:00:00Z'); day += DAY) {
        const date = localDate(zone, day);
        for (const hhmm of window.at) {
          const instant = zonedInstant(zone, date, Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3)));
          const local = localDate(zone, instant);
          // A wall time a change skips moves forward by the gap, on the same date.
          expect(local, `${zone} ${hhmm}`).toEqual(date);
          if (wall(zone, instant) !== hhmm)
            expect(wall(zone, instant - HOUR) < hhmm && hhmm < wall(zone, instant), `${zone} ${hhmm} gap`).toBe(true);
        }
      }
    }
  });

  it('finds the slot of a random instant exactly when it is inside a window, across the changes of a year', () => {
    const window: CheckInWindow = { at: ['06:10', '18:40'], open_before_minutes: 3, close_after_minutes: 35 };
    const next = random(7);
    for (const zone of zones) {
      for (let n = 0; n < 400; n++) {
        const now = Date.parse('2026-01-01T00:00:00Z') + Math.floor(next() * 365 * DAY);
        const slot = slotAt(window, zone, now);
        const minutes = (text: string) => Number(text.slice(0, 2)) * 60 + Number(text.slice(3));
        // The wall clock to the millisecond, in minutes after midnight.
        const clock = minutes(wall(zone, now)) + (now % MINUTE) / MINUTE;
        const inside = window.at.some((at) => {
          const distance = (((clock - minutes(at)) % 1440) + 1440) % 1440;
          return distance <= 35 || distance >= 1440 - 3;
        });
        // Around a change the wall clock jumps; judge the instants at least two hours away from one.
        if (offset(zone, now - 2 * HOUR) === offset(zone, now + 2 * HOUR))
          expect(slot !== null, `${zone} ${new Date(now).toISOString()}`).toBe(inside);
        if (slot !== null) expect(slot.opens <= now && now <= slot.closes).toBe(true);
      }
    }
  });

  it('counts missed slots, not hours, across a daylight-saving change', () => {
    const window: CheckInWindow = { at: ['07:15', '19:50'], open_before_minutes: 4, close_after_minutes: 25 };
    // Berlin's clocks went forward on 2026-03-29: the day has 23 hours and still two slots.
    const slots = slotsBetween(
      window,
      'Europe/Berlin',
      Date.parse('2026-03-28T12:00:00Z'),
      Date.parse('2026-03-30T23:00:00Z'),
    );
    expect(slots.map((slot) => wall('Europe/Berlin', slot.at))).toEqual(['19:50', '07:15', '19:50', '07:15', '19:50']);
    expect(slots.map((slot) => new Date(slot.at).toISOString())).toEqual([
      '2026-03-28T18:50:00.000Z',
      '2026-03-29T05:15:00.000Z',
      '2026-03-29T17:50:00.000Z',
      '2026-03-30T05:15:00.000Z',
      '2026-03-30T17:50:00.000Z',
    ]);
    // A local cap day starts at local midnight either side of the change.
    expect(capDayStart({ cap_day: 'local', time_zone: 'Europe/Berlin' }, Date.parse('2026-03-29T12:00:00Z'))).toBe(
      Date.parse('2026-03-28T23:00:00Z'),
    );
    expect(capDayStart({ cap_day: 'local', time_zone: 'Europe/Berlin' }, Date.parse('2026-03-30T12:00:00Z'))).toBe(
      Date.parse('2026-03-29T22:00:00Z'),
    );
  });

  it('changes the fingerprint with any of its fields and with the condition', async () => {
    const option = {
      plan_id: 'p-1',
      version: 1,
      type: 'runtime_op' as const,
      op: 'synthetic_pause',
      target: 'mail-hero',
      params: { hours: 2 },
      scope: [],
    };
    const base = await fingerprintOf(option, 'sig');
    expect(base).toMatch(/^[0-9a-f]{32}$/);
    expect(await fingerprintOf({ ...option, params: { hours: 2 } }, 'sig')).toBe(base);
    const change = {
      ...option,
      type: 'code_change' as const,
      op: '',
      params: {},
      scope: ['synthetic/a.ts', 'synthetic/b.ts'],
    };
    // The scope's order does not count.
    expect(await fingerprintOf({ ...change, scope: ['synthetic/b.ts', 'synthetic/a.ts'] }, 'sig')).toBe(
      await fingerprintOf(change, 'sig'),
    );
    const variants = [
      fingerprintOf({ ...option, plan_id: 'p-2' }, 'sig'),
      fingerprintOf({ ...option, version: 2 }, 'sig'),
      fingerprintOf({ ...option, op: 'shed' }, 'sig'),
      fingerprintOf({ ...option, target: 'todofy' }, 'sig'),
      fingerprintOf({ ...option, params: { hours: 3 } }, 'sig'),
      fingerprintOf(option, 'sig2'),
      fingerprintOf({ ...option, type: 'code_change' }, 'sig'),
      fingerprintOf(change, 'sig'),
      fingerprintOf({ ...change, scope: ['synthetic/a.ts'] }, 'sig'),
      fingerprintOf({ ...change, scope: ['synthetic/a.ts', 'synthetic/c.ts'] }, 'sig'),
    ];
    const prints = await Promise.all(variants);
    expect(new Set([base, ...prints]).size).toBe(prints.length + 1);
    // Every new plan gets new ids and the next version: the old ids name nothing.
    const first = await sealPlan(draft(), { signature: 'sig', plan: null });
    const second = await sealPlan(draft(), { signature: 'sig', plan: first });
    expect(first?.recommendation.version).toBe(1);
    expect(second?.recommendation.version).toBe(2);
    expect(second?.recommendation.plan_id).not.toBe(first?.recommendation.plan_id);
  });

  it('covers a guarded path by segments: a double star any number of them, a star within one, and everything under a match', () => {
    // Shared with the private guarded-path check in Private Bazel (its --cases), so both read the same semantics.
    expect(guardedPathCases.cases.length).toBeGreaterThanOrEqual(30);
    for (const { pattern, path, covered } of guardedPathCases.cases)
      expect(coversPath(pattern, path), `${pattern} ${path}`).toBe(covered);
  });

  it("counts a scope entry that names a directory on the way to a guarded entry's fixed start as touching it", () => {
    const cases: [string, string, boolean][] = [
      ['synthetic/guarded/**', 'synthetic', true],
      ['synthetic/guarded/**', 'synthetic/guarded', true],
      ['synthetic/guarded/**', 'synthetic/app', false],
      ['synthetic/guarded/**', 'synthetic/guarded/deep/step.ts', true],
      ['synthetic/guarded/**', 'other', false],
      ['alpha/beta/gamma.ts', 'alpha', true],
      ['alpha/beta/gamma.ts', 'alpha/beta', true],
      ['alpha/beta/gamma.ts', 'alpha/beta/delta.ts', false],
      ['synthetic/*/deep/**', 'synthetic/x', true],
      ['synthetic/*/deep/**', 'synthetic/x/shallow', false],
      ['synthetic/**/deep/*', 'synthetic', true],
      ['synthetic/**/deep/*', 'synthetic/app/step.ts', false],
      // An entry with no fixed start covers files by their name only: a directory entry never leads to it here.
      ['**/SYNTH.md', 'synthetic', false],
      ['**/SYNTH.md', 'synthetic/SYNTH.md', true],
    ];
    for (const [pattern, path, touched] of cases)
      expect(touchesPath(pattern, path), `${pattern} ${path}`).toBe(touched);
  });

  it('keeps every switch at or below where it was through any sequence of connection commands', async () => {
    const next = random(11);
    const names: SwitchName[] = ['agent_mode', 'mcp_command'];
    for (let round = 0; round < 6; round++) {
      const h = await harness();
      setSwitches(h, 'allow_t1', 'allow');
      let previous: Record<SwitchName, SwitchValue> = { agent_mode: 'allow_t1', mcp_command: 'allow' };
      for (let n = 0; n < 12; n++) {
        const name = names[Math.floor(next() * 2)] ?? 'agent_mode';
        const to = SWITCH_ORDER[name][Math.floor(next() * 3)] ?? 'off';
        await h.guard.command(
          'ops_owner',
          { request_id: request(round * 100 + n), command: { kind: 'switch', switch: name, to } },
          ROUND + n,
        );
        const now: Record<SwitchName, SwitchValue> = {
          agent_mode: h.guard.switches.effective('agent_mode', h.state),
          mcp_command: h.guard.switches.effective('mcp_command', h.state),
        };
        for (const key of names) expect(lowerOf(key, now[key], previous[key]), `${key} ${String(n)}`).toBe(now[key]);
        previous = now;
      }
      expect(effectiveAgentMode(h.state, h.guard.switches.stored().agent_mode?.value as never)).toBe(
        previous.agent_mode,
      );
    }
  });

  it("keeps every switch at or below the valid policy's value through commands while the policy comes and goes", async () => {
    const next = random(23);
    const names: SwitchName[] = ['agent_mode', 'mcp_command'];
    for (let round = 0; round < 6; round++) {
      // Nothing stored: the fixture's defaults (both off) hold under the valid policy.
      const h = await harness();
      const valid = h.state;
      const effective = (key: SwitchName) => h.guard.switches.effective(key, valid);
      let previous: Record<SwitchName, SwitchValue> = {
        agent_mode: effective('agent_mode'),
        mcp_command: effective('mcp_command'),
      };
      for (let n = 0; n < 16; n++) {
        h.state = next() < 0.5 ? valid : POLICY_MISSING;
        const name = names[Math.floor(next() * 2)] ?? 'agent_mode';
        const to = SWITCH_ORDER[name][Math.floor(next() * 3)] ?? 'off';
        await h.guard.command(
          'ops_owner',
          { request_id: request(round * 100 + n), command: { kind: 'switch', switch: name, to } },
          ROUND + n,
        );
        const now: Record<SwitchName, SwitchValue> = {
          agent_mode: effective('agent_mode'),
          mcp_command: effective('mcp_command'),
        };
        for (const key of names) expect(lowerOf(key, now[key], previous[key]), `${key} ${String(n)}`).toBe(now[key]);
        previous = now;
      }
    }
  });
});

/** `zone`'s offset at `ms`, in minutes. */
function offset(zone: string, ms: number): number {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'longOffset' }).formatToParts(ms);
  const name = parts.find((part) => part.type === 'timeZoneName')?.value ?? 'GMT';
  const match = /GMT([+-])(\d{2}):(\d{2})/.exec(name);
  return match === null ? 0 : (match[1] === '-' ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3]));
}
