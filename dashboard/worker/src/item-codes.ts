/**
 * The codes of the inbox items Home raises itself (docs/design.md §13), by the source the item carries: `dashboard`
 * for Home's own jobs and checks, `cloudflare` for the account's usage, an app's entry id for a check Home runs for that
 * app alone, and `*` for what it raises about any app's entry (its reads, probes and flow stages, the capability and
 * credential checks). An app's own status codes are not here: its app.toml declares them.
 *
 * The private ops policy's inventory must name every one, so that each item has its rule: its inventory check (private
 * ops/check_inventory.py) reads the copy item-codes.json, which test/item-codes.test.ts holds equal to HOME_ITEM_CODES,
 * and test/digest.test.ts holds every code the digest raised in its cases to this list. The same check reads
 * stage-codes.json, STAGE_CODES below: the codes an app's status carries that its app.toml leaves to the flow stages.
 */
import { CANARY_DISABLED_ITEM, HISTORY_LINES } from './api-types.ts';
import type { BackupCondition } from './backup.ts';
import type { CapabilityCondition } from './capability-report.ts';
import { CATALOG_NEAR_LIMIT_CODE } from './catalog-size.ts';
import { ACTIONS_CODES } from './github-actions.ts';
import { GUARD_CODES } from './guardrails/conditions.ts';
import { ALLOWANCES, PAID_ALLOWANCES, type Allowance } from './limits.ts';
import { POLICY_INVALID_CODE } from './ops-policy.ts';
import { PROBE_ERRORS } from './probe.ts';
import { PLATFORM_SIGNALS, REGISTRY } from './registry.ts';
import { RENEWAL_CODE } from './connection-renewal.ts';
import { SETTING_REFUSED_CODE } from './settings.ts';
import type { VaultCopyCondition } from './vault-copy.ts';
import { VERIFY_DUE_CODE } from './verify-due.ts';
import type { DrillCondition } from '@ziyixi/backup-kit';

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

const sorted = (codes: readonly string[]): string[] => [...new Set(codes)].sort();

/** Home's item codes by source (`*`: any app's entry); sorted, each list without duplicates. */
export const HOME_ITEM_CODES: Readonly<Record<string, readonly string[]>> = Object.fromEntries(
  (
    [
      ['*', sorted([...ENTRY_CODES, ...ANY_ENTRY_CHECKS.filter((code) => code !== 'vault_copy_unchecked')])],
      ['cloudflare', sorted(CLOUDFLARE_CODES)],
      [
        'dashboard',
        sorted([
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
        ]),
      ],
      ...VERIFYING.map((entry): [string, string[]] => [entry, [VERIFY_DUE_CODE]]),
    ] satisfies [string, string[]][]
  ).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
);

/**
 * The codes an app's status may carry that no app.toml declares, by the entry Home files their items under: each flow
 * stage's signals (registry.ts FLOWS) under the stage's entry, and the platform's (PLATFORM_SIGNALS) under `*`, since
 * every ops_v1 entry may send them. Sorted, each list without duplicates.
 */
export const STAGE_CODES: Readonly<Record<string, readonly string[]>> = (() => {
  const byEntry = new Map<string, string[]>([['*', [...PLATFORM_SIGNALS]]]);
  for (const flow of REGISTRY.flows)
    for (const stage of flow.stages)
      if (stage.entry !== null) byEntry.set(stage.entry, [...(byEntry.get(stage.entry) ?? []), ...stage.signals]);
  return Object.fromEntries(
    [...byEntry]
      .filter(([, codes]) => codes.length > 0)
      .map(([entry, codes]): [string, string[]] => [entry, sorted(codes)])
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
})();
