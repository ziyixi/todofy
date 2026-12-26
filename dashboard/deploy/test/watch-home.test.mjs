import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { MISSING_TABLE } from '../../../tools/settings/d1-settings.mts';
import { AGAIN_MS, STOPPED_MS, wakeTask, WOKEN_ROW } from '../../worker/src/home-down.ts';
import { watchHome } from '../watch-home.ts';

const NOW = Date.parse('2026-12-24T12:00:00Z');
const TASK = 'task_synthetic01';
const TOKEN = 'synthetic-token-0123456789';

const policy = JSON.parse(readFileSync(new URL('../../worker/test/fixtures/ops-policy.json', import.meta.url), 'utf8'));
const naming = (wake_task) => JSON.stringify({ ...policy, policy: { ...policy.policy, fix_run: { wake_task } } });

/**
 * Home's settings table holding `rows` (`updated_ms` by name) beside the policy that names `task`, and what was sent; the
 * wake endpoint answers `status`, or nothing. `down` as `writes` refuses every write.
 */
function world(rows, status = 200, task = TASK, writes = 'up') {
  const sent = [];
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE settings (name TEXT PRIMARY KEY, body TEXT, revision TEXT, updated_ms INTEGER)');
  const insert = db.prepare("INSERT INTO settings VALUES (?, ?, '', ?)");
  if (rows !== MISSING_TABLE) {
    for (const [name, at] of Object.entries(rows)) insert.run(name, '', at);
    insert.run('ops_policy', naming(task), 1);
  }
  const query = (sql, params) => {
    if (rows === MISSING_TABLE) return Promise.resolve(rows);
    if (writes === 'down' && !sql.startsWith('SELECT')) return Promise.reject(new Error('read only'));
    const named = Object.fromEntries(params.map((value, index) => [`?${index + 1}`, value]));
    const result = db.prepare(sql).all(named);
    // D1 applied the write but no caller received the acknowledgement, including the losing observer.
    if (sql.startsWith('INSERT') && writes === 'lost') return Promise.reject(new Error('lost receipt'));
    return Promise.resolve(result);
  };
  const fetcher = (url, init) => {
    sent.push([url, JSON.parse(init.body), init.headers.authorization, woken()]);
    return status === null
      ? Promise.reject(new Error('synthetic-token-0123456789 lost'))
      : Promise.resolve(new Response('synthetic private text', { status }));
  };
  const woken = () => db.prepare('SELECT updated_ms FROM settings WHERE name = ?').get(WOKEN_ROW)?.updated_ms ?? null;
  const watch = (token = TOKEN, now = NOW) => watchHome(query, token, now, fetcher);
  return { sent, woken, watch };
}

test('leaves a Home alone that finished a round lately, or none yet', async () => {
  for (const [rows, outcome] of [
    [{ home_round: NOW - STOPPED_MS + 1 }, 'alive'],
    [{}, 'no_round_yet'],
    [MISSING_TABLE, 'no_round_yet'],
  ]) {
    const { sent, woken, watch } = world(rows);
    assert.equal(await watch(), outcome);
    assert.deepEqual([sent, woken()], [[], null]);
  }
});

test('starts the repair task once Home has finished no round for two hours, and says why', async () => {
  const { sent, woken, watch } = world({ home_round: NOW - STOPPED_MS });
  assert.equal(await watch(), 'woken');
  assert.equal(sent.length, 1);
  const [url, body, authorization, before] = sent[0];
  assert.equal(url, `https://api.anthropic.com/v1/claude_code/routines/${TASK}/fire`);
  assert.match(body.text, /^home_down: /);
  assert.equal(authorization, `Bearer ${TOKEN}`);
  // The wake is on record before it is sent, and the next look finds it.
  assert.deepEqual([before, woken()], [NOW, NOW]);
  assert.equal(await watch(TOKEN, NOW + 1), 'waits');
  assert.equal(sent.length, 1);
});

