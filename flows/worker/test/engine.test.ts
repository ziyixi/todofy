/** The two Watch flows as they are after the cutover: `start.from` instead of `trial`, over a fake Watch and Tasks. */
import { create, type MessageInitShape } from '@ziyixi/proto/protobuf';
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import { Change_State, ChangeSchema } from '@ziyixi/proto/watch/ui/v1/change_pb';
import { Watch_NotifyPolicy, Watch_State, WatchSchema } from '@ziyixi/proto/watch/ui/v1/watch_pb';
import { ListChangesResponseSchema, ListWatchesResponseSchema } from '@ziyixi/proto/watch/ui/v1/watch_ui_service_pb';
import { toWire } from '@ziyixi/proto/wire-json';
import { beforeEach, expect, it, vi } from 'vitest';
import type { Definition } from '../src/definitions.ts';
import { PLAN_BY_ID, pollDueFlows, stepDueRuns } from '../src/engine.ts';
import type { Env } from '../src/env.ts';
import { DAY, type Store } from '../src/store.ts';
import { emptyStore } from './memory-store.ts';

vi.mock('../src/definitions.json', async (original) => {
  const { default: rows } = await original<{ default: { id: string; text: string; parsed: Definition }[] }>();
  return {
    default: rows.map((row) => {
      const { trial, ...parsed } = structuredClone(row.parsed);
      return trial ? { ...row, parsed: { ...parsed, start: { ...parsed.start, from: '2027-01-10T00:00:00Z' } } } : row;
    }),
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
const page = (id: string, failed?: number): MessageInitShape<typeof WatchSchema> => ({
  name: `watches/${id}`,
  displayName: `页面 ${id}`,
  uri: 'https://shop.example.test/',
  notifyPolicy: Watch_NotifyPolicy.DIGEST,
  state: failed === undefined ? Watch_State.ACTIVE : Watch_State.BROKEN,
  ...(failed === undefined ? {} : { health: { failureStartTime: timestampFromMs(failed) } }),
});

/** Runs the flows for a while; the titles and descriptions of the tasks they made. */
async function tasksOf(
  answers: { changes?: ReturnType<typeof change>[]; watches?: ReturnType<typeof page>[] },
  now: number,
) {
  const sent: string[] = [];
  const answer = (path: string) => {
    if (path.endsWith('/changes'))
      return toWire(ListChangesResponseSchema, create(ListChangesResponseSchema, { changes: answers.changes ?? [] }));
    if (path.endsWith('/watches'))
      return toWire(ListWatchesResponseSchema, create(ListWatchesResponseSchema, { watches: answers.watches ?? [] }));
    return toWire(WatchSchema, create(WatchSchema, page('page')));
  };
  const env = {
    WATCH: { fetch: (request: Request) => Promise.resolve(Response.json(answer(new URL(request.url).pathname))) },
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

it('reports no change and no failure from before a restore again', async () => {
  store.savePoll('page_changed', { nextPoll: 0, error: '' });
  store.savePoll('page_broken', { nextPoll: 0, error: '' });
  store.afterRestore(T + DAY);
  expect(await tasksOf({ changes: [change('c', T + 1)], watches: [page('p', T + 1)] }, T + DAY)).toEqual([]);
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
