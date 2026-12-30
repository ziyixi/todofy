/**
 * flows while Books, Watch, Tasks, Model Router, R2, Storage or Access fail: the production bundle and FlowsState
 * Durable Object over simulated time. Every URL, book and page text is synthetic.
 */
import { BooksUiService } from '@ziyixi/proto/books/ui/v1/books_ui_service_pb';
import { Book_State } from '@ziyixi/proto/books/ui/v1/library_pb';
import { FlowsUiService } from '@ziyixi/proto/flows/ui/v1/flows_ui_service_pb';
import { Run_State as State, RunStep_State as StepState } from '@ziyixi/proto/flows/ui/v1/run_pb';
import { ModelService } from '@ziyixi/proto/modelrouter/inference/v1/inference_pb';
import { Change_State } from '@ziyixi/proto/watch/ui/v1/change_pb';
import { Watch_NotifyPolicy, Watch_State } from '@ziyixi/proto/watch/ui/v1/watch_pb';
import { WatchUiService } from '@ziyixi/proto/watch/ui/v1/watch_ui_service_pb';
import {
  blackhole,
  eventually,
  expect,
  expectCall,
  fail,
  reply,
  replyError,
  serviceTest,
  waitFor,
  type RunningService,
  type ServiceTestContext,
} from '@ziyixi/service-test';
import { backupFaults, pastFirstHour } from '@ziyixi/service-test/backup';
import { loginFaults } from '@ziyixi/service-test/login';
import { causes, reported, status, statusFaults } from '@ziyixi/service-test/status';
import { fakeBackupCopies } from '@ziyixi/service-test/storage';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const PAPER_URL = 'https://papers.example.test/synthetic-paper.pdf';

const api = (service: RunningService) => service.client(FlowsUiService);

function fakeWatch(test: ServiceTestContext): void {
  const watch = test.mock('watch', WatchUiService);
  expectCall(watch.listChanges).willRepeatedly(reply({ changes: [] }));
  expectCall(watch.listWatches).willRepeatedly(reply({ watches: [] }));
}

function fakeBooksForPaper(test: ServiceTestContext): void {
  const books = test.mock('books', BooksUiService);
  const createTime = { seconds: BigInt(Math.floor((Date.now() + 60 * HOUR) / 1000)), nanos: 0 };
  expectCall(books.createBook).willOnce(
    reply({ name: 'books/paper-1', title: 'Synthetic Paper', state: Book_State.UPLOADING, createTime }),
  );
  expectCall(books.getBook)
    .willOnce(reply({ name: 'books/paper-1', title: 'Synthetic Paper', state: Book_State.CONVERTING, createTime }))
    .willOnce(reply({ name: 'books/paper-1', title: 'Synthetic Paper', state: Book_State.READY, createTime }));
  expectCall(books.listPassages).willOnce(
    reply({ passages: [{ text: 'First synthetic paragraph.' }, { text: 'Second synthetic paragraph.' }] }),
  );
}

async function waitReady(service: RunningService): Promise<void> {
  const check = () =>
    waitFor(
      async () => {
        await service.advanceClock(1000);
        await api(service).listFlows({});
      },
      { timeout: 3000 },
    );
  try {
    await check();
  } catch {
    await service.advanceClock(1.1 * HOUR);
    await check();
  }
}

serviceTest('shows its page to its owner and opens even while Home shell is silent', async (test) => {
  fakeBackupCopies(test.binding('BACKUP_COPIES'));
  fakeWatch(test);
  expectCall(test.binding('SHELL')).willRepeatedly(blackhole());
  const page = await (await test.start({ timeScale: 0.1 })).fetch('/', { signal: AbortSignal.timeout(5000) });
  expect(page.status).toBe(200);
  expect(await page.text()).toContain('<title>自动化</title>');
});

serviceTest('tells Home that nobody can log in until its Access application exists', async (test) => {
  fakeBackupCopies(test.binding('BACKUP_COPIES'));
  fakeWatch(test);
  const service = await test.start({ env: { DEV_AUTH_BYPASS: 'false', ACCESS_AUDIENCE: '' } });
  expect((await status(service)).signals).toMatchObject([
    { code: 'access_not_configured', metrics: { access_audience: 1 } },
  ]);
});

