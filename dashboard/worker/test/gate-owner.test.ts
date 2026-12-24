/**
 * The owner's decisions on an item (src/guardrails/gate-owner.ts decide, docs/design.md §14) on HomeState's real schema
 * in node:sqlite: what each does; which of them only Home takes, with the owner's passkey, and that a proof for one
 * decision serves no other; the request ids; the assistant's caps; and the switches.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { GuardCode } from '../src/guardrails/gate.ts';
import type { Item } from '../src/items/schema.ts';
import { POLICY_MISSING } from '../src/ops-policy.ts';
import { PROOF_DECISIONS, type PasskeyPurpose, type ProofDecision } from '../src/passkeys.ts';
import { closeStores } from './backup-fixture.ts';
import {
  audit,
  DAY,
  HOUR,
  MINUTE,
  newItem,
  NOW,
  request,
  setSwitches,
  switches,
  type Harness,
} from './guardrails-fixture.ts';
import {
  asked,
  audited,
  code,
  decide,
  EXPLAINED,
  fresh,
  homeOnly,
  homeShed,
  itemOf,
  MERGED,
  opened,
  ready,
  report,
  signed,
  tick,
  ticket,
  tickets,
} from './guardrails-steps.ts';
import type { JsonObject } from './ops-policy-fixture.ts';

afterEach(closeStores);

/** When the decisions of these tests come (decide's default). */
const LATER = NOW + HOUR;
const CLOSE = { kind: 'close', reason: 'synthetic' };
const SHELVE = { kind: 'shelve', until: NOW + 3 * DAY };
const NOTE = { kind: 'note', note: '合成：先看昨天的改动' };
/** The decision each proof is for. */
const PROVED: Readonly<Record<ProofDecision, JsonObject>> = {
  yes: { kind: 'answer', yes: true },
  close: CLOSE,
  shelve: SHELVE,
};

/** The owner's decision on Home, with the passkey proof if any. */
const home = (h: Harness, item: Item, n: number, decision: JsonObject, proof?: string) =>
  decide(h, item, n, decision, { via: 'home', ...(proof === undefined ? {} : { proof }) });