test('wakes the run once when both sides look at the same moment', async () => {
  const { sent, watch } = world({ home_round: NOW - STOPPED_MS, home_round_woken: NOW - 2 * AGAIN_MS });
  assert.deepEqual((await Promise.all([watch(), watch(TOKEN, NOW + 5)])).toSorted(), ['waits', 'woken']);
  assert.equal(sent.length, 1);
});

test('recovers a committed claim with a lost response without duplicating a same-millisecond wake', async () => {
  const { watch, sent, woken } = world({ home_round: NOW - STOPPED_MS }, 200, TASK, 'lost');
  assert.deepEqual((await Promise.all([watch(), watch()])).toSorted(), ['waits', 'woken']);
  assert.equal(sent.length, 1);
  assert.equal(woken(), NOW);
  assert.equal(await watch(TOKEN, NOW + 1), 'waits');
});

test('a recovered claim follows the ordinary refusal and ambiguous-response rules', async () => {
  const refused = world({ home_round: NOW - STOPPED_MS }, 403, TASK, 'lost');
  await assert.rejects(refused.watch(), { message: 'HOME_WATCH_WAKE_HTTP_403' });
  assert.equal(refused.woken(), null);
  const unknown = world({ home_round: NOW - STOPPED_MS }, null, TASK, 'lost');
  assert.equal(await unknown.watch(), 'uncertain');
  assert.equal(await unknown.watch(TOKEN, NOW + 1), 'waits');
  assert.equal(unknown.sent.length, 1);
});

test('wakes nobody while the database takes no writes, which leaves the row of a Home that is well old too', async () => {
  const { sent, watch } = world({ home_round: NOW - STOPPED_MS }, 200, TASK, 'down');
  await assert.rejects(watch(), { message: 'read only' });
  assert.deepEqual(sent, []);
});

test('waits a while before it wakes the run again, and never for an earlier stop', async () => {
  const round = NOW - 2 * AGAIN_MS;
  const again = async (home_round_woken, home_round = round) => {
    const { sent, watch } = world({ home_round, home_round_woken });
    return [await watch(), sent.length];
  };
  assert.deepEqual(await again(NOW - AGAIN_MS + 1), ['waits', 0]);
  assert.deepEqual(await again(NOW - AGAIN_MS), ['woken', 1]);
  // Home came back after that wake and stopped again.
  assert.deepEqual(await again(NOW - STOPPED_MS - 2, NOW - STOPPED_MS - 1), ['woken', 1]);
});

test('counts an unclear answer as a wake and a refused one as an error, by its code alone', async () => {
  const down = { home_round: NOW - STOPPED_MS };
  for (const status of [null, 503]) {
    const { woken, watch } = world(down, status);
    assert.equal(await watch(), 'uncertain');
    assert.equal(woken(), NOW);
  }
  const refused = world(down, 401);
  await assert.rejects(refused.watch(), { message: 'HOME_WATCH_WAKE_HTTP_401' });
  // Nothing started, so the next look tries again.
  assert.equal(refused.woken(), null);
  await assert.rejects(refused.watch(TOKEN, NOW + 1), { message: 'HOME_WATCH_WAKE_HTTP_401' });
  assert.equal(refused.sent.length, 2);
});

test('says that it could wake nobody without a token or a task, once Home is down', async () => {
  const [well, down] = [{ home_round: NOW }, { home_round: NOW - STOPPED_MS }];
  assert.equal(await world(well).watch(''), 'alive');
  const refused = { message: 'HOME_WATCH_WAKE_NOT_CONFIGURED' };
  for (const token of ['', 'short']) await assert.rejects(world(down).watch(token), refused);
  await assert.rejects(world(down, 200, null).watch(), refused);
});

test('reads the task of the compiled policy, and nothing that cannot be one', () => {
  assert.equal(wakeTask(JSON.stringify(policy)), null);
  assert.equal(wakeTask(naming(TASK)), TASK);
  for (const body of [naming('../other/task'), 'null', '{', undefined]) assert.equal(wakeTask(body), null);
});
