import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { MISSING_TABLE } from '../../../tools/settings/d1-settings.mts';
import { AGAIN_MS, STOPPED_MS, wakeTask, watchHome, WOKEN_ROW } from '../watch-home.ts';

const NOW = Date.parse('2026-12-24T12:00:00Z');
const TASK = 'task_synthetic01';
const TOKEN = 'synthetic-token-0123456789';

/** Home's settings rows as `updated_ms` by name, and what was sent and written. */
function world(rows, status = 200) {
  const sent = [];
  const written = [];
  const query = (sql, params) => {
    if (sql.startsWith('SELECT')) {
      if (rows === MISSING_TABLE) return Promise.resolve(rows);
      return Promise.resolve(Object.entries(rows).map(([name, updated_ms]) => ({ name, updated_ms })));
    }
    written.push(params);
    return Promise.resolve([]);
  };
  const fetcher = (url, init) => {
    sent.push([url, JSON.parse(init.body), init.headers.authorization]);
    return status === null
      ? Promise.reject(new Error('synthetic-token-0123456789 lost'))
      : Promise.resolve(new Response('synthetic private text', { status }));
  };
  const watch = (wake = {}) => watchHome(query, { task: TASK, token: TOKEN, fetcher, ...wake }, NOW);
  return { sent, written, watch };
}

test('leaves a Home alone that finished a round lately, or none yet', async () => {
  for (const [rows, outcome] of [
    [{ home_round: NOW - STOPPED_MS + 1 }, 'alive'],
    [{}, 'no_round_yet'],
    [MISSING_TABLE, 'no_round_yet'],
  ]) {
    const { sent, written, watch } = world(rows);
    assert.equal(await watch(), outcome);
    assert.deepEqual([sent, written], [[], []]);
  }
});

test('starts the repair task once Home has finished no round for two hours, and says why', async () => {
  const { sent, written, watch } = world({ home_round: NOW - STOPPED_MS });
  assert.equal(await watch(), 'woken');
  assert.equal(sent.length, 1);
  const [url, body, authorization] = sent[0];
  assert.equal(url, `https://api.anthropic.com/v1/claude_code/routines/${TASK}/fire`);
  assert.match(body.text, /^home_down: /);
  assert.equal(authorization, `Bearer ${TOKEN}`);
  assert.deepEqual(written, [[WOKEN_ROW, '2026-12-24T12:00:00.000Z', String(NOW)]]);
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
    const { written, watch } = world(down, status);
    assert.equal(await watch(), 'uncertain');
    assert.equal(written.length, 1);
  }
  const refused = world(down, 401);
  await assert.rejects(refused.watch(), { message: 'HOME_WATCH_WAKE_HTTP_401' });
  assert.deepEqual(refused.written, []);
  for (const wake of [{ task: null }, { token: undefined }, { token: 'short' }])
    await assert.rejects(world(down).watch(wake), { message: 'HOME_WATCH_WAKE_NOT_CONFIGURED' });
});

test('reads the task of the compiled policy, and nothing that cannot be one', () => {
  const policy = JSON.parse(
    readFileSync(new URL('../../worker/test/fixtures/ops-policy.json', import.meta.url), 'utf8'),
  );
  assert.equal(wakeTask(JSON.stringify(policy)), null);
  const naming = (wake_task) => JSON.stringify({ ...policy, policy: { ...policy.policy, fix_run: { wake_task } } });
  assert.equal(wakeTask(naming(TASK)), TASK);
  assert.equal(wakeTask(naming('../other/task')), null);
});
