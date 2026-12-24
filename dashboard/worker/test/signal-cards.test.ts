/**
 * The signal cards against Home's own code: every code Home raises itself has a card, and Home's cards name nothing it
 * does not raise (an app's codes are checked against the contract's table, registry.test.ts). What a stage shows and which code a source means follow from
 * the cards alone.
 */
import { describe, expect, it } from 'vitest';
import type { DrillCondition } from '@ziyixi/backup-kit';
import { CANARY_DISABLED_ITEM, HISTORY_LINES } from '../src/api-types.ts';
import type { BackupCondition } from '../src/backup.ts';
import type { CapabilityCondition } from '../src/capability-report.ts';
import { CATALOG_NEAR_LIMIT_CODE } from '../src/catalog-size.ts';
import { ACTIONS_CODES } from '../src/github-actions.ts';
import { GUARD_CODES } from '../src/guardrails/conditions.ts';
import { ALLOWANCES, PAID_ALLOWANCES, type Allowance } from '../src/limits.ts';
import { POLICY_INVALID_CODE } from '../src/ops-policy.ts';
import { PROBE_ERRORS } from '../src/probe.ts';
import { REGISTRY } from '../src/registry.ts';
import { RENEWAL_CODE } from '../src/connection-renewal.ts';
import { SETTING_REFUSED_CODE } from '../src/settings.ts';
import type { VaultCopyCondition } from '../src/vault-copy.ts';
import { VERIFY_DUE_CODE } from '../src/verify-due.ts';
import { SIGNAL_CARDS } from '../src/registry-signals.ts';
import { cardOf, withSignals, type SignalCard } from '../src/signal-cards.ts';

/** `list`, which must name every member of the union U and nothing else (checked when this file compiles). */
function every<U extends string>() {
  return <const L extends readonly U[]>(list: L & ([Exclude<U, L[number]>] extends [never] ? unknown : never)): L =>
    list;
}

/** Home's own backup, second copy and restore drill (backup.ts, restore.ts). */
const DATA_CODES = [
  ...every<BackupCondition['code']>()([
    'backup_stale',
    'backup_failed',
    'backup_verify_failed',
    'maintenance_mode',
    'second_copy_failed',
    'second_copy_stale',
    'second_copy_missing',
  ]),
  ...every<DrillCondition<string>['code']>()(['restore_drill_failed', 'restore_drill_stale']),
];

/** The digest's own conditions about Home (digest.ts): its tick, guard, usage reads, drift check and canary. */
const DIGEST_CODES = [
  'tick_stale',
  'guard_shed',
  'usage_not_configured',
  'usage_unavailable',
  'config_drift',
  'drift_unavailable',
  'canary_start_failed',
  'canary_not_delivered',
  'canary_consumer_failed',
  'canary_skipped',
  CANARY_DISABLED_ITEM.code,
];

/** The checks Home runs about any app's entry, its own included (capability-report.ts, vault-copy.ts). */
const ANY_ENTRY_CHECKS = [
  ...every<CapabilityCondition['code']>()(['capability_unreported']),
  ...every<VaultCopyCondition['code']>()(['vault_copy_stale', 'vault_copy_unchecked']),
];

/**
 * What the digest and the strip raise about an app's entry: its Ops reads and guard writes failing, its status down
 * (digest.ts), and the reasons the strip observes on it (evaluate.ts, probe.ts).
 */
const ENTRY_CODES = [
  'app_down',
  'app_unreachable',
  'guard_apply_failed',
  'unreachable',
  'stale',
  'never_checked',
  'never_seen',
  'idle',
  'app_degraded',
  'canary_failed',
  'error_rate',
  ...PROBE_ERRORS,
];

/** Every quota row either plan has, with its period in each. */
const ROWS: readonly [string, Allowance][] = [...Object.entries(ALLOWANCES), ...Object.entries(PAID_ALLOWANCES)];
const MONTHLY = new Set(ROWS.filter(([, allowance]) => allowance.period === 'monthly').map(([id]) => id));
const PAID_MONTHLY = Object.entries(PAID_ALLOWANCES)
  .filter(([, allowance]) => allowance.period === 'monthly')
  .map(([id]) => id);

/**
 * The account's usage (digest.ts): a row high on either plan, projected high on Paid's monthly rows, a Durable Object
 * namespace's share of Free's duration, stores over their declared size (store-limits.ts), a history line's anomaly, a
 * monthly line's forecast running out, and the error rate of Workers without an entry (evaluate.ts).
 */
