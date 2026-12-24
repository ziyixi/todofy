/**
 * What the guardrails share (src/guardrails/, docs/design.md §14) on HomeState's real schema in node:sqlite: the
 * switches, which no connection raises, whatever comes in what order; the audit and its retention; the day the caps
 * count in; and the paths a repair changes only after a review. Each write path has its own file (gate-*.test.ts), the
 * wakes guardrails-wake.test.ts.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { pruneGuardrails } from '../src/guardrails/conditions.ts';
import { coversPath, touchesGuarded, touchesPath } from '../src/guardrails/rules.ts';
import { lowerOf, SWITCH_ORDER, type SwitchName, type SwitchValue } from '../src/guardrails/switches.ts';
import { capDayStart } from '../src/guardrails/windows.ts';
import { POLICY_MISSING } from '../src/ops-policy.ts';
import { closeStores } from './backup-fixture.ts';
import guardedPathCases from './fixtures/guarded-path-cases.json' with { type: 'json' };
import guardedPathTouchCases from './fixtures/guarded-path-touch-cases.json' with { type: 'json' };
import {
  audit,
  DAY,
  harness,
  HOUR,
  MINUTE,
  NOW,
  request,
  setSwitches,
  switches,
  type Harness,
} from './guardrails-fixture.ts';
import {
  code,
  command,
  decide,
  FAILED,
  opened,
  ready,
  report,
  runsOf,
  ticket,
  tighten,
  turn,
} from './guardrails-steps.ts';

afterEach(closeStores);

describe('the switches', () => {
  it('hold the policy’s default until one is stored, and never more than the policy’s state allows', async () => {
    const h = await harness();
    const effective = () => [
      h.guard.switches.effective('agent_mode', h.state),
      h.guard.switches.effective('mcp_command', h.state),
    ];
    // The fixture's defaults.
    expect(effective()).toEqual(['off', 'off']);
    setSwitches(h, 'allow_t1', 'allow');
    expect(effective()).toEqual(['allow_t1', 'allow']);
    h.state = POLICY_MISSING;
    expect(effective()).toEqual(['off', 'read_only']);
    const draft = await ready((value) => {
      value.status = 'draft';
    });
    expect(draft.guard.switches.effective('agent_mode', draft.state)).toBe('read_only');
  });

  it("go down by Home's own trigger where the policy lists it, never up, and keep the first reason", async () => {
    const h = await ready();
    const trigger = (name: SwitchName, now: number) =>
      h.guard.switches.trigger(name, 'forbidden_request', h.state, now);
    // The fixture lists it for the command switch alone.
    expect(trigger('agent_mode', NOW)).toBe(false);
    expect(trigger('mcp_command', NOW)).toBe(true);
    expect(trigger('mcp_command', NOW + MINUTE)).toBe(true);
    expect(switches(h)).toMatchObject({
      agent_mode: { value: 'allow_t1' },
      mcp_command: { value: 'read_only', at: NOW, via: 'system', reason: 'forbidden_request' },
    });
    setSwitches(h, 'allow_t1', 'off');
    expect(trigger('mcp_command', NOW)).toBe(true);
    expect(switches(h).mcp_command?.value).toBe('off');
  });

  it('keep when and by whom they were set when a command changes nothing', async () => {
    const h = await harness();
    setSwitches(h, 'read_only', 'allow');
    const before = switches(h).agent_mode;
    expect(code(await command(h, 1, turn('agent_mode', 'read_only')))).toBe('ok');
    expect(switches(h).agent_mode).toEqual(before);
    // A value the policy only caps for now is stored lower, so that it does not come back with the policy.
    const draft = await ready((value) => {
      value.status = 'draft';
    });
    expect(code(await command(draft, 1, turn('agent_mode', 'read_only')))).toBe('ok');
    expect(switches(draft).agent_mode).toMatchObject({ value: 'read_only', at: NOW, via: 'ops_owner' });
  });

  it('store nothing without a valid policy that its default would be below', async () => {
    const h = await harness();
    const valid = h.state;
    const lower = (n: number, to: string) => command(h, n, turn('mcp_command', to));
    h.state = POLICY_MISSING;
    expect(code(await lower(1, 'read_only'))).toBe('ok');
    expect(switches(h).mcp_command).toBeUndefined();
    // Off is below any default.
    expect(code(await lower(2, 'off'))).toBe('ok');
    expect(switches(h).mcp_command).toMatchObject({ value: 'off', via: 'ops_owner' });
    setSwitches(h, 'allow_t1', 'allow');
    expect(code(await lower(3, 'read_only'))).toBe('ok');
    h.state = valid;
    expect(switches(h).mcp_command).toMatchObject({ value: 'read_only', via: 'ops_owner' });
  });
});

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

describe('any sequence of commands through a connection', () => {
  const NAMES: readonly SwitchName[] = ['agent_mode', 'mcp_command'];
  type Values = Record<SwitchName, SwitchValue>;
  const values = (h: Harness, state = h.state): Values => ({
    agent_mode: h.guard.switches.effective('agent_mode', state),
    mcp_command: h.guard.switches.effective('mcp_command', state),
  });
  /** Sends `count` random switch commands and expects none to raise what is in effect under `state`. */
  async function neverUp(h: Harness, next: () => number, count: number, before: (n: number) => void): Promise<void> {
    const { state } = h;
    let previous = values(h, state);
    for (let n = 0; n < count; n++) {
      before(n);
      const name = NAMES[Math.floor(next() * 2)] ?? 'agent_mode';
      const to = SWITCH_ORDER[name][Math.floor(next() * 3)] ?? 'off';
      await command(h, n, turn(name, to), NOW + n);
      const now = values(h, state);
      for (const key of NAMES) expect(lowerOf(key, now[key], previous[key]), `${key} ${String(n)}`).toBe(now[key]);
      previous = now;
    }
  }

  it('leaves every switch at or below where it was', async () => {
    const next = random(11);
    for (let round = 0; round < 6; round++) await neverUp(await ready(), next, 12, () => undefined);
  });

  it('does so while the policy comes and goes', async () => {
    const next = random(23);
    for (let round = 0; round < 6; round++) {
      // Nothing stored: the policy's defaults hold.
      const h = await harness();
      const valid = h.state;
      await neverUp(h, next, 16, () => {
        h.state = next() < 0.5 ? valid : POLICY_MISSING;
      });
    }
  });
});

