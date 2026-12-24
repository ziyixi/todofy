import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mailMissed, MISSED_AFTER_MS, MISSED_MIN, sourceGap } from '../src/source-gap.ts';

const NOW = Date.parse('2026-12-24T08:00:00Z');
const HOUR = 3_600_000;
const intake = (saved) => ({ last_saved_at: saved, since: NOW - 9 * HOUR });
const answering = (answer) => {
  const asked = [];
  const countArrivals = async (input) => {
    asked.push(input);
    return answer();
  };
  return { asked, env: { TIERS: { countArrivals } } };
};

test('asks Mailsort for the mail after the last saved one, once half an hour is quiet', async () => {
  const { asked, env } = answering(() => ({ arrival_count: 4, first_receive_time: '2026-12-24T07:00:00Z' }));
  assert.equal(await sourceGap(env, intake(NOW - MISSED_AFTER_MS + 1), NOW), null);
  assert.deepEqual(asked, []);
  assert.deepEqual(await sourceGap(env, intake(NOW - 2 * HOUR), NOW), { count: 4, first_at: NOW - HOUR });
  await sourceGap(env, intake(null), NOW);
  assert.deepEqual(asked, [{ start_time: '2026-12-24T06:00:00.000Z' }, { start_time: '2026-12-23T23:00:00.000Z' }]);
});

test('knows nothing without the binding, an answer or a mail', async () => {
  assert.equal(await sourceGap({}, intake(NOW - HOUR), NOW), null);
  assert.equal(await sourceGap(answering(() => ({ arrival_count: 0 })).env, intake(NOW - HOUR), NOW), null);
  const failing = answering(() => {
    throw new Error('unavailable');
  });
  assert.equal(await sourceGap(failing.env, intake(NOW - HOUR), NOW), null);
});

test('several mails that are half an hour late are an outage; one or fresh ones are not', () => {
  const late = NOW - MISSED_AFTER_MS;
  assert.equal(mailMissed({ count: MISSED_MIN, first_at: late }, NOW), true);
  assert.equal(mailMissed({ count: MISSED_MIN - 1, first_at: late }, NOW), false);
  assert.equal(mailMissed({ count: 9, first_at: late + 1 }, NOW), false);
  assert.equal(mailMissed(null, NOW), false);
});
