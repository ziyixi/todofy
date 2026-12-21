#!/usr/bin/env node
/**
 * Writes model-router/settings/ into the Router's D1 (`settings`, migration 0010), where the Worker reads it within
 * SETTINGS_TTL_MS; no release follows. The Settings workflow runs it on main:
 *
 *   CLOUDFLARE_API_TOKEN=... node model-router/tools/push-settings.ts --revision <commit> [--reader <budget.ts>]
 *
 * The body is first read by the Worker's own reader (budget.ts parseBudget), so a budget the Worker would refuse is
 * never written. `--reader` is the same module at the commit production runs: a budget that it refuses waits for the
 * release that reads it, since an isolate that starts without a readable budget refuses every call.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { run, setting, SettingsError, type Setting } from '../../tools/settings/d1-settings.mts';
import { parseBudget } from '../worker/src/budget.ts';

const APP = resolve(import.meta.dirname, '..');

/** The committed budget as the row's body: compact, and accepted by the Worker's reader. */
export function budgetSetting(text: string, revision: string): Setting {
  let body: string;
  try {
    const value: unknown = JSON.parse(text);
    parseBudget(value);
    body = JSON.stringify(value);
  } catch {
    throw new SettingsError('SETTINGS_BUDGET_REFUSED');
  }
  return setting('budget', body, revision);
}

/** Whether the budget reader at `reader` accepts the row; one that cannot be loaded reads nothing. */
export async function readable(row: Setting, reader: string): Promise<boolean> {
  try {
    const running = (await import(pathToFileURL(resolve(reader)).href)) as { parseBudget: typeof parseBudget };
    running.parseBudget(JSON.parse(row.body));
    return true;
  } catch {
    return false;
  }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { revision: { type: 'string' }, reader: { type: 'string' } } });
  const { reader } = values;
  run(
    resolve(APP, 'wrangler.toml'),
    () => budgetSetting(readFileSync(resolve(APP, 'settings/budget.json'), 'utf8'), values.revision ?? ''),
    reader ? (row) => readable(row, reader) : undefined,
  );
}
