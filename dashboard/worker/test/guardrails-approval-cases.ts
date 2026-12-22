/**
 * The guardrails tests of the owner's approval and of what only Home takes. guardrails.test.ts registers them, so its
 * check that the guardrails answered every refusal code counts their answers too.
 */
import { describe, expect, it } from 'vitest';
import { CAP_EXHAUSTED_CODE, guardConditions } from '../src/guardrails/conditions.ts';
import { REQUESTS_MAX } from '../src/guardrails/schema.ts';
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
  approval,
  approve,
  audited,
  code,
  command,
  decide,
  end,
  fresh,
  homeOnly,
  lockOf,
  owned,
  pause,
  planOf,
  policyOf,
  PROPOSE,
  queueStep,
  raise,
  raised,
  read,
  ready,
  report,
  run,
  seen,
} from './guardrails-steps.ts';

/** The owner's approval and what only Home takes. */
export function approvalCases(): void {
  // ---- 4.2 #6, #7: approvals and what only Home takes ----------------------------------------------------------

  describe("the owner's approval", () => {
    /** An item with a runtime proposal (synthetic_pause, 3 hours), its round ended. */
    async function proposed(h: Harness, endRound = true): Promise<Item> {
      const lease = await checkIn(h);
      const item = await raise(h, lease, 'synthetic_slow', draft(pause(), [{}]));
      if (endRound) await end(h, lease, ROUND + 2 * MINUTE);
      return item;
    }

    it('issues one-time tokens only to the owner connection, bound to the version, expiring with the policy', async () => {
      const h = await ready();
      const item = await proposed(h);
      const view = await owned(h, item);
      expect(view).toMatchObject({
        ok: true,
        security: false,
        approvable: [{ home_only: false }, { home_only: false }],
        token: { expires_at: ROUND + HOUR + 12 * MINUTE },
      });
      expect(await owned(h, item, 'home')).toMatchObject({ ok: true, token: null });
      expect(code(await h.guard.ownerItem('ops', item.id, ROUND + HOUR))).toBe('connection_not_allowed');
      expect(JSON.stringify(h.readRows('SELECT * FROM ops_tokens'))).not.toContain(
        view.ok && !view.security ? (view.token?.token ?? '') : '',
      );
      setSwitches(h, 'allow_t1', 'read_only');
      expect(await owned(h, item)).toMatchObject({ ok: true, token: null });
    });

    it('approves with the option id, its fingerprint and an unspent token, after the proposing round ended', async () => {
      const h = await ready();
      const open = await proposed(h, false);
      expect(code(await approve(h, open, 1, { now: ROUND + 3 * MINUTE }))).toBe('proposal_open');
      const token = await read(h, open);
      const decided = async (n: number, fields: JsonObject, now?: number) =>
        code(await decide(h, open, n, { ...approval(open), ...fields }, now === undefined ? {} : { now }));
      expect(await decided(2, {})).toBe('token_invalid');
      expect(await decided(3, { fingerprint: '0'.repeat(32), token })).toBe('plan_changed');
      // The token was spent by that refusal: single use.
      expect(await decided(4, { token })).toBe('token_used');
      // A token is bound to the item's version too.
      const elsewhere = await read(h, open);
      h.items.update(fresh(h, open.number), { etag: 'i1-moved' });
      expect(await decided(6, { token: elsewhere })).toBe('token_invalid');
      const other = await read(h, open);
      expect(await decided(5, { token: other }, ROUND + HOUR + 12 * MINUTE)).toBe('token_expired');
    });

    it("waits past the proposing round's lease maximum, however early it ended, and while no round holds the lease", async () => {
      const h = await ready();
      const lease = await checkIn(h);
      const item = newItem(h, 'synthetic_stuck');
      expect(code(await run(h, lease, item, { ...PROPOSE, plan: draft() }))).toBe('ok');
      // The proposer ends its own round at once: its lease maximum (17 minutes in the fixture) still holds the approval.
      await end(h, lease, ROUND + 2 * MINUTE);
      expect(code(await approve(h, item, 1, { now: ROUND + 3 * MINUTE }))).toBe('proposal_open');
      // A second round of the same slot holds it too, past the first one's lease maximum.
      const second = await checkIn(h, ROUND + 4 * MINUTE);
      expect(code(await approve(h, item, 2, { now: ROUND + 18 * MINUTE }))).toBe('proposal_open');
      await end(h, second, ROUND + 19 * MINUTE);
      expect(code(await approve(h, item, 3, { now: ROUND + 19 * MINUTE }))).toBe('ok');
    });

    it("waits for a fix run's plan until the end its lock was taken with, though the report released it", async () => {
      const h = await ready();
      const capacity = await raised(h, 'synthetic_capacity');
      expect(code(await approve(h, capacity, 1))).toBe('ok');
      const lock = await lockOf(h);
      const failed = await report(h, lock, capacity, {
        result: 'failed',
        plan: draft({ summary: text('Synthetic: change the other step.') }),
      });
      expect(failed).toMatchObject({ ok: true, item: { state: 'needs_owner' } });
      expect(h.readRows('SELECT * FROM ops_fix_locks')).toEqual([]);
      expect(code(await approve(h, capacity, 2, { now: FIX + 2 * MINUTE }))).toBe('proposal_open');
      expect(code(await approve(h, capacity, 3, { now: lock.expires_at }))).toBe('ok');
    });

    it("voids a fingerprint when the plan or the item's condition changed", async () => {
      const h = await ready();
      const item = await proposed(h);
      // The condition's signature changed under the same version (as a projection would, without the etag here).
      h.items.update(item, { signature: '["changed"]' });
      expect(code(await approve(h, item, 1))).toBe('plan_changed');
      const option = { ...planOf(item).recommendation, plan_id: 'p-00000000-0000-4000-8000-000000000000' };
      expect(code(await approve(h, item, 2, { option }))).toBe('plan_not_found');
    });

    it("records the approved operation's run and its end from the plan, within the operation's bound", async () => {
      const h = await ready();
      const item = await proposed(h);
      expect(await approve(h, item, 1)).toMatchObject({ ok: true, item: { state: 'in_progress' } });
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
      const again = await decide(h, item, 1, { ...approval(item), token: 'c'.repeat(64) }, { now: ROUND + 2 * HOUR });
      expect(code(again)).toBe('request_conflict');
      expect(h.readRows("SELECT count(*) AS n FROM ops_runs WHERE kind = 'run'")).toEqual([{ n: 1 }]);
    });

    it('answers the first result again for the same request id', async () => {
      const h = await ready();
      const item = await proposed(h);
      const shelve = (now: number) =>
        decide(h, item, 9, { kind: 'shelve', until: ROUND + 2 * DAY }, { now, etag: item.etag });
      const first = await shelve(ROUND + HOUR);
      expect(first).toMatchObject({ ok: true, item: { state: 'shelved' } });
      expect(await shelve(ROUND + 2 * HOUR)).toEqual(first);
      expect(audited(h, 'shelve')).toEqual([['shelve', 'ok']]);
    });

    it('answers a replayed approval with its first run, records that run once, and the queue sends it once', async () => {
      const h = await ready();
      const item = await proposed(h);
      const decision = { ...approval(item), token: await read(h, item) };
      const replay = (now: number) => decide(h, item, 8, decision, { now, etag: item.etag });
      const first = await replay(ROUND + HOUR);
      expect(first).toMatchObject({ ok: true, run_id: expect.stringMatching(/^op-/) as string });
      expect(await replay(ROUND + HOUR + MINUTE)).toEqual(first);
      expect(h.readRows("SELECT count(*) AS n FROM ops_runs WHERE kind = 'run'")).toEqual([{ n: 1 }]);
      expect(audited(h, 'approve', 'synthetic_pause').map(([op]) => op)).toEqual(['approve', 'synthetic_pause']);
      expect(await queueStep(h, ROUND + HOUR + 2 * MINUTE)).toEqual([first.ok ? first.run_id : null]);
    });

    it('decides approvals only on Home’s self-test items while the policy is a draft', async () => {
      const h = await ready((value) => {
        value.status = 'draft';
      });
      // In a draft the agent writes nothing: the plan here is written as the owner's tests set it up.
      const written = h.state;
      h.state = await policyState();
      const item = await proposed(h);
      h.state = written;
      expect(code(await approve(h, item, 1))).toBe('policy_draft');
    });

    it('refuses through the MCP what only Home takes, with its path, and lowers the command switch', async () => {
      const h = await ready();
      const plan = draft({ type: 'runtime_op', op: 'synthetic_switch', target: 'dashboard' });
      const drift = await raised(h, 'synthetic_drift', plan);
      expect(await approve(h, drift, 1)).toEqual(homeOnly());
      expect(switches(h).mcp_command).toMatchObject({ value: 'read_only', reason: 'forbidden_request' });
      // On Home it takes the owner's passkey, for a Home-only operation (`home_op`).
      const home = (n: number, proof?: string) =>
        decide(h, drift, n, approval(drift), { via: 'home', ...(proof === undefined ? {} : { proof }) });
      expect(await home(2)).toEqual({ ok: false, code: 'passkey_required' });
      const proof = await h.proofs.issue({ ...approval(drift), kind: 'home_op', item: drift.id });
      expect(code(await home(3, proof))).toBe('ok');
    });

    it('keeps a code change that touches a guarded path to Home, and voids an approval whose files changed', async () => {
      const h = await ready();
      const scope = ['synthetic/app/step.ts', 'synthetic/guarded/deep/step.ts'];
      const item = await raised(h, 'synthetic_capacity', draft({ scope }, [{}]));
      const plain = planOf(item).alternatives[0];
      if (plain === undefined) throw new Error('no synthetic alternative');
      expect(await owned(h, item)).toMatchObject({
        ok: true,
        approvable: [{ home_only: true }, { home_only: false }],
      });
      expect(await approve(h, item, 1)).toEqual(homeOnly());
      expect(switches(h).mcp_command).toMatchObject({ value: 'read_only', reason: 'forbidden_request' });
      expect(await decide(h, item, 2, approval(item), { via: 'home' })).toEqual({
        ok: false,
        code: 'passkey_required',
      });
      // As the owner raised the switch again on Home: other files under the same id and fingerprint are not what the owner saw.
      setSwitches(h, 'allow_t1', 'allow');
      h.items.update(fresh(h, item.number), {
        plan: { ...planOf(item), alternatives: [{ ...plain, scope: ['synthetic/app/other.ts'] }] },
      });
      expect(code(await approve(h, item, 3, { option: plain }))).toBe('plan_changed');
    });

    it('keeps a code change whose scope names a directory on the way to a guarded path to Home', async () => {
      const h = await ready();
      const item = await raised(h, 'synthetic_capacity', draft({ scope: ['synthetic'] }));
      expect(await owned(h, item)).toMatchObject({
        ok: true,
        approvable: [{ home_only: true }],
      });
      expect(await approve(h, item, 1)).toEqual(homeOnly());
      expect(fresh(h, item.number).state).toBe('needs_owner');
    });

    it('shows a security item to the owner in full, but keeps its decisions to Home', async () => {
      const h = await ready();
      const gap = await raised(h, 'synthetic_gap', draft({ target: 'dashboard' }));
      const { ok, ...detail } = seen(h, gap);
      expect(ok).toBe(true);
      const { plan_id, fingerprint } = planOf(gap).recommendation;
      // Everything the agent reads and the plan, each option Home's only, and no decision token.
      expect(await owned(h, gap)).toEqual({
        ok: true,
        id: gap.id,
        security: true,
        etag: gap.etag,
        app: 'dashboard',
        code: 'synthetic_gap',
        severity: gap.severity,
        state: 'needs_owner',
        plan: gap.plan,
        owner_note: null,
        approvable: [{ plan_id, fingerprint, home_only: true }],
        token: null,
        detail,
      });
      expect(await decide(h, gap, 1, approval(gap))).toEqual(homeOnly('security_home_only'));
    });

    it('shows every item in full without a valid policy, each as of the security class (only Home decides it)', async () => {
      const h = await ready();
      const lease = await checkIn(h);
      // A security item by its rule (its code has no security words) and a plain one.
      const gap = await raise(h, lease, 'synthetic_gap', draft({ target: 'dashboard' }));
      const slow = await raise(h, lease, 'synthetic_slow', draft(pause({})));
      await end(h, lease, ROUND + 2 * MINUTE);
      expect(await owned(h, gap)).toMatchObject({
        ok: true,
        id: gap.id,
        security: true,
        code: 'synthetic_gap',
        token: null,
      });
      expect(await owned(h, slow)).toMatchObject({ ok: true, security: false });
      for (const state of [POLICY_MISSING, POLICY_INVALID]) {
        h.state = state;
        for (const item of [gap, slow]) {
          expect(await owned(h, item), `${state.status} ${item.code}`).toMatchObject({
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
        const gap = await raised(h, 'synthetic_gap', draft({ target: 'dashboard' }));
        const view = await owned(h, gap);
        if (!view.ok) throw new Error(view.code);
        const take = (n: number, step: Parameters<typeof decide>[4] = {}) =>
          decide(h, gap, n, decision, { etag: view.etag, ...step });
        expect(await take(n + 1), decision.kind).toEqual(homeOnly('security_home_only'));
        expect(fresh(h, gap.number).state, decision.kind).toBe('needs_owner');
        // The owner asked in the wrong place: nothing suspicious, so the switch stays as it was.
        expect(switches(h).mcp_command, decision.kind).toMatchObject({ value: 'allow' });
        // On Home the owner decides it: a close or shelve with the passkey's proof for exactly that decision, spent last.
        const home = (n: number, proof?: string) => take(n, { via: 'home', ...(proof ? { proof } : {}) });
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

    it('closes a critical item through the MCP only once its condition is gone', async () => {
      const h = await ready();
      const item = await raised(h, 'synthetic_capacity', draft(), { severity: 'critical' });
      const close = async (n: number, step: Parameters<typeof decide>[4]) =>
        code(await decide(h, item, n, { kind: 'close', reason: 'synthetic_done' }, step));
      expect(await close(1, {})).toBe('condition_present');
      // On Home a critical item whose condition is present closes with the passkey's proof.
      expect(await close(2, { via: 'home' })).toBe('passkey_required');
      const proof = await h.proofs.issue({ kind: 'decide', item: item.id, decision: 'close' });
      expect(await close(3, { via: 'home', proof })).toBe('ok');
    });

    /** Three owner writes a day, one of them a close or shelve, and two items to decide on. */
    async function capped(): Promise<{ h: Harness; one: Item; two: Item }> {
      const h = await ready((value) => {
        Object.assign(at(policyOf(value), 'owner_caps'), { total: 3, close_or_shelve: 1 });
      });
      const lease = await checkIn(h);
      const one = await raise(h, lease, 'synthetic_capacity');
      return { h, one, two: await raise(h, lease, 'synthetic_capacity', draft(), { object: 'b' }) };
    }

    it("caps the owner's writes in total and by class, without counting refusals or lowering a switch", async () => {
      const { h, one, two } = await capped();
      const shelve = (item: Item, n: number) => decide(h, item, n, { kind: 'shelve', until: ROUND + DAY });
      expect(code(await shelve(one, 1))).toBe('ok');
      expect(code(await shelve(two, 2))).toBe('cap_exhausted');
      expect(switches(h).mcp_command?.value).toBe('allow');
      expect(guardConditions(h.guard.switches, h.readRows, h.state, ROUND + HOUR)).toContainEqual({
        source: 'dashboard',
        code: CAP_EXHAUSTED_CODE,
        severity: 'critical',
        metrics: { agent: 0, owner: 1 },
      });
      const later = async (n: number, value: JsonObject) => code(await command(h, n, value, ROUND + HOUR));
      const down = { kind: 'switch', switch: 'agent_mode', to: 'read_only' };
      const question = { kind: 'owner_question', app: 'mail-hero', note: '再看看' };
      expect(await later(3, down)).toBe('ok');
      expect(await later(4, down)).toBe('ok');
      expect(code(await decide(h, two, 5, { kind: 'reject' }))).toBe('ok');
      expect(await later(6, { kind: 'undo', change_id: 'op-none' })).toBe('change_not_found');
      expect(await later(7, question)).toBe('ok');
      expect(await later(8, question)).toBe('cap_exhausted');
      // A lowered command switch, by the caps' trigger where the policy lists it.
      const lowering = await ready((value) => {
        Object.assign(at(policyOf(value), 'owner_caps'), { total: 0 });
        policyOf(value).auto_read_only = { agent_mode: ['out_of_window'], mcp_command: ['cap_exhausted'] };
      });
      expect(code(await command(lowering, 1, { kind: 'usage_window', hours: 2 }))).toBe('cap_exhausted');
      expect(switches(lowering).mcp_command).toMatchObject({ value: 'read_only', reason: 'cap_exhausted' });
    });

    it("keeps a counted write in the caps' count when free writes fill the request ids", async () => {
      const { h, one, two } = await capped();
      const until = ROUND + DAY;
      const first = (now: number) => decide(h, one, 1, { kind: 'shelve', until }, { now, etag: one.etag });
      const shelved = await first(ROUND + HOUR);
      expect(code(shelved)).toBe('ok');
      // A switch command that changes nothing is taken and counts towards no cap: as many as the store holds.
      const same = { kind: 'switch', switch: 'agent_mode', to: 'allow_t1' };
      for (let n = 2; n < REQUESTS_MAX + 2; n++) expect(code(await command(h, n, same, ROUND + HOUR))).toBe('ok');
      expect(h.readRows<{ n: number }>('SELECT count(*) AS n FROM ops_requests')[0]?.n).toBe(REQUESTS_MAX);
      expect(h.guard.requests.counts(ROUND)).toMatchObject({ close_or_shelve: 1, exempt: REQUESTS_MAX - 1 });
      expect(code(await decide(h, two, REQUESTS_MAX + 2, { kind: 'shelve', until }))).toBe('cap_exhausted');
      // The counted write still answers its first result; the refusal and the oldest free writes went first.
      expect(await first(ROUND + 2 * HOUR)).toEqual(shelved);
      expect(h.guard.requests.counts(ROUND)).toMatchObject({ close_or_shelve: 1, exempt: REQUESTS_MAX - 2 });
      expect(h.readRows('SELECT class, ok FROM ops_requests WHERE ok = 0')).toEqual([
        { class: 'close_or_shelve', ok: 0 },
      ]);
    });
  });
}
