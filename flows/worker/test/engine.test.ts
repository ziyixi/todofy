/** The two Watch flows over a fake Watch and Tasks: what counts from their start time on, and what is held back. */
import { create, type MessageInitShape } from '@ziyixi/proto/protobuf';
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import { Change_State, ChangeSchema } from '@ziyixi/proto/watch/ui/v1/change_pb';
import { Watch_NotifyPolicy, Watch_PauseReason, Watch_State, WatchSchema } from '@ziyixi/proto/watch/ui/v1/watch_pb';
import { ListChangesResponseSchema, ListWatchesResponseSchema } from '@ziyixi/proto/watch/ui/v1/watch_ui_service_pb';
import { toWire } from '@ziyixi/proto/wire-json';
import { beforeEach, expect, it, vi } from 'vitest';
import type { Definition } from '../src/definitions.ts';
import { PLAN_BY_ID, pollDueFlows, stepDueRuns } from '../src/engine.ts';
import type { Env } from '../src/env.ts';
import { DAY, type Store } from '../src/store.ts';
import { emptyStore } from './memory-store.ts';

// The checked-in files with a start time of the test's own, and the change flow once more on trial.
vi.mock('../src/definitions.json', async (original) => {
  const { default: rows } = await original<{ default: { id: string; text: string; parsed: Definition }[] }>();
  const at = (row: (typeof rows)[number], from: string | undefined) => {
    const { from: _, ...start } = row.parsed.start;
    return { ...row, parsed: { ...row.parsed, start: from === undefined ? start : { ...start, from } } };
  };
  const trial = rows
    .filter(({ id }) => id === 'page_changed')
    .map((row) => ({ ...row, id: 'trial', parsed: { ...at(row, undefined).parsed, flow: 'trial', trial: true } }));
  return {
    default: [...rows.map((row) => (row.parsed.start.from ? at(row, '2027-01-10T00:00:00Z') : row)), ...trial],
  };
});

const T = Date.parse('2027-01-10T00:00:00Z');
const MINUTE = 60_000;
let store: Store;
beforeEach(() => {
  store = emptyStore();
});

const change = (id: string, resolved: number): MessageInitShape<typeof ChangeSchema> => ({
  name: `watches/page/changes/${id}`,
  state: Change_State.CONFIRMED,
  summary: '合成摘要',
  resolveTime: timestampFromMs(resolved),
});
const page = (
  id: string,
  failed?: number,
  failures = 3,
  state: Watch_State = failed === undefined ? Watch_State.ACTIVE : Watch_State.BROKEN,
): MessageInitShape<typeof WatchSchema> => ({
  name: `watches/${id}`,
  displayName: `页面 ${id}`,
  uri: 'https://shop.example.test/',
  notifyPolicy: Watch_NotifyPolicy.DIGEST,
  state,
  ...(state === Watch_State.PAUSED ? { pauseReason: Watch_PauseReason.BROKEN_TOO_LONG } : {}),
  ...(failed === undefined
    ? {}
    : { health: { failureStartTime: timestampFromMs(failed), consecutiveFailureCount: failures } }),
});

/** Runs the flows for a while; the titles and descriptions of the tasks they made. */
async function tasksOf(
  answers: { changes?: ReturnType<typeof change>[]; watches?: ReturnType<typeof page>[] },
  now: number,
) {
  const sent: string[] = [];
  const answer = ({ pathname: path, searchParams }: URL) => {
    if (path.endsWith('/changes')) {
      const from = Number(searchParams.get('page_token') ?? 0);
      const all = answers.changes ?? [];
      return toWire(
        ListChangesResponseSchema,
        create(ListChangesResponseSchema, {
          changes: all.slice(from, from + 50),
          nextPageToken: from + 50 < all.length ? String(from + 50) : '',
        }),
      );
    }
    if (path.endsWith('/watches'))
      return toWire(ListWatchesResponseSchema, create(ListWatchesResponseSchema, { watches: answers.watches ?? [] }));
    return toWire(WatchSchema, create(WatchSchema, page('page')));
  };
  const env = {
    WATCH: { fetch: (request: Request) => Promise.resolve(Response.json(answer(new URL(request.url)))) },
    TASKS: {
      createInboxTask: ({ title, description }: { title: string; description: string }) => {
        sent.push(`${title}|${description}`);
        return Promise.resolve({ task_id: `t${String(sent.length)}`, subtask_ids: [], replayed: false });
      },
    },
  } as unknown as Env;
  for (let turn = 0; turn < 8; turn++) {
    await pollDueFlows(store, (fn) => fn(), env, now + turn * MINUTE);
    await stepDueRuns(store, (fn) => fn(), env, now + turn * MINUTE);
  }
  return sent;
}