describe('what the owner’s word does', () => {
  it('a step done: the item waits for its condition to go, and stays theirs', async () => {
    const h = await ready();
    const item = await asked(h, 'step');
    const outcome = await decide(h, item, 1, { kind: 'owner_done' });
    const after = fresh(h, item);
    expect(outcome).toEqual({ ok: true, item: { id: item.id, etag: after.etag, state: 'fixed_pending_verify' } });
    expect(after).toMatchObject({ handler: 'owner', state_at: LATER, owner_note: null });
    expect(after.etag).not.toBe(item.etag);
  });

  it('a step that did not help goes to the run that asked for it, not to the owner once more', async () => {
    for (const ask of ['step', 'login']) {
      const h = await ready();
      const item = await asked(h, ask);
      expect(code(await decide(h, item, 1, { kind: 'owner_done' }))).toBe('ok');
      tick(h, LATER + DAY, ['synthetic_slow']);
      expect(fresh(h, item), ask).toMatchObject({ state: 'new', handler: 'claude', report: { answer: { yes: true } } });
      expect(await ticket(h, LATER + DAY)).toMatchObject({ why: 'owner' });
    }
  });

  it('is only of a step that is theirs: never of a question, or of what Home or the repair run has', async () => {
    for (const ask of ['money', 'access', 'delete']) {
      const h = await ready();
      expect(code(await decide(h, await asked(h, ask), 1, { kind: 'owner_done' })), ask).toBe('invalid_transition');
    }
    for (const itemCode of ['synthetic_down', 'synthetic_slow']) {
      const h = await ready();
      const item = opened(h, itemCode);
      expect(code(await decide(h, item, 1, { kind: 'owner_done' })), itemCode).toBe('invalid_transition');
      expect(fresh(h, item)).toEqual(item);
    }
  });

  it('an end to the item ends the lock of the run that had it, so the next one is woken', async () => {
    const h = await ready();
    tick(h, NOW, ['synthetic_slow', 'synthetic_down']);
    const item = itemOf(h, 'synthetic_down');
    await ticket(h);
    expect(h.guard.repairsWaiting(LATER)).toBeNull();
    const proof = await h.proofs.issue({ kind: 'decide', item: item.id, decision: 'close' });
    for (const other of [item, itemOf(h, 'synthetic_slow')])
      expect(code(await home(h, other, other.number, CLOSE, other.id === item.id ? proof : undefined))).toBe('ok');
    expect(h.guard.repairsWaiting(LATER)).toBe(0);
  });

  it('an answer, yes or no: the repair run goes on with it at once', async () => {
    for (const yes of [true, false]) {
      const h = await ready();
      const item = await asked(h, 'money');
      expect(code(await decide(h, item, 1, { kind: 'answer', yes }))).toBe('ok');
      expect(fresh(h, item)).toMatchObject({
        state: 'new',
        handler: 'claude',
        retry_at: null,
        report: { ask: 'money', answer: { yes, at: LATER, via: 'ops_owner' } },
      });
      // One answer to one question.
      expect(code(await decide(h, item, 2, { kind: 'answer', yes: !yes }))).toBe('not_asked');
    }
  });

  it('a note: the item is the run’s, and a question it had is still without an answer', async () => {
    const h = await ready();
    const item = await asked(h, 'access');
    expect(code(await decide(h, item, 1, { ...NOTE, note: '合成：可以，去做吧' }))).toBe('ok');
    const after = fresh(h, item);
    expect(after).toMatchObject({ state: 'new', handler: 'claude', owner_note: { relayed: true, at: LATER } });
    // Words the assistant relays are no yes to wider access: only Home's passkey gives one.
    expect(after.report?.answer).toBeUndefined();
    expect(JSON.stringify(audit(h))).not.toContain('可以');
  });

  it('set aside: nobody has it until its time, and one still there is new again then', async () => {
    const h = await ready();
    const item = opened(h, 'synthetic_slow');
    expect(code(await decide(h, item, 1, SHELVE))).toBe('ok');
    expect(fresh(h, item)).toMatchObject({ state: 'shelved', handler: null, shelved_until: SHELVE.until });
    tick(h, SHELVE.until - MINUTE, ['synthetic_slow']);
    expect(fresh(h, item).state).toBe('shelved');
    tick(h, SHELVE.until, ['synthetic_slow']);
    expect(fresh(h, item)).toMatchObject({ state: 'new', handler: 'claude' });
  });

  it('closed: the item stays closed while its condition does, and opens when it went and came back', async () => {
    const h = await ready();
    const item = opened(h, 'synthetic_slow');
    expect(code(await decide(h, item, 1, CLOSE))).toBe('ok');
    tick(h, NOW + DAY, ['synthetic_slow']);
    expect(fresh(h, item)).toMatchObject({ state: 'closed', reason: 'synthetic', handler: null });
    tick(h, NOW + DAY + HOUR);
    tick(h, NOW + DAY + 2 * HOUR, ['synthetic_slow']);
    expect(fresh(h, item)).toMatchObject({ state: 'new', handler: 'claude', reason: null });
  });

  it('is refused where it makes no sense, and changes nothing', async () => {
    const h = await ready();
    const item = opened(h, 'synthetic_slow');
    const held = fresh(h, item);
    const wrong: readonly [JsonObject, GuardCode][] = [
      [{ kind: 'answer', yes: true }, 'not_asked'],
      [{ kind: 'shelve', until: LATER }, 'invalid_input'],
      [{ kind: 'shelve', until: LATER + 6 * DAY + 1 }, 'invalid_input'],
      [{ kind: 'shelve' }, 'invalid_input'],
      [{ kind: 'close', reason: 'because I said so' }, 'invalid_input'],
      [{ kind: 'close' }, 'invalid_input'],
      [{ kind: 'note', note: '' }, 'invalid_input'],
      [{ kind: 'note', note: 'a'.repeat(501) }, 'invalid_input'],
      // Home's and the run's own events are nobody's to send.
      [{ kind: 'fix_merged', commit: MERGED.commit, summary: 'a', pull_request: 1 }, 'invalid_input'],
      [{ kind: 'recovered' }, 'invalid_input'],
      [{ kind: 'dropped' }, 'invalid_input'],
    ];
    for (const via of ['ops_owner', 'home'] as const)
      for (const [n, [decision, wanted]] of wrong.entries())
        expect(
          code(await decide(h, item, (via === 'home' ? 100 : 0) + n, decision, { via })),
          JSON.stringify(decision),
        ).toBe(wanted);
    expect(fresh(h, item)).toEqual(held);
    // The furthest day the policy allows is allowed.
    expect(code(await decide(h, item, 200, { kind: 'shelve', until: LATER + 6 * DAY }))).toBe('ok');
  });
});

// ---- the passkey ---------------------------------------------------------------------------------------------------

