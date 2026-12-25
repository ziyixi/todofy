/**
 * What Home's pages change through the guardrails besides an item (src/guardrails/gate.ts, docs/design.md §14 and §19) on
 * HomeState's real schema in node:sqlite: the switches and a batch of Storage's trash; the passkey proof each takes, and which purposes Home may ask one for.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { POLICY_MISSING } from '../src/ops-policy.ts';
import type { PasskeyPurpose } from '../src/passkeys.ts';
import { closeStores } from './backup-fixture.ts';
import { audit, DAY, harness, HOUR, MINUTE, NOW, setSwitches, switches, type Harness } from './guardrails-fixture.ts';
import { audited, code, command, opened, ready, runsOf, signed, tighten } from './guardrails-steps.ts';

afterEach(closeStores);

const LATER = NOW + HOUR;
const BATCH = 'tasks-copies:sample-1';

const setSwitch = (h: Harness, n: number, [setting, value]: readonly [string, string], proof?: string) =>
  h.guard.setSwitch('home', signed(n, { setting, value }, proof), LATER);
const restore = (h: Harness, n: number, batch: string, proof?: string) =>
  h.guard.restoreStorageBatch('home', signed(n, { batch }, proof), LATER);

describe('a switch on Home', () => {
  it('goes down at once, and up only with a proof for that switch and that value', async () => {
    const h = await ready();
    expect(await setSwitch(h, 1, ['agent_mode', 'off'])).toMatchObject({
      ok: true,
      switch: { name: 'agent_mode', value: 'off', stored: { value: 'off', at: LATER, via: 'home', reason: 'owner' } },
    });
    const up = ['agent_mode', 'allow_t1'] as const;
    expect(code(await setSwitch(h, 2, up))).toBe('passkey_required');
    const wrong: readonly PasskeyPurpose[] = [
      { kind: 'switch', setting: 'agent_mode', value: 'read_only' },
      { kind: 'switch', setting: 'mcp_command', value: 'allow' },
      { kind: 'decide', item: 'M-1', decision: 'yes' },
    ];
    for (const [n, purpose] of wrong.entries())
      expect(code(await setSwitch(h, 3 + n, up, await h.proofs.issue(purpose)))).toBe('purpose_mismatch');
    expect(switches(h).agent_mode?.value).toBe('off');
    const proof = await h.proofs.issue({ kind: 'switch', setting: 'agent_mode', value: 'allow_t1' });
    const raised = await setSwitch(h, 10, up, proof);
    expect(raised).toMatchObject({ ok: true, switch: { value: 'allow_t1' } });
    // The same request answers the same; the proof raises nothing else.
    expect(await setSwitch(h, 10, up, proof)).toEqual(raised);
    expect(code(await setSwitch(h, 10, ['agent_mode', 'off']))).toBe('request_conflict');
    expect(code(await setSwitch(h, 11, ['mcp_command', 'off']))).toBe('ok');
    expect(code(await setSwitch(h, 12, ['mcp_command', 'allow'], proof))).toBe('proof_used');
    expect(switches(h).mcp_command?.value).toBe('off');
    expect(
      audit(h)
        .filter((row) => row.result === 'ok')
        .map((row) => [row.via, row.op, row.params]),
    ).toEqual([
      ['home', 'switch', '{"agent_mode":"off"}'],
      ['home', 'switch', '{"agent_mode":"allow_t1"}'],
      ['home', 'switch', '{"mcp_command":"off"}'],
    ]);
  });

  it('takes one step up only with a proof too, and never a value of the other switch', async () => {
    const h = await ready();
    setSwitches(h, 'off', 'off');
    expect(code(await setSwitch(h, 1, ['agent_mode', 'read_only']))).toBe('passkey_required');
    expect(code(await setSwitch(h, 2, ['mcp_command', 'read_only']))).toBe('passkey_required');
    for (const [n, pair] of (
      [
        ['agent_mode', 'allow'],
        ['mcp_command', 'allow_t1'],
        ['agent', 'off'],
        ['agent_mode', ''],
      ] as const
    ).entries())
      expect(code(await setSwitch(h, 10 + n, pair)), pair.join('=')).toBe('invalid_input');
    // Nothing stored counts from the policy's default, which the fixture sets to off.
    const fresh = await harness();
    expect(code(await setSwitch(fresh, 1, ['agent_mode', 'read_only']))).toBe('passkey_required');
    expect(code(await setSwitch(fresh, 2, ['agent_mode', 'off']))).toBe('ok');
  });

  it('that went up stays within what the policy’s state allows', async () => {
    const h = await harness((value) => {
      value.status = 'draft';
    });
    const proof = await h.proofs.issue({ kind: 'switch', setting: 'agent_mode', value: 'allow_t1' });
    expect(await setSwitch(h, 1, ['agent_mode', 'allow_t1'], proof)).toMatchObject({
      ok: true,
      switch: { value: 'read_only', stored: { value: 'allow_t1' } },
    });
  });
});

describe('a batch of Storage’s trash', () => {
  it('is restored on Home alone, with a proof for that batch, once', async () => {
    const h = await harness();
    const other = await h.proofs.issue({ kind: 'restore_trash', batch: 'tasks-copies:sample-2' });
    expect(code(await restore(h, 1, BATCH))).toBe('passkey_required');
    expect(code(await restore(h, 2, BATCH, other))).toBe('purpose_mismatch');
    expect(h.readRows('SELECT op FROM ops_runs')).toEqual([]);
    const proof = await h.proofs.issue({ kind: 'restore_trash', batch: BATCH });
    const queued = await restore(h, 3, BATCH, proof);
    expect(queued).toMatchObject({ ok: true, run_id: expect.stringMatching(/^op-/) as string });
    expect(await restore(h, 3, BATCH, proof)).toEqual(queued);
    expect(code(await restore(h, 4, BATCH, proof))).toBe('proof_used');
    expect(h.readRows('SELECT via, app, op, target, state FROM ops_runs')).toEqual([
      { via: 'home', app: 'storage', op: 'restore_trash', target: BATCH, state: 'queued' },
    ]);
  });

  it('waits for an approved policy that offers it', async () => {
    const h = await harness((value) => {
      value.status = 'draft';
    });
    const proof = await h.proofs.issue({ kind: 'restore_trash', batch: BATCH });
    expect(code(await restore(h, 1, BATCH, proof))).toBe('not_yet_available');
    expect(h.guard.purposeOpen({ kind: 'restore_trash', batch: BATCH }, LATER)).toBe(false);
    expect(h.proofs.checks).toEqual([]);
  });
});

describe('Home’s own writes', () => {
  it('come through no other connection, and leave no trace when they are malformed', async () => {
    const h = await ready();
    const proof = await h.proofs.issue({ kind: 'restore_trash', batch: BATCH });
    for (const via of ['ops', 'ops_owner'] as const) {
      const said = [
        await h.guard.setSwitch(via, signed(1, { setting: 'agent_mode', value: 'off' }), LATER),
        await h.guard.restoreStorageBatch(via, signed(3, { batch: BATCH }, proof), LATER),
      ];
      expect(said.map(code), via).toEqual(Array(2).fill('connection_not_allowed'));
    }
    const wrong = [
      await h.guard.setSwitch('home', null as never, LATER),
      await h.guard.setSwitch('home', { setting: 'agent_mode', value: 'off' } as never, LATER),
      await h.guard.setSwitch('home', signed(4, { setting: 'agent_mode', value: 'off', proof: 1 }), LATER),
      await h.guard.restoreStorageBatch('home', null as never, LATER),
      await restore(h, 6, '../sample-1', proof),
      await restore(h, 7, 'sample-1', proof),
    ];
    expect(wrong.map(code)).toEqual(wrong.map(() => 'invalid_input'));
    expect(audited(h)).toEqual([]);
    expect(h.readRows('SELECT request_id FROM ops_requests')).toEqual([]);
    expect(h.proofs.checks).toEqual([]);
  });
});

describe('the purposes Home may ask a passkey for', () => {
  it('are those whose action would take a proof now', async () => {
    const h = await ready();
    setSwitches(h, 'read_only', 'allow');
    const open = (purpose: PasskeyPurpose, now = LATER) => h.guard.purposeOpen(purpose, now);
    const to = (setting: string, value: string) => open({ kind: 'switch', setting, value });
    // Up from what is stored; nothing for down, the same, or no value of that switch.
    expect(to('agent_mode', 'allow_t1')).toBe(true);
    expect([to('agent_mode', 'read_only'), to('agent_mode', 'off'), to('mcp_command', 'allow')]).toEqual([
      false,
      false,
      false,
    ]);
    expect([to('agent_mode', 'allow'), to('synthetic_switch', 'off')]).toEqual([false, false]);
    expect(open({ kind: 'restore_trash', batch: BATCH })).toBe(true);
    for (const item of ['M-999', 'M-0', 'agent_mode'])
      expect(open({ kind: 'decide', item, decision: 'close' }), item).toBe(false);
    // What the guardrails do not decide is not theirs to refuse.
    expect(open({ kind: 'remove_passkey', passkey: 'passkeys/synthetic' })).toBe(true);
    expect(open({ kind: 'register_passkey' })).toBe(true);
  });
});

describe('what Home and the brief show of the guardrails', () => {
  it('is the changes in effect, the switches, and whether anything is repaired', async () => {
    const h = await ready();
    const [hold] = runsOf(h, opened(h, 'synthetic_load'));
    expect(code(await command(h, 1, { kind: 'switch', switch: 'agent_mode', to: 'read_only' }, NOW + MINUTE))).toBe(
      'ok',
    );
    const { changes, repairs_stopped } = h.guard.briefFacts(LATER);
    expect(changes.map(({ app, op, until, undo }) => [app, op, until, undo])).toEqual([
      ['mail-hero', 'synthetic_hold', NOW + 16 * HOUR, 'expires'],
      // A switch somebody else than the owner on Home lowered, which only Home raises.
      ['dashboard', 'agent_mode_read_only', null, 'home'],
    ]);
    expect(changes[0]?.id).toBe(hold?.run_id);
    expect(repairs_stopped).toBe(true);
    expect(h.guard.homeFacts(LATER).switches).toMatchObject([
      { name: 'agent_mode', value: 'read_only', stored: { via: 'ops_owner' } },
      { name: 'mcp_command', value: 'allow', stored: { via: 'home' } },
    ]);
    const up = await h.proofs.issue({ kind: 'switch', setting: 'agent_mode', value: 'allow_t1' });
    expect(code(await setSwitch(h, 2, ['agent_mode', 'allow_t1'], up))).toBe('ok');
    expect(h.guard.briefFacts(LATER)).toMatchObject({ changes: [{ op: 'synthetic_hold' }], repairs_stopped: false });
    // Over at its own time.
    expect(h.guard.briefFacts(NOW + 2 * DAY).changes).toEqual([]);
  });
});
