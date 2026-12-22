/**
 * The guardrails tests of the rule that applies to an item, the attempts, the caps and the opposite-operation block.
 * guardrails.test.ts registers them, so its check that the guardrails answered every refusal code counts their answers
 * too.
 */
import { describe, expect, it } from 'vitest';
import { CAP_EXHAUSTED_CODE, guardConditions } from '../src/guardrails/conditions.ts';
import { fingerprintOf } from '../src/guardrails/fingerprint.ts';
import { capDayStart } from '../src/guardrails/windows.ts';
import { projectItems } from '../src/items/project.ts';
import type { Item } from '../src/items/schema.ts';
import type { GuardCode, LeaseRef } from '../src/guardrails/gate.ts';
import { closeStores } from './backup-fixture.ts';
import {
  audit,
  checkIn,
  DAY,
  draft,
  harness,
  HOUR,
  MINUTE,
  newItem,
  NEXT_ROUND,
  request,
  ROUND,
  setSwitches,
  switches,
  type Harness,
} from './guardrails-fixture.ts';
import { at, listAt, type JsonObject } from './ops-policy-fixture.ts';
import {
  approve,
  BACKUP,
  code,
  command,
  decide,
  end,
  escalate,
  finish,
  fresh,
  homeOnly,
  pause,
  planOf,
  policyOf,
  PROPOSE,
  raise,
  ready,
  repoLayout,
  RETRY,
  run,
  runIds,
  seen,
  settle,
  SHED,
  statusRead,
  ticked,
  update,
} from './guardrails-steps.ts';

