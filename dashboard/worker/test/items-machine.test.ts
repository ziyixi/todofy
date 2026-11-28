/**
 * The inbox's state machine (src/items/machine.ts) against the diagram of docs/design.md §11: every edge, every state an event is
 * refused in, every actor it is refused for, and the payload checks, the complete fix plan before needs_owner among them.
 */
import { describe, expect, it } from 'vitest';
import { actorOf, decide, EDGES, type Actor, type EventKind, type ItemEvent } from '../src/items/machine.ts';
import { HARMLESS_MS, ITEM_STATES, NOTE_MAX, RETENTION_MS, type Item, type ItemState } from '../src/items/schema.ts';
import { DAY, item, NOW, option, plan, text } from './items-fixture.ts';

/** A valid payload of each event for an item that carries plan(). */
const EVENTS: Readonly<Record<EventKind, ItemEvent>> = {
  start: { kind: 'start' },
  fixed: { kind: 'fixed' },
  harmless: { kind: 'harmless', reason: 'expected_backfill' },
  escalate: { kind: 'escalate', plan: plan() },
  verified: { kind: 'verified' },
  verify_failed: { kind: 'verify_failed' },
  approve: { kind: 'approve', plan_id: 'p-1', fingerprint: '0000000000000001' },
  fix_merged: { kind: 'fix_merged' },
  fix_failed: { kind: 'fix_failed', plan: plan() },
  owner_done: { kind: 'owner_done' },
  reject: { kind: 'reject' },
  shelve: { kind: 'shelve', until: NOW + 3 * DAY },
  close: { kind: 'close', reason: 'not_worth_fixing' },
  unshelve: { kind: 'unshelve' },
  reopen: { kind: 'reopen' },
};

/** An item in `state` as the machine finds it there: with a plan, its shelving ended. */
const at = (state: ItemState, overrides: Partial<Item> = {}): Item => item({ state, plan: plan(), shelved_until: NOW - 1, ...overrides });

describe('the diagram', () => {
  it('has exactly the edges of the diagram', () => {
    expect(EDGES.map((edge) => `${edge.from} -${edge.event}/${edge.actor}-> ${edge.to}`)).toEqual([
      'new -start/agent-> in_progress',
      'in_progress -fixed/agent-> fixed_pending_verify',
      'in_progress -harmless/agent-> harmless',
      'in_progress -escalate/agent-> needs_owner',
      'fixed_pending_verify -verified/agent-> closed',
      'fixed_pending_verify -verify_failed/agent-> in_progress',
      'needs_owner -approve/owner-> in_progress',
      'needs_owner -approve/owner-> approved_pending_fix',
      'approved_pending_fix -fix_merged/agent-> fixed_pending_verify',
      'approved_pending_fix -fix_failed/agent-> needs_owner',
      'needs_owner -owner_done/owner-> fixed_pending_verify',
      'needs_owner -reject/owner-> in_progress',
      'needs_owner -shelve/owner-> shelved',
      'needs_owner -close/owner-> closed',
      'shelved -unshelve/home-> needs_owner',
      'closed -reopen/home-> new',
      'harmless -reopen/home-> new',
    ]);
  });

  it('takes every edge from its state, by its actor, to its state, at that instant', () => {
    for (const edge of EDGES) {
      // approve's target follows the option approved: the runtime operation p-1, the code change p-2.
      const event = edge.event === 'approve' && edge.to === 'approved_pending_fix'
        ? { kind: 'approve' as const, plan_id: 'p-2', fingerprint: '0000000000000002' } : EVENTS[edge.event];
      const decision = decide(at(edge.from), event, edge.actor, NOW);
      expect(decision, `${edge.from} ${edge.event}`).toMatchObject({ ok: true, changes: { state: edge.to, state_at: NOW } });
    }
  });

  it('refuses every event in every other state, and for every other actor', () => {
    const actors: Actor[] = ['agent', 'owner', 'home'];
    for (const [kind, event] of Object.entries(EVENTS) as [EventKind, ItemEvent][]) {
      const edges = EDGES.filter((edge) => edge.event === kind);
      const actor = edges[0]?.actor ?? 'home';
      for (const state of ITEM_STATES) {
        if (edges.some((edge) => edge.from === state)) continue;
        expect(decide(at(state), event, actor, NOW), `${kind} in ${state}`).toEqual({ ok: false, code: 'invalid_transition' });
      }
      for (const other of actors.filter((entry) => entry !== actor)) {
        for (const state of ITEM_STATES) expect(decide(at(state), event, other, NOW), `${kind} by ${other}`).toEqual({ ok: false, code: 'actor_not_allowed' });
      }
    }
  });

  it('maps a connection to its actor: the agent on /ops, the owner on /ops-owner and Home', () => {
    expect([actorOf('ops'), actorOf('ops_owner'), actorOf('home')]).toEqual(['agent', 'owner', 'owner']);
  });
});