describe('the audit', () => {
  it('names each write’s connection, its lock or request, its item, its operation and how it ended', async () => {
    const h = await ready();
    const item = opened(h, 'synthetic_slow');
    const held = await ticket(h);
    await report(h, held, FAILED);
    await command(h, 1, tighten('synthetic_hold', { hours: 1 }), NOW + 2 * MINUTE);
    await decide(h, item, 2, { kind: 'close', reason: 'synthetic' });
    const run = { via: 'ops', lease_id: held.lock.lock_id, request_id: null, item: item.number, result: 'ok' };
    const owner = { via: 'ops_owner', lease_id: null, result: 'ok' };
    const until = String(held.lock.expires_at);
    const [hold] = h.readRows<{ run_id: string; until: number }>(
      "SELECT run_id, until FROM ops_runs WHERE op = 'synthetic_hold'",
    );
    expect(audit(h)).toEqual(
      [
        { ...run, op: 'take', params: '{}' },
        { ...run, op: 'fix_lock', params: `{"until":${until}}` },
        { ...run, op: 'fix_failed', params: '{}' },
        { ...owner, request_id: request(1), item: null, op: 'synthetic_hold', params: JSON.stringify(hold) },
        { ...owner, request_id: request(2), item: item.number, op: 'close', params: '{"reason":"synthetic"}' },
      ].map((row) => ({ ...row, verify: null })),
    );
  });

  it('is pruned of request ids after two days, and of operations after the policy’s time, only with a policy', async () => {
    const h = await ready();
    const item = opened(h, 'synthetic_late');
    await command(h, 1, tighten('synthetic_hold', { hours: 1 }));
    const kept = () => [
      h.readRows('SELECT request_id FROM ops_requests').length,
      h.readRows('SELECT run_id FROM ops_runs').length,
    ];
    const prune = (now: number, state = h.state) => {
      pruneGuardrails(h.store.storage.sql, state, now);
    };
    prune(NOW + 2 * DAY);
    expect(kept()).toEqual([1, 2]);
    prune(NOW + 2 * DAY + 1);
    expect(kept()).toEqual([0, 2]);
    // The fixture keeps the audit 210 days.
    prune(NOW + 400 * DAY, POLICY_MISSING);
    prune(NOW + 210 * DAY);
    expect(kept()).toEqual([0, 2]);
    prune(NOW + 210 * DAY + 1);
    expect(kept()).toEqual([0, 0]);
    expect(runsOf(h, item)).toEqual([]);
  });
});

