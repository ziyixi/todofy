/**
 * The guardrails tests of the rule that applies to an item, the attempts, the caps and the opposite-operation block.
 * guardrails.test.ts registers them, so its check that the guardrails answered every refusal code counts their answers
 * too.
 */
import { describe, expect, it } from 'vitest';
import { CAP_EXHAUSTED_CODE, guardConditions } from '../src/guardrails/conditions.ts';
import { fingerprintOf } from '../src/guardrails/fingerprint.ts';
import { HOME_PATH } from '../src/guardrails/schema.ts';
import { capDayStart } from '../src/guardrails/windows.ts';
import { projectItems } from '../src/items/project.ts';
import type { Item } from '../src/items/schema.ts';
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
} from './guardrails-fixture.ts';
import { at, listAt, type JsonObject } from './ops-policy-fixture.ts';
import { policyOf, ready, code, run, fresh, settle, escalate, end, approve, planOf } from './guardrails-steps.ts';

/** The rule that applies to an item, the attempts, the caps and the opposite-operation block. */
export function ruleCases(): void {
  // ---- 4.2 #3, #4: item and rule -----------------------------------------------------------------------------

  describe('the rule that applies to the item', () => {
    it('carries what a code change for the item may name, from the repository layout Home last read', async () => {
      const h = await ready();
      const item = newItem(h, 'synthetic_backup_late');
      const scope = () => {
        const view = h.guard.agentItem('ops', item.id, ROUND + HOUR);
        if (!view.ok) throw new Error(view.code);
        return view.fix_scope;
      };
      expect(scope()).toBeNull();
      const top = { checked_at: ROUND, tried_at: ROUND, failures: 0, truncated: false, policy: '' };
      h.docs.putDoc(
        'repo_layout',
        {
          version: 1,
          configured: true,
          entries: { '': { ...top, paths: ['mail-hero', 'synthetic'] } },
          next_read_at: 0,
          consecutive_failures: 0,
        },
        ROUND,
      );
      expect(scope()).toEqual({ root: 'mail-hero', paths: ['mail-hero'], truncated: false });
    });

    it("carries a Home Actions item's workflow file as the root, never Home's own directory", async () => {
      const h = await ready();
      const top = { checked_at: ROUND, tried_at: ROUND, failures: 0, truncated: false, policy: '' };
      h.docs.putDoc(
        'repo_layout',
        {
          version: 1,
          configured: true,
          entries: { '': { ...top, paths: ['dashboard', 'mail-hero'] } },
          next_read_at: 0,
          consecutive_failures: 0,
        },
        ROUND,
      );
      const scope = (itemCode: string) => {
        const view = h.guard.agentItem('ops', newItem(h, itemCode, { app: 'dashboard' }).id, ROUND + HOUR);
        if (!view.ok) throw new Error(view.code);
        return view.fix_scope;
      };
      expect(scope('actions_account_drill_failed')).toEqual({
        root: '.github/workflows/account-drill.yml',
        paths: [],
        truncated: false,
      });
      expect(scope('actions_schedule_missed')).toEqual({ root: '.github/workflows', paths: [], truncated: false });
    });

    it("carries a private entry's app directory as the root, whole while no guarded path touches it", async () => {
      const roots = { 'synthetic-ops': 'private/synthetic', 'synthetic-two': 'private/synthetic/guarded' };
      const h = await harness(
        (value) => {
          at(at(value, 'policy'), 'home_only').guarded_paths = ['private/synthetic/guarded/**'];
        },
        undefined,
        { fixRoots: roots },
      );
      const scope = (app: string) => {
        const view = h.guard.agentItem('ops', newItem(h, 'synthetic_backup_late', { app }).id, ROUND + HOUR);
        if (!view.ok) throw new Error(view.code);
        return view.fix_scope;
      };
      // No tree of the private repository is read: a directory a guarded path touches is left to the owner whole
      // unless the private catalogue carries its split.
      expect(scope('synthetic-ops')).toEqual({ root: 'private/synthetic', paths: [], truncated: false });
      expect(scope('synthetic-two')).toEqual({ root: 'private/synthetic/guarded', paths: [], truncated: false });
      const split = { paths: ['private/synthetic/README.md', 'private/synthetic/web'], truncated: false };
      const splitted = await harness(
        (value) => {
          at(at(value, 'policy'), 'home_only').guarded_paths = ['private/synthetic/guarded/**'];
        },
        undefined,
        { fixRoots: roots, fixSplits: { 'private/synthetic': split } },
      );
      const view = splitted.guard.agentItem(
        'ops',
        newItem(splitted, 'synthetic_backup_late', { app: 'synthetic-ops' }).id,
        ROUND + HOUR,
      );
      expect(view.ok && view.fix_scope).toEqual({ root: 'private/synthetic', ...split });
      const open = await harness(undefined, undefined, { fixRoots: roots });
      const whole = open.guard.agentItem(
        'ops',
        newItem(open, 'synthetic_backup_late', { app: 'synthetic-ops' }).id,
        ROUND,
      );
      expect(whole.ok && whole.fix_scope).toEqual({
        root: 'private/synthetic',
        paths: ['private/synthetic'],
        truncated: false,
      });
    });

    it("runs the t1_op rule's operation on the item and waits for its verification", async () => {
      const h = await ready();
      const lease = await checkIn(h);
      const item = newItem(h, 'synthetic_backup_late');
      const outcome = await run(h, lease, item, { rule: 'R-mail-hero-41', op: 'backup_now' });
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
      expect(h.readRows('SELECT next_at, baseline FROM ops_runs')).toEqual([
        { next_at: ROUND + MINUTE, baseline: '{}' },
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
      expect(code(await run(h, lease, item, { rule: 'R-mail-hero-41', op: 'backup_now' }))).toBe('ok');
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
        await run(h, lease, item, { rule: 'R-mail-hero-41', op: 'backup_now' });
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
      expect(code(await run(h, lease, unreachable, { rule: 'R-mail-hero-49', op: 'backup_now' }))).toBe('ok');
      expect(code(await run(h, lease, late, { rule: 'R-mail-hero-41', op: 'backup_now' }))).toBe('ok');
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
      expect(code(await run(h, lease, load, { rule: 'R-mail-hero-44', op: 'shed' }))).toBe('ok');
      const retry = newItem(h, 'synthetic_plan_fail', { object: 'plan-7' });
      expect(code(await run(h, lease, retry, { rule: 'R-mail-hero-46', op: 'synthetic_retry' }))).toBe('ok');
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
      expect(code(await run(h, lease, item, { rule: 'R-mail-hero-45', op: 'synthetic_pause' }))).toBe(
        'plan_incomplete',
      );
      // Whatever the agent wrote there, the recommendation is the rule's.
      const outcome = await run(h, lease, item, {
        rule: 'R-mail-hero-45',
        op: 'synthetic_pause',
        now: ROUND + MINUTE,
        plan: draft({ type: 'runtime_op', op: 'shed', target: 'todofy', params: { hours: 19 } }),
      });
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
          await run(h, lease, other, {
            rule: 'R-mail-hero-45',
            op: 'synthetic_pause',
            now: ROUND + MINUTE,
            plan: draft({}, [pause({ hours: 20 })]),
          }),
        ),
      ).toBe('plan_out_of_bounds');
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
      expect(await escalate(draft(pause({ hours: 20 })), ROUND + MINUTE)).toBe('plan_out_of_bounds');
      expect(await escalate(draft(pause({})), ROUND + MINUTE)).toBe('ok');
      expect(h.readRows('SELECT kind, rule_id, lease_id, state FROM ops_runs')).toEqual([
        { kind: 'proposal', rule_id: 'R-mail-hero-45', lease_id: lease.lease_id, state: 'proposed' },
      ]);
      await end(h, lease, ROUND + 2 * MINUTE);
      // Approved without hours, it runs for the rule's, never the operation's bound.
      const { plan_id, fingerprint } = planOf(fresh(h, item.number)).recommendation;
      expect(await approve(h, item, { plan_id, fingerprint }, 1)).toMatchObject({
        ok: true,
        item: { state: 'in_progress' },
      });
      expect(h.readRows("SELECT until FROM ops_runs WHERE kind = 'run'")).toEqual([{ until: ROUND + HOUR + 6 * HOUR }]);
      // Its one attempt is used: neither write proposes it again.
      const next = await checkIn(h, NEXT_ROUND);
      expect(await escalate(draft(pause({ hours: 3 })), NEXT_ROUND + MINUTE, next)).toBe('attempts_exhausted');
      expect(
        code(
          await run(h, next, fresh(h, item.number), {
            rule: 'R-mail-hero-45',
            op: 'synthetic_pause',
            now: NEXT_ROUND + MINUTE,
            plan: draft(),
          }),
        ),
      ).toBe('attempts_exhausted');
    });

    it("counts a plan naming a t2_proposal rule's operation towards the round's cap", async () => {
      const h = await ready((value) => {
        at(policyOf(value), 'agent_caps').ops_per_round = 1;
      });
      const lease = await checkIn(h);
      expect(
        code(await run(h, lease, newItem(h, 'synthetic_backup_late'), { rule: 'R-mail-hero-41', op: 'backup_now' })),
      ).toBe('ok');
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
      ).toBe('plan_out_of_bounds');
      expect(await update(started, draft({ params: { hours: 2 } }), 'R-mail-hero-47')).toBe('plan_out_of_bounds');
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
      const escalated = await escalate(h, lease, current, draft({}, [{ type: 'owner_only' }]), {
        rule: 'R-mail-hero-43',
      });
      const plan = planOf(escalated);
      expect(plan.recommendation.plan_id).toMatch(/^p-[0-9a-f-]{36}$/);
      expect([plan.recommendation.version, plan.alternatives[0]?.version]).toEqual([1, 1]);
      expect(plan.recommendation.fingerprint).toBe(await fingerprintOf(plan.recommendation, escalated.signature));
    });

    it("answers an owner's question with a diagnosis and plans only", async () => {
      const h = await ready();
      const asked = await h.guard.command(
        'ops_owner',
        {
          request_id: request(1),
          command: { kind: 'owner_question', app: 'mail-hero', note: '查一下为什么备份这么大' },
        },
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
      expect(code(await run(h, lease, question, { rule: 'R-mail-hero-41', op: 'backup_now' }))).toBe('owner_question');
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
      expect(await approve(h, planned, { plan_id, fingerprint }, 2)).toEqual({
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
        { rule: 'R-mail-hero-47' },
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
        { rule: 'R-mail-hero-47', now: ROUND + 4 * MINUTE },
      );
      await end(h, lease, ROUND + 5 * MINUTE);
      const { plan_id, fingerprint } = planOf(again).recommendation;
      const approved = await approve(h, again, { plan_id, fingerprint }, 2);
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

  // ---- 4.2 #5: attempts, caps, opposite operations --------------------------------------------------------------

  describe('attempts, caps and the opposite-operation block', () => {
    it('counts attempts per item and rule within the window, across a close and a reopen', async () => {
      const h = await ready();
      const lease = await checkIn(h);
      const item = newItem(h, 'synthetic_backup_late');
      expect(code(await run(h, lease, item, { rule: 'R-mail-hero-41', op: 'backup_now' }))).toBe('ok');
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
      expect(
        code(await run(h, lease, reopened, { rule: 'R-mail-hero-41', op: 'backup_now', now: ROUND + 4 * MINUTE })),
      ).toBe('attempts_exhausted');
      expect(h.guard.agentItem('ops', item.id, ROUND + 4 * MINUTE)).toMatchObject({
        ok: true,
        attempts_left: 0,
        rule: { id: 'R-mail-hero-41' },
      });
      // Past the fixture's nine-day window it may run again.
      const later = await checkIn(h, ROUND + 9 * DAY);
      expect(
        code(
          await run(h, later, fresh(h, item.number), {
            rule: 'R-mail-hero-41',
            op: 'backup_now',
            now: ROUND + 9 * DAY + MINUTE,
          }),
        ),
      ).toBe('attempts_exhausted');
      expect(
        code(
          await run(h, later, fresh(h, item.number), {
            rule: 'R-mail-hero-41',
            op: 'backup_now',
            now: ROUND + 9 * DAY + 2 * MINUTE,
          }),
        ),
      ).toBe('ok');
    });

    it("caps a round's operations, and a used-up cap lowers the agent mode and opens Home's item", async () => {
      const h = await ready((value) => {
        at(policyOf(value), 'agent_caps').ops_per_round = 1;
      });
      const lease = await checkIn(h);
      expect(
        code(await run(h, lease, newItem(h, 'synthetic_backup_late'), { rule: 'R-mail-hero-41', op: 'backup_now' })),
      ).toBe('ok');
      expect(
        code(
          await run(h, lease, newItem(h, 'synthetic_load', { object: 'b' }), { rule: 'R-mail-hero-44', op: 'shed' }),
        ),
      ).toBe('cap_exhausted');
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
          await run(h, lease, newItem(h, 'synthetic_load', { object: 'c' }), {
            rule: 'R-mail-hero-44',
            op: 'shed',
            now: ROUND + 3 * MINUTE,
          }),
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
            code(await run(h, lease, item, { rule: 'R-mail-hero-46', op: 'synthetic_retry', now: ROUND + MINUTE + n })),
            `${name} ${String(n)}`,
          ).toBe('ok');
        }
        expect(
          code(
            await run(h, lease, newItem(h, 'synthetic_plan_fail', { object: 'plan-x' }), {
              rule: 'R-mail-hero-46',
              op: 'synthetic_retry',
              now: ROUND + 2 * MINUTE,
            }),
          ),
          name,
        ).toBe('cap_exhausted');
        // The fixture's cap day is UTC: the next slot (21:10 UTC) is the same day; a slot after 00:00 UTC is a new one.
        setSwitches(h, 'allow_t1', 'allow');
        const next = await checkIn(h, NEXT_ROUND);
        expect(
          code(
            await run(h, next, newItem(h, 'synthetic_plan_fail', { object: 'plan-y' }), {
              rule: 'R-mail-hero-46',
              op: 'synthetic_retry',
              now: NEXT_ROUND + MINUTE,
            }),
          ),
          name,
        ).toBe('cap_exhausted');
        setSwitches(h, 'allow_t1', 'allow');
        const tomorrow = await checkIn(h, ROUND + DAY);
        expect(
          code(
            await run(h, tomorrow, newItem(h, 'synthetic_plan_fail', { object: 'plan-z' }), {
              rule: 'R-mail-hero-46',
              op: 'synthetic_retry',
              now: ROUND + DAY + MINUTE,
            }),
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
      expect(code(await run(h, lease, newItem(h, 'synthetic_load'), { rule: 'R-mail-hero-44', op: 'shed' }))).toBe(
        'ok',
      );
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
      expect(
        code(await run(h, next, fresh(h, 1), { rule: 'R-mail-hero-44', op: 'shed', now: NEXT_ROUND + MINUTE })),
      ).toBe('opposite_op');
      const late = await checkIn(h, ROUND + 2 * DAY);
      expect(
        code(await run(h, late, fresh(h, 1), { rule: 'R-mail-hero-44', op: 'shed', now: ROUND + 2 * DAY + MINUTE })),
      ).toBe('ok');
    });
  });
}