describe('needs_owner takes a complete fix plan', () => {
  it('stores the plan and drops an old approval on escalate and on a failed fix', () => {
    for (const [kind, from] of [['escalate', 'in_progress'], ['fix_failed', 'approved_pending_fix']] as const) {
      const old = { plan_id: 'p-9', version: 1, fingerprint: '0000000000000009', type: 'code_change' as const, at: NOW - DAY };
      expect(decide(item({ state: from, approved: old }), { kind, plan: plan() }, 'agent', NOW))
        .toEqual({ ok: true, changes: { state: 'needs_owner', state_at: NOW, plan: plan(), approved: null } });
    }
  });

  it('refuses a missing, unmarked, unbounded or ambiguous plan', () => {
    const noConclusion = Object.fromEntries(Object.entries(plan()).filter(([key]) => key !== 'conclusion'));
    const incomplete: unknown[] = [
      undefined,
      {},
      noConclusion,
      { ...plan(), extra: 1 },
      { ...plan(), conclusion: { text: 'Unmarked conclusion.' } },
      { ...plan(), conclusion: { text: 'Agent text', agent_authored: false } },
      { ...plan(), conclusion: text('x'.repeat(161)) },
      { ...plan(), conclusion: text('two\nlines') },
      { ...plan(), conclusion: text('   ') },
      { ...plan(), root_cause: text('r'.repeat(2001)) },
      { ...plan(), consequence: text('bidi \u202e override') },
      { ...plan(), alternatives: [option('code_change', 2), option('owner_only', 3), option('runtime_op', 4)] },
      { ...plan(), alternatives: [option('code_change', 1)] },
      { ...plan(), alternatives: [option('code_change', 2, { fingerprint: '0000000000000001' })] },
      { ...plan(), recommendation: option('runtime_op', 1, { op: '' }) },
      { ...plan(), recommendation: option('code_change', 1, { op: 'backup_now' }) },
      { ...plan(), recommendation: option('runtime_op', 1, { target: 'Mail Hero' }) },
      { ...plan(), recommendation: option('runtime_op', 1, { params: { note: 'free text here' } }) },
      { ...plan(), recommendation: option('runtime_op', 1, { version: 0 }) },
      { ...plan(), recommendation: option('runtime_op', 1, { fingerprint: 'not-hex' }) },
      { ...plan(), recommendation: { ...option('runtime_op', 1), type: 'anything' } },
    ];
    for (const value of incomplete) {
      expect(decide(item({ state: 'in_progress' }), { kind: 'escalate', plan: value }, 'agent', NOW), JSON.stringify(value)).toEqual({ ok: false, code: 'plan_incomplete' });
    }
    // 160 characters of CJK are within the bound: characters, not bytes.
    expect(decide(item({ state: 'in_progress' }), { kind: 'escalate', plan: plan({ conclusion: text('备'.repeat(160)) }) }, 'agent', NOW).ok).toBe(true);
  });
});