serviceTest('runs the paper flow end to end and creates one reading task with summary', async (test) => {
  fakeBackupCopies(test.binding('BACKUP_COPIES'));
  fakeWatch(test);
  fakeBooksForPaper(test);
  const tasks = expectCall(test.binding('TASKS'), { method: 'createInboxTask' }).willRepeatedly(
    reply({ task_id: 'task-1', subtask_ids: [], replayed: false }),
  );
  const router = test.mock('model_router', ModelService);
  expectCall(router.generate).willRepeatedly(
    reply({
      name: 'requests/r-1',
      model: 'claude-haiku-5-5',
      output: JSON.stringify({ text: '第一句研究问题。第二句方法。第三句结果。' }),
      usage: { available: true, inputTokens: 100, outputTokens: 40, estimatedCostMicrousd: 500 },
    }),
  );
  const service = await test.start();
  await waitReady(service);
  const started = await api(service).startRun({
    parent: 'flows/paper',
    inputs: { link: PAPER_URL },
    requestId: '00000000-0000-4000-8000-000000000011',
  });
  expect(started.state).toBe(State.RUNNING);
  await eventually(async () => {
    await service.advanceClock(MINUTE);
    expect((await api(service).getRun({ name: started.name })).state).toBe(State.DONE);
  });
  const done = await api(service).getRun({ name: started.name });
  expect(done.uri).toBe('https://books.ziyixi.science/#book/paper-1');
  expect(done.costUsd).toBeCloseTo(0.0005, 6);
  expect(tasks.calls).toBe(1);
});

serviceTest('falls back with a substituted summary when the model router is unavailable', async (test) => {
  fakeBackupCopies(test.binding('BACKUP_COPIES'));
  fakeWatch(test);
  fakeBooksForPaper(test);
  const tasks = expectCall(test.binding('TASKS'), { method: 'createInboxTask' }).willRepeatedly(
    reply({ task_id: 'task-2', subtask_ids: [], replayed: false }),
  );
  const router = test.mock('model_router', ModelService);
  expectCall(router.generate).willRepeatedly(fail('unavailable'));
  const service = await test.start();
  await waitReady(service);
  const started = await api(service).startRun({
    parent: 'flows/paper',
    inputs: { link: PAPER_URL },
    requestId: '00000000-0000-4000-8000-000000000012',
  });
  await eventually(async () => {
    await service.advanceClock(5 * MINUTE);
    expect((await api(service).getRun({ name: started.name })).state).toBe(State.DONE);
  });
  const done = await api(service).getRun({ name: started.name });
  expect(done.steps.find((s) => s.step === 'summary')?.state).toBe(StepState.SUBSTITUTED);
  expect(tasks.calls).toBe(1);
});

