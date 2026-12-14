/**
 * The guardrails tests of the owner's approval and of what only Home takes. guardrails.test.ts registers them, so its
 * check that the guardrails answered every refusal code counts their answers too.
 */
import { describe, expect, it } from 'vitest';
import { CAP_EXHAUSTED_CODE, guardConditions } from '../src/guardrails/conditions.ts';
import { HOME_PATH, REQUESTS_MAX } from '../src/guardrails/schema.ts';
import type { Item } from '../src/items/schema.ts';
import { POLICY_INVALID, POLICY_MISSING } from '../src/ops-policy.ts';
import { closeStores } from './backup-fixture.ts';
import {
  audit,
  checkIn,
  DAY,
  draft,
  FIX,
  HOUR,
  MINUTE,
  newItem,
  policyState,
  request,
  ROUND,
  setSwitches,
  switches,
  text,
  type Harness,
} from './guardrails-fixture.ts';
import { at, type JsonObject } from './ops-policy-fixture.ts';
import {
  policyOf,
  ready,
  code,
  run,
  fresh,
  queueStep,
  escalate,
  end,
  read,
  approve,
  planOf,
} from './guardrails-steps.ts';

/** The owner's approval and what only Home takes. */
export function approvalCases(): void {
  // ---- 4.2 #6, #7: approvals and what only Home takes ----------------------------------------------------------

  describe("the owner's approval", () => {
    /** An item with a runtime proposal (synthetic_pause, 3 hours), its round ended. */
    async function proposed(h: Harness, endRound = true): Promise<Item> {
      const lease = await checkIn(h);
      const item = await escalate(
        h,
        lease,
        newItem(h, 'synthetic_slow'),
        draft({ type: 'runtime_op', op: 'synthetic_pause', target: 'mail-hero', params: { hours: 3 } }, [{}]),
        { rule: 'R-mail-hero-47' },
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
      expect(code(await approve(h, open, { plan_id, fingerprint }, 1, ROUND + 3 * MINUTE))).toBe('proposal_open');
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
      expect(
        code(
          await run(h, lease, item, {
            rule: 'R-mail-hero-45',
            op: 'synthetic_pause',
            now: ROUND + MINUTE,
            plan: draft(),
          }),
        ),
      ).toBe('ok');
      const { plan_id, fingerprint } = planOf(fresh(h, item.number)).recommendation;
      // The proposer ends its own round at once: its lease maximum (17 minutes in the fixture) still holds the approval.
      await end(h, lease, ROUND + 2 * MINUTE);
      expect(code(await approve(h, item, { plan_id, fingerprint }, 1, ROUND + 3 * MINUTE))).toBe('proposal_open');
      // A second round of the same slot holds it too, past the first one's lease maximum.
      const second = await checkIn(h, ROUND + 4 * MINUTE);
      expect(code(await approve(h, item, { plan_id, fingerprint }, 2, ROUND + 18 * MINUTE))).toBe('proposal_open');
      await end(h, second, ROUND + 19 * MINUTE);
      expect(code(await approve(h, item, { plan_id, fingerprint }, 3, ROUND + 19 * MINUTE))).toBe('ok');
    });

    it("waits for a fix run's plan until the end its lock was taken with, though the report released it", async () => {
      const h = await ready();
      const lease = await checkIn(h);
      const capacity = await escalate(
        h,
        lease,
        newItem(h, 'synthetic_capacity', { metrics: { percent: 99 } }),
        draft(),
        { rule: 'R-mail-hero-43' },
      );
      await end(h, lease, ROUND + 2 * MINUTE);
      expect(
        code(
          await approve(
            h,
            capacity,
            {
              plan_id: planOf(capacity).recommendation.plan_id,
              fingerprint: planOf(capacity).recommendation.fingerprint,
            },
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
      expect(code(await approve(h, capacity, { plan_id, fingerprint }, 2, FIX + 2 * MINUTE))).toBe('proposal_open');
      expect(code(await approve(h, capacity, { plan_id, fingerprint }, 3, lock.expires_at))).toBe('ok');
    });

    it("voids a fingerprint when the plan or the item's condition changed", async () => {
      const h = await ready();
      const item = await proposed(h);
      const { plan_id, fingerprint } = planOf(item).recommendation;
      // The condition's signature changed under the same version (as a projection would, without the etag here).
      h.items.update(item, { signature: '["changed"]' });
      expect(code(await approve(h, item, { plan_id, fingerprint }, 1))).toBe('plan_changed');
      expect(code(await approve(h, item, { plan_id: 'p-00000000-0000-4000-8000-000000000000', fingerprint }, 2))).toBe(
        'plan_not_found',
      );
    });

    it("records the approved operation's run and its end from the plan, within the operation's bound", async () => {
      const h = await ready();
      const item = await proposed(h);
      const { plan_id, fingerprint } = planOf(item).recommendation;
      const approved = await approve(h, item, { plan_id, fingerprint }, 1);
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
      expect(code(await approve(h, item, { plan_id, fingerprint }, 1))).toBe('policy_draft');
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
        { rule: 'R-home-44' },
      );
      await end(h, lease, ROUND + 2 * MINUTE);
      const { plan_id, fingerprint } = planOf(drift).recommendation;
      expect(await approve(h, drift, { plan_id, fingerprint }, 1)).toEqual({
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
        { rule: 'R-mail-hero-43' },
      );
      await end(h, lease, ROUND + 2 * MINUTE);
      const touching = planOf(item).recommendation;
      const plain = planOf(item).alternatives[0];
      if (plain === undefined) throw new Error('no synthetic alternative');
      expect(await h.guard.ownerItem('ops_owner', item.id, ROUND + HOUR)).toMatchObject({
        ok: true,
        approvable: [{ home_only: true }, { home_only: false }],
      });
      expect(await approve(h, item, touching, 1)).toEqual({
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
      expect(code(await approve(h, item, plain, 3))).toBe('plan_changed');
    });

    it('keeps a code change whose scope names a directory on the way to a guarded path to Home', async () => {
      const h = await ready();
      const lease = await checkIn(h);
      const item = await escalate(
        h,
        lease,
        newItem(h, 'synthetic_capacity', { metrics: { percent: 99 } }),
        draft({ scope: ['synthetic'] }),
        { rule: 'R-mail-hero-43' },
      );
      await end(h, lease, ROUND + 2 * MINUTE);
      expect(await h.guard.ownerItem('ops_owner', item.id, ROUND + HOUR)).toMatchObject({
        ok: true,
        approvable: [{ home_only: true }],
      });
      const { plan_id, fingerprint } = planOf(item).recommendation;
      expect(await approve(h, item, { plan_id, fingerprint }, 1)).toEqual({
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
        { rule: 'R-home-42' },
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
        detail: {
          item: agent.item,
          rule: agent.rule,
          attempts_left: agent.attempts_left,
          runs: agent.runs,
          fix_scope: agent.fix_scope,
        },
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
        { rule: 'R-home-42' },
      );
      const slow = await escalate(
        h,
        lease,
        newItem(h, 'synthetic_slow'),
        draft({ type: 'runtime_op', op: 'synthetic_pause', target: 'mail-hero' }),
        { rule: 'R-mail-hero-47' },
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
          { rule: 'R-home-42' },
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
      expect(
        code(
          await run(h, lease, quota, {
            rule: 'R-storage-41',
            op: 'cleanup_by_manifest',
            now: ROUND + MINUTE,
            plan: draft(),
          }),
        ),
      ).toBe('ok');
      await end(h, lease, ROUND + 2 * MINUTE);
      const item = fresh(h, quota.number);
      const { plan_id, fingerprint } = planOf(item).recommendation;
      expect(code(await approve(h, item, { plan_id, fingerprint }, 1))).toBe('verification_missing');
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
        { rule: 'R-mail-hero-43' },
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
      const one = await escalate(h, lease, newItem(h, 'synthetic_capacity', { metrics: { percent: 99 } }), draft(), {
        rule: 'R-mail-hero-43',
      });
      const two = await escalate(
        h,
        lease,
        newItem(h, 'synthetic_capacity', { object: 'b', metrics: { percent: 99 } }),
        draft(),
        { rule: 'R-mail-hero-43' },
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
      const one = await escalate(h, lease, newItem(h, 'synthetic_capacity', { metrics: { percent: 99 } }), draft(), {
        rule: 'R-mail-hero-43',
      });
      const two = await escalate(
        h,
        lease,
        newItem(h, 'synthetic_capacity', { object: 'b', metrics: { percent: 99 } }),
        draft(),
        { rule: 'R-mail-hero-43' },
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
}