/** The rule that applies to an item, the attempts, the caps and the opposite-operation block. */
export function ruleCases(): void {
  // ---- 4.2 #3, #4: item and rule -----------------------------------------------------------------------------

  describe('the rule that applies to the item', () => {
    it('carries what a code change for the item may name, from the repository layout Home last read', async () => {
      const h = await ready();
      const item = newItem(h, 'synthetic_backup_late');
      expect(seen(h, item).fix_scope).toBeNull();
      repoLayout(h, ['mail-hero', 'synthetic']);
      expect(seen(h, item).fix_scope).toEqual({ root: 'mail-hero', paths: ['mail-hero'], truncated: false });
    });

    it("carries a Home Actions item's workflow file as the root, never Home's own directory", async () => {
      const h = await ready();
      repoLayout(h, ['dashboard', 'mail-hero']);
      const scope = (itemCode: string) => seen(h, newItem(h, itemCode, { app: 'dashboard' })).fix_scope;
      expect(scope('actions_account_drill_failed')).toEqual({
        root: '.github/workflows/account-drill.yml',
        paths: [],
        truncated: false,
      });
      expect(scope('actions_schedule_missed')).toEqual({ root: '.github/workflows', paths: [], truncated: false });
    });

    it("carries a private entry's app directory as the root, whole while no guarded path touches it", async () => {
      const roots = { 'synthetic-ops': 'private/synthetic', 'synthetic-two': 'private/synthetic/guarded' };
      const guard = (value: JsonObject): void => {
        at(policyOf(value), 'home_only').guarded_paths = ['private/synthetic/guarded/**'];
      };
      const scope = (h: Harness, app: string) => seen(h, newItem(h, 'synthetic_backup_late', { app })).fix_scope;
      const h = await harness(guard, undefined, { fixRoots: roots });
      // No tree of the private repository is read: a directory a guarded path touches is left to the owner whole
      // unless the private catalogue carries its split.
      expect(scope(h, 'synthetic-ops')).toEqual({ root: 'private/synthetic', paths: [], truncated: false });
      expect(scope(h, 'synthetic-two')).toEqual({ root: 'private/synthetic/guarded', paths: [], truncated: false });
      const split = { paths: ['private/synthetic/README.md', 'private/synthetic/web'], truncated: false };
      const splitted = await harness(guard, undefined, { fixRoots: roots, fixSplits: { 'private/synthetic': split } });
      expect(scope(splitted, 'synthetic-ops')).toEqual({ root: 'private/synthetic', ...split });
      const open = await harness(undefined, undefined, { fixRoots: roots });
      expect(scope(open, 'synthetic-ops')).toEqual({
        root: 'private/synthetic',
        paths: ['private/synthetic'],
        truncated: false,
      });
    });

    it("runs the t1_op rule's operation on the item and waits for its verification", async () => {
      const h = await ready();
      const lease = await checkIn(h);
      const item = newItem(h, 'synthetic_backup_late');
      const outcome = await run(h, lease, item, BACKUP);
      expect(outcome).toMatchObject({ ok: true, kind: 'run', item: { id: item.id, state: 'fixed_pending_verify' } });
      const [runId] = runIds(h);
      expect(h.readRows('SELECT * FROM ops_runs')).toMatchObject([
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
          next_at: ROUND + MINUTE,
          baseline: '{}',
        },
      ]);
      const after = fresh(h, item.number);
      expect(after.attempts).toEqual([ROUND + MINUTE]);
      // Mail Hero's declaration expects backup_active while the run lasts: the run's (the queue moves its time to the run's end).
      expect(after.expects).toEqual([
        { app: 'mail-hero', code: 'backup_active', until: ROUND + MINUTE + DAY, run_id: runId },
      ]);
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
      expect(code(await run(h, lease, item, BACKUP))).toBe('ok');
      const [runId = ''] = runIds(h);
      expect(h.readRows('SELECT baseline FROM ops_runs')).toEqual([{ baseline: '{"age_hours":80}' }]);
      /** The item's one run at `now`, by its state and its verification. */
      const judged = (now = NEXT_ROUND + MINUTE) => {
        const { runs } = seen(h, item, now);
        expect(runs).toMatchObject([{ run_id: runId, app: 'mail-hero', op: 'backup_now' }]);
        return [runs[0]?.state, runs[0]?.verify];
      };
      expect(judged(ROUND + 2 * MINUTE)).toEqual(['queued', 'pending']);
      const next = await checkIn(h, NEXT_ROUND);
      const verify = (kind: string, now = NEXT_ROUND + MINUTE) => update(h, next, item, kind, { now });
      // Not ended: neither verdict is taken.
      expect(await verify('verify_failed')).toBe('verify_pending');
      expect(await verify('verified')).toBe('verify_pending');
      // Ended (as the queue writes it), but Home has not read the condition since.
      finish(h, runId, ROUND + 20 * MINUTE, { counters: { files: 3 } });
      expect(judged()).toEqual(['succeeded', 'pending']);
      ticked(h, ROUND + 30 * MINUTE);
      expect(judged()).toEqual(['succeeded', 'pending']);
      // A tick after the end and Mail Hero's status after it: the condition is still present.
      statusRead(h, ROUND + 30 * MINUTE);
      expect(judged()).toEqual(['succeeded', 'failed']);
      expect(await verify('verified')).toBe('condition_present');
      // Gone: verified.
      h.items.update(fresh(h, item.number), { active: false });
      expect(judged()).toEqual(['succeeded', 'passed']);
      expect(await verify('verified')).toBe('ok');
      expect(seen(h, item, NEXT_ROUND + 3 * MINUTE).runs[0]).toMatchObject({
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
        await run(h, lease, item, BACKUP);
        finish(h, runIds(h)[0] ?? '', ROUND + 2 * MINUTE, { state, code: 'busy', started_at: null });
        expect(seen(h, item, ROUND + 3 * MINUTE).runs, state).toMatchObject([
          { state, code: 'busy', verify: 'run_failed' },
        ]);
        const next = await checkIn(h, NEXT_ROUND);
        expect(await update(h, next, item, 'verify_failed', { now: NEXT_ROUND + MINUTE }), state).toBe('ok');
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
      expect(code(await run(h, lease, unreachable, { rule: 'R-mail-hero-49', op: 'backup_now' }))).toBe('ok');
      expect(code(await run(h, lease, late, BACKUP))).toBe('ok');
      const end = ROUND + 20 * MINUTE;
      for (const run_id of runIds(h)) finish(h, run_id, end);
      // Mail Hero's last good status is older than the runs, and every read since failed.
      const reads = (checked: number) => {
        ticked(h, checked);
        statusRead(h, checked, ROUND - HOUR);
      };
      const verdict = (item: Item) => seen(h, item, NEXT_ROUND).runs[0]?.verify;
      // A failed read at the runs' end is not after it.
      reads(end);
      expect([verdict(unreachable), verdict(late)]).toEqual(['pending', 'pending']);
      // A failed read after it judges the app's reachability again, still unreachable; the late backup comes from a status it has not read since.
      reads(end + 30 * MINUTE);
      expect([verdict(unreachable), verdict(late)]).toEqual(['failed', 'pending']);
      const next = await checkIn(h, NEXT_ROUND);
      const failed = (item: Item) => update(h, next, item, 'verify_failed', { now: NEXT_ROUND + MINUTE });
      // So the unreachable app's item is not held in its verification: it goes back for another attempt or the rule's plan.
      expect(await failed(unreachable)).toBe('ok');
      expect(fresh(h, unreachable.number).state).toBe('in_progress');
      expect(await failed(late)).toBe('verify_pending');
    });

    it("takes a timed operation's end from the rule, within the operation's bound, and acts on the item's own object", async () => {
      const h = await ready();
      const lease = await checkIn(h);
      const load = newItem(h, 'synthetic_load');
      expect(code(await run(h, lease, load, SHED))).toBe('ok');
      const retry = newItem(h, 'synthetic_plan_fail', { object: 'plan-7' });
      expect(code(await run(h, lease, retry, RETRY))).toBe('ok');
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
      expect(code(await run(h, lease, item, { rule: 'R-mail-hero-44', op: 'backup_now' }))).toBe('rule_mismatch');
      expect(code(await run(h, lease, item, { rule: 'R-mail-hero-41', op: 'shed' }))).toBe('rule_mismatch');
      const capacity = newItem(h, 'synthetic_capacity', { metrics: { percent: 50, ratio: 1 } });
      expect(code(await run(h, lease, capacity, { rule: 'R-mail-hero-42', op: 'backup_now' }))).toBe('rule_mismatch');
      expect(h.readRows('SELECT * FROM ops_runs')).toEqual([]);
    });

    it("submits a t2_proposal rule's proposal with the rule's operation, target and end, and the item needs the owner", async () => {
      const h = await ready();
      const lease = await checkIn(h);
      const item = newItem(h, 'synthetic_stuck');
      expect(code(await run(h, lease, item, PROPOSE))).toBe('plan_incomplete');
      // Whatever the agent wrote there, the recommendation is the rule's.
      const outcome = await run(h, lease, item, {
        ...PROPOSE,
        plan: draft({ type: 'runtime_op', op: 'shed', target: 'todofy', params: { hours: 19 } }),
      });
      expect(outcome).toMatchObject({ ok: true, kind: 'proposal', item: { state: 'needs_owner' } });
      expect(planOf(fresh(h, item.number)).recommendation).toMatchObject({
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
      // ops_run's alternatives keep within the rule's hours (6 in the fixture) as its recommendation does.
      const other = newItem(h, 'synthetic_stuck', { object: 'other' });
      expect(code(await run(h, lease, other, { ...PROPOSE, plan: draft({}, [pause({ hours: 20 })]) }))).toBe(
        'plan_out_of_bounds',
      );
      const item = newItem(h, 'synthetic_stuck');
      expect(await update(h, lease, item, 'start')).toBe('ok');
      const propose = (params: JsonObject, round = lease, now = ROUND + MINUTE) =>
        update(h, round, item, { kind: 'escalate', plan: draft(pause(params)) }, { rule: 'R-mail-hero-45', now });
      // Through ops_item_update: within the rule's hours, and an attempt of the rule and an operation of the round.
      expect(await propose({ hours: 20 })).toBe('plan_out_of_bounds');
      expect(await propose({})).toBe('ok');
      expect(h.readRows('SELECT kind, rule_id, lease_id, state FROM ops_runs')).toEqual([
        { kind: 'proposal', rule_id: 'R-mail-hero-45', lease_id: lease.lease_id, state: 'proposed' },
      ]);
      await end(h, lease, ROUND + 2 * MINUTE);
      // Approved without hours, it runs for the rule's, never the operation's bound.
      expect(await approve(h, item, 1)).toMatchObject({
        ok: true,
        item: { state: 'in_progress' },
      });
      expect(h.readRows("SELECT until FROM ops_runs WHERE kind = 'run'")).toEqual([{ until: ROUND + HOUR + 6 * HOUR }]);
      // Its one attempt is used: neither write proposes it again.
      const next = await checkIn(h, NEXT_ROUND);
      expect(await propose({ hours: 3 }, next, NEXT_ROUND + MINUTE)).toBe('attempts_exhausted');
      expect(
        code(await run(h, next, fresh(h, item.number), { ...PROPOSE, now: NEXT_ROUND + MINUTE, plan: draft() })),
      ).toBe('attempts_exhausted');
    });

    it("counts a plan naming a t2_proposal rule's operation towards the round's cap", async () => {
      const h = await ready((value) => {
        at(policyOf(value), 'agent_caps').ops_per_round = 1;
      });
      const lease = await checkIn(h);
      expect(code(await run(h, lease, newItem(h, 'synthetic_backup_late'), BACKUP))).toBe('ok');
      const item = newItem(h, 'synthetic_stuck');
      expect(await update(h, lease, item, 'start')).toBe('ok');
      const event = { kind: 'escalate', plan: draft(pause({})) };
      expect(await update(h, lease, item, event, { rule: 'R-mail-hero-45' })).toBe('cap_exhausted');
      expect(fresh(h, item.number).state).toBe('in_progress');
    });

    it("lets a plan recommend only the runtime operations its rule names, Home's for any app's item included", async () => {
      const h = await ready();
      const lease = await checkIn(h);
      const operation = (op: string, target: string) => ({ type: 'runtime_op', op, target });
      // The any-app rule of Home names Home's own operation: its target is Home's, not the item's app.
      const cases: [string, string, [JsonObject, GuardCode | 'ok'][]][] = [
        [
          'synthetic_slow',
          'R-mail-hero-47',
          [
            [operation('backup_now', 'mail-hero'), 'op_not_allowed'],
            [operation('synthetic_pause', 'todofy'), 'target_mismatch'],
            [pause({ hours: 21 }), 'plan_out_of_bounds'],
            [{ params: { hours: 2 } }, 'plan_out_of_bounds'],
            [pause({ hours: 20 }), 'ok'],
          ],
        ],
        [
          'synthetic_drift',
          'R-home-44',
          [
            [operation('synthetic_switch', 'mail-hero'), 'op_not_allowed'],
            [operation('synthetic_switch', 'dashboard'), 'ok'],
          ],
        ],
      ];
      for (const [itemCode, rule, plans] of cases) {
        const item = newItem(h, itemCode);
        expect(await update(h, lease, item, 'start')).toBe('ok');
        for (const [option, answer] of plans) {
          const event = { kind: 'escalate', plan: draft(option) };
          expect(await update(h, lease, item, event, { rule }), JSON.stringify(option)).toBe(answer);
        }
      }
    });

    it('gives plan ids, versions and fingerprints itself, never the caller', async () => {
      const h = await ready();
      const lease = await checkIn(h);
      const item = newItem(h, 'synthetic_capacity', { metrics: { percent: 99 } });
      expect(await update(h, lease, item, 'start')).toBe('ok');
      const own = draft({ plan_id: 'p-mine', version: 9, fingerprint: 'f'.repeat(32) });
      // A code change that names no file is not a plan either.
      for (const plan of [own, draft({ scope: [] })])
        expect(await update(h, lease, item, { kind: 'escalate', plan }, { rule: 'R-mail-hero-43' })).toBe(
          'plan_incomplete',
        );
      const escalated = await escalate(h, lease, fresh(h, item.number), draft({}, [{ type: 'owner_only' }]), {
        rule: 'R-mail-hero-43',
      });
      const plan = planOf(escalated);
      expect(plan.recommendation.plan_id).toMatch(/^p-[0-9a-f-]{36}$/);
      expect([plan.recommendation.version, plan.alternatives[0]?.version]).toEqual([1, 1]);
      expect(plan.recommendation.fingerprint).toBe(await fingerprintOf(plan.recommendation, escalated.signature));
    });

    it("answers an owner's question with a diagnosis and plans only", async () => {
      const h = await ready();
      const asked = await command(h, 1, { kind: 'owner_question', app: 'mail-hero', note: '查一下为什么备份这么大' });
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
      expect(code(await run(h, lease, question, BACKUP))).toBe('owner_question');
      expect(await update(h, lease, question, { kind: 'harmless', reason: 'synthetic' })).toBe('owner_question');
      // Its plan may name a T2 operation of its app; approving that is Home's.
      const planned = await escalate(h, lease, question, draft(pause({})));
      await end(h, lease, ROUND + 2 * MINUTE);
      expect(await approve(h, planned, 2)).toEqual(homeOnly());
    });

    it("marks an item fixed only after the owner's approved operation", async () => {
      const h = await ready();
      const lease = await checkIn(h);
      const item = await raise(h, lease, 'synthetic_slow', draft(pause()));
      const later = { now: ROUND + 3 * MINUTE };
      expect(code(await decide(h, item, 1, { kind: 'reject' }, later))).toBe('ok');
      // The owner's decision changed the etag: a write with the one before it is refused, the agent's and the owner's alike.
      const stale = { ...later, etag: item.etag };
      const event = { kind: 'escalate', plan: draft() };
      expect(await update(h, lease, item, event, { ...stale, rule: 'R-mail-hero-47' })).toBe('item_changed');
      const shelve = { kind: 'shelve', until: ROUND + DAY };
      expect(code(await decide(h, item, 7, shelve, stale))).toBe('item_changed');
      expect(code(await decide(h, item, 8, shelve, { ...stale, via: 'home' }))).toBe('item_changed');
      const rejected = fresh(h, item.number);
      expect(rejected.state).toBe('in_progress');
      expect(await update(h, lease, item, 'fixed', later)).toBe('no_run');
      await escalate(h, lease, rejected, draft(pause()), { rule: 'R-mail-hero-47', now: ROUND + 4 * MINUTE });
      await end(h, lease, ROUND + 5 * MINUTE);
      expect(await approve(h, item, 2)).toMatchObject({ ok: true, item: { state: 'in_progress' } });
      expect(h.readRows("SELECT via, kind, op, until, state FROM ops_runs WHERE kind = 'run'")).toEqual([
        { via: 'ops_owner', kind: 'run', op: 'synthetic_pause', until: ROUND + HOUR + 3 * HOUR, state: 'queued' },
      ]);
      const next = await checkIn(h, NEXT_ROUND);
      expect(fresh(h, item.number).expects.map((entry) => entry.code)).toEqual(['synthetic_paused']);
      expect(await update(h, next, item, 'fixed', { now: NEXT_ROUND + MINUTE })).toBe('ok');
    });
  });

  // ---- 4.2 #5: attempts, caps, opposite operations --------------------------------------------------------------

  describe('attempts, caps and the opposite-operation block', () => {
    it('counts attempts per item and rule within the window, across a close and a reopen', async () => {
      const h = await ready();
      const lease = await checkIn(h);
      const item = newItem(h, 'synthetic_backup_late');
      expect(code(await run(h, lease, item, BACKUP))).toBe('ok');
      // It ran and recovered, and closed; the condition comes back and the item opens again.
      settle(h, ROUND + MINUTE);
      h.items.update(fresh(h, item.number), { active: false });
      expect(await update(h, lease, item, 'verified', { now: ROUND + 2 * MINUTE })).toBe('ok');
      const condition = {
        source: 'mail-hero',
        code: 'synthetic_backup_late',
        severity: 'warning' as const,
        metrics: { synthetic_age: 2 },
      };
      expect(projectItems(h.items, [condition], ROUND + 3 * MINUTE, () => false).reopened).toBe(1);
      const reopened = fresh(h, item.number);
      expect(reopened.state).toBe('new');
      expect(code(await run(h, lease, reopened, { ...BACKUP, now: ROUND + 4 * MINUTE }))).toBe('attempts_exhausted');
      expect(seen(h, item, ROUND + 4 * MINUTE)).toMatchObject({ attempts_left: 0, rule: { id: 'R-mail-hero-41' } });
      // Past the fixture's nine-day window it may run again.
      const later = await checkIn(h, ROUND + 9 * DAY);
      const again = async (now: number) => code(await run(h, later, fresh(h, item.number), { ...BACKUP, now }));
      expect(await again(ROUND + 9 * DAY + MINUTE)).toBe('attempts_exhausted');
      expect(await again(ROUND + 9 * DAY + 2 * MINUTE)).toBe('ok');
    });

    it("caps a round's operations, and a used-up cap lowers the agent mode and opens Home's item", async () => {
      const h = await ready((value) => {
        at(policyOf(value), 'agent_caps').ops_per_round = 1;
      });
      const lease = await checkIn(h);
      expect(code(await run(h, lease, newItem(h, 'synthetic_backup_late'), BACKUP))).toBe('ok');
      expect(code(await run(h, lease, newItem(h, 'synthetic_load', { object: 'b' }), SHED))).toBe('cap_exhausted');
      expect(switches(h).agent_mode).toMatchObject({ value: 'read_only', reason: 'cap_exhausted' });
      expect(guardConditions(h.guard.switches, h.readRows, h.state, ROUND + 2 * MINUTE)).toContainEqual({
        source: 'dashboard',
        code: CAP_EXHAUSTED_CODE,
        severity: 'critical',
        metrics: { agent: 1, owner: 0 },
      });
      // Read-only now: the round's next write is refused for that.
      expect(
        code(await run(h, lease, newItem(h, 'synthetic_load', { object: 'c' }), { ...SHED, now: ROUND + 3 * MINUTE })),
      ).toBe('agent_read_only');
    });

    it("caps an app's day, the day's T1 runs and one operation's runs a day, and the cap day resets them", async () => {
      /** Each cap: the agent caps that leave it the tightest, the operation's own runs a day and how many runs pass. */
      const cases: [string, JsonObject, number | undefined, number][] = [
        ['an app a day', { ops_per_app_per_day: 2 }, undefined, 2],
        ['T1 a day', { ops_per_app_per_day: 9, t1_per_day: 1 }, undefined, 1],
        ['the operation a day', { ops_per_app_per_day: 9, t1_per_day: 9 }, 2, 2],
      ];
      for (const [name, caps, daily, allowed] of cases) {
        const h = await ready((value) => {
          Object.assign(at(policyOf(value), 'agent_caps'), { ops_per_round: 9, ...caps });
          if (daily !== undefined) at(value, 'ops', 6).agent_per_day = daily;
        });
        const retry = async (round: LeaseRef, object: string, now: number) =>
          code(await run(h, round, newItem(h, 'synthetic_plan_fail', { object }), { ...RETRY, now }));
        const lease = await checkIn(h);
        for (let n = 0; n < allowed; n++)
          expect(await retry(lease, `plan-${String(n)}`, ROUND + MINUTE + n), `${name} ${String(n)}`).toBe('ok');
        expect(await retry(lease, 'plan-x', ROUND + 2 * MINUTE), name).toBe('cap_exhausted');
        // The fixture's cap day is UTC: the next slot (21:10 UTC) is the same day; a slot after 00:00 UTC is a new one.
        for (const [slot, answer] of [
          [NEXT_ROUND, 'cap_exhausted'],
          [ROUND + DAY, 'ok'],
        ] as const) {
          setSwitches(h, 'allow_t1', 'allow');
          expect(await retry(await checkIn(h, slot), `plan-${String(slot)}`, slot + MINUTE), name).toBe(answer);
        }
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
      expect(code(await run(h, lease, newItem(h, 'synthetic_load'), SHED))).toBe('ok');
      const change = { kind: 'undo', change_id: runIds(h)[0] ?? '' };
      expect(code(await command(h, 1, change, ROUND + 2 * MINUTE))).toBe('ok');
      h.items.update(fresh(h, 1), { state: 'in_progress' });
      const next = await checkIn(h, NEXT_ROUND);
      expect(code(await run(h, next, fresh(h, 1), { ...SHED, now: NEXT_ROUND + MINUTE }))).toBe('opposite_op');
      const late = await checkIn(h, ROUND + 2 * DAY);
      expect(code(await run(h, late, fresh(h, 1), { ...SHED, now: ROUND + 2 * DAY + MINUTE }))).toBe('ok');
    });
  });
}