serviceTest(
  'takes a link sent again later for the same book, and one it could not fetch for a new one',
  async (test) => {
    fakeBackupCopies(test.binding('BACKUP_COPIES'));
    fakeWatch(test);
    // Like the shelf: a book sent without a name is named by its address, and one that has no file yet is fetched again.
    const shelf = new Map<string, Book_State>();
    let fetched: Book_State = Book_State.FAILED;
    const createTime = { seconds: BigInt(Math.floor((Date.now() - HOUR) / 1000)), nanos: 0 };
    const row = (name: string) => ({
      name,
      title: 'Synthetic Paper [v2]',
      createTime,
      state: shelf.get(name) ?? Book_State.FAILED,
    });
    const books = test.mock('books', BooksUiService);
    expectCall(books.createBook).willRepeatedly(
      reply(({ bookId, book }) => {
        const name = `books/${bookId || (book?.sourceUri === PAPER_URL ? 'at-its-address' : 'elsewhere')}`;
        if (row(name).state === Book_State.FAILED) shelf.set(name, Book_State.UPLOADING);
        return row(name);
      }),
    );
    expectCall(books.getBook).willRepeatedly(
      reply(({ name }) => {
        shelf.set(name, fetched);
        return row(name);
      }),
    );
    expectCall(books.listPassages).willRepeatedly(reply({ passages: [{ text: 'A synthetic paragraph.' }] }));
    const tasks: string[] = [];
    expectCall(test.binding('TASKS'), { method: 'createInboxTask' }).willRepeatedly(
      reply(({ args }) => {
        tasks.push((args?.[0] as { title: string }).title);
        return { task_id: `task-${String(tasks.length)}`, subtask_ids: [], replayed: false };
      }),
    );
    expectCall(test.mock('model_router', ModelService).generate).willRepeatedly(fail('unavailable'));
    const service = await test.start();
    await waitReady(service);
    const send = async (requestId: string) => {
      const { name } = await api(service).startRun({ parent: 'flows/paper', inputs: { link: PAPER_URL }, requestId });
      await eventually(async () => {
        await service.advanceClock(5 * MINUTE);
        expect((await api(service).getRun({ name })).state).not.toBe(State.RUNNING);
      });
      await service.advanceClock(11 * MINUTE);
      return api(service).getRun({ name });
    };

    expect(await send('00000000-0000-4000-8000-000000000021')).toMatchObject({ state: State.DONE });
    fetched = Book_State.READY;
    expect(await send('00000000-0000-4000-8000-000000000022')).toMatchObject({ state: State.DONE });
    expect(tasks).toEqual([`读 ${PAPER_URL}（没能放上书架）`, '读 Synthetic Paper [v2]']);
    expect(await send('00000000-0000-4000-8000-000000000023')).toMatchObject({
      state: State.QUIET,
      line: '已经在书架上',
      uri: 'https://books.ziyixi.science/#book/at-its-address',
    });
    expect(tasks).toHaveLength(2);
    expect([...shelf]).toEqual([['books/at-its-address', Book_State.READY]]);
  },
);

serviceTest('takes nothing in for a week while Storage has no Dropbox', async (test) => {
  expectCall(test.binding('BACKUP_COPIES')).willRepeatedly(fail('NOT_CONFIGURED'));
  fakeWatch(test);
  const service = await test.start();
  const pause = () => api(service).pauseFlow({ name: 'flows/page_changed' });
  // A pause, a run or the time of a poll would keep this app's own copy from coming back.
  await expect(pause()).rejects.toThrow();
  await pastFirstHour(service);
  await expect(pause()).rejects.toThrow();
  await service.advanceClock(6 * DAY);
  await expect(pause()).rejects.toThrow();
  await service.advanceClock(DAY);
  await pause();
});

/** Waits until every run of a flow has ended, and for two more polls: what was seen starts nothing again. */
async function endedRuns(
  service: RunningService,
  poll: { readonly calls: readonly unknown[] },
  flow: string,
  count: number,
) {
  const list = () => api(service).listRuns({ parent: `flows/${flow}` });
  await eventually(async () => {
    await service.advanceClock(MINUTE);
    const { runs } = await list();
    expect(runs).toHaveLength(count);
    expect(runs.every(({ state }) => state !== State.RUNNING)).toBe(true);
  });
  // The second of these begins only once the first has started what it would.
  const polls = poll.calls.length;
  await eventually(async () => {
    await service.advanceClock(6 * MINUTE);
    expect(poll.calls.length).toBeGreaterThanOrEqual(polls + 2);
  });
  const { runs } = await list();
  expect(runs).toHaveLength(count);
  const full = await Promise.all(runs.map(({ name }) => api(service).getRun({ name })));
  return new Map(full.map((run) => [run.title, run]));
}

/** Times far on either side of the moment the two flows start at (start.from in their files). */
const AFTER = { seconds: BigInt(Date.parse('2099-01-01T00:00:00Z') / 1000), nanos: 0 };
const BEFORE = { seconds: BigInt(Date.parse('2026-12-01T00:00:00Z') / 1000), nanos: 0 };

/** What Tasks was asked to make, as `title|description`. */
function fakeTasks(test: ServiceTestContext): () => string[] {
  const tasks = test.binding('TASKS');
  expectCall(tasks, { method: 'createInboxTask' }).willRepeatedly(
    reply({ task_id: 'task-1', subtask_ids: [], replayed: false }),
  );
  return () =>
    tasks.calls
      .map(({ input }) => input.args?.[0] as { title: string; description: string })
      .map(({ title, description }) => `${title}|${description}`)
      .toSorted();
}

