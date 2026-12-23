/**
 * The guardrails tests of the round and its lease, a missing agent, the fix runs, Home's approval of code changes by
 * the policy and the explanations of items Home may not approve itself. guardrails.test.ts registers them, so its check
 * that the guardrails answered every refusal code counts their answers too.
 */
import { describe, expect, it } from 'vitest';
import { AGENT_MISSING_CODE, guardConditions, OUT_OF_WINDOW_CODE } from '../src/guardrails/conditions.ts';
import type { GuardCode } from '../src/guardrails/gate.ts';
import { projectItems } from '../src/items/project.ts';
import type { Item } from '../src/items/schema.ts';
import { POLICY_MISSING } from '../src/ops-policy.ts';
import { fromBase64Url } from '../src/webauthn.ts';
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
  request,
  ROUND,
  setSwitches,
  switches,
  text,
  type Harness,
} from './guardrails-fixture.ts';
import { at, type JsonObject } from './ops-policy-fixture.ts';
import {
  approval,
  approve,
  audited,
  BACKUP,
  code,
  conditions,
  decide,
  end,
  fresh,
  handed,
  lockOf,
  owned,
  params,
  planOf,
  policyOf,
  raise,
  raised,
  ready,
  repoLayout,
  report,
  run,
  start,
} from './guardrails-steps.ts';

/**
 * The policy approves code changes itself, at most `attempts` times an item; `plan` is what the capacity rule asks for,
 * which the fixture leaves to the owner.
 */
const auto =
  (attempts = 1, plan = 'code_change') =>
  (value: JsonObject) => {
    at(policyOf(value), 'fix_run').auto_approve = true;
    at(policyOf(value), 'attempts').max_per_item_rule = attempts;
    const capacity = (value.rules as JsonObject[]).find((rule) => rule.id === 'R-mail-hero-43') ?? {};
    at(capacity, 'disposition').plan = plan;
  };