describe("the owner's decisions", () => {
  it('approves a runtime operation into in_progress and a code change into approved_pending_fix, recording the option', () => {
    expect(decide(at('needs_owner'), EVENTS.approve, 'owner', NOW)).toEqual({ ok: true, changes: { state: 'in_progress', state_at: NOW,
      approved: { plan_id: 'p-1', version: 1, fingerprint: '0000000000000001', type: 'runtime_op', at: NOW } } });
    expect(decide(at('needs_owner'), { kind: 'approve', plan_id: 'p-2', fingerprint: '0000000000000002' }, 'owner', NOW)).toEqual({ ok: true,
      changes: { state: 'approved_pending_fix', state_at: NOW, approved: { plan_id: 'p-2', version: 1, fingerprint: '0000000000000002', type: 'code_change', at: NOW } } });
  });

  it('refuses an unknown option, a changed fingerprint and an owner-only step', () => {
    expect(decide(at('needs_owner'), { kind: 'approve', plan_id: 'p-7', fingerprint: '0000000000000007' }, 'owner', NOW)).toEqual({ ok: false, code: 'plan_not_found' });
    expect(decide(at('needs_owner', { plan: null }), EVENTS.approve, 'owner', NOW)).toEqual({ ok: false, code: 'plan_not_found' });
    expect(decide(at('needs_owner'), { kind: 'approve', plan_id: 'p-1', fingerprint: '0000000000000002' }, 'owner', NOW)).toEqual({ ok: false, code: 'plan_changed' });
    expect(decide(at('needs_owner'), { kind: 'approve', plan_id: 'p-3', fingerprint: '0000000000000003' }, 'owner', NOW)).toEqual({ ok: false, code: 'not_approvable' });
  });

  it('rejects back to in_progress with the relayed note, bounded in characters', () => {
    expect(decide(at('needs_owner'), { kind: 'reject', note: '再查查，我觉得是上游限流' }, 'owner', NOW)).toEqual({ ok: true,
      changes: { state: 'in_progress', state_at: NOW, approved: null, owner_note: { text: '再查查，我觉得是上游限流', at: NOW, relayed: true } } });
    expect(decide(at('needs_owner'), { kind: 'reject', note: '查'.repeat(NOTE_MAX) }, 'owner', NOW).ok).toBe(true);
    for (const note of ['查'.repeat(NOTE_MAX + 1), '', 'tab\there']) {
      expect(decide(at('needs_owner'), { kind: 'reject', note }, 'owner', NOW)).toEqual({ ok: false, code: 'invalid_input' });
    }
  });

  it('shelves until a future time within the retention, and closes with a reason code', () => {
    expect(decide(at('needs_owner'), EVENTS.shelve, 'owner', NOW)).toEqual({ ok: true, changes: { state: 'shelved', state_at: NOW, shelved_until: NOW + 3 * DAY } });
    for (const until of [NOW, NOW - 1, NOW + RETENTION_MS + 1, NOW + 0.5]) {
      expect(decide(at('needs_owner'), { kind: 'shelve', until }, 'owner', NOW), String(until)).toEqual({ ok: false, code: 'invalid_input' });
    }
    expect(decide(at('needs_owner'), EVENTS.close, 'owner', NOW)).toEqual({ ok: true, changes: { state: 'closed', state_at: NOW, reason: 'not_worth_fixing' } });
    expect(decide(at('needs_owner'), { kind: 'close', reason: 'Not worth it' }, 'owner', NOW)).toEqual({ ok: false, code: 'invalid_input' });
  });
});

describe("the agent's verdicts and Home's own events", () => {
  it('confirms harmless with a reason for HARMLESS_MS', () => {
    expect(decide(at('in_progress'), EVENTS.harmless, 'agent', NOW)).toEqual({ ok: true,
      changes: { state: 'harmless', state_at: NOW, reason: 'expected_backfill', harmless_until: NOW + HARMLESS_MS } });
    expect(decide(at('in_progress'), { kind: 'harmless', reason: '' }, 'agent', NOW)).toEqual({ ok: false, code: 'invalid_input' });
  });

  it('returns a shelved item only once its shelving ended', () => {
    expect(decide(at('shelved', { shelved_until: NOW + 1 }), EVENTS.unshelve, 'home', NOW)).toEqual({ ok: false, code: 'invalid_transition' });
    expect(decide(at('shelved', { shelved_until: NOW }), EVENTS.unshelve, 'home', NOW)).toEqual({ ok: true,
      changes: { state: 'needs_owner', state_at: NOW, shelved_until: null } });
  });

  it('reopens a closed or harmless item as new: a new episode, without the old verdict or approval', () => {
    for (const state of ['closed', 'harmless'] as const) {
      const old = at(state, { reason: 'not_worth_fixing', harmless_until: NOW + DAY, approved: { plan_id: 'p-1', version: 1, fingerprint: '0000000000000001', type: 'runtime_op', at: NOW - DAY } });
      expect(decide(old, EVENTS.reopen, 'home', NOW)).toEqual({ ok: true, changes: { state: 'new', state_at: NOW, opened_at: NOW, approved: null,
        harmless_until: null, shelved_until: null, reason: null } });
    }
  });
});