serviceTest('makes one task for a changed page worth a look, and says why it left the others alone', async (test) => {
  fakeBackupCopies(test.binding('BACKUP_COPIES'));
  const sent = fakeTasks(test);
  const watch = test.mock('watch', WatchUiService);
  const { DIGEST, NONE } = Watch_NotifyPolicy;
  const pages = new Map(
    [
      { id: 'worth', displayName: '值得看的页面', intent: '价格', notifyPolicy: DIGEST },
      { id: 'dull', displayName: '不值得看的页面', intent: '价格', notifyPolicy: DIGEST },
      { id: 'plain', displayName: 'Shop.Example.test 价格', intent: '', notifyPolicy: DIGEST },
      { id: 'muted', displayName: '不提醒的页面', intent: '价格', notifyPolicy: NONE },
    ].map(({ id, ...page }) => [
      `watches/${id}`,
      { ...page, name: `watches/${id}`, uri: 'https://shop.example.test/item?id=7', state: Watch_State.ACTIVE },
    ]),
  );
  const change = ({ name, displayName }: { name: string; displayName: string }, id: string, resolveTime = AFTER) => ({
    name: `${name}/changes/${id}`,
    watchDisplayName: displayName,
    state: Change_State.CONFIRMED,
    resolveTime,
    summary: '合成摘要',
    beforeContext: ['合成旧文字'],
    afterContext: [name === 'watches/dull' ? '无关文字' : '合成新文字'],
    contextAvailable: true,
  });
  expectCall(watch.listChanges).willRepeatedly(
    reply({
      changes: [...pages.values()].flatMap((page) => [change(page, 'c2'), change(page, 'c1', BEFORE)]),
    }),
  );
  expectCall(watch.listWatches).willRepeatedly(reply({ watches: [...pages.values()] }));
  expectCall(watch.getWatch).willRepeatedly(reply(({ name }) => pages.get(name) ?? {}));
  expectCall(test.mock('model_router', ModelService).generate).willRepeatedly(
    reply((input) => ({
      name: 'requests/r-1',
      model: 'claude-haiku-5-5',
      output: JSON.stringify({
        decision: JSON.stringify(input, (_, value: unknown) => (typeof value === 'bigint' ? '' : value)).includes(
          '无关文字',
        )
          ? 'ignore'
          : 'notify',
        reason: '合成理由',
      }),
      usage: { available: true, inputTokens: 100, outputTokens: 40, estimatedCostMicrousd: 500 },
    })),
  );
  const service = await test.start();
  await waitReady(service);
  const runs = await endedRuns(service, watch.listChanges, 'page_changed', pages.size);

  const worth = runs.get('值得看的页面');
  expect(worth).toMatchObject({ state: State.DONE, uri: 'https://watch.ziyixi.science/watches/worth' });
  expect(worth?.steps.map(({ step }) => step)).toEqual(['page', 'policy', 'verdict', 'tell', 'notify']);
  expect(runs.get('不值得看的页面')).toMatchObject({ state: State.QUIET, line: '合成理由' });
  expect(runs.get('不提醒的页面')).toMatchObject({ state: State.QUIET, line: '这个网页设置为不提醒' });
  // Neither the page's words nor the model's, and no name that holds the watched host.
  expect(sent()).toEqual([
    '看一下 值得看的页面|https://watch.ziyixi.science/watches/worth',
    '看一下 监视 plain|https://watch.ziyixi.science/watches/plain',
  ]);
});

serviceTest('makes one task for each failure of a watch that began from the start time on', async (test) => {
  fakeBackupCopies(test.binding('BACKUP_COPIES'));
  const sent = fakeTasks(test);
  const watch = test.mock('watch', WatchUiService);
  const { DIGEST, NONE } = Watch_NotifyPolicy;
  const { ACTIVE, BROKEN } = Watch_State;
  const page = (
    id: string,
    displayName: string,
    notifyPolicy: Watch_NotifyPolicy = DIGEST,
    failureStartTime = AFTER,
    state: Watch_State = BROKEN,
  ) => ({
    name: `watches/${id}`,
    displayName,
    uri: 'https://shop.example.test/',
    state,
    notifyPolicy,
    health: { failureStartTime, consecutiveFailureCount: state === BROKEN ? 3 : 1 },
  });
  expectCall(watch.listChanges).willRepeatedly(reply({ changes: [] }));
  expectCall(watch.listWatches).willRepeatedly(
    reply({
      watches: [
        page('broken', '坏掉的页面'),
        page('muted', '不提醒的坏页面', NONE),
        page('earlier', '早就坏了的页面', DIGEST, BEFORE),
        page('fine', '只失败过一次的页面', DIGEST, AFTER, ACTIVE),
      ],
    }),
  );
  const service = await test.start();
  await waitReady(service);
  const runs = await endedRuns(service, watch.listWatches, 'page_broken', 1);
  expect(runs.get('坏掉的页面')).toMatchObject({ state: State.DONE });
  expect(sent()).toEqual(['检查网页监视 坏掉的页面|网页检查连续失败\n\nhttps://watch.ziyixi.science/watches/broken']);
});

