/**
 * Settings Home reads at run time from its D1 (`settings`, migration 0001), so a value changes without a release: the
 * Settings workflow writes the row when main brings another value, and @ziyixi/settings-kit keeps the last one Home
 * took over one it cannot read or refuses. Today only the ops policy, as the private generator compiles it.
 */
import { PushedSetting, settingsTable, type Published } from '@ziyixi/settings-kit';
import { within } from '@ziyixi/worker-kit/dependency';
import { withSelftest } from './guardrails/selftest.ts';
import type { InboxCondition } from './items/project.ts';
import { parseOpsPolicy, type PolicyState } from './ops-policy.ts';
import type { RegistryDef } from './registry-types.ts';

/** How long the read may take before a call that the policy in force may refuse; without it the last policy stands. */
const SETTINGS_WAIT_MS = 5000;
/** How long HomeState uses what it read. */
export const SETTINGS_TTL_MS = 60_000;
/** HomeState's own copy of the last policy it accepted, which a backup leaves out. */
export const ACCEPTED_POLICY_KEY = 'ops_policy_accepted';

/** A service uses an older version of a setting than the newest one it was given. */
export const SETTING_REFUSED_CODE = 'setting_refused';

export type PolicySetting = PushedSetting<PolicyState>;

/** The ops policy as HomeState holds it, with Home's self-test rules and operations in memory only. */
export function policySetting(db: D1Database | undefined, kv: SyncKvStorage, registry: RegistryDef): PolicySetting {
  return new PushedSetting<PolicyState>({
    id: 'ops_policy',
    parse: async (body) => {
      const policy = await parseOpsPolicy(body, registry);
      return withSelftest({ status: policy.status, policy });
    },
    read: () => (db ? within('D1', SETTINGS_WAIT_MS, settingsTable(db, 'ops_policy')) : Promise.resolve(null)),
    ttlMs: SETTINGS_TTL_MS,
    kept: {
      get: () => kv.get<Published>(ACCEPTED_POLICY_KEY),
      put: (version) => {
        kv.put(ACCEPTED_POLICY_KEY, version);
      },
    },
  });
}

/** What an item says of a refused setting. */
export function refusalIds(id: string, reason: string, revision: string | undefined): Record<string, string> {
  return { [id]: reason, ...(revision && { [`${id}_revision`]: revision }) };
}

/** Home's own condition while it goes on with an older policy than the newest; without any, ops_policy_invalid says so. */
export function refusedPolicyConditions({ id, active, refusal }: PolicySetting): InboxCondition[] {
  if (refusal === null || active === null) return [];
  const { revision, publishedMs } = refusal.version;
  return [
    {
      source: 'dashboard',
      code: SETTING_REFUSED_CODE,
      severity: 'warning',
      metrics: { count: 1 },
      since: new Date(publishedMs).toISOString(),
      ids: refusalIds(id, refusal.reason, revision),
    },
  ];
}
