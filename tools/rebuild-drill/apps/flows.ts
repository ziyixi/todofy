/** The small flows between the apps: the runs there were, so that nothing they did is done again. */
import { FlowsUiService } from '@ziyixi/proto/flows/ui/v1/flows_ui_service_pb';
import { Run_State as State } from '@ziyixi/proto/flows/ui/v1/run_pb';
import { expect } from 'vitest';
import { statusOf, taken, type AppRebuild } from '../src/account.ts';
import type { Cloud } from '../src/cloud.ts';

const MINUTE = 60_000;
/** A site that has no such file: the book does not come, and the run ends with a task that says so. */
const SITE = 'https://papers.example.net';
const LINK = `${SITE}/invented-paper.pdf`;
/** The link is sent twice within minutes: the second request is answered with the run of the first. */
const [REQUEST, AGAIN] = [crypto.randomUUID(), crypto.randomUUID()];

const page = (account: Cloud) => account.client('flows', FlowsUiService);
const send = (account: Cloud, requestId = REQUEST) =>
  page(account).startRun({ parent: 'flows/paper', inputs: { link: LINK }, requestId });
/** Every run with its steps, oldest first. */
async function runs(account: Cloud) {
  const { runs: all } = await page(account).listRuns({ parent: 'flows/-', pageSize: 100 });
  return Promise.all(all.map(({ name }) => page(account).getRun({ name })));
}
/** The tasks the paper flow made in Tasks. */
const tasks = (account: Cloud) => account.sql('tasks', 'SELECT id FROM tasks WHERE title LIKE ?', `%${LINK}%`);
const broken = async (account: Cloud) =>
  (await page(account).listFlows({})).flows.find(({ name }) => name === 'flows/page_broken');

let before: Awaited<ReturnType<typeof runs>> = [];

export const flows: AppRebuild = {
  name: 'flows',
  namespace: 'flows-copies',
  outside: { [SITE]: () => Promise.resolve(new Response('no such paper', { status: 404 })) },
  async fill(account) {
    await taken(account, () => page(account).listFlows({}));
    const { name } = await send(account);
    const ended = async () => (await page(account).getRun({ name })).state === State.DONE;
    await account.until('the run of a link', ended, 10 * MINUTE);
    expect((await send(account, AGAIN)).name).toBe(name);
    expect(await tasks(account)).toHaveLength(1);
    await page(account).pauseFlow({ name: 'flows/page_broken' });
  },
  async beforeSnapshot(account) {
    // Beside the paper: each change Watch had told of when the copy was made has its run.
    before = await runs(account);
    expect(before.every(({ state }) => state !== State.RUNNING)).toBe(true);
  },
  // An assistant sends a link before Dropbox is connected. Taken, it would be all this app ever knew.
  async early(account) {
    await expect(send(account)).rejects.toMatchObject({ status: { httpStatus: 503, reason: 'RESTORE_RUNNING' } });
  },
  restored: async (account) => {
    const { modes } = await statusOf(account, 'flows');
    return modes['maintenance'] === false && (await runs(account)).length > 0;
  },
  async works(account) {
    // It has polled for hours by now, and Watch lists the changes it had before: none of them runs again.
    expect(await runs(account)).toEqual(before);
    expect(await broken(account)).toMatchObject({ paused: true });
    // The same request gets the same answer, hours after the first too, and no second task.
    const { name, state } = await send(account);
    expect(state).toBe(State.DONE);
    expect((await send(account, AGAIN)).name).toBe(name);
    await account.advance(MINUTE);
    expect(await tasks(account)).toHaveLength(1);
  },
  lost: (_, copied) => ({
    'FlowsState flows': {
      why: 'each account polls by itself, and what happened before the restore is not told again',
      columns: ['last_answer', 'next_poll', 'error', 'window'],
      // A change between the copies of Flows and Watch has no run here, and must not get one.
      came: (row) => Number(row['window']) > copied.getTime(),
    },
  }),
  async afterSnapshot(account) {
    await page(account).resumeFlow({ name: 'flows/page_broken' });
    const from = account.now;
    await account.until(
      'the next poll',
      async () => Number((await broken(account))?.start?.lastAnswerTime?.seconds ?? 0) * 1000 > from,
      10 * MINUTE,
    );
    expect(await runs(account)).toHaveLength(before.length);
  },
};