/** Items in every place a decision may meet them, and which of the three proofs a decision on each takes. */
const PLACES: Readonly<
  Record<string, { readonly make: (h: Harness) => Promise<Item>; readonly proofs: readonly ProofDecision[] }>
> = {
  'something missing later': { make: (h) => Promise.resolve(opened(h, 'synthetic_slow')), proofs: [] },
  'something missing now': { make: (h) => Promise.resolve(opened(h, 'synthetic_down')), proofs: ['close', 'shelve'] },
  'something missing now that went away': {
    make: (h) => {
      const item = opened(h, 'synthetic_down');
      tick(h, NOW + MINUTE);
      return Promise.resolve(fresh(h, item));
    },
    proofs: [],
  },
  'something missing now, under Home’s operation': {
    make: (h) => Promise.resolve(opened(h, 'synthetic_load')),
    proofs: ['close', 'shelve'],
  },
  'something missing now, repaired and not yet gone': {
    make: async (h) => {
      const item = opened(h, 'synthetic_down');
      await report(h, await ticket(h), MERGED);
      return fresh(h, item);
    },
    proofs: ['close', 'shelve'],
  },
  'something missing now, explained': {
    make: async (h) => {
      const item = opened(h, 'synthetic_down');
      await report(h, await ticket(h), EXPLAINED);
      return fresh(h, item);
    },
    proofs: [],
  },
  'something missing now, already closed': {
    make: async (h) => {
      const item = opened(h, 'synthetic_down');
      const proof = await h.proofs.issue({ kind: 'decide', item: item.id, decision: 'close' });
      expect(code(await decide(h, item, 900, CLOSE, { via: 'home', proof, now: NOW + MINUTE }))).toBe('ok');
      return fresh(h, item);
    },
    proofs: [],
  },
  'only the owner’s step': { make: (h) => Promise.resolve(opened(h, 'synthetic_login')), proofs: ['close', 'shelve'] },
  'only the owner’s step, with a word that gave it to the run': {
    make: async (h) => {
      const item = opened(h, 'synthetic_login');
      expect(code(await decide(h, item, 900, NOTE, { now: NOW + 2 * MINUTE }))).toBe('ok');
      expect(fresh(h, item).handler).toBe('claude');
      return fresh(h, item);
    },
    proofs: ['close', 'shelve'],
  },
  'a question of money': { make: (h) => asked(h, 'money'), proofs: ['close', 'shelve'] },
  'a question of wider access': { make: (h) => asked(h, 'access'), proofs: ['yes', 'close', 'shelve'] },
  'a question of deleting data': { make: (h) => asked(h, 'delete'), proofs: ['yes', 'close', 'shelve'] },
  'a login asked for': { make: (h) => asked(h, 'login'), proofs: ['close', 'shelve'] },
  'a step asked for': { make: (h) => asked(h, 'step'), proofs: ['close', 'shelve'] },
  'a question answered with no': {
    make: async (h) => {
      const item = await asked(h, 'delete');
      expect(code(await decide(h, item, 900, { kind: 'answer', yes: false }, { now: NOW + 2 * MINUTE }))).toBe('ok');
      return fresh(h, item);
    },
    proofs: [],
  },
};

