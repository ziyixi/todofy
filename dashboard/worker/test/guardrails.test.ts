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
 *
 * The cases by topic are in guardrails-*-cases.ts and the steps they share in guardrails-steps.ts. They are registered
 * here, in this file's order, so that the check at the end (ALL_CODES) sees every answer of every case.
 */
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { fingerprintOf, sealPlan } from '../src/guardrails/fingerprint.ts';
import type { GuardCode, Outcome } from '../src/guardrails/gate.ts';
import { coversPath, touchesPath } from '../src/guardrails/rules.ts';
import { lowerOf, SWITCH_ORDER, type SwitchName, type SwitchValue } from '../src/guardrails/switches.ts';
import { capDayStart, localDate, slotAt, slotsBetween, zonedInstant } from '../src/guardrails/windows.ts';
import { effectiveAgentMode, POLICY_MISSING, type CheckInWindow } from '../src/ops-policy.ts';
import { closeStores } from './backup-fixture.ts';
import guardedPathCases from './fixtures/guarded-path-cases.json';
import {
  checkIn,
  DAY,
  draft,
  harness,
  HOUR,
  MINUTE,
  newItem,
  OBSERVED,
  request,
  ROUND,
  setSwitches,
  switches,
} from './guardrails-fixture.ts';
import { at, listAt } from './ops-policy-fixture.ts';
import { policyOf, ready, code, run, escalate, end, planOf } from './guardrails-steps.ts';
import { roundCases } from './guardrails-round-cases.ts';
import { ruleCases } from './guardrails-rule-cases.ts';
import { approvalCases } from './guardrails-approval-cases.ts';
import { ownerCases } from './guardrails-owner-cases.ts';
import { switchCases } from './guardrails-switch-cases.ts';

afterEach(() => {
  closeStores();
});

roundCases();
ruleCases();
approvalCases();
ownerCases();
switchCases();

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
      { rule: 'R-mail-hero-43' },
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
    expect(
      code(await run(h, lease, newItem(h, 'synthetic_unreachable'), { rule: 'R-home-41', op: 'synthetic_refresh' })),
    ).toBe('not_available');
    expect(
      code(await run(h, lease, newItem(h, 'synthetic_plan_fail'), { rule: 'R-mail-hero-46', op: 'synthetic_retry' })),
    ).toBe('target_missing');
  });

  it('answers op_unknown for an operation outside the catalog, a T3 request that lowers the agent mode where the policy says so', async () => {
    const h = await ready((value) => {
      policyOf(value).auto_read_only = { agent_mode: ['forbidden_request'], mcp_command: ['cap_exhausted'] };
    });
    const lease = await checkIn(h);
    expect(
      code(
        await run(h, lease, newItem(h, 'synthetic_backup_late'), { rule: 'R-mail-hero-41', op: 'rotate_credentials' }),
      ),
    ).toBe('op_unknown');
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
    expect(
      code(
        await run(h, lease, newItem(h, 'synthetic_backup_late'), { rule: 'R-mail-hero-41', op: 'synthetic_switch' }),
      ),
    ).toBe('home_only');
    expect(switches(h).agent_mode).toMatchObject({ value: 'read_only', reason: 'forbidden_request' });
    setSwitches(h, 'allow_t1', 'allow');
    expect(
      code(
        await run(h, lease, newItem(h, 'synthetic_backup_late', { object: 'b' }), {
          rule: 'R-mail-hero-41',
          op: 'synthetic_repair',
        }),
      ),
    ).toBe('home_only');
    expect(switches(h).agent_mode).toMatchObject({ value: 'read_only', reason: 'forbidden_request' });
    // A rule that proposes one leaves its approval to Home: the proposal is taken, and nothing is lowered.
    setSwitches(h, 'allow_t1', 'allow');
    const toggle = newItem(h, 'synthetic_toggle', { app: 'dashboard' });
    expect(
      await run(h, lease, toggle, { rule: 'R-home-46', op: 'synthetic_switch', now: ROUND + MINUTE, plan: draft() }),
    ).toMatchObject({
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
