/**
 * Home's self-test item (src/guardrails/selftest.ts) through what HomeState answers OpsAgentApi and OpsReportApi
 * (src/ops-calls.ts), on HomeState's real schema and the guardrails over it (guardrails-fixture.ts), under the synthetic
 * policy only. ops-calls.test.ts has the other calls; the workerd suite (runtime/ops-agent.test.ts) calls the same
 * through the entrypoints' bindings.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { SELFTEST_CHANGE, SELFTEST_RULES, SELFTEST_RUN, withSelftest } from '../src/guardrails/selftest.ts';
import { ITEMS_MAX, SELFTEST_CODE } from '../src/items/schema.ts';
import { POLICY_MISSING } from '../src/ops-policy.ts';
import { closeStores } from './backup-fixture.ts';
import { DAY, FIX, HOUR, MINUTE, newItem, request, ROUND, setSwitches } from './guardrails-fixture.ts';
import type { JsonObject } from './ops-policy-fixture.ts';
import {
  call,
  CODE_PLAN,
  draftPolicy,
  item,
  lease,
  LEASE_END,
  outcome,
  PLAN,
  queueStep,
  reset,
  selftestItem,
  setUp,
} from './ops-agent-fixture.ts';

afterAll(closeStores);

const iso = (at: number): string => new Date(at).toISOString();

describe("Home's self-test item", () => {
  it('is created, then reset to new with its runs gone, from either connection while its switch is not off and a policy is loaded', async () => {
    const c = await setUp(draftPolicy);
    // The synthetic policy's switches default to off: no round starts, and the owner's reset is refused.
    expect(outcome(await call(c, 'agent', 'checkin', { action: 'start' }, ROUND))).toBe('agent_off');
    expect(outcome(await call(c, 'owner', 'resetSelftest', { request_id: request(2), scenario: 't1_op' }))).toBe(
      'switch_off',
    );
    setSwitches(c.h, 'read_only', 'read_only');
    // The agent's reset is a write of its round: without the round's lease it is malformed, with another token refused.
    const round = await lease(c);
    expect(outcome(await call(c, 'agent', 'resetSelftest', { request_id: request(1), scenario: 't1_op' }))).toBe(
      'invalid_input',
    );
    expect(
      outcome(
        await call(c, 'agent', 'resetSelftest', {
          request_id: request(1),
          scenario: 't1_op',
          lease_id: round.lease_id,
          token: 'b'.repeat(64),
        }),
      ),
    ).toBe('lease_invalid');
    // The owner's has no lease.
    expect(
      outcome(await call(c, 'owner', 'resetSelftest', { request_id: request(6), scenario: 't1_op', ...round })),
    ).toBe('invalid_input');
    const first = await reset(c, 't1_op', round);
    expect(first.state).toBe('new');
    const created = selftestItem(c);
    expect(created).toMatchObject({
      app: 'dashboard',
      code: SELFTEST_CODE,
      object: '',
      severity: 'info',
      active: true,
      evidence: { metrics: { selftest_case: 1 } },
    });
    // A run of its rule, then a reset: the same item, new, with a new etag and no run left.
    expect(
      outcome(
        await call(c, 'agent', 'runItemOp', {
          ...round,
          item_id: first.id,
          etag: first.etag,
          rule_id: 'R-selftest-1',
          op_id: SELFTEST_RUN,
        }),
      ),
    ).toBe('ok');
    expect(c.h.readRows('SELECT run_id FROM ops_runs WHERE item = ?', created.number)).toHaveLength(1);
    const again = await reset(c, 'harmless', 'owner', 3, ROUND + 2 * MINUTE);
    expect(again.id).toBe(first.id);
    expect(again.etag).not.toBe(first.etag);
    expect(again.state).toBe('new');
    expect(c.h.readRows('SELECT run_id FROM ops_runs WHERE item = ?', created.number)).toEqual([]);
    expect(selftestItem(c)).toMatchObject({
      plan: null,
      approved: null,
      attempts: [],
      evidence: { metrics: { selftest_case: 3 } },
    });
    // The owner's replay answers its first result and resets nothing; its id with another scenario is a conflict.
    const started = item(
      await call(
        c,
        'agent',
        'writeItem',
        { ...round, item_id: again.id, etag: again.etag, event: { kind: 'start' } },
        ROUND + 3 * MINUTE,
      ),
    );
    expect(
      await call(c, 'owner', 'resetSelftest', { request_id: request(3), scenario: 'harmless' }, ROUND + 4 * MINUTE),
    ).toEqual({ ok: true, code: null, item: again });
    expect(selftestItem(c)).toMatchObject({ etag: started.etag, state: 'in_progress' });
    expect(
      outcome(
        await call(c, 'owner', 'resetSelftest', { request_id: request(3), scenario: 't1_op' }, ROUND + 4 * MINUTE),
      ),
    ).toBe('request_conflict');
    // Without a policy nothing is reset, and an unknown scenario is malformed.
    c.h.state = POLICY_MISSING;
    expect(
      outcome(
        await call(
          c,
          'agent',
          'resetSelftest',
          { request_id: request(4), scenario: 't1_op', ...round },
          ROUND + 5 * MINUTE,
        ),
      ),
    ).toBe('agent_off');
    expect(
      outcome(
        await call(c, 'owner', 'resetSelftest', { request_id: request(4), scenario: 't1_op' }, ROUND + 5 * MINUTE),
      ),
    ).toBe('policy_unavailable');
    expect(
      outcome(
        await call(
          c,
          'agent',
          'resetSelftest',
          { request_id: request(5), scenario: 'synthetic', ...round },
          ROUND + 5 * MINUTE,
        ),
      ),
    ).toBe('invalid_input');
    // Each reset is audited by its connection, its request id and the agent's lease, a refusal on the item once there is one.
    const leaseId = round.lease_id;
    expect(
      c.h.readRows(
        "SELECT via, lease_id, request_id, item, result FROM ops_audit WHERE op = 'selftest' ORDER BY rowid",
      ),
    ).toEqual([
      { via: 'ops_owner', lease_id: null, request_id: request(2), item: null, result: 'switch_off' },
      { via: 'ops', lease_id: leaseId, request_id: request(1), item: null, result: 'lease_invalid' },
      { via: 'ops', lease_id: leaseId, request_id: request(1), item: created.number, result: 'ok' },
      { via: 'ops_owner', lease_id: null, request_id: request(3), item: created.number, result: 'ok' },
      { via: 'ops', lease_id: leaseId, request_id: request(4), item: created.number, result: 'agent_off' },
      { via: 'ops_owner', lease_id: null, request_id: request(4), item: created.number, result: 'policy_unavailable' },
    ]);
  });

  it("takes the agent's writes at read-only and none but its own, and runs its operation with no call", async () => {
    const c = await setUp(draftPolicy);
    setSwitches(c.h, 'read_only', 'read_only');
    const real = newItem(c.h, 'synthetic_plan_fail', { object: 'plan-a' });
    const round = await lease(c);
    const self = await reset(c, 't1_op', round);
    // A real item stays read-only for the agent under a draft.
    expect(
      outcome(
        await call(c, 'agent', 'writeItem', { ...round, item_id: real.id, etag: real.etag, event: { kind: 'start' } }),
      ),
    ).toBe('agent_read_only');
    expect(
      outcome(
        await call(c, 'agent', 'runItemOp', {
          ...round,
          item_id: real.id,
          etag: real.etag,
          rule_id: 'R-mail-hero-46',
          op_id: 'synthetic_retry',
        }),
      ),
    ).toBe('agent_read_only');
    const ran = await call(c, 'agent', 'runItemOp', {
      ...round,
      item_id: self.id,
      etag: self.etag,
      rule_id: 'R-selftest-1',
      op_id: SELFTEST_RUN,
    });
    expect(ran).toMatchObject({ ok: true, kind: 'run', item: { state: 'fixed_pending_verify' } });
    // The queue ends it without a call.
    expect(await queueStep(c, ROUND + 2 * MINUTE)).toEqual([]);
    expect(c.h.readRows('SELECT state, calls, code FROM ops_runs WHERE run_id = ?', String(ran.run_id))).toEqual([
      { state: 'succeeded', calls: 0, code: null },
    ]);
    // Its verification waits for Home's next tick, at which its condition recovers.
    const fixed = item(ran);
    expect(
      outcome(
        await call(
          c,
          'agent',
          'writeItem',
          { ...round, item_id: fixed.id, etag: fixed.etag, event: { kind: 'verified' } },
          ROUND + 3 * MINUTE,
        ),
      ),
    ).toBe('verify_pending');
    c.h.docs.putDoc(
      'meta',
      { last_tick_at: ROUND + 4 * MINUTE, last_tick_scheduled: ROUND + 4 * MINUTE, last_refresh_at: null },
      ROUND + 4 * MINUTE,
    );
    c.h.items.update(selftestItem(c), { active: false });
    const verified = await call(
      c,
      'agent',
      'writeItem',
      { ...round, item_id: fixed.id, etag: fixed.etag, event: { kind: 'verified' } },
      ROUND + 5 * MINUTE,
    );
    expect(verified).toMatchObject({ ok: true, item: { state: 'closed' } });
    // At off nothing is taken, the self-test item's writes neither.
    setSwitches(c.h, 'off', 'read_only');
    const off = await reset(c, 'harmless', 'owner', 2, ROUND + 6 * MINUTE);
    expect(
      outcome(
        await call(
          c,
          'agent',
          'writeItem',
          { ...round, item_id: off.id, etag: off.etag, event: { kind: 'start' } },
          ROUND + 6 * MINUTE,
        ),
      ),
    ).toBe('agent_off');
  });

  it("takes a harmless verdict, a proposal and the owner's approval at read-only under a draft, and the owner's writes on nothing else", async () => {
    const c = await setUp(draftPolicy);
    setSwitches(c.h, 'read_only', 'read_only');
    const round = await lease(c);
    // A harmless verdict by its rule.
    const harmless = await reset(c, 'harmless', round);
    const started = item(
      await call(c, 'agent', 'writeItem', {
        ...round,
        item_id: harmless.id,
        etag: harmless.etag,
        event: { kind: 'start' },
      }),
    );
    expect(
      await call(c, 'agent', 'writeItem', {
        ...round,
        item_id: started.id,
        etag: started.etag,
        rule_id: 'R-selftest-3',
        event: { kind: 'harmless', reason: 'selftest' },
      }),
    ).toMatchObject({ ok: true, item: { state: 'harmless' } });
    // A proposal of its T2 operation, approved by the owner once the round is past its lease maximum.
    const proposal = await reset(c, 't2_proposal', round, 2, ROUND + 2 * MINUTE);
    const proposed = await call(
      c,
      'agent',
      'runItemOp',
      {
        ...round,
        item_id: proposal.id,
        etag: proposal.etag,
        rule_id: 'R-selftest-2',
        op_id: SELFTEST_CHANGE,
        plan: PLAN,
      },
      ROUND + 3 * MINUTE,
    );
    expect(proposed).toMatchObject({ ok: true, kind: 'proposal', item: { state: 'needs_owner' } });
    expect(
      outcome(await call(c, 'agent', 'checkin', { action: 'end', ...round, outcome: 'ok' }, ROUND + 4 * MINUTE)),
    ).toBe('ok');
    // The round has ended: its lease resets nothing.
    expect(
      outcome(
        await call(
          c,
          'agent',
          'resetSelftest',
          { request_id: request(3), scenario: 'harmless', ...round },
          ROUND + 5 * MINUTE,
        ),
      ),
    ).toBe('lease_invalid');
    const read = await call(c, 'owner', 'readItem', { item_id: proposal.id }, LEASE_END);
    const owner = read.owner as {
      etag: string;
      approvable: { plan_id: string; fingerprint: string; home_only: boolean }[];
      token: { token: string } | null;
    };
    expect(owner.approvable).toHaveLength(1);
    expect(owner.approvable[0]?.home_only).toBe(false);
    expect(owner.token).not.toBeNull();
    const option = owner.approvable[0];
    if (option === undefined || owner.token === null) throw new Error('no synthetic option');
    const approved = await call(
      c,
      'owner',
      'decide',
      {
        request_id: request(7),
        item_id: proposal.id,
        etag: owner.etag,
        decision: {
          kind: 'approve',
          plan_id: option.plan_id,
          fingerprint: option.fingerprint,
          token: owner.token.token,
        },
      },
      LEASE_END + MINUTE,
    );
    expect(approved).toMatchObject({ ok: true, item: { state: 'in_progress' } });
    expect(await queueStep(c, LEASE_END + 2 * MINUTE)).toEqual([]);
    expect(c.h.readRows('SELECT state, via FROM ops_runs WHERE run_id = ?', String(approved.run_id))).toEqual([
      { state: 'succeeded', via: 'ops_owner' },
    ]);
    // The owner's writes on a real item stay refused at read-only, and its read issues no token.
    const real = newItem(c.h, 'synthetic_slow');
    c.h.items.update(real, { state: 'needs_owner' });
    expect((await call(c, 'owner', 'readItem', { item_id: real.id }, LEASE_END + 3 * MINUTE)).owner).toMatchObject({
      token: null,
    });
    expect(
      outcome(
        await call(
          c,
          'owner',
          'decide',
          { request_id: request(8), item_id: real.id, etag: real.etag, decision: { kind: 'reject' } },
          LEASE_END + 3 * MINUTE,
        ),
      ),
    ).toBe('switch_read_only');
    expect(
      outcome(
        await call(
          c,
          'owner',
          'decide',
          { request_id: request(9), item_id: proposal.id, etag: item(approved).etag, decision: { kind: 'reject' } },
          LEASE_END + 3 * MINUTE,
        ),
      ),
    ).toBe('invalid_transition');
  });

  it('takes a code change for the owner, approved under a draft, which no fix run takes yet', async () => {
    const c = await setUp(draftPolicy);
    setSwitches(c.h, 'read_only', 'read_only');
    const round = await lease(c);
    const self = await reset(c, 'needs_owner', round);
    const started = item(
      await call(c, 'agent', 'writeItem', { ...round, item_id: self.id, etag: self.etag, event: { kind: 'start' } }),
    );
    const escalated = item(
      await call(c, 'agent', 'writeItem', {
        ...round,
        item_id: started.id,
        etag: started.etag,
        rule_id: 'R-selftest-4',
        event: { kind: 'escalate', plan: CODE_PLAN },
      }),
    );
    expect(escalated.state).toBe('needs_owner');
    expect(
      outcome(await call(c, 'agent', 'checkin', { action: 'end', ...round, outcome: 'ok' }, ROUND + 2 * MINUTE)),
    ).toBe('ok');
    const read = await call(c, 'owner', 'readItem', { item_id: self.id }, LEASE_END);
    const owner = read.owner as {
      etag: string;
      approvable: { plan_id: string; fingerprint: string }[];
      token: { token: string };
    };
    const option = owner.approvable[0];
    if (option === undefined) throw new Error('no synthetic option');
    expect(
      await call(
        c,
        'owner',
        'decide',
        {
          request_id: request(5),
          item_id: self.id,
          etag: owner.etag,
          decision: {
            kind: 'approve',
            plan_id: option.plan_id,
            fingerprint: option.fingerprint,
            token: owner.token.token,
          },
        },
        LEASE_END + MINUTE,
      ),
    ).toMatchObject({ ok: true, item: { state: 'approved_pending_fix' } });
    expect(await call(c, 'agent', 'readFixes', {}, FIX)).toEqual({
      ok: false,
      code: 'not_yet_available',
      fixes: [],
      explain: [],
      suggestions: [],
    });
  });

  it('is never handed to a fix run once they open, while a real code change approved the same way is', async () => {
    // An active policy, both switches up, fix runs open, and room for two code-change approvals.
    const c = await setUp((value) => {
      ((value.policy as JsonObject).owner_caps as JsonObject).approve_code_fix = 2;
    }, true);
    setSwitches(c.h, 'allow_t1', 'allow');
    const round = await lease(c);
    const escalate = async (target: { id: string; etag: string }, rule: string, plan: unknown): Promise<void> => {
      const started = item(
        await call(c, 'agent', 'writeItem', {
          ...round,
          item_id: target.id,
          etag: target.etag,
          event: { kind: 'start' },
        }),
      );
      expect(
        item(
          await call(c, 'agent', 'writeItem', {
            ...round,
            item_id: started.id,
            etag: started.etag,
            rule_id: rule,
            event: { kind: 'escalate', plan },
          }),
        ).state,
      ).toBe('needs_owner');
    };
    const approve = async (id: string, n: number, now: number): Promise<void> => {
      const owner = (await call(c, 'owner', 'readItem', { item_id: id }, now)).owner as {
        etag: string;
        approvable: { plan_id: string; fingerprint: string }[];
        token: { token: string } | null;
      };
      const option = owner.approvable[0];
      if (option === undefined || owner.token === null) throw new Error('no synthetic option');
      expect(
        await call(
          c,
          'owner',
          'decide',
          {
            request_id: request(n),
            item_id: id,
            etag: owner.etag,
            decision: {
              kind: 'approve',
              plan_id: option.plan_id,
              fingerprint: option.fingerprint,
              token: owner.token.token,
            },
          },
          now,
        ),
      ).toMatchObject({ ok: true, item: { state: 'approved_pending_fix' } });
    };
    // The self-test item's code change is approved first, so it is the older one waiting.
    const self = await reset(c, 'needs_owner', round);
    await escalate(self, 'R-selftest-4', CODE_PLAN);
    const real = newItem(c.h, 'synthetic_capacity', { object: 'fix-real', metrics: { percent: 99 } });
    await escalate(real, 'R-mail-hero-43', {
      ...CODE_PLAN,
      recommendation: { ...CODE_PLAN.recommendation, target: 'mail-hero' },
    });
    expect(
      outcome(await call(c, 'agent', 'checkin', { action: 'end', ...round, outcome: 'ok' }, ROUND + 2 * MINUTE)),
    ).toBe('ok');
    await approve(self.id, 5, LEASE_END);
    await approve(real.id, 6, LEASE_END + MINUTE);
    // The condition went away after the plan was written, and its last evidence is not the plan's.
    const evidence = { codes: [], metrics: { percent: 91 }, times: { recovered: iso(LEASE_END + HOUR) }, ids: {} };
    const approved = c.h.items.get(real.number);
    if (approved === null) throw new Error('missing synthetic item');
    c.h.items.update(approved, { active: false, last_seen: LEASE_END + 2 * MINUTE, evidence });
    // One merge a day in the fixture: the fix run gets the real item, and the self-test item is never locked.
    const fixes = await call(c, 'agent', 'readFixes', {}, FIX);
    expect(fixes).toMatchObject({
      ok: true,
      code: null,
      fixes: [
        {
          signal: {
            app: 'mail-hero',
            code: 'synthetic_capacity',
            opened_at: iso(real.opened_at),
            active: false,
            last_seen: iso(LEASE_END + 2 * MINUTE),
            evidence,
          },
        },
      ],
    });
    expect((fixes.fixes as { item: { id: string } }[]).map((fix) => fix.item.id)).toEqual([real.id]);
    expect(c.h.readRows('SELECT item FROM ops_fix_locks')).toEqual([{ item: real.number }]);
    expect(selftestItem(c).state).toBe('approved_pending_fix');
  });

  it("reads an item Home approved by the policy to both connections, the approval in the IDL's fields only", async () => {
    const c = await setUp((value) => {
      ((value.policy as JsonObject).fix_run as JsonObject).auto_approve = true;
    }, true);
    setSwitches(c.h, 'allow_t1', 'allow');
    const round = await lease(c);
    const real = newItem(c.h, 'synthetic_capacity', { object: 'fix-policy', metrics: { percent: 99 } });
    const started = item(
      await call(c, 'agent', 'writeItem', { ...round, item_id: real.id, etag: real.etag, event: { kind: 'start' } }),
    );
    const escalated = item(
      await call(c, 'agent', 'writeItem', {
        ...round,
        item_id: started.id,
        etag: started.etag,
        rule_id: 'R-mail-hero-43',
        event: {
          kind: 'escalate',
          plan: { ...CODE_PLAN, recommendation: { ...CODE_PLAN.recommendation, target: 'mail-hero' } },
        },
      }),
    );
    expect(escalated.state).toBe('approved_pending_fix');
    const agent = await call(c, 'agent', 'readItem', { item_id: real.id });
    expect(agent).toMatchObject({ ok: true, agent: { item: { id: real.id, state: 'approved_pending_fix' } } });
    const approved = (agent.agent as { item: { approved: Record<string, unknown> } }).item.approved;
    expect(Object.keys(approved).sort()).toEqual(['at', 'fingerprint', 'plan_id', 'type', 'version']);
    expect(approved.type).toBe('code_change');
    expect(await call(c, 'owner', 'readItem', { item_id: real.id }, LEASE_END)).toMatchObject({ ok: true });
  });

  it("counts towards none of the policy's caps: a real run keeps the day's and the round's, and nothing lowers the agent", async () => {
    const c = await setUp((value) => {
      Object.assign((value.policy as JsonObject).agent_caps as JsonObject, { t1_per_day: 1, ops_per_round: 1 });
    });
    setSwitches(c.h, 'allow_t1', 'allow');
    const round = await lease(c);
    const self = await reset(c, 't1_op', round);
    expect(
      await call(c, 'agent', 'runItemOp', {
        ...round,
        item_id: self.id,
        etag: self.etag,
        rule_id: 'R-selftest-1',
        op_id: SELFTEST_RUN,
      }),
    ).toMatchObject({ ok: true, kind: 'run' });
    const real = newItem(c.h, 'synthetic_backup_late');
    expect(
      outcome(
        await call(c, 'agent', 'runItemOp', {
          ...round,
          item_id: real.id,
          etag: real.etag,
          rule_id: 'R-mail-hero-41',
          op_id: 'backup_now',
        }),
      ),
    ).toBe('ok');
    // With the real caps used up, the self-test still runs, and no cap's item opens.
    const again = await reset(c, 't1_op', round, 2, ROUND + 2 * MINUTE);
    expect(
      outcome(
        await call(
          c,
          'agent',
          'runItemOp',
          { ...round, item_id: again.id, etag: again.etag, rule_id: 'R-selftest-1', op_id: SELFTEST_RUN },
          ROUND + 2 * MINUTE,
        ),
      ),
    ).toBe('ok');
    expect(c.h.guard.switches.stored().agent_mode?.value).toBe('allow_t1');
    expect(c.h.guard.switches.incidents()).toEqual({});
  });

  it('is left out of the overview, the list and every part of the brief but its own', async () => {
    const c = await setUp(draftPolicy);
    setSwitches(c.h, 'read_only', 'read_only');
    const real = newItem(c.h, 'synthetic_slow', { severity: 'critical' });
    const round = await lease(c);
    const self = await reset(c, 'harmless', round);
    expect(
      outcome(
        await call(c, 'agent', 'writeItem', { ...round, item_id: self.id, etag: self.etag, event: { kind: 'start' } }),
      ),
    ).toBe('ok');
    const overview = await call(c, 'agent', 'readOverview', {});
    expect(overview.states).toEqual({ new: 1 });
    expect(overview.agent_mode).toBe('read_only');
    const list = await call(c, 'agent', 'readItems', {});
    expect((list.items as { id: string }[]).map((entry) => entry.id)).toEqual([real.id]);
    const brief = await call(c, 'owner', 'readBrief', { mode: 'full' }, ROUND + 2 * MINUTE);
    expect(brief.selftest).toEqual({ id: self.id, state: 'in_progress' });
    const activity = brief.activity as {
      entries: { item: string | null; op: string }[];
      counts: Record<string, number>;
    };
    expect(activity.entries.map((entry) => entry.op)).toEqual(['checkin_start']);
    expect(activity.counts).toEqual({ checkin_start: 1 });
    // Its own new critical item is the real one, never the self-test's.
    expect(brief.speak).toEqual({ level: 'report', reasons: ['new_critical', 'home_tick_stale'] });
  });

  it("serves the policy's instructions for the round in the overview inside its window and for each read in the brief, and none without them", async () => {
    const prompts = { ops_round: '## 步骤\n\n1. 先签到。', duet_full: '完整汇报的说明。', duet_light: '轻读的说明。' };
    const c = await setUp((value) => {
      value.prompts = prompts;
    });
    expect((await call(c, 'agent', 'readOverview', {})).instructions).toBe(prompts.ops_round);
    // Outside every ops-round window the overview carries no instructions, so a late or repeated run does nothing.
    expect((await call(c, 'agent', 'readOverview', {}, ROUND + 3 * HOUR)).instructions).toBeUndefined();
    expect((await call(c, 'owner', 'readBrief', { mode: 'full' }, ROUND + 2 * MINUTE)).instructions).toBe(
      prompts.duet_full,
    );
    expect((await call(c, 'owner', 'readBrief', { mode: 'light' }, ROUND + 3 * MINUTE)).instructions).toBe(
      prompts.duet_light,
    );
    const none = await setUp();
    expect((await call(none, 'agent', 'readOverview', {})).instructions).toBeUndefined();
    expect(
      (await call(none, 'owner', 'readBrief', { mode: 'light' }, ROUND + 2 * MINUTE)).instructions,
    ).toBeUndefined();
  });

  it('is never pruned, evicted or rewritten by the digest but for its condition', async () => {
    const c = await setUp();
    setSwitches(c.h, 'read_only', 'read_only');
    await reset(c, 'harmless', await lease(c));
    const self = selftestItem(c);
    c.h.items.update(self, { state: 'closed', active: false, state_at: ROUND - 400 * DAY });
    c.h.items.prune(ROUND);
    expect(c.h.items.evict(ROUND)).toBe(false);
    expect(c.h.items.get(self.number)).not.toBeNull();
    expect(c.h.items.count()).toBeLessThan(ITEMS_MAX);
  });

  it('has synthetic rules that cover only its own code and scenarios', () => {
    for (const rule of SELFTEST_RULES) {
      expect(rule).toMatchObject({ app: 'home', source: 'dashboard', security: false, signals: [SELFTEST_CODE] });
      expect(rule.conditions).toHaveLength(1);
    }
    expect(withSelftest(POLICY_MISSING)).toBe(POLICY_MISSING);
  });
});

describe('an item a scheduled loop takes', () => {
  it('never approves a code change itself for an item a scheduled loop takes, and shows the loop on its rule', async () => {
    const c = await setUp((value) => {
      ((value.policy as JsonObject).fix_run as JsonObject).auto_approve = true;
      // Synthetic: the capacity rule's items within its bound go to a loop of the owner's project.
      (((value.rules as JsonObject[])[1] as JsonObject).disposition as JsonObject).handler = 'synthetic_loop';
    }, true);
    setSwitches(c.h, 'allow_t1', 'allow');
    const round = await lease(c);
    const real = newItem(c.h, 'synthetic_capacity', { object: 'loop-policy', metrics: { percent: 50, ratio: 0.001 } });
    const started = item(
      await call(c, 'agent', 'writeItem', { ...round, item_id: real.id, etag: real.etag, event: { kind: 'start' } }),
    );
    const read = await call(c, 'agent', 'readItem', { item_id: real.id });
    expect(read).toMatchObject({
      ok: true,
      agent: {
        rule: {
          id: 'R-mail-hero-42',
          disposition: { kind: 'harmless', criteria: ['metric_bound'], validity_days: 11, handler: 'synthetic_loop' },
        },
      },
    });
    // A round that escalates it anyway against its harmless rule leaves it to the owner: no fix run is given it.
    const escalated = item(
      await call(c, 'agent', 'writeItem', {
        ...round,
        item_id: started.id,
        etag: started.etag,
        rule_id: 'R-mail-hero-42',
        event: {
          kind: 'escalate',
          plan: { ...CODE_PLAN, recommendation: { ...CODE_PLAN.recommendation, target: 'mail-hero' } },
        },
      }),
    );
    expect(escalated.state).toBe('needs_owner');
    expect(c.h.readRows("SELECT count(*) AS n FROM ops_audit WHERE op = 'auto_approve'")).toEqual([{ n: 0 }]);
  });
});