describe('the owner’s passkey', () => {
  it.each(Object.entries(PLACES))(
    'for %s is asked for exactly where Home alone decides',
    async (_name, { make, proofs }) => {
      for (const decision of PROOF_DECISIONS) {
        const takes = proofs.includes(decision);
        const h = await ready();
        const item = await make(h);
        const purpose: PasskeyPurpose = { kind: 'decide', item: item.id, decision };
        // Home asks for a proof before the owner taps, only for a decision that then takes it.
        expect(h.guard.purposeOpen(purpose, LATER), decision).toBe(takes);
        if (!takes) {
          // The rest needs none: what the inbox makes of it is the assistant's answer as well as Home's.
          const said = code(await decide(h, item, 1, PROVED[decision]));
          expect(['ok', 'not_asked', 'invalid_transition'], decision).toContain(said);
          continue;
        }
        expect(await decide(h, item, 1, PROVED[decision]), decision).toEqual(homeOnly);
        expect(code(await home(h, item, 2, PROVED[decision])), decision).toBe('passkey_required');
        expect(fresh(h, item), decision).toEqual(item);
        // Asking in the wrong place is no attack: the assistant keeps its switch.
        expect(switches(h).mcp_command?.value).toBe('allow');
        expect(code(await home(h, item, 3, PROVED[decision], await h.proofs.issue(purpose))), decision).toBe('ok');
        expect(h.proofs.checks).toEqual([...h.proofs.checks.slice(0, -1), purpose]);
      }
    },
  );

  it('is not needed to say no, or for a note', async () => {
    for (const [ask, decision] of [
      ['access', { kind: 'answer', yes: false }],
      ['delete', { kind: 'answer', yes: false }],
      ['delete', NOTE],
    ] as const) {
      const h = await ready();
      const item = await asked(h, ask);
      expect(code(await decide(h, item, 1, decision))).toBe('ok');
      // None of them is a yes.
      expect(fresh(h, item).report?.answer?.yes ?? false).toBe(false);
      expect(h.proofs.checks).toEqual([]);
    }
  });

  it('cannot be talked around: a yes that is not one is refused, and a claimed connection counts for nothing', async () => {
    const h = await ready();
    const item = await asked(h, 'delete');
    for (const [n, yes] of ['true', 1, {}, [true], null].entries())
      expect(code(await decide(h, item, n, { kind: 'answer', yes }))).toBe('invalid_input');
    expect(await decide(h, item, 10, { kind: 'answer', yes: true, via: 'home' })).toEqual(homeOnly);
    const proof = await h.proofs.issue({ kind: 'decide', item: item.id, decision: 'yes' });
    // A proof is Home's alone, and only as a request field.
    expect(code(await decide(h, item, 11, { kind: 'answer', yes: true }, { proof }))).toBe('invalid_input');
    expect(await decide(h, item, 12, { kind: 'answer', yes: true, proof })).toEqual(homeOnly);
    expect(code(await decide(h, item, 13, { kind: 'answer', yes: true }, { via: 'home', proof: 1 as never }))).toBe(
      'invalid_input',
    );
    expect(h.proofs.checks).toEqual([]);
    expect(fresh(h, item)).toEqual(item);
    // An answer a caller claims to have given on Home is recorded as what it is.
    const money = await ready();
    const question = await asked(money, 'money');
    expect(code(await decide(money, question, 1, { kind: 'answer', yes: true, via: 'home' }))).toBe('ok');
    expect(fresh(money, question).report?.answer?.via).toBe('ops_owner');
  });

  it('for one decision never serves another, and a proof tried on the wrong one is spent', async () => {
    const h = await ready();
    const item = await asked(h, 'access');
    const other = newItem(h, 'synthetic_down', {}, NOW);
    h.guard.repair(NOW + MINUTE);
    const shed = homeShed(h, 9);
    let n = 0;
    for (const decision of PROOF_DECISIONS) {
      const wrong: readonly PasskeyPurpose[] = [
        ...PROOF_DECISIONS.filter((entry) => entry !== decision).map(
          (entry) => ({ kind: 'decide', item: item.id, decision: entry }) as const,
        ),
        { kind: 'decide', item: other.id, decision },
        { kind: 'switch', setting: 'agent_mode', value: 'allow_t1' },
        { kind: 'undo', change: shed },
        { kind: 'restore_trash', batch: 'tasks-copies:sample-1' },
        { kind: 'guard_clear', app: 'mail-hero' },
        { kind: 'quota_plan', value: 'paid' },
        { kind: 'register_passkey' },
      ];
      for (const purpose of wrong) {
        const proof = await h.proofs.issue(purpose);
        const said = [
          await home(h, item, ++n, PROVED[decision], proof),
          await home(h, item, ++n, PROVED[decision], proof),
        ];
        expect(said.map(code), `${decision} with ${JSON.stringify(purpose)}`).toEqual([
          'purpose_mismatch',
          'proof_used',
        ]);
      }
    }
    expect(fresh(h, item)).toEqual(item);
    // Nor does a decision's proof open anything else.
    const issue = () => h.proofs.issue({ kind: 'decide', item: item.id, decision: 'yes' });
    setSwitches(h, 'read_only', 'allow');
    const raise = signed(n + 1, { setting: 'agent_mode', value: 'allow_t1' }, await issue());
    expect(code(await h.guard.setSwitch('home', raise, LATER))).toBe('purpose_mismatch');
    const undo = signed(n + 2, { change_id: shed }, await issue());
    expect(code(await h.guard.undoChange('home', undo, LATER))).toBe('purpose_mismatch');
    const restore = signed(n + 3, { batch: 'tasks-copies:sample-1' }, await issue());
    expect(code(await h.guard.restoreStorageBatch('home', restore, LATER))).toBe('purpose_mismatch');
    expect(h.readRows('SELECT run_id FROM ops_runs WHERE run_id <> ?', shed)).toEqual([]);
    expect(switches(h).agent_mode?.value).toBe('read_only');
  });

  it('is refused when it is none, too old or used, and spent only after every other check', async () => {
    const h = await ready();
    const item = opened(h, 'synthetic_down');
    const purpose: PasskeyPurpose = { kind: 'decide', item: item.id, decision: 'shelve' };
    const shelve = async (n: number, proof: string, fields: JsonObject = {}) =>
      code(await home(h, item, n, { ...SHELVE, ...fields }, proof));
    expect(await shelve(1, 'not-a-proof')).toBe('proof_unknown');
    expect(await shelve(2, 'A'.repeat(43))).toBe('proof_unknown');
    expect(await shelve(3, await h.proofs.issue(purpose, LATER))).toBe('proof_expired');
    const proof = await h.proofs.issue(purpose);
    const checks = h.proofs.checks.length;
    // What would be refused anyway leaves the proof alone.
    expect(await shelve(4, proof, { until: LATER + 30 * DAY })).toBe('invalid_input');
    const old = await decide(h, item, 5, SHELVE, { via: 'home', proof, etag: 'i-older' });
    expect(code(old)).toBe('item_changed');
    expect(code(await home(h, { ...item, id: 'M-999' }, 6, SHELVE, proof))).toBe('item_not_found');
    expect(h.proofs.checks).toHaveLength(checks);
    expect(await shelve(7, proof)).toBe('ok');
    // The item is set aside, so the same proof has nothing left to do, and no new one is offered.
    expect(await shelve(8, proof)).toBe('invalid_transition');
    expect(h.guard.purposeOpen(purpose, LATER)).toBe(false);
    expect(h.proofs.checks).toHaveLength(checks + 1);
    // Back again, it takes a new one.
    tick(h, SHELVE.until, ['synthetic_down']);
    const later = { via: 'home', proof, now: SHELVE.until + HOUR } as const;
    expect(code(await decide(h, item, 9, { ...SHELVE, until: SHELVE.until + DAY }, later))).toBe('proof_used');
  });
});

