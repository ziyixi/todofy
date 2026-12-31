/** What Recall tells Home of itself: each signal raised by what causes it, and gone once that clears. */
import { RecallUiService } from '@ziyixi/proto/recall/ui/v1/recall_ui_service_pb';
import { eventually, expect, expectCall, replyHttp, serviceTest } from '@ziyixi/service-test';
import { causes, lastFailure, reported } from '@ziyixi/service-test/status';
import { connect, DAY, dropbox, HOUR, sendBatch, upload, uuid, visitItem } from './support.ts';

serviceTest(
  'says when no device has uploaded and Dropbox is unconnected, until both are set up',
  async ({ mockHost, start }) => {
    const { fake } = dropbox(mockHost);
    const service = await start();
    const initial = await reported(service);
    expect(initial).toContain('no_device');
    expect(initial).toContain('archive_not_connected');

    expect((await upload(service, 'A synthetic text.')).status).toBe(200);
    expect(await reported(service)).not.toContain('no_device');
    expect(await reported(service)).toContain('archive_not_connected');

    await connect(service, fake);
    expect(await reported(service)).not.toContain('archive_not_connected');
  },
);

serviceTest(
  'says when Dropbox archiving lags past a day, until Dropbox accepts uploads again',
  async ({ mockHost, start }) => {
    const { fake, uploads } = dropbox(mockHost);
    const service = await start();
    await connect(service, fake);
    expectCall(uploads.method).willRepeatedly(replyHttp(503));
    expect((await upload(service, 'A synthetic text.')).status).toBe(200);

    await service.advanceClock(2 * HOUR);
    await uploads.method.called();
    await service.advanceClock(23 * HOUR);
    expect(await reported(service)).toContain('archive_behind');

    expectCall(uploads.method).willRepeatedly(uploads.answer);
    await eventually(async () => {
      await service.advanceClock(HOUR);
      expect(await reported(service)).not.toContain('archive_behind');
    });
  },
);

serviceTest('says when a desktop device stops uploading for a day, until it uploads again', async ({ start }) => {
  const service = await start();
  const startNow = Date.now();
  expect((await upload(service, 'A synthetic text.', 1, startNow)).status).toBe(200);
  expect(await reported(service)).not.toContain('device_stale');

  await service.advanceClock(25 * HOUR);
  expect(await reported(service)).toContain('device_stale');

  expect((await upload(service, 'Another synthetic text.', 2, startNow + 25 * HOUR)).status).toBe(200);
  expect(await reported(service)).not.toContain('device_stale');
});

serviceTest('says when yesterday had long visits with zero captured texts, until the next day', async ({ start }) => {
  const service = await start();
  expect((await sendBatch(service, [await visitItem(1)])).status).toBe(200);
  expect(await reported(service)).not.toContain('no_captures');

  await service.advanceClock(DAY);
  expect(await reported(service)).toContain('no_captures');
  // It is about the day before, so what was repaired since shows no earlier than tomorrow (its card's proof_hours).
  const day = (await lastFailure(service, 'no_captures')) ?? 0;
  expect(day % DAY).toBe(0);
  expect(Date.now() - day).toBeLessThan(DAY + HOUR);

  await service.advanceClock(DAY);
  expect(await reported(service)).not.toContain('no_captures');
});

serviceTest('says when an upload loses invalid items, naming the reason, until a day passes', async ({ start }) => {
  const service = await start();
  const now = Date.now();
  const at = (secondsAgo: number): string => new Date(now - secondsAgo * 1000).toISOString();
  const invalid = {
    kind: 'visit',
    visit: {
      id: uuid(501),
      revision: 1,
      page_id: '0'.repeat(32),
      url: 'not-a-url',
      title: 'Bad visit',
      focus_spans: [{ start_time: at(60), end_time: at(20) }],
    },
  };
  expect((await sendBatch(service, [invalid], now)).status).toBe(200);
  expect(await reported(service)).toContain('items_rejected');
  expect(await causes(service, 'items_rejected')).toEqual(['invalid_item']);
  // It counts a whole day; only a later refusal says that a repair did not help (its card's proof_hours).
  const first = (await lastFailure(service, 'items_rejected')) ?? 0;
  expect(first).toBeGreaterThanOrEqual(now);
  await service.advanceClock(HOUR);
  expect(await lastFailure(service, 'items_rejected')).toBe(first);
  expect((await sendBatch(service, [invalid], now + HOUR)).status).toBe(200);
  expect(await lastFailure(service, 'items_rejected')).toBeGreaterThanOrEqual(now + HOUR);

  await service.advanceClock(25 * HOUR);
  expect(await reported(service)).not.toContain('items_rejected');
});

serviceTest('says when its database nears the budget, until it is smaller again', async ({ start }) => {
  const service = await start();
  const holds = (mib: number) =>
    service.call({ binding: 'RECALL', object: 'recall-v1' }, 'serviceTestDatabaseSize', mib * 1024 * 1024);
  expect(await reported(service)).not.toContain('storage_high');
  await holds(851);
  expect(await reported(service)).toContain('storage_high');
  await holds(850);
  expect(await reported(service)).not.toContain('storage_high');
});

serviceTest('says when daily write or read budgets run out, until the next UTC day', async ({ start }) => {
  const service = await start();
  const startNow = Date.now();
  let nextId = 1;

  // Fill today's 20,000-row write budget with real 50-visit batches until ingest returns 429.
  let hitWriteLimit = false;
  for (let batch = 0; batch < 100 && !hitWriteLimit; batch++) {
    const items = await Promise.all(Array.from({ length: 50 }, () => visitItem(nextId++, startNow)));
    const answer = await sendBatch(service, items, startNow);
    if (answer.status === 429) hitWriteLimit = true;
    else expect(answer.status).toBe(200);
  }
  expect(hitWriteLimit).toBe(true);
  expect(await reported(service)).toContain('upload_over_budget');

  // Next UTC day resets the write budget and clears upload_over_budget.
  await service.advanceClock(DAY);
  expect(await reported(service)).not.toContain('upload_over_budget');

  // Add a second day of visits so each activity scan reads thousands of rows, then cross FEED_READ_LIMIT.
  const day2 = startNow + DAY;
  for (let batch = 0; batch < 25; batch++) {
    const items = await Promise.all(Array.from({ length: 50 }, () => visitItem(nextId++, day2)));
    const answer = await sendBatch(service, items, day2);
    if (answer.status === 429) break;
    expect(answer.status).toBe(200);
  }

  const owner = service.client(RecallUiService);
  let hitReadLimit = false;
  for (let round = 0; round < 60 && !hitReadLimit; round++) {
    await Promise.all(Array.from({ length: 10 }, () => owner.getActivity({ name: 'activity' })));
    if ((await reported(service)).includes('reads_over_budget')) hitReadLimit = true;
  }
  expect(hitReadLimit).toBe(true);
  expect(await reported(service)).toContain('reads_over_budget');
  // What today's reads used up began with the day.
  const today = (await lastFailure(service, 'reads_over_budget')) ?? NaN;
  expect(today % DAY).toBe(0);
  expect(today).toBeGreaterThan(startNow);

  await service.advanceClock(DAY);
  expect(await reported(service)).not.toContain('reads_over_budget');
});
