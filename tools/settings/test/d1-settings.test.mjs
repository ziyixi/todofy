import assert from 'node:assert/strict';
import { test } from 'node:test';
import { d1Query, MISSING_TABLE, push, setting } from '../d1-settings.mts';

const revision = 'a'.repeat(40);
const config = 'account_id = "aa11"\n[[d1_databases]]\ndatabase_id = "bb-22"\n';

/** A database holding at most one row, counting its writes. */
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

test('writes a changed value once, with its commit, and leaves an equal one alone', async () => {
  const row = setting('demo', 'value', revision);
  const { state, query } = database('{}');
  assert.equal(await push(query, row, undefined, 5), 'written');
  assert.deepEqual(state.writes, [['demo', 'value', revision, '5']]);
  assert.equal(await push(query, row, undefined, 6), 'unchanged');
  assert.equal(state.writes.length, 1);
  const empty = database(undefined);
  assert.equal(await push(empty.query, row), 'written');
});

test('waits for the release that creates the table, and fails when the row does not read back', async () => {
  const row = setting('demo', 'value', revision);
  assert.equal(await push(() => Promise.resolve(MISSING_TABLE), row), 'waiting');
  await assert.rejects(
    push(() => Promise.resolve([{ body: 'other' }]), row),
    /SETTINGS_READ_BACK_DIFFERS/,
  );
});

test('waits for the release that reads a new format, and asks nothing about a row already there', async () => {
  const row = setting('demo', 'value', revision);
  const { state, query } = database('{}');
  assert.equal(await push(query, row, () => Promise.resolve(false)), 'waiting');
  assert.equal(state.writes.length, 0);
  assert.equal(await push(query, row, (asked) => Promise.resolve(asked === row)), 'written');
  assert.equal(await push(query, row, () => Promise.resolve(false)), 'unchanged');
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

test('names a row only for a full commit id', () => {
  assert.throws(() => setting('demo', 'value', 'main'), /SETTINGS_REVISION_INVALID/);
});