/** The round, a missing agent, the fix runs, Home's approval by the policy and the explanations it may not approve. */
export function roundCases(): void {
  // ---- 4.2 #2: the lease -----------------------------------------------------------------------------------

  describe('the round and its lease', () => {
    it('checks in only inside an ops-round window, its edges included', async () => {
      const h = await ready();
      const open = ROUND - 3 * MINUTE,
        close = ROUND + 35 * MINUTE;
      expect(await start(h, open - 1)).toBe('out_of_window');
      const first = await h.guard.checkin('ops', { action: 'start' }, open);
      expect(first).toMatchObject({ ok: true, expires_at: open + 17 * MINUTE });
      if (!first.ok) throw new Error('refused');
      expect(first.lease_id).toMatch(/^l-[0-9a-f-]{36}$/);
      expect(first.token).toMatch(/^[0-9a-f]{64}$/);
      // The token is stored only as its hash.
      expect(JSON.stringify(h.readRows('SELECT * FROM ops_rounds'))).not.toContain(first.token);
      await end(h, { lease_id: first.lease_id, token: first.token ?? '' }, open + MINUTE);
      expect(await start(h, close)).toBe('ok');
    });

    it('only refuses and audits a lone check-in outside its windows, leaving the mode and opening no item', async () => {
      const h = await ready();
      const late = ROUND + 2 * HOUR;
      expect(await start(h, late)).toBe('out_of_window');
      expect(switches(h).agent_mode?.value).toBe('allow_t1');
      expect(h.guard.switches.incidents()).toEqual({});
      expect(conditions(h, late)).toEqual([]);
      expect(audit(h).at(-1)).toMatchObject({ via: 'ops', op: 'checkin_start', result: 'out_of_window' });
      // A round in the next window still checks in; one more stray check-in a day after the first is again lone.
      expect(await start(h, late + DAY + MINUTE)).toBe('out_of_window');
      expect(switches(h).agent_mode?.value).toBe('allow_t1');
      expect(h.guard.switches.incidents()).toEqual({});
    });

    it('refuses a second check-in outside its windows within a day, opens its critical item and lowers the agent mode', async () => {
      const h = await ready();
      const outside = ROUND + 3 * HOUR;
      expect(await start(h, outside - HOUR)).toBe('out_of_window');
      expect(await start(h, outside)).toBe('out_of_window');
      expect(switches(h).agent_mode).toMatchObject({ value: 'read_only', via: 'system', reason: 'out_of_window' });
      expect(guardConditions(h.guard.switches, h.readRows, h.state, outside)).toEqual([
        { source: 'dashboard', code: OUT_OF_WINDOW_CODE, severity: 'critical', metrics: { calls: 1 } },
      ]);
      expect(audit(h).at(-1)).toMatchObject({ via: 'ops', op: 'checkin_start', result: 'out_of_window' });
      // A policy that does not list the trigger leaves the mode; the item opens all the same.
      const quiet = await ready((value) => {
        policyOf(value).auto_read_only = { agent_mode: ['cap_exhausted'], mcp_command: ['forbidden_request'] };
      });
      expect(await start(quiet, outside - HOUR)).toBe('out_of_window');
      expect(await start(quiet, outside)).toBe('out_of_window');
      expect(switches(quiet).agent_mode?.value).toBe('allow_t1');
      expect(conditions(quiet, outside)).toEqual([OUT_OF_WINDOW_CODE]);
    });

    it('has one holder at a time and takes a slot at most twice', async () => {
      const h = await ready();
      const lease = await checkIn(h);
      expect(await start(h, ROUND + MINUTE)).toBe('lease_held');
      await end(h, lease, ROUND + 2 * MINUTE);
      const again = await checkIn(h, ROUND + 3 * MINUTE);
      await end(h, again, ROUND + 4 * MINUTE);
      expect(await start(h, ROUND + 5 * MINUTE)).toBe('slot_used');
      // The next slot is a new one.
      expect(await start(h, NEXT_ROUND)).toBe('ok');
    });

    it('fails a round whose lease ran out: its writes and its end are refused', async () => {
      const h = await ready();
      const lease = await checkIn(h);
      const item = newItem(h, 'synthetic_backup_late');
      const after = ROUND + 17 * MINUTE;
      expect(code(await run(h, lease, item, { ...BACKUP, now: after }))).toBe('lease_expired');
      expect(code(await h.guard.checkin('ops', { action: 'end', ...lease, outcome: 'ok' }, after))).toBe(
        'lease_expired',
      );
      for (const outcome of ['running', 'expired'])
        expect(code(await h.guard.checkin('ops', { action: 'end', ...lease, outcome }, ROUND + MINUTE))).toBe(
          'invalid_input',
        );
      expect(h.guard.briefFacts(after).health).toMatchObject({
        last_round: { result: 'expired', at: after },
        round_running: false,
      });
      // A new round of the same slot may start once the old one is over.
      expect(await start(h, after)).toBe('ok');
    });

    it('takes every other write only with the lease id and its token', async () => {
      const h = await ready();
      const lease = await checkIn(h);
      const item = newItem(h, 'synthetic_backup_late');
      const other = { lease_id: lease.lease_id, token: 'a'.repeat(64) };
      expect(code(await run(h, other, item, BACKUP))).toBe('lease_invalid');
      expect(code(await run(h, { ...lease, lease_id: 'l-unknown' }, item, BACKUP))).toBe('lease_invalid');
      await end(h, lease, ROUND + 2 * MINUTE);
      expect(code(await run(h, lease, item, { ...BACKUP, now: ROUND + 3 * MINUTE }))).toBe('lease_invalid');
    });

    it('accepts a window that reaches into the next day', async () => {
      const h = await ready((value) => {
        at(policyOf(value), 'windows').ops_round = { at: ['23:50'], close_after_minutes: 30, open_before_minutes: 6 };
      });
      // 00:10 in Tokyo on 2026-11-29 belongs to the 23:50 slot of 2026-11-28.
      expect(await start(h, Date.parse('2026-11-28T15:10:00Z'))).toBe('ok');
      expect(h.readRows<{ slot: number }>('SELECT slot FROM ops_rounds')[0]?.slot).toBe(
        Date.parse('2026-11-28T14:50:00Z'),
      );
    });
  });

  describe('agent missing', () => {
    it('counts missed slots after the last normal round, clears with the next one, and judges nothing before the first', async () => {
      const h = await ready();
      const missing = (now: number) => conditions(h, now).includes(AGENT_MISSING_CODE);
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
      const missing = (now: number) => conditions(h, now).includes(AGENT_MISSING_CODE);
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
      expect(conditions(h, later)).toEqual([AGENT_MISSING_CODE]);
      setSwitches(h, 'off', 'allow', ROUND + 4 * DAY);
      expect(conditions(h, later)).toEqual([]);
      setSwitches(h, 'read_only', 'allow', ROUND + 4 * DAY);
      expect(conditions(h, later)).toEqual([]);
      expect(guardConditions(h.guard.switches, h.readRows, POLICY_MISSING, later)).toEqual([]);
    });
  });

  // ---- the fix runs ----------------------------------------------------------------------------------------

  describe('the fix runs', () => {
    /** An item approved for a code change by the owner, its plan written in a round that has ended. */
    async function approvedFix(h: Harness, n = 1): Promise<Item> {
      const item = await raised(h, 'synthetic_capacity', draft(), { object: `fix-${String(n)}` });
      expect(code(await approve(h, item, n))).toBe('ok');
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
      expect(await handed(h, FIX + MINUTE)).toEqual([[], []]);
      const lock = listed.fixes[0]?.lock;
      if (lock === undefined) throw new Error('no lock');
      // The report is taken under the lock, outside the window and in read-only mode.
      setSwitches(h, 'read_only', 'allow');
      const merged = await report(h, lock, first, { result: 'merged', commit: 'a'.repeat(40) }, FIX + HOUR);
      expect(merged).toMatchObject({ ok: true, item: { state: 'fixed_pending_verify' } });
      // The audit records which commit fixed it.
      expect(params(h, 'fix_merged')).toEqual([{ commit: 'a'.repeat(40) }]);
      setSwitches(h, 'allow_t1', 'allow');
      // Today's merge is done: nothing more until the next cap day.
      expect(await handed(h, FIX + 10 * MINUTE)).toEqual([[], []]);
      // The next day's lock is the second one's. A merge reported without its commit records none.
      const next = await lockOf(h, FIX + DAY);
      expect(code(await report(h, next, second, { result: 'merged' }, FIX + DAY + MINUTE))).toBe('ok');
      expect(params(h, 'fix_merged')).toEqual([{ commit: 'a'.repeat(40) }, {}]);
    });

    it("hands out no approved fix whose problem went away before a run took it, but a security item's still", async () => {
      const h = await ready((value) => {
        at(policyOf(value), 'owner_caps').approve_code_fix = 3;
      });
      const lease = await checkIn(h);
      const gone = await raise(h, lease, 'synthetic_capacity', draft(), { object: 'fix-1' });
      const still = await raise(h, lease, 'synthetic_capacity', draft(), { object: 'fix-2' });
      const gap = await raise(h, lease, 'synthetic_gap', draft({ target: 'dashboard' }));
      await end(h, lease, ROUND + 2 * MINUTE);
      expect(code(await approve(h, gone, 1))).toBe('ok');
      expect(code(await approve(h, still, 2))).toBe('ok');
      // Only Home decides a security item, with the owner's passkey.
      const proof = await h.proofs.issue({ ...approval(gap), kind: 'approve', item: gap.id });
      const view = await owned(h, gap, 'home');
      if (!view.ok) throw new Error(view.code);
      expect(code(await decide(h, gap, 3, approval(gap), { via: 'home', proof, etag: view.etag }))).toBe('ok');
      const recover = (item: Item) => {
        h.store.storage.sql.exec("UPDATE ops_items SET active = 0, object = '' WHERE number = ?", item.number);
      };
      recover(gone);
      // The day's one merge goes to the problem that is still there, although its approval is the newer one.
      expect(await handed(h, FIX)).toEqual([[still.id], []]);
      expect(fresh(h, gone.number).state).toBe('approved_pending_fix');
      // The next day nothing else waits: the owner's fix of the gap is handed out although its signal went quiet.
      h.store.storage.sql.exec("UPDATE ops_items SET state = 'closed' WHERE number = ?", still.number);
      recover(gap);
      expect(await handed(h, FIX + DAY)).toEqual([[gap.id], []]);
    });

    it('refuses a report without the lock, or once a newer handout took the item', async () => {
      const h = await ready();
      const item = await approvedFix(h);
      const lock = await lockOf(h);
      const merged = (fields: JsonObject = {}, now?: number) =>
        report(h, lock, item, { result: 'merged', ...fields }, now);
      expect(code(await merged({ token: 'b'.repeat(64) }))).toBe('lock_invalid');
      expect(fresh(h, item.number).state).toBe('approved_pending_fix');
      expect(h.readRows('SELECT item FROM ops_fix_locks')).toEqual([{ item: item.number }]);
      // The next day's handout replaced it: the old lock reports nothing more.
      expect((await handed(h, FIX + DAY))[0]).toEqual([item.id]);
      expect(code(await merged({}, FIX + DAY + MINUTE))).toBe('lock_invalid');
    });

    it("takes the handout's report although the signal's own count moved during the run", async () => {
      const h = await ready((value) => {
        at(policyOf(value), 'fix_run').ci_failures_max = 3;
      });
      const item = await approvedFix(h);
      const lock = await lockOf(h);
      // The run reports with the etag it was handed.
      const { etag } = fresh(h, item.number);
      // A tick during the run sees one more failure: another signature, so another etag, which the run cannot read. The
      // projection's items are app-wide, without an object.
      h.store.storage.sql.exec("UPDATE ops_items SET object = '' WHERE number = ?", item.number);
      const seen = { source: item.app, code: item.code, severity: item.severity, metrics: { count: 4 } };
      projectItems(h.items, [seen], FIX + 30 * MINUTE, () => false);
      expect(fresh(h, item.number).etag).not.toBe(etag);
      expect(await report(h, lock, item, { etag, result: 'ci_failed' }, FIX + 35 * MINUTE)).toMatchObject({
        ok: true,
        ci_failures: 1,
      });
      expect(await report(h, lock, item, { etag, result: 'merged' }, FIX + 50 * MINUTE)).toMatchObject({
        ok: true,
        item: { state: 'fixed_pending_verify' },
      });
    });

    it('refuses a report once the item left the state it was handed out in, though it is back there', async () => {
      const h = await ready();
      const item = await raised(h, 'synthetic_capacity');
      const lock = await lockOf(h, FIX, 'explain');
      const { etag } = fresh(h, item.number);
      // The owner rejects the plan the run looks at, and the agent escalates the item again with another one.
      const owner = { via: 'ops_owner', request_id: request(9) } as const;
      const agent = { via: 'ops', lease_id: 'l-synthetic' } as const;
      expect(h.items.step(fresh(h, item.number), { kind: 'reject' }, owner, FIX + MINUTE).ok).toBe(true);
      const again = { kind: 'escalate', plan: planOf(item) } as const;
      expect(h.items.step(fresh(h, item.number), again, agent, FIX + 2 * MINUTE).ok).toBe(true);
      const explained = { etag, result: 'explained', reason: 'dev_change', days: 1 };
      expect(code(await report(h, lock, item, explained, FIX + 3 * MINUTE))).toBe('item_changed');
      expect(fresh(h, item.number).state).toBe('needs_owner');
    });

    it('takes a merge reported after its lock ended, once, counts it, and never hands the approval out again', async () => {
      const h = await ready();
      const item = await approvedFix(h);
      const lock = await lockOf(h);
      const merged = (now: number) => report(h, lock, item, { result: 'merged', commit: 'a'.repeat(40) }, now);
      expect(await merged(lock.expires_at + MINUTE)).toMatchObject({
        ok: true,
        item: { state: 'fixed_pending_verify' },
      });
      expect(params(h, 'fix_merged')).toHaveLength(1);
      expect(code(await merged(lock.expires_at + 2 * MINUTE))).toBe('lock_invalid');
      expect(await handed(h, FIX + DAY)).toEqual([[], []]);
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
      expect((await handed(h, FIX))[0]).toEqual([first.id]);
      // Its lock ended unreported: the afternoon's window hands out nothing that day.
      expect(await handed(h, FIX + 6 * HOUR)).toEqual([[], []]);
      expect((await handed(h, FIX + DAY))[0]).toEqual([first.id]);
      expect(fresh(h, second.number).state).toBe('approved_pending_fix');
    });

    it('returns an approval to the owner with its plan once its handouts twice ended without a report', async () => {
      const h = await ready();
      const item = await approvedFix(h);
      const before = planOf(item);
      for (const day of [0, 1]) expect((await handed(h, FIX + day * DAY))[0], String(day)).toEqual([item.id]);
      expect(await handed(h, FIX + 2 * DAY)).toEqual([[], []]);
      const back = fresh(h, item.number);
      expect([back.state, back.approved, back.plan]).toEqual(['needs_owner', null, before]);
      expect(audited(h).slice(-2)).toEqual([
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
      const failed = async (day: number, fields: JsonObject = {}) =>
        report(h, await lockOf(h, FIX + day * DAY), item, { result: 'ci_failed', ...fields }, FIX + day * DAY + MINUTE);
      // The next runs' locks carry the count; the last failure returns the item with its new diagnosis.
      for (const day of [0, 1])
        expect(await failed(day)).toMatchObject({
          ok: true,
          ci_failures: day + 1,
          item: { state: 'approved_pending_fix' },
        });
      const last = await failed(2, { plan: draft({ summary: text('Synthetic: change the other step.') }) });
      expect(last).toMatchObject({ ok: true, ci_failures: 3, item: { state: 'needs_owner' } });
      expect(last).not.toHaveProperty('plan_kept');
      expect(planOf(fresh(h, item.number)).recommendation.summary).toEqual(text('Synthetic: change the other step.'));
      expect(fresh(h, item.number).approved).toBeNull();
      expect(h.readRows('SELECT * FROM ops_fix_locks')).toEqual([]);
      expect(params(h, 'ci_failed')).toEqual([{ count: 1 }, { count: 2 }, { count: 3 }]);
    });

    it('voids the approval at the last CI failure without a new plan Home takes, and the item returns with the plan it had', async () => {
      // No plan, one past an option's bounds, and one whose runtime operation the rule does not name; the fixture's
      // last failure is its first.
      const cases: [JsonObject, GuardCode][] = [
        [{}, 'plan_incomplete'],
        [{ plan: draft({ params: { hours: 2 } }) }, 'plan_out_of_bounds'],
        [{ plan: draft({ type: 'runtime_op', op: 'shed', target: 'mail-hero' }) }, 'op_not_allowed'],
      ];
      for (const [plan, refusal] of cases) {
        const h = await ready();
        const item = await approvedFix(h);
        const before = planOf(item);
        const lock = await lockOf(h);
        const reported = (result: string, now?: number) => report(h, lock, item, { result, ...plan }, now);
        // A run that gives up needs a new diagnosis Home takes: nothing changes.
        expect(code(await reported('failed'))).toBe(refusal);
        expect(fresh(h, item.number).state).toBe('approved_pending_fix');
        expect(await reported('ci_failed', FIX + 2 * MINUTE)).toMatchObject({
          ok: true,
          ci_failures: 1,
          plan_kept: true,
          item: { state: 'needs_owner' },
        });
        const after = fresh(h, item.number);
        expect([after.approved, after.plan]).toEqual([null, before]);
        expect(h.readRows('SELECT * FROM ops_fix_locks')).toEqual([]);
        expect(audited(h).slice(-3)).toEqual([
          ['fix_failed', refusal],
          ['fix_failed', 'ok'],
          ['ci_failed', 'ok'],
        ]);
        // Never handed out again as a fix: it waits for the owner, so a run may only explain it; the old lock reports
        // nothing more.
        expect(await handed(h, FIX + DAY)).toEqual([[], [item.id]]);
        expect(code(await reported('merged', FIX + 3 * MINUTE))).toBe('lock_invalid');
        // The owner may approve the plan again: its count starts over.
        expect(code(await approve(h, after, 2, { now: FIX + 2 * HOUR }))).toBe('ok');
        // The next day's run takes it (that day's explanation lock held it until it ended).
        expect((await handed(h, FIX + 2 * DAY))[0]).toEqual([item.id]);
        expect(h.readRows('SELECT ci_failures FROM ops_fix_locks')).toEqual([{ ci_failures: 0 }]);
      }
    });

    it('does not burn the daily merge cap or count unreported when an approved fix is explained', async () => {
      const h = await ready((value) => {
        at(policyOf(value), 'owner_caps').approve_code_fix = 3;
      });
      const first = await approvedFix(h, 1);
      const second = await approvedFix(h, 2);
      const lock = await lockOf(h);
      const explained = await report(h, lock, first, {
        result: 'explained',
        reason: 'dev_change',
        days: 2,
        pull_request: 581,
      });
      expect(explained).toMatchObject({ ok: true, item: { state: 'harmless' } });
      // Same day: merges_per_day = 1 was NOT consumed by the explained handout, so the second approved fix is handed out.
      expect((await handed(h, FIX + 2 * MINUTE))[0]).toEqual([second.id]);
    });

    it('signs split Ed25519 Ops-Fix-Grant trailers and audits post-merge public scope violations', async () => {
      // RFC 8032 TEST 1 seed -> deterministic Ed25519 public key d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a.
      const seed = '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60';
      const pubHex = 'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a';
      const pubRaw = new Uint8Array((pubHex.match(/../g) ?? []).map((byte) => Number.parseInt(byte, 16)));
      const fetches: string[] = [];
      const h = await harness(undefined, undefined, {
        fixGrantKey: seed,
        mergedScopeEnv: { GITHUB_REPOSITORY: 'example/repo', GITHUB_ACTIONS_TOKEN: 'synthetic_token_0123456789' },
        scopeFetch: (url: string) => {
          fetches.push(url);
          return Promise.resolve(
            Response.json({
              files: [
                { filename: 'mail-hero/worker/src/other.ts' },
                { filename: 'synthetic/guarded/secret.ts' },
                { filename: 'handoff/ignored.md' },
              ],
            }),
          );
        },
      });
      setSwitches(h, 'allow_t1', 'allow');
      const item = await approvedFix(h, 1);
      const listed = await h.guard.fixList('ops', FIX);
      const fix = listed.ok ? listed.fixes[0] : undefined;
      if (fix === undefined) throw new Error('no fix');
      expect(fix.public_grant).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{86}$/);
      expect(fix.private_grant).toBeUndefined();
      // Verify the WebCrypto signature against the RFC 8032 public key and domain separator.
      const [payloadB64 = '', sigB64 = ''] = (fix.public_grant ?? '').split('.');
      const payload = fromBase64Url(payloadB64, 4096) ?? new Uint8Array();
      expect(JSON.parse(new TextDecoder().decode(payload))).toMatchObject({
        v: 1,
        repo: 'public',
        item: item.id,
        pin: false,
        scopes: FIX_SCOPE,
      });
      const verifyKey = await crypto.subtle.importKey('raw', pubRaw, { name: 'Ed25519' }, false, ['verify']);
      const signed = new Uint8Array([...new TextEncoder().encode('todofy.ops.fix.grant.v1\x00'), ...payload]);
      const signature = fromBase64Url(sigB64, 64) ?? new Uint8Array();
      expect(await crypto.subtle.verify({ name: 'Ed25519' }, verifyKey, signature, signed)).toBe(true);

      // Post-merge commit scope violation logs counts only (never file paths).
      const merged = await report(h, fix.lock, item, { result: 'merged', commit: 'c'.repeat(40) });
      expect(merged).toMatchObject({ ok: true, item: { state: 'fixed_pending_verify' } });
      expect(fetches).toEqual([`https://api.github.com/repos/example/repo/commits/${'c'.repeat(40)}`]);
      const [found] = audit(h).filter((row) => row.op === 'fix_scope_violation');
      expect([found?.result, JSON.parse(found?.params ?? '')]).toEqual(['violation', { out_of_scope: 2, guarded: 1 }]);
    });
  });

  describe("Home's approval of code changes by the policy", () => {
    it("sends an escalated code change straight to the fix runs, as an approval of Home's own", async () => {
      const h = await ready(auto());
      const lease = await checkIn(h);
      const item = await raise(h, lease, 'synthetic_capacity');
      expect(item.state).toBe('approved_pending_fix');
      const { plan_id, fingerprint } = planOf(item).recommendation;
      expect(item.approved).toMatchObject({
        plan_id,
        fingerprint,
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
      const step = draft({ type: 'owner_only', summary: text('Synthetic: free space.') }, [{}]);
      const guarded = draft({ scope: ['synthetic/app/step.ts', 'synthetic/guarded/deep/step.ts'] });
      expect((await raise(h, lease, 'synthetic_capacity', step)).state).toBe('needs_owner');
      expect((await raise(h, lease, 'synthetic_gap', draft({ target: 'dashboard' }))).state).toBe('needs_owner');
      expect((await raise(h, lease, 'synthetic_capacity', guarded, { object: 'b' })).state).toBe('needs_owner');
      const off = await ready();
      expect((await raised(off, 'synthetic_capacity')).state).toBe('needs_owner');
      expect([...audited(h, 'auto_approve'), ...audited(off, 'auto_approve')]).toEqual([]);
    });

    it('never approves a code change for an item its rule leaves to the owner: a fix run may only explain it', async () => {
      const h = await ready(auto(1, 'owner_only'));
      const item = await raised(h, 'synthetic_capacity');
      expect(planOf(item).recommendation.type).toBe('code_change');
      // Neither on the escalation nor when a fix run asks for its work.
      expect(await handed(h, FIX)).toEqual([[], [item.id]]);
      expect(fresh(h, item.number)).toMatchObject({ state: 'needs_owner', approved: null });
      expect(audited(h, 'auto_approve')).toEqual([]);
    });

    it('leaves the owner a code change whose scope names no code the repository has, once Home read its top level', async () => {
      const h = await ready(auto());
      repoLayout(h, ['synthetic']);
      const lease = await checkIn(h);
      // An entry's id instead of a directory, as the ops round once named a private app's.
      const named = await raise(h, lease, 'synthetic_capacity', draft({ scope: ['synthetic-ops'] }));
      expect(named.state).toBe('needs_owner');
      const real = await raise(h, lease, 'synthetic_capacity', draft(), { object: 'b' });
      expect(real.state).toBe('approved_pending_fix');
    });

    it('approves again at a fix run what a run gave back, at most the attempts allow per item, then leaves it to the owner', async () => {
      const h = await ready(auto(2));
      const item = await raised(h, 'synthetic_capacity');
      const giveUp = async (now: number) => {
        const plan = draft({ summary: text('Synthetic: change the other step.') });
        const lock = await lockOf(h, now);
        expect(await report(h, lock, item, { result: 'failed', plan }, now + MINUTE)).toMatchObject({
          ok: true,
          item: { state: 'needs_owner' },
        });
      };
      await giveUp(FIX);
      // Outside a fix-run window nothing is approved; the next run's list approves it again and hands it out.
      expect(code(await h.guard.fixList('ops', FIX + 6 * HOUR))).toBe('out_of_window');
      expect(fresh(h, item.number).state).toBe('needs_owner');
      await giveUp(FIX + DAY);
      // Two approvals in the attempts' window: the third stays with the owner, and a run may only explain it.
      expect(await handed(h, FIX + 2 * DAY)).toEqual([[], [item.id]]);
      expect(fresh(h, item.number)).toMatchObject({ state: 'needs_owner', approved: null });
      expect(params(h, 'auto_approve')).toHaveLength(2);
    });

    it('sets an explained item aside for its days, with its reason and pull request in the audit, and frees the lock', async () => {
      const h = await ready(auto());
      const item = await raised(h, 'synthetic_capacity');
      const lock = await lockOf(h);
      const explain = (fields: JsonObject) => report(h, lock, item, { result: 'explained', ...fields });
      for (const fields of [
        {},
        { reason: 'dev_change' },
        { reason: 'not_a_reason', days: 2 },
        { reason: 'dev_change', days: 0 },
        { reason: 'dev_change', days: 7 },
        { reason: 'dev_change', days: 2, pull_request: 0 },
      ]) {
        expect(code(await explain(fields)), JSON.stringify(fields)).toBe('invalid_input');
      }
      expect(fresh(h, item.number).state).toBe('approved_pending_fix');
      const explained = await explain({ reason: 'dev_change', days: 2, pull_request: 433 });
      expect(explained).toMatchObject({ ok: true, item: { state: 'harmless' } });
      expect(fresh(h, item.number)).toMatchObject({
        state: 'harmless',
        reason: 'dev_change',
        harmless_until: FIX + MINUTE + 2 * DAY,
      });
      expect(params(h, 'fix_explained')).toEqual([
        { reason: 'dev_change', until: FIX + MINUTE + 2 * DAY, pull_request: 433 },
      ]);
      expect(h.readRows('SELECT * FROM ops_fix_locks')).toEqual([]);
      expect(code(await explain({ reason: 'dev_change', days: 2 }))).toBe('lock_invalid');
    });

    it('opens an explained item again at once when another job failed after its handout, and not for the jobs handed out', async () => {
      for (const [seen, state] of [
        [['drill', 'ingest'], 'new'],
        [['drill'], 'harmless'],
      ] as const) {
        const h = await ready(auto());
        const { number } = await raised(h, 'synthetic_capacity');
        const tick = (now: number, ...jobs: string[]) => {
          const metrics = Object.fromEntries(jobs.map((job) => [`job_sample_${job}_error`, 1]));
          const failed = { source: 'mail-hero', code: 'workload_job_failed', severity: 'warning', metrics } as const;
          projectItems(h.items, [failed], now, () => true, { tick: true });
        };
        h.store.storage.sql.exec(
          "UPDATE ops_items SET code = 'workload_job_failed', object = '' WHERE number = ?",
          number,
        );
        tick(FIX - HOUR, 'drill');
        const lock = await lockOf(h);
        tick(FIX + MINUTE, ...seen);
        const explained = { result: 'explained', reason: 'dev_change', days: 1 };
        const item = fresh(h, number);
        expect(item.state).toBe('approved_pending_fix');
        expect(await report(h, lock, item, explained, FIX + 2 * MINUTE)).toMatchObject({ ok: true, item: { state } });
        expect(fresh(h, number)).toMatchObject(
          state === 'new' ? { state, reason: null, plan: null, approved: null } : { state, reason: 'dev_change' },
        );
        expect(audited(h, 'fix_explained')).toHaveLength(1);
        expect(h.readRows('SELECT * FROM ops_fix_locks')).toEqual([]);
      }
    });
  });

  describe('the explanations of items Home may not approve itself', () => {
    const GUARDED = ['synthetic/guarded/deep/step.ts'];
    const EXPLAINED = { result: 'explained', reason: 'dev_change', days: 1 };

    it("hands a fix run the items waiting for the owner, never a security item's or a recovered one's, at most once a day, taking none of the day's merges", async () => {
      const h = await ready(auto());
      const lease = await checkIn(h);
      // Home approves the first itself; the guarded path's change and the owner-only option wait for the owner.
      const fix = await raise(h, lease, 'synthetic_capacity', draft(), { object: 'a' });
      const guarded = await raise(h, lease, 'synthetic_capacity', draft({ scope: GUARDED }), { object: 'b' });
      const step = draft({ type: 'owner_only', summary: text('Synthetic: free space.') });
      const ownerOnly = await raise(h, lease, 'synthetic_capacity', step, { object: 'c' });
      const gap = await raise(h, lease, 'synthetic_gap', draft({ target: 'dashboard' }));
      await end(h, lease, ROUND + 2 * MINUTE);
      expect([fix.state, guarded.state, ownerOnly.state, gap.state]).toEqual([
        'approved_pending_fix',
        'needs_owner',
        'needs_owner',
        'needs_owner',
      ]);
      // The brief's outlook names the next fix run and what it takes of those waiting: not the security item.
      expect(h.guard.fixRunOutlook(ROUND + 3 * MINUTE)).toEqual({
        next_at: FIX,
        takes: [guarded.number, ownerOnly.number],
      });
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
        signal: { app: 'mail-hero', code: 'synthetic_capacity', active: true, evidence: guarded.evidence },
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
      // Locked, then looked at today: not again until a day after the look, and the outlook leaves them to the owner.
      expect(await handed(h, FIX + MINUTE)).toEqual([[], []]);
      expect(h.guard.fixRunOutlook(FIX + MINUTE).takes).toEqual([]);
      expect(await h.guard.fixList('ops', FIX + 3 * HOUR)).toMatchObject({ ok: false, code: 'out_of_window' });
      expect((await handed(h, FIX + DAY))[1]).toEqual([guarded.id, ownerOnly.id]);
      // One whose condition went away waits only for Home to close it.
      h.store.storage.sql.exec("UPDATE ops_items SET active = 0, object = '' WHERE number = ?", guarded.number);
      expect((await handed(h, FIX + 2 * DAY))[1]).toEqual([ownerOnly.id]);
    });

    it('takes only an explanation under an explanation lock, for an item still waiting for the owner, and frees the lock', async () => {
      const h = await ready(auto());
      const item = await raised(h, 'synthetic_capacity', draft({ scope: GUARDED }));
      const lock = await lockOf(h, FIX, 'explain');
      for (const fields of [
        { result: 'merged', commit: 'a'.repeat(40) },
        { result: 'ci_failed' },
        { result: 'failed', plan: draft() },
      ]) {
        expect(code(await report(h, lock, item, fields)), JSON.stringify(fields)).toBe('lock_invalid');
      }
      expect(fresh(h, item.number).state).toBe('needs_owner');
      expect(
        await report(h, lock, item, { ...EXPLAINED, reason: 'handed_off', days: 3, pull_request: 537 }),
      ).toMatchObject({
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
      expect(code(await report(h, lock, item, EXPLAINED))).toBe('lock_invalid');
    });

    it('refuses an explanation once the owner approved the item, and hands the approval out when the lock ends', async () => {
      const h = await ready();
      const item = await raised(h, 'synthetic_capacity');
      const lock = await lockOf(h, FIX, 'explain');
      expect(code(await approve(h, item, 1, { now: FIX + MINUTE }))).toBe('ok');
      expect(code(await report(h, lock, item, EXPLAINED, FIX + 2 * MINUTE))).toBe('lock_invalid');
      expect(fresh(h, item.number).state).toBe('approved_pending_fix');
      // The explanation lock holds the item until it ends; then the approved fix is handed out.
      expect(await handed(h, FIX + 3 * MINUTE)).toEqual([[], []]);
      expect((await handed(h, FIX + DAY))[0]).toEqual([item.id]);
    });
  });
}
