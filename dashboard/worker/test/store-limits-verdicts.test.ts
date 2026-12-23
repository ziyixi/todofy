/**
 * One verdict on a small bucket over its declared size, or on one refused setting, must not hide the next: the account's
 * own allowance, another store or another setting opens the inbox item and the strip's reminder again.
 */
import { afterEach, expect, it } from 'vitest';
import type { Attention } from '../src/api-types.ts';
import { AttentionState } from '../src/attention-state.ts';
import { candidates, finalizeItems, type DigestInput } from '../src/digest.ts';
import { projectItems, type InboxCondition } from '../src/items/project.ts';
import { ItemStore } from '../src/items/store.ts';
import { OPS_APPS } from '../src/ops-client.ts';
import type { StoreOverLimit } from '../src/store-limits.ts';
import { closeStores, homeStore } from './backup-fixture.ts';
import { bounds, plan } from './items-fixture.ts';

afterEach(closeStores);
const NOW = Date.parse('2026-12-22T14:00:00Z');
const TICK = 30 * 60_000;
const LINKS: StoreOverLimit = { kind: 'r2', id: 'links-backups', used_bytes: 1.2e8, limit_bytes: 1e8 };
const WATCH: StoreOverLimit = { kind: 'r2', id: 'watch-evidence', used_bytes: 4e9, limit_bytes: 5e8 };

/** Every storage condition Home finds with R2 at `percent` of the account's 10 GB and `over` over their declared sizes. */
function storage(percent: number, over: StoreOverLimit[]) {
  const row = { id: 'r2_storage', period: 'storage', used: percent * 1e8, limit: 1e10, percent, breakdown: [] };
  const input = {
    now: NOW,
    usage: {
      configured: true,
      fresh: true,
      rows: [{ ...row, projected: null, projected_percent: null }],
      fetched_at: NOW,
      consecutive_failures: 0,
      last_http_status: 200,
      stores_over_limit: over,
    },
    desired: { level: 'normal', reason: 'quota_normal', until: null, source: 'auto' },
    guardFailures: Object.fromEntries(OPS_APPS.map((app) => [app, 0])),
    latestFinished: null,
    lastTickAt: NOW,
    apps: Object.fromEntries(OPS_APPS.map((app) => [app, { consecutive_failures: 0, status: null, status_at: null }])),
  } as unknown as DigestInput;
  return finalizeItems(candidates(input), new Map(), NOW).filter((item) => item.source === 'cloudflare');
}

/** The refused settings of Home as one condition. */
const refused = (...settings: string[]): InboxCondition[] => [
  {
    source: 'dashboard',
    code: 'setting_refused',
    severity: 'warning',
    metrics: { count: settings.length },
    ids: Object.fromEntries(settings.map((setting) => [setting, 'invalid'])),
  },
];

function stores() {
  const { storage } = homeStore();
  const readRows = <T extends Record<string, SqlStorageValue>>(query: string, ...values: SqlStorageValue[]): T[] =>
    storage.sql.exec<T>(query, ...values).toArray();
  return {
    items: new ItemStore(storage, readRows, () => bounds()),
    strip: new AttentionState(storage as unknown as DurableObjectStorage, readRows),
  };
}

it.each<[string, readonly InboxCondition[], readonly InboxCondition[]]>([
  ['the account reaches 90 % of its allowance', storage(20, [LINKS]), storage(90, [LINKS])],
  ['another store grows to eight times its size', storage(20, [LINKS]), storage(50, [WATCH, LINKS])],
  ['another setting is refused', refused('ops_policy'), refused('ops_policy', 'fix_splits')],
])('an item is open again after a close when %s', (_name, before, later) => {
  const { items } = stores();
  projectItems(items, before, NOW, () => true, { tick: true });
  const item = items.get(1);
  if (item === null) throw new Error('no item');
  items.update(item, { state: 'closed', state_at: NOW, plan: plan() });
  // The same condition again leaves it closed.
  projectItems(items, before, NOW + TICK, () => true, { tick: true });
  expect(items.active().filter(({ state }) => state === 'new')).toEqual([]);
  projectItems(items, later, NOW + 2 * TICK, () => true, { tick: true });
  expect(items.active().filter(({ state }) => state === 'new')).toHaveLength(1);
});

it('shows the account’s warning on the strip after the owner dismissed the small bucket', () => {
  const { strip } = stores();
  const shown = (found: ReturnType<typeof storage>, at: number) =>
    strip.project(
      {
        level: 'warning',
        items: found.map((item) => ({ ...item, target: { view: 'cloudflare' } })),
        info: [],
        held: [],
      } as unknown as Attention,
      at,
      () => true,
    ).attention.items;
  const [first] = shown(storage(20, [LINKS]), NOW);
  strip.change(first?.name ?? '', first?.etag ?? '', true, NOW);
  expect(shown(storage(90, [LINKS]), NOW + TICK).map(({ code }) => code)).toEqual(['r2_storage_high']);
});

it('names a store over its size whatever part of the allowance the account uses', () => {
  for (const percent of [79, 80, 96])
    expect(
      storage(percent, [LINKS]).some((item) => item.metrics.links_backups_bytes === 1.2e8),
      String(percent),
    ).toBe(true);
});