describe('a request of the owner’s', () => {
  it('answers its first result again, a refused one too, and does nothing more', async () => {
    const h = await ready();
    const item = opened(h, 'synthetic_slow');
    const first = await decide(h, item, 1, NOTE);
    const after = fresh(h, item);
    expect(await decide(h, item, 1, NOTE, { etag: item.etag, now: LATER + HOUR })).toEqual(first);
    expect(fresh(h, item)).toEqual(after);
    expect(audited(h, 'note')).toEqual([['note', 'ok']]);
    // The same id for anything else is refused.
    for (const step of [
      () => decide(h, item, 1, CLOSE, { etag: item.etag }),
      () => decide(h, item, 1, NOTE, { etag: after.etag }),
      () => decide(h, itemOf(h, 'synthetic_slow'), 1, { ...NOTE, note: '合成：别的' }, { etag: item.etag }),
    ])
      expect(code(await step())).toBe('request_conflict');
    // Home's request keeps its answer without the proof: a proof found later takes a new request.
    const down = newItem(h, 'synthetic_down', {}, NOW);
    h.guard.repair(NOW + MINUTE);
    const proof = await h.proofs.issue({ kind: 'decide', item: down.id, decision: 'close' });
    expect(code(await home(h, down, 2, CLOSE))).toBe('passkey_required');
    expect(code(await home(h, down, 2, CLOSE, proof))).toBe('passkey_required');
    expect(h.proofs.checks).toEqual([]);
    const { etag } = fresh(h, down);
    const closed = await home(h, down, 3, CLOSE, proof);
    expect(code(closed)).toBe('ok');
    // A repeat of what was sent answers what that did, and spends nothing.
    expect(await decide(h, down, 3, CLOSE, { via: 'home', etag, proof })).toEqual(closed);
    expect(h.proofs.checks).toHaveLength(1);
  });

  it('counts towards the assistant’s day: four closes or shelves among seven, and Home’s own towards nothing', async () => {
    const h = await ready();
    const items = Array.from({ length: 8 }, (_, n) => newItem(h, 'synthetic_slow', { object: `batch-${String(n)}` }));
    h.guard.repair(NOW);
    const next = (): Item => {
      const item = items.pop();
      if (item === undefined) throw new Error('no synthetic item');
      return item;
    };
    let n = 0;
    const said = async (decision: JsonObject, via: 'ops_owner' | 'home' = 'ops_owner') =>
      code(await decide(h, next(), ++n, decision, { via }));
    // Home's own and refused ones do not count.
    expect(await said(CLOSE, 'home')).toBe('ok');
    expect(await said({ kind: 'answer', yes: true })).toBe('not_asked');
    expect([await said(CLOSE), await said(SHELVE), await said(CLOSE), await said(SHELVE)]).toEqual(Array(4).fill('ok'));
    expect(await said(CLOSE)).toBe('cap_exhausted');
    const noted = next();
    for (const wanted of ['ok', 'ok', 'ok', 'cap_exhausted'])
      expect(code(await decide(h, noted, ++n, NOTE))).toBe(wanted);
    // The owner on Home still can, and the next UTC day has new ones.
    expect(code(await decide(h, noted, ++n, NOTE, { via: 'home' }))).toBe('ok');
    expect(code(await decide(h, noted, ++n, NOTE, { now: Math.ceil(NOW / DAY) * DAY }))).toBe('ok');
  });

  it('is malformed or from the wrong connection without a trace', async () => {
    const h = await ready();
    const item = opened(h, 'synthetic_slow');
    const good = { request_id: request(1), item_id: item.id, etag: item.etag, decision: NOTE };
    const bad: readonly unknown[] = [
      null,
      [],
      { ...good, request_id: 'a b' },
      { ...good, item_id: 'M-0' },
      { ...good, item_id: 'M-01' },
      { ...good, etag: null },
      { ...good, decision: null },
      { ...good, decision: 'close' },
      { ...good, decision: [CLOSE] },
      { ...good, decision: {} },
    ];
    for (const input of bad)
      expect(code(await h.guard.decide('home', input as never, LATER)), JSON.stringify(input)).toBe('invalid_input');
    expect(code(await h.guard.decide('ops', good as never, LATER))).toBe('connection_not_allowed');
    expect(audit(h)).toEqual([]);
    expect(h.readRows('SELECT request_id FROM ops_requests')).toEqual([]);
  });
});

