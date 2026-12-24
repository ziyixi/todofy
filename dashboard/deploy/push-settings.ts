#!/usr/bin/env node
/**
 * Writes one of Home's settings into its D1 (`settings`, migration 0001), where HomeState reads it within
 * SETTINGS_TTL_MS; no release follows. The Settings workflow runs it on main for each, with the files made from the
 * private commit that main pins: the policy the private generator compiled, and the private apps' directories split
 * around its guarded paths (tools/service-catalog/fix_splits.py), and
 * the cards of the private apps' errors (tools/service-catalog/signals.py).
 *
 *   CLOUDFLARE_API_TOKEN=... node dashboard/deploy/push-settings.ts --policy <file> --revision <private commit>
 *   CLOUDFLARE_API_TOKEN=... node dashboard/deploy/push-settings.ts --fix-splits <file> --revision <private commit>
 *   CLOUDFLARE_API_TOKEN=... node dashboard/deploy/push-settings.ts --private-signals <file> --revision <private commit>
 *
 * The pull request that pinned the commit checked them with Home's own parsers; Home checks every row again and keeps
 * what it has when it refuses one. No value is ever printed.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { run, setting, SettingsError, type Setting } from '../../tools/settings/d1-settings.mts';

/** Home's bound of each text (worker/src/ops-policy.ts OPS_POLICY_MAX_BYTES, fix-splits.ts FIX_SPLITS_MAX_BYTES, private-signals.ts). */
const MAX_BYTES = 256 * 1024;

/** The file's text as the row's body, byte for byte: Home checks the policy's hash. */
function whole(name: string, text: string, revision: string, refused: string): Setting {
  if (!text.startsWith('{') || Buffer.byteLength(text) > MAX_BYTES) throw new SettingsError(refused);
  return setting(name, text, revision);
}

export function policySetting(text: string, revision: string): Setting {
  return whole('ops_policy', text, revision, 'SETTINGS_POLICY_REFUSED');
}

export function splitsSetting(text: string, revision: string): Setting {
  return whole('fix_splits', text, revision, 'SETTINGS_FIX_SPLITS_REFUSED');
}

export function signalsSetting(text: string, revision: string): Setting {
  return whole('private_signals', text, revision, 'SETTINGS_PRIVATE_SIGNALS_REFUSED');
}

const SETTINGS = {
  policy: policySetting,
  'fix-splits': splitsSetting,
  'private-signals': signalsSetting,
} as const;

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      policy: { type: 'string' },
      'fix-splits': { type: 'string' },
      'private-signals': { type: 'string' },
      revision: { type: 'string' },
    },
  });
  run(resolve(import.meta.dirname, '../wrangler.toml'), () => {
    const named = (Object.keys(SETTINGS) as (keyof typeof SETTINGS)[]).find((name) => values[name] !== undefined);
    return SETTINGS[named ?? 'policy'](readFileSync(values[named ?? 'policy'] ?? '', 'utf8'), values.revision ?? '');
  });
}
