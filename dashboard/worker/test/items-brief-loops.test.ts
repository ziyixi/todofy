/**
 * The brief's items that scheduled loops take (src/items/brief.ts `handed_off`): which items it lists (set aside, their
 * rule naming a loop, not recovered), with what, how many, and that none makes the assistant speak.
 */
import { describe, expect, it } from 'vitest';
import { buildBrief, HANDED_OFF_MAX, SPEAK_REASONS, type BriefInput, type BriefPolicy } from '../src/items/brief.ts';
import type { Item } from '../src/items/schema.ts';
import { DAY, item, NOW } from './items-fixture.ts';

const HOUR = 3_600_000;
const SINCE = NOW - 11 * HOUR;
/** A synthetic policy without a loop, its lists and thresholds the brief's defaults. */
const POLICY: BriefPolicy = {
  home_tick_stale_ms: 70 * 60_000,
  brief_unread_ms: 19 * HOUR,
  speak: { full: SPEAK_REASONS, light: ['new_critical'] },
  security: () => false,
};
/** Without a policy (ops-policy.ts briefPolicy): no loop. */
const NO_POLICY: BriefPolicy = {
  ...POLICY,
  brief_unread_ms: null,
  speak: null,
  security: () => true,
  loop: () => null,
};

function input(overrides: Partial<BriefInput> = {}): BriefInput {
  return {
    now: NOW,
    mode: 'full',
    policy: POLICY,
    since: SINCE,
    items: [],
    activity: [],
    activity_counts: {},
    changes: [],
    health: {
      last_round: { result: 'ok', at: NOW - HOUR },
      round_running: false,
      agent_stopped: false,
      agent_missing: false,
      last_tick_at: NOW - 10 * 60_000,
      last_read_at: NOW - 11 * HOUR,
      renewal_due: [],
    },
    headline: { usage: { row: 'do_requests', days_left: 30 }, backups_overdue: 0, private: [] },
    ...overrides,
  };
}

describe('the items loops take', () => {
  /** Synthetic: the graph's quality signal goes to a loop of the owner's project while no backup item of its app is open. */
  const loop = (target: Pick<Item, 'app' | 'code' | 'evidence'>, open: ReadonlySet<string>): string | null =>
    target.app === 'graph-ops' && target.code === 'synthetic_quality' && !open.has('synthetic_backup')
      ? 'synthetic_loop'
      : null;
  const handed = (overrides: Partial<Item> = {}): Item =>
    item({
      app: 'graph-ops',
      code: 'synthetic_quality',
      severity: 'warning',
      state: 'harmless',
      opened_at: SINCE - 2 * DAY,
      harmless_until: NOW + 3 * DAY,
      ...overrides,
    });

  it('lists the items set aside for a loop by number, with the loop and since and until when, and never speaks', () => {
    const items = [
      handed({ number: 9 }),
      handed({ number: 4, harmless_until: null }),
      // Set aside without a loop, recovered, or not set aside: none of them is the loop's.
      handed({ number: 5, code: 'synthetic_other' }),
      handed({ number: 6, active: false }),
      handed({ number: 7, state: 'new' }),
    ];
    for (const mode of ['full', 'light'] as const) {
      const brief = buildBrief(input({ mode, items, policy: { ...POLICY, loop } }));
      expect(brief.handed_off).toEqual({
        items: [
          {
            id: 'M-4',
            app: 'graph-ops',
            code: 'synthetic_quality',
            handler: 'synthetic_loop',
            opened_at: new Date(SINCE - 2 * DAY).toISOString(),
            until: null,
          },
          {
            id: 'M-9',
            app: 'graph-ops',
            code: 'synthetic_quality',
            handler: 'synthetic_loop',
            opened_at: new Date(SINCE - 2 * DAY).toISOString(),
            until: new Date(NOW + 3 * DAY).toISOString(),
          },
        ],
        omitted: 0,
      });
      expect(brief.needs_owner.items).toEqual([]);
      // M-7 is new and warning: nothing here is a reason to speak.
      expect(brief.speak).toEqual({ level: 'none', reasons: [] });
    }
  });

  it("asks the loop with the codes of the item's source's other open items, and keeps a loop's name only as a code", () => {
    const open = [handed({ number: 1 }), item({ number: 2, app: 'graph-ops', code: 'synthetic_backup', state: 'new' })];
    expect(buildBrief(input({ items: open, policy: { ...POLICY, loop } })).handed_off.items).toEqual([]);
    // Another app's open item, or the same code closed or set aside, changes nothing.
    for (const other of [
      item({ number: 2, app: 'storage', code: 'synthetic_backup', state: 'new' }),
      item({ number: 2, app: 'graph-ops', code: 'synthetic_backup', state: 'harmless' }),
    ])
      expect(
        buildBrief(input({ items: [handed({ number: 1 }), other], policy: { ...POLICY, loop } })).handed_off.items,
      ).toHaveLength(1);
    expect(
      buildBrief(input({ items: [handed()], policy: { ...POLICY, loop: () => 'Not a code' } })).handed_off,
    ).toEqual({ items: [], omitted: 0 });
  });

  it(`keeps at most ${String(HANDED_OFF_MAX)} items and counts the rest; without a loop none`, () => {
    const many = Array.from({ length: HANDED_OFF_MAX + 2 }, (_, n) => handed({ number: n + 1 }));
    const brief = buildBrief(input({ items: many, policy: { ...POLICY, loop } }));
    expect(brief.handed_off.items).toHaveLength(HANDED_OFF_MAX);
    expect(brief.handed_off.items[0]?.id).toBe('M-1');
    expect(brief.handed_off.omitted).toBe(2);
    expect(buildBrief(input({ items: many })).handed_off).toEqual({ items: [], omitted: 0 });
    expect(buildBrief(input({ items: many, policy: NO_POLICY })).handed_off).toEqual({ items: [], omitted: 0 });
  });
});
