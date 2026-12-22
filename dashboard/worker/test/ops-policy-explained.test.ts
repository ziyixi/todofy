/**
 * The rules a harmless verdict needs another open item for (src/ops-policy.ts `explained_by`, `explained_by_others`), on
 * synthetic policies only (test/ops-policy-fixture.ts): where Home takes them, and when such a rule applies.
 */
import { describe, expect, it } from 'vitest';
import { NO_EVIDENCE, type Item } from '../src/items/schema.ts';
import { applicableRule, inboxPolicy, OPS_POLICY_ERROR, parseOpsPolicy, type OpsPolicy } from '../src/ops-policy.ts';
import { REGISTRY } from '../src/registry.ts';
import { at, edited, listAt, type Json, type JsonObject } from './ops-policy-fixture.ts';

const DAY = 86_400_000;
const NONE: ReadonlySet<string> = new Set();

const parsed = (raw: string): Promise<OpsPolicy> => parseOpsPolicy(raw, REGISTRY);
const refused = (raw: string): Promise<void> => expect(parsed(raw)).rejects.toThrow(new Error(OPS_POLICY_ERROR));
const refusedEdit = async (edit: (value: JsonObject) => void): Promise<void> => refused(await edited(edit));
const rule = (value: JsonObject, index: number): JsonObject => at(value, 'rules', index);

/** An inbox item of `app` and `code` with `metrics` as its evidence, as the inbox's policy reads it. */
function target(app: string, code: string, metrics: Record<string, number>): Pick<Item, 'app' | 'code' | 'evidence'> {
  return { app, code, evidence: { ...NO_EVIDENCE, metrics } };
}

describe('a rule explained by another open item', () => {
  it('refuses explaining codes on a rule whose disposition is not a harmless verdict', async () => {
    // A rule the agent's verdict on another item could switch on or off would give the same operation a second budget.
    for (const index of [0, 2, 6]) {
      await refusedEdit((value) => {
        rule(value, index).explained_by = ['synthetic_capacity'];
      });
    }
    const taken = await edited((value) => {
      rule(value, 1).explained_by = ['synthetic_backup_late'];
    });
    await expect(parsed(taken)).resolves.toBeDefined();
  });

  it('applies a rule with explaining codes only while one of them is an open item of the same source', async () => {
    // Synthetic: the capacity signal is harmless for 4 days while a synthetic backup item is open, before the bounded rule.
    const policy = await parsed(
      await edited((value) => {
        listAt(value, 'rules').splice(1, 0, {
          id: 'R-mail-hero-44',
          app: 'mail-hero',
          source: 'mail-hero',
          security: false,
          signals: ['synthetic_capacity'],
          explained_by: ['synthetic_backup_late'],
          disposition: { kind: 'harmless', criteria: ['synthetic_explained'], validity_days: 4 },
        });
      }),
    );
    const bounds = inboxPolicy({ status: 'approved', policy });
    const over = target('mail-hero', 'synthetic_capacity', { percent: 95, ratio: 0.001 });
    expect(bounds?.harmlessMs('R-mail-hero-44', over, new Set(['synthetic_backup_late']))).toBe(4 * DAY);
    expect(bounds?.harmlessMs('R-mail-hero-44', over, NONE)).toBeNull();
    expect(bounds?.harmlessMs('R-mail-hero-44', over, new Set(['synthetic_other']))).toBeNull();
    expect(applicableRule(policy, over, NONE)?.id).toBe('R-mail-hero-43');
    // While the explaining item is open the earlier rule wins, even where the bounded rule's bound holds too.
    const within = target('mail-hero', 'synthetic_capacity', { percent: 50, ratio: 0.001 });
    expect(bounds?.harmlessMs('R-mail-hero-42', within, new Set(['synthetic_backup_late']))).toBeNull();
    expect(bounds?.harmlessMs('R-mail-hero-42', within, NONE)).toBe(11 * DAY);
  });

  it("applies a rule explained by another source's item only while that item is open there", async () => {
    // Synthetic: one failure that Mail Hero and Watch both report is one item to handle, Watch's.
    const explainedBy = (others: Json[]) =>
      edited((value) => {
        listAt(value, 'rules').splice(1, 0, {
          id: 'R-mail-hero-44',
          app: 'mail-hero',
          source: 'mail-hero',
          security: false,
          signals: ['synthetic_capacity'],
          explained_by: ['synthetic_backup_late'],
          explained_by_others: others,
          disposition: { kind: 'harmless', criteria: ['explained_by_item'], validity_days: 1 },
        });
      });
    const policy = await parsed(await explainedBy([{ source: 'watch', code: 'synthetic_backup_late' }]));
    const item = target('mail-hero', 'synthetic_capacity', { percent: 95 });
    const applies = (...open: string[]) => applicableRule(policy, item, new Set(open))?.id;
    expect(applies('watch/synthetic_backup_late')).toBe('R-mail-hero-44');
    expect(applies('synthetic_backup_late')).toBe('R-mail-hero-44');
    expect(applies('links/synthetic_backup_late', 'watch/synthetic_other')).toBe('R-mail-hero-43');
    // An unknown source, the rule's own source, no source, an empty list, and a rule that is no harmless verdict: refused.
    for (const others of [
      [{ source: 'synthetic-unknown', code: 'synthetic_backup_late' }],
      [{ source: 'mail-hero', code: 'synthetic_backup_late' }],
      [{ code: 'synthetic_backup_late' }],
      [],
    ])
      await refused(await explainedBy(others));
    await refusedEdit((value) => {
      rule(value, 2).explained_by_others = [{ source: 'watch', code: 'synthetic_backup_late' }];
    });
  });
});