const CLOUDFLARE_CODES = [
  ...ROWS.map(([id]) => `${id}_high`),
  ...PAID_MONTHLY.map((id) => `${id}_projected_high`),
  'do_namespace_duration_high',
  'd1_store_over_limit',
  'r2_store_over_limit',
  ...HISTORY_LINES.map((line) => `${line}_anomaly`),
  ...HISTORY_LINES.filter((line) => MONTHLY.has(line)).map((line) => `${line}_exhaustion`),
  'error_rate',
];

const HOME_ENTRY = REGISTRY.entries.find((entry) => entry.status.type === 'self')?.id;
/** The apps whose verification Home says is due (verify-due.ts): each that declares `backup_verify`, but Home. */
const VERIFYING = REGISTRY.operations
  .filter((operation) => operation.id === 'backup_verify' && operation.entry !== HOME_ENTRY)
  .map((operation) => operation.entry);

/** Home's item codes by source (`*`: any app's entry). */
const RAISED: Readonly<Record<string, readonly string[]>> = {
  '*': [...ENTRY_CODES, ...ANY_ENTRY_CHECKS.filter((code) => code !== 'vault_copy_unchecked')],
  cloudflare: CLOUDFLARE_CODES,
  dashboard: [
    ...DIGEST_CODES,
    ...DATA_CODES,
    ...ANY_ENTRY_CHECKS,
    ...ACTIONS_CODES,
    POLICY_INVALID_CODE,
    ...GUARD_CODES,
    VERIFY_DUE_CODE,
    RENEWAL_CODE,
    SETTING_REFUSED_CODE,
    CATALOG_NEAR_LIMIT_CODE,
  ],
};

describe("Home's own cards", () => {
  it('are there for every code Home raises, and for nothing else', () => {
    for (const [source, codes] of Object.entries(RAISED)) {
      expect(codes.filter((code) => cardOf(SIGNAL_CARDS, source, code) === undefined)).toEqual([]);
      const cards = SIGNAL_CARDS.filter((card) => card.source === source).map((card) => card.code);
      expect(cards.filter((code) => !codes.includes(code))).toEqual([]);
    }
  });

  it('are there for the check Home runs for an app that verifies its backup', () => {
    expect(VERIFYING.length).toBeGreaterThan(0);
    for (const entry of VERIFYING) expect(cardOf(SIGNAL_CARDS, entry, VERIFY_DUE_CODE)?.source, entry).toBe(entry);
  });
});

describe('a card', () => {
  const CARDS: readonly SignalCard[] = [
    { source: '*', code: 'down', name: '不可用', loss: 'now', loss_text: '用不了', repair: 'claude' },
    { source: 'demo', code: 'down', name: '演示停了', loss: 'now', loss_text: '用不了', repair: 'self' },
    { source: 'demo', code: 'late', name: '晚了', loss: 'later', loss_text: '会晚', repair: 'self', stage: 'line/run' },
    { source: 'demo', code: 'off', name: '关着', loss: 'nothing', repair: 'self', stage: 'line/run', held: true },
    {
      source: 'other',
      code: 'late',
      name: '也晚了',
      loss: 'later',
      loss_text: '会晚',
      repair: 'self',
      stage: 'line/run',
    },
  ];

  it("is the source's own, else the one for any app", () => {
    expect(cardOf(CARDS, 'demo', 'down')?.name).toBe('演示停了');
    expect(cardOf(CARDS, 'links', 'down')?.name).toBe('不可用');
    expect(cardOf(CARDS, 'links', 'late')).toBeUndefined();
  });

  it('puts its code on the stage it names, held ones marked', () => {
    const flow = withSignals(
      {
        id: 'line',
        name: '流程',
        group: 'mail',
        description: '合成',
        order: 1,
        stages: [
          { id: 'run', name: '运行', entry: 'demo' },
          { id: 'end', name: '结束', entry: null, note: '在外面' },
        ],
        canary: null,
      },
      CARDS,
    );
    expect(flow.stages).toEqual([
      { id: 'run', name: '运行', entry: 'demo', signals: ['late', 'off'], hold_signals: ['off'] },
      { id: 'end', name: '结束', entry: null, note: '在外面', signals: [] },
    ]);
  });
});