describe('the assistant’s switch', () => {
  it('stops its decisions, and off its reading too, but never the owner on Home', async () => {
    const h = await ready();
    const item = opened(h, 'synthetic_slow');
    const reads = () => code(h.guard.ownerItem('ops_owner', item.id));
    expect(reads()).toBe('ok');
    setSwitches(h, 'allow_t1', 'read_only');
    expect(code(await decide(h, item, 1, NOTE))).toBe('switch_read_only');
    expect(reads()).toBe('ok');
    setSwitches(h, 'allow_t1', 'off');
    expect(code(await decide(h, item, 2, NOTE))).toBe('switch_off');
    expect(reads()).toBe('switch_off');
    expect(code(h.guard.ownerItem('home', item.id))).toBe('ok');
    expect(code(h.guard.ownerItem('ops', item.id))).toBe('connection_not_allowed');
    expect(code(h.guard.agentItem('ops_owner', item.id))).toBe('connection_not_allowed');
    expect(fresh(h, item)).toEqual(item);
    expect(code(await home(h, item, 3, NOTE))).toBe('ok');
  });

  it('holds at reading without a valid policy, and Home decides nothing then either', async () => {
    const h = await ready();
    const item = opened(h, 'synthetic_down');
    h.state = POLICY_MISSING;
    expect(code(await decide(h, item, 1, NOTE))).toBe('switch_read_only');
    expect(code(await home(h, item, 2, NOTE))).toBe('policy_unavailable');
    expect(h.guard.purposeOpen({ kind: 'decide', item: item.id, decision: 'close' }, LATER)).toBe(false);
    expect(fresh(h, item)).toEqual(item);
    expect(h.guard.ownerItem('home', 'M-999')).toEqual({ ok: false, code: 'item_not_found' });
    expect(h.guard.ownerItem('home', 'M-0')).toEqual({ ok: false, code: 'invalid_input' });
  });

  it('leaves what the owner decided to the run only as long as the agent may act', async () => {
    const h = await ready();
    const item = await asked(h, 'money');
    expect(code(await decide(h, item, 1, { kind: 'answer', yes: true }))).toBe('ok');
    setSwitches(h, 'off', 'allow');
    expect(code(await h.guard.fixList('ops', LATER))).toBe('agent_off');
    setSwitches(h, 'allow_t1', 'allow');
    expect(await tickets(h, LATER)).toHaveLength(1);
  });
});
