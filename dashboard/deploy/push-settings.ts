#!/usr/bin/env node
/**
 * Writes the compiled ops policy into Home's D1 (`settings`, migration 0001), where HomeState reads it within
 * SETTINGS_TTL_MS; no release follows. The Settings workflow runs it on main, with the file the private generator
 * compiled from the private commit that main pins:
 *
 *   CLOUDFLARE_API_TOKEN=... node dashboard/deploy/push-settings.ts --policy <file> --revision <private commit>
 *
 * The pull request that pinned the commit checked the policy with Home's own parser; Home checks every row again and
 * keeps what it has when it refuses one. No value of the policy is ever printed.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { run, setting, SettingsError, type Setting } from '../../tools/settings/d1-settings.mts';

/** Home's bound of the compiled text (worker/src/ops-policy.ts OPS_POLICY_MAX_BYTES). */
const POLICY_MAX_BYTES = 256 * 1024;

/** The compiled text as the row's body, byte for byte: Home checks its hash. */
export function policySetting(text: string, revision: string): Setting {
  if (!text.startsWith('{') || Buffer.byteLength(text) > POLICY_MAX_BYTES)
    throw new SettingsError('SETTINGS_POLICY_REFUSED');
  return setting('ops_policy', text, revision);
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { policy: { type: 'string' }, revision: { type: 'string' } } });
  run(resolve(import.meta.dirname, '../wrangler.toml'), () =>
    policySetting(readFileSync(values.policy ?? '', 'utf8'), values.revision ?? ''),
  );
}
