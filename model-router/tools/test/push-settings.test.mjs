import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { budgetSetting, d1Query, MISSING_TABLE, push } from '../push-settings.ts';

const revision = 'a'.repeat(40);
const budget = {
  total_usd: 20,
  providers: { anthropic: 10, openai: 5, gemini: 5 },
  callers: { console: { cap_usd: 10, inflight: 2, per_call_usd: 1 } },
};
const text = JSON.stringify(budget, null, 2);
const config = 'account_id = "aa11"\n[[d1_databases]]\ndatabase_id = "bb-22"\n';

/** A database holding at most the budget row, counting its writes. */
function database(body) {
  const state = { body, writes: [] };
  const query = (sql, params) => {
    if (sql.startsWith('SELECT')) return Promise.resolve(state.body === undefined ? [] : [{ body: state.body }]);
    state.writes.push(params);
    state.body = params[1];
    return Promise.resolve([]);
  };
  return { state, query };
}

test('writes a changed budget once, with its commit, and leaves an equal one alone', async () => {
  const setting = budgetSetting(text, revision);
  const { state, query } = database('{}');
  assert.equal(await push(query, setting, '', 5), 'written');
  assert.deepEqual(state.writes, [['budget', JSON.stringify(budget), revision, '5']]);
  assert.equal(await push(query, setting, '', 6), 'unchanged');
  assert.equal(state.writes.length, 1);
  const empty = database(undefined);
  assert.equal(await push(empty.query, setting), 'written');
});

test('waits for the release that creates the table, and fails when the row does not read back', async () => {
  const setting = budgetSetting(text, revision);
  assert.equal(await push(() => Promise.resolve(MISSING_TABLE), setting), 'waiting');
  await assert.rejects(
    push(() => Promise.resolve([{ body: 'other' }]), setting),
    /SETTINGS_READ_BACK_DIFFERS/,
  );
});

test('a budget that the running release cannot read waits, and one already there needs no reader', async (t) => {
  const setting = budgetSetting(text, revision);
  const directory = mkdtempSync(join(tmpdir(), 'running-reader-'));
  t.after(() => rmSync(directory, { recursive: true }));
  const reader = (name, body) => {
    const path = join(directory, name);
    writeFileSync(path, body);
    return path;
  };
  const accepts = reader('accepts.mjs', 'export const parseBudget = (value) => value.total_usd;');
  const older = reader('older.mjs', "export function parseBudget() { throw new Error('unknown shape'); }");
  for (const running of [older, reader('empty.mjs', ''), join(directory, 'missing.mjs')]) {
    const { state, query } = database('{}');
    assert.equal(await push(query, setting, running), 'waiting');
    assert.equal(state.writes.length, 0);
  }
  assert.equal(await push(database('{}').query, setting, accepts), 'written');
  assert.equal(await push(database(setting.body).query, setting, older), 'unchanged');
});

test("refuses what the Worker's reader refuses, and a revision that is no commit", () => {
  const over = { ...budget, callers: { console: { cap_usd: 19, inflight: 2, per_call_usd: 1 } } };
  for (const bad of ['', 'null', '{}', JSON.stringify(over), JSON.stringify({ ...budget, total_usd: 1_000 })])
    assert.throws(() => budgetSetting(bad, revision), /^SettingsError|SETTINGS_BUDGET_REFUSED/);
  assert.throws(() => budgetSetting(text, 'main'), /SETTINGS_REVISION_INVALID/);
});

test('asks the database wrangler.toml names, and keeps only the status of a failure', async () => {
  const calls = [];
  const answer = (status, body) => (url, init) => {
    calls.push([url, init]);
    return Promise.resolve(new Response(JSON.stringify(body), { status }));
  };
  const rows = await d1Query(
    config,
    'token',
    answer(200, { success: true, result: [{ results: [{ body: 'x' }] }] }),
  )('SELECT 1', ['a']);
  assert.deepEqual(rows, [{ body: 'x' }]);
  assert.equal(calls[0][0], 'https://api.cloudflare.com/client/v4/accounts/aa11/d1/database/bb-22/query');
  assert.equal(calls[0][1].headers.authorization, 'Bearer token');
  assert.deepEqual(JSON.parse(calls[0][1].body), { sql: 'SELECT 1', params: ['a'] });
  const missing = answer(400, { success: false, errors: [{ message: 'no such table: settings: SQLITE_ERROR' }] });
  assert.equal(await d1Query(config, 'token', missing)('SELECT 1', []), MISSING_TABLE);
  const refused = answer(403, { success: false, errors: [{ message: 'provider text' }] });
  await assert.rejects(d1Query(config, 'token', refused)('SELECT 1', []), { message: 'SETTINGS_PROVIDER_HTTP_403' });
  assert.throws(() => d1Query('account_id = "aa11"', 'token'), /SETTINGS_TARGET_UNKNOWN/);
});