it('makes one task for a change confirmed from the start time on, and none for an earlier one', async () => {
  const changes = [change('before', T - 1), change('after', T)];
  expect(await tasksOf({ changes }, T + MINUTE)).toEqual([
    '看一下 页面 page|https://watch.ziyixi.science/watches/page',
  ]);
  expect(await tasksOf({ changes }, T + DAY)).toEqual([]);
});

it('makes one task for a failure that began from the start time on, and none for an earlier one', async () => {
  const watches = [page('old', T - 1), page('new', T), page('fine')];
  expect(await tasksOf({ watches }, T + 3 * DAY)).toEqual([
    '检查网页监视 页面 new|网页检查连续失败\n\nhttps://watch.ziyixi.science/watches/new',
  ]);
});

it('makes no task for a watch still paused for old failures once its page has answered again', async () => {
  const { PAUSED } = Watch_State;
  const watches = [page('back', undefined, 0, PAUSED), page('once', T + 1, 1, PAUSED)];
  expect(await tasksOf({ watches }, T + DAY)).toEqual([]);
});

it('reads every page of unread changes, and starts nothing again for one older than the runs it keeps', async () => {
  const many = Array.from({ length: 120 }, (_, n) => ({ ...change(`c${String(n)}`, T + n), shadow: n !== 119 }));
  expect(await tasksOf({ changes: many }, T + MINUTE)).toHaveLength(1);
  expect(await tasksOf({ changes: [change('forgotten', T)] }, T + 401 * DAY)).toEqual([]);
});

it('keeps the runs of a flow on trial, and sends nothing', async () => {
  expect(await tasksOf({ changes: [change('before', T - 1)] }, T)).toEqual([]);
  expect(store.listRuns({ flow: 'trial', limit: 5 })).toMatchObject([
    { state: 'quiet', line: '试运行：走到了「建任务」，没有真的去做' },
  ]);
});

it('after a restore, tells no earlier change again, but a failure that may not have been told', async () => {
  store.savePoll('page_changed', { nextPoll: 0, error: '' });
  store.savePoll('page_broken', { nextPoll: 0, error: '' });
  store.afterRestore(T + 3 * DAY);
  const answers = { changes: [change('c', T + 3 * DAY - 1)], watches: [page('p', T + 2 * DAY)] };
  expect(await tasksOf(answers, T + 4 * DAY)).toEqual([
    '检查网页监视 页面 p|网页检查连续失败\n\nhttps://watch.ziyixi.science/watches/p',
  ]);
});

it('does not send what a run of the trial had left to do', async () => {
  const changes = [change('late', T - MINUTE)];
  const plan = PLAN_BY_ID.get('page_changed');
  if (!plan) throw new Error('setup');
  const item = { name: 'watches/page/changes/late', resolve_time: T - MINUTE, context_available: false };
  store.start(plan, { id: 'left', subject: item.name, inputs: {}, item, origin: 'flow', now: T - 1, title: '' });
  expect(await tasksOf({ changes }, T)).toEqual([]);
  expect(store.find('left')).toMatchObject({ state: 'quiet', line: '试运行：走到了「建任务」，没有真的去做' });
});
