import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { budgetSetting, readable } from '../push-settings.ts';

const revision = 'a'.repeat(40);
const budget = {
  cycle: { total_usd: 20, day: 23, time: '16:00', utc_offset: '-08:00' },
  providers: { anthropic: 10, openai: 5, gemini: 5 },
  callers: { console: { cap_usd: 10, inflight: 2, per_call_usd: 1 } },
};
const text = JSON.stringify(budget, null, 2);

test('writes the budget compactly, with its commit', () => {
  assert.deepEqual(budgetSetting(text, revision), { name: 'budget', body: JSON.stringify(budget), revision });
});

test('asks the reader of the running release, and one that cannot be loaded reads nothing', async (t) => {
  const row = budgetSetting(text, revision);
  const directory = mkdtempSync(join(tmpdir(), 'running-reader-'));
  t.after(() => rmSync(directory, { recursive: true }));
  const reader = (name, body) => {
    const path = join(directory, name);
    writeFileSync(path, body);
    return path;
  };
  const accepts = reader('accepts.mjs', 'export const parseBudget = (value) => value.cycle.total_usd;');
  const older = reader('older.mjs', "export function parseBudget() { throw new Error('unknown shape'); }");
  assert.equal(await readable(row, accepts), true);
  for (const refuses of [older, reader('empty.mjs', ''), join(directory, 'missing.mjs')])
    assert.equal(await readable(row, refuses), false);
});

test("refuses what the Worker's reader refuses, and a revision that is no commit", () => {
  const over = { ...budget, callers: { console: { cap_usd: 19, inflight: 2, per_call_usd: 1 } } };
  const large = { ...budget, cycle: { ...budget.cycle, total_usd: 1_000 } };
  for (const bad of ['', 'null', '{}', JSON.stringify(over), JSON.stringify(large)])
    assert.throws(() => budgetSetting(bad, revision), /^SettingsError|SETTINGS_BUDGET_REFUSED/);
  assert.throws(() => budgetSetting(text, 'main'), /SETTINGS_REVISION_INVALID/);
});
