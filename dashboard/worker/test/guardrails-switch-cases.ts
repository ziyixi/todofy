/**
 * The guardrails tests of the switches, the audit and the brief's facts. guardrails.test.ts registers them, so its check
 * that the guardrails answered every refusal code counts their answers too.
 */
import { describe, expect, it } from 'vitest';
import { AGENT_MISSING_CODE, guardConditions, pruneGuardrails } from '../src/guardrails/conditions.ts';
import { POLICY_MISSING } from '../src/ops-policy.ts';
import {
  audit,
  checkIn,
  DAY,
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
import { ready, code, run, fresh, end } from './guardrails-steps.ts';

/** The switches, the audit and the brief's facts. */
export function switchCases(): void {
  // ---- 4.2 #9: the switches ---------------------------------------------------------------------------------

  describe('the switches', () => {
    it("keeps the agent's writes to allow_t1 and its check-in from off", async () => {
      const h = await harness();
      setSwitches(h, 'read_only', 'allow');
      const lease = await checkIn(h);
      const item = newItem(h, 'synthetic_backup_late');
      expect(code(await run(h, lease, item, { rule: 'R-mail-hero-41', op: 'backup_now' }))).toBe('agent_read_only');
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
        guardConditions(h.guard.switches, h.readRows, h.state, later).some(
          (entry) => entry.code === AGENT_MISSING_CODE,
        );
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

  // ---- 4.2 #11: the audit, and the brief's facts ------------------------------------------------------------

  describe('the audit and the brief', () => {
    it('records every write with its connection, lease or request id, item, rule, operation, parameters and result', async () => {
      const h = await ready();
      const lease = await checkIn(h);
      const item = newItem(h, 'synthetic_load');
      await run(h, lease, item, { rule: 'R-mail-hero-41', op: 'backup_now' });
      await run(h, lease, item, { rule: 'R-mail-hero-44', op: 'shed' });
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
      expect(rows.at(-1)).toMatchObject({
        via: 'ops_owner',
        request_id: request(1),
        op: 'synthetic_hold',
        result: 'ok',
      });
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
        h.readRows(
          'SELECT (SELECT count(*) FROM ops_rounds) AS rounds, (SELECT count(*) FROM ops_requests) AS requests',
        ),
      ).toEqual([{ rounds: 1, requests: 0 }]);
      expect(fresh(h, item.number).state).toBe('new');
    });

    it("answers the changes in effect and the agent's health without a cap's or a window's value", async () => {
      const h = await ready();
      const lease = await checkIn(h);
      await run(h, lease, newItem(h, 'synthetic_load'), { rule: 'R-mail-hero-44', op: 'shed' });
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
      expect(facts.health).toEqual({
        last_round: null,
        round_running: true,
        agent_stopped: true,
        agent_missing: false,
      });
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
}
