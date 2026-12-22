/**
 * Settings Home reads at run time from its D1 (`settings`, migration 0001) instead of its deployed secrets, so a value
 * changes without a release: the Settings workflow writes the row when main brings another value. Today only the ops
 * policy (`ops_policy`), as the private generator compiles it.
 */
import { within } from '@ziyixi/worker-kit/dependency';
import { SETTINGS_WAIT_MS } from './dependencies.ts';
import { parseOpsPolicy, type PolicyState } from './ops-policy.ts';
import type { RegistryDef } from './registry-types.ts';

/** How long HomeState keeps what it read. */
export const SETTINGS_TTL_MS = 60_000;
export const SETTINGS_SELECT = 'SELECT body FROM settings WHERE name = ?';

/** The pushed policy's text, or null when there is none to read (no binding, no row, a failed or too slow read). */
export async function pushedPolicy(db: D1Database | undefined): Promise<string | null> {
  if (db === undefined) return null;
  try {
    const row = db.prepare(SETTINGS_SELECT).bind('ops_policy').first<string>('body');
    return await within('D1', SETTINGS_WAIT_MS, row);
  } catch {
    return null;
  }
}

/** The state a pushed policy gives, or null when Home's own reader refuses it for this registry. */
export async function pushedState(raw: string, registry: RegistryDef): Promise<PolicyState | null> {
  try {
    const policy = await parseOpsPolicy(raw, registry);
    return { status: policy.status, policy };
  } catch {
    return null;
  }
}