serviceTest('tells Home when a run fails, naming the step failure', async (test) => {
  fakeBackupCopies(test.binding('BACKUP_COPIES'));
  fakeWatch(test);
  const books = test.mock('books', BooksUiService);
  expectCall(books.createBook).willRepeatedly(replyError('INVALID_ARGUMENT', 'BAD_REQUEST'));
  const service = await test.start();
  await waitReady(service);
  expect(await reported(service)).not.toContain('run_failed');
  const started = await api(service).startRun({
    parent: 'flows/paper',
    inputs: { link: PAPER_URL },
    requestId: '00000000-0000-4000-8000-000000000091',
  });
  await eventually(async () => {
    await service.advanceClock(MINUTE);
    expect((await api(service).getRun({ name: started.name })).state).toBe(State.FAILED);
  });
  expect(await reported(service)).toContain('run_failed');
  // The time tells Home whether a run failed after a repair, however many are counted (its card's proof_hours).
  const failed = async () => (await status(service)).signals.find(({ code }) => code === 'run_failed')?.metrics;
  const first = await failed();
  expect(first).toEqual({ count: 1, cause_bad_request: 1, last_failure_ms: expect.any(Number) as number });
  await api(service).retryRun({ name: started.name });
  await eventually(async () => {
    await service.advanceClock(MINUTE);
    expect((await api(service).getRun({ name: started.name })).state).toBe(State.FAILED);
  });
  const second = await failed();
  expect(second).toMatchObject({ count: 1, cause_bad_request: 1 });
  expect(second?.last_failure_ms).toBeGreaterThan(first?.last_failure_ms ?? Infinity);
});

serviceTest('tells Home when source polling keeps failing for two hours, until Watch answers again', async (test) => {
  fakeBackupCopies(test.binding('BACKUP_COPIES'));
  const watch = test.mock('watch', WatchUiService);
  expectCall(watch.listChanges).willRepeatedly(reply({ changes: [] }));
  expectCall(watch.listWatches).willRepeatedly(reply({ watches: [] }));
  const service = await test.start();
  await waitReady(service);
  await eventually(async () => {
    await service.advanceClock(MINUTE);
    expect(await reported(service)).not.toContain('start_stuck');
  });
  expectCall(watch.listChanges).willRepeatedly(fail('unavailable'));
  expectCall(watch.listWatches).willRepeatedly(fail('unavailable'));
  await service.advanceClock(2.5 * HOUR);
  await eventually(async () => {
    await service.advanceClock(MINUTE);
    expect(await reported(service)).toContain('start_stuck');
  });
  expect(await causes(service, 'start_stuck')).toContain('unavailable');
  expectCall(watch.listChanges).willRepeatedly(reply({ changes: [] }));
  expectCall(watch.listWatches).willRepeatedly(reply({ watches: [] }));
  await eventually(async () => {
    await service.advanceClock(6 * MINUTE);
    expect(await reported(service)).not.toContain('start_stuck');
  });
});

loginFaults('https://flows.ziyixi.science/', ({ binding }) => {
  expectCall(binding('SHELL')).willRepeatedly(reply([]));
});
statusFaults('flows', [], (test) => {
  fakeBackupCopies(test.binding('BACKUP_COPIES'));
  fakeWatch(test);
});
backupFaults({
  others: fakeWatch,
  async fill(service) {
    await waitReady(service);
    await api(service).pauseFlow({ name: 'flows/page_changed' });
  },
});
