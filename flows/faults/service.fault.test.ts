/**
 * flows while Books, Watch, Tasks, Model Router, R2, Storage or Access fail: the production bundle and FlowsState
 * Durable Object over simulated time. Every URL, book and page text is synthetic.
 */
import { BooksUiService } from '@ziyixi/proto/books/ui/v1/books_ui_service_pb';
import { Book_State } from '@ziyixi/proto/books/ui/v1/library_pb';
import { FlowsUiService } from '@ziyixi/proto/flows/ui/v1/flows_ui_service_pb';
import { Run_State as State, RunStep_State as StepState } from '@ziyixi/proto/flows/ui/v1/run_pb';
import { ModelService } from '@ziyixi/proto/modelrouter/inference/v1/inference_pb';
import { WatchUiService } from '@ziyixi/proto/watch/ui/v1/watch_ui_service_pb';
import {
  blackhole,
  eventually,
  expect,
  expectCall,
  fail,
  reply,
  serviceTest,
  waitFor,
  type RunningService,
  type ServiceTestContext,
} from '@ziyixi/service-test';
import { backupFaults } from '@ziyixi/service-test/backup';
import { loginFaults } from '@ziyixi/service-test/login';
import { status, statusFaults } from '@ziyixi/service-test/status';
import { fakeBackupCopies } from '@ziyixi/service-test/storage';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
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
  expect((await status(service)).signals).toMatchObject([{ code: 'access_not_configured' }]);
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