describe('the day the caps count in', () => {
  it('starts at midnight UTC, or on the policy’s clock, either side of a change to summer time', () => {
    const start = (now: string, cap_day: 'utc' | 'local' = 'local') =>
      new Date(capDayStart({ cap_day, time_zone: 'Europe/Berlin' }, Date.parse(now))).toISOString();
    expect(start('2026-03-29T23:59:59Z', 'utc')).toBe('2026-03-29T00:00:00.000Z');
    // Berlin's clocks go forward on 2026-03-29, and back on 2026-10-25.
    expect(start('2026-03-29T12:00:00Z')).toBe('2026-03-28T23:00:00.000Z');
    expect(start('2026-03-29T22:00:00Z')).toBe('2026-03-29T22:00:00.000Z');
    expect(start('2026-10-25T12:00:00Z')).toBe('2026-10-24T22:00:00.000Z');
    expect(start('2026-10-25T23:00:00Z')).toBe('2026-10-25T23:00:00.000Z');
  });

  it('holds its instant, is its own start, and begins again where the last one ended', () => {
    // A midnight that a change skips (Santiago, Beirut) or repeats (Havana), and clocks far from UTC.
    const zones = ['Europe/Berlin', 'America/Santiago', 'Asia/Beirut', 'America/Havana', 'Asia/Tokyo', 'Pacific/Apia'];
    for (const time_zone of zones) {
      const start = (now: number) => capDayStart({ cap_day: 'local', time_zone }, now);
      let day = start(Date.parse('2026-01-01T12:00:00Z'));
      for (let n = 0; n < 365; n++) {
        const next = start(day + 26 * HOUR);
        const place = `${time_zone} ${new Date(day).toISOString()}`;
        expect(start(day), place).toBe(day);
        expect(start(next - 1), place).toBe(day);
        expect([23, 24, 25], place).toContain((next - day) / HOUR);
        day = next;
      }
    }
  });
});

describe('a guarded path', () => {
  it('covers a file by segments: a double star any number of them, a star within one, and all under a match', () => {
    // Shared with the private guarded-path check in Private Bazel (its --cases), so both read the same semantics.
    expect(guardedPathCases.cases.length).toBeGreaterThanOrEqual(30);
    for (const { pattern, path, covered } of guardedPathCases.cases)
      expect(coversPath(pattern, path), `${pattern} ${path}`).toBe(covered);
  });

  it('is touched by a directory on the way to its fixed start', async () => {
    expect(guardedPathTouchCases.cases.length).toBeGreaterThanOrEqual(20);
    for (const { pattern, path, touched } of guardedPathTouchCases.cases)
      expect(touchesPath(pattern, path), `${pattern} ${path}`).toBe(touched);
    // The fixture guards synthetic/guarded/**.
    const { policy } = (await harness()).state;
    if (policy === null) throw new Error('no synthetic policy');
    expect(touchesGuarded(policy, ['synthetic/app/a.ts', 'synthetic/guarded/b.ts'])).toBe(true);
    expect(touchesGuarded(policy, ['synthetic'])).toBe(true);
    expect(touchesGuarded(policy, ['synthetic/app/a.ts'])).toBe(false);
  });
});
