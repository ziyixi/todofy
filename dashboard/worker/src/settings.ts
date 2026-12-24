/**
 * Settings Home reads at run time from its D1 (`settings`, migration 0001), so a value changes without a release: the
 * Settings workflow writes the row when main brings another value, and @ziyixi/settings-kit keeps the last one Home
 * took over one it cannot read or refuses. Today the ops policy, as the private generator compiles it, what a code
 * change may name in each private app's directory (fix-splits.ts), and the cards of the private apps' errors
 * (private-signals.ts).
 */
import { PushedSetting, settingsTable, type Published } from '@ziyixi/settings-kit';
import { within } from '@ziyixi/worker-kit/dependency';
import { parseFixSplits, type FixSplits } from './fix-splits.ts';
import { withSelftest } from './guardrails/selftest.ts';
import type { InboxCondition } from './items/project.ts';
import { parseOpsPolicy, type PolicyState } from './ops-policy.ts';
import { withPrivateSignals } from './private-signals.ts';
import type { RegistryDef } from './registry-types.ts';

/** How long a read may take before a call that needs the value; without it the last one stands. */
const SETTINGS_WAIT_MS = 5000;
/** How long HomeState uses what it read. */
export const SETTINGS_TTL_MS = 60_000;
/** HomeState's own copies of the last versions it accepted, which a backup leaves out. */
export const ACCEPTED_POLICY_KEY = 'ops_policy_accepted';
export const ACCEPTED_SPLITS_KEY = 'fix_splits_accepted';
export const ACCEPTED_SIGNALS_KEY = 'private_signals_accepted';

/** A service uses an older version of a setting than the newest one it was given. */
export const SETTING_REFUSED_CODE = 'setting_refused';

export type PolicySetting = PushedSetting<PolicyState>;
export type SplitsSetting = PushedSetting<FixSplits>;
/** The registry with the private apps' cards beside the public ones. */
export type SignalsSetting = PushedSetting<RegistryDef>;

/** Where the last version accepted is kept: HomeState's storage. */
type Kv = Pick<SyncKvStorage, 'get' | 'put'>;
/** For a page, which goes without the setting until it could be read. */
const FORGETS: Kv = { get: () => undefined, put: () => undefined };

/** The setting `id` as HomeState holds it: its row of Home's D1, and under `key` the last version `parse` accepted. */
function homeSetting<Value>(
  db: D1Database | undefined,
  kv: Kv,
  id: string,
  key: string,
  parse: (body: string) => Value | Promise<Value>,
): PushedSetting<Value> {
  return new PushedSetting<Value>({
    id,
    parse,
    read: () => (db ? within('D1', SETTINGS_WAIT_MS, settingsTable(db, id)) : Promise.resolve(null)),
    ttlMs: SETTINGS_TTL_MS,
    kept: {
      get: () => kv.get<Published>(key),
      put: (version) => {
        kv.put(key, version);
      },
    },
  });
}

/** The ops policy, with Home's self-test rules and operations in memory only. */
export function policySetting(db: D1Database | undefined, kv: SyncKvStorage, registry: RegistryDef): PolicySetting {
  return homeSetting(db, kv, 'ops_policy', ACCEPTED_POLICY_KEY, async (body): Promise<PolicyState> => {
    const policy = await parseOpsPolicy(body, registry);
    return withSelftest({ status: policy.status, policy });
  });
}

/** What a code change may name in each private app's directory. */
export function splitsSetting(db: D1Database | undefined, kv: SyncKvStorage): SplitsSetting {
  return homeSetting(db, kv, 'fix_splits', ACCEPTED_SPLITS_KEY, parseFixSplits);
}

/** The cards of the private apps' errors, joined with the registry's. */
export function signalsSetting(db: D1Database | undefined, kv: Kv, registry: RegistryDef): SignalsSetting {
  return homeSetting(db, kv, 'private_signals', ACCEPTED_SIGNALS_KEY, (body) => withPrivateSignals(registry, body));
}

let pages: { readonly registry: RegistryDef; readonly setting: SignalsSetting } | undefined;

/**
 * The registry a page gets: with the private apps' cards, which the Worker reads itself, as HomeState does for its own
 * use. Until it could, or while it cannot use them, a private app's codes show without a name.
 */
export async function pageRegistry(db: D1Database | undefined, registry: RegistryDef): Promise<RegistryDef> {
  if (pages?.registry !== registry) {
    pages = { registry, setting: signalsSetting(db, FORGETS, registry) };
  }
  return (await pages.setting.current()) ?? registry;
}

/** What an item says of a refused setting. */
export function refusalIds(id: string, reason: string, revision: string | undefined): Record<string, string> {
  return { [id]: reason, ...(revision && { [`${id}_revision`]: revision }) };
}

/**
 * Home's own condition while it refuses the newest version of a setting, one item for all of them. A refused policy
 * without an older one in force is ops_policy_invalid's instead.
 */
export function refusedConditions(
  policy: PolicySetting,
  ...others: readonly (SplitsSetting | SignalsSetting)[]
): InboxCondition[] {
  const refused = [...(policy.active === null ? [] : [policy]), ...others].flatMap(({ id, refusal }) =>
    refusal === null ? [] : [{ id, ...refusal }],
  );
  if (refused.length === 0) return [];
  return [
    {
      source: 'dashboard',
      code: SETTING_REFUSED_CODE,
      severity: 'warning',
      metrics: { count: refused.length },
      since: new Date(Math.min(...refused.map(({ version }) => version.publishedMs))).toISOString(),
      ids: Object.assign({}, ...refused.map((one) => refusalIds(one.id, one.reason, one.version.revision))) as Record<
        string,
        string
      >,
    },
  ];
}
