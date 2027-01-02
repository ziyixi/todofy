/**
 * The weekly reset of Committed moved once (src/commitment-reset.ts) over workerd's real D1, with an injected clock:
 * what every read and write of a commitment then answers, and GTD's membership. Synthetic rows only.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { create } from '@ziyixi/proto/protobuf';
import { fromWire } from '@ziyixi/proto/wire-json';
import {
  CompleteTaskRequestSchema,
  CreateTaskRequestSchema,
  GetPlanRequestSchema,
  ListTasksRequestSchema,
  UpdateCommitmentResetRequestSchema,
  UpdateTaskRequestSchema,
} from '@ziyixi/proto/tasks/ui/v1/tasks_ui_service_pb';
import type { Task } from '@ziyixi/proto/tasks/ui/v1/task_pb';
import { addDays } from '@ziyixi/task-dates';
import { KEPT_WEEK, RECORD_HELD, updateCommitmentReset } from '../../src/commitment-reset.ts';
import { getPlan } from '../../src/plan.ts';
import { commitmentWeek, moveReset, nextReset, planningWeekId } from '../../src/planning.ts';
import { listTasks } from '../../src/task-read.ts';
import { completeTask, createTask, updateTask } from '../../src/task-write.ts';
import { startHarness, type Harness } from './harness.ts';

const ZONE = 'America/Los_Angeles';
/** Noon in the account zone of a day. The week 2030-04-15 is Sunday 2030-04-14 to Saturday 2030-04-20. */
const at = (day: string) => Date.parse(`${day}T19:00:00Z`);
const FRIDAY = '2030-04-19';
const SUNDAY = '2030-04-21';
const NEXT_SUNDAY = '2030-04-28';

let harness: Harness;
beforeAll(async () => {
  harness = await startHarness();
});
afterAll(async () => {
  await harness.dispose();
});
beforeEach(async () => {
  for (const table of ['commitment_reset', 'gtd_week_commitments', 'requests', 'tasks'])
    await harness.db.prepare(`DELETE FROM ${table}`).run();
});

const plan = (day: string) => getPlan(harness.db, create(GetPlanRequestSchema, { name: 'plan' }), ZONE, at(day));
const move = (day: string, etag: string, today: string) =>
  updateCommitmentReset(
    harness.db,
    fromWire(UpdateCommitmentResetRequestSchema, {
      commitment_reset: { name: 'commitmentReset', reset_date: day },
      etag,
    }).message,
    ZONE,
    at(today),
  );
const commit = (title: string, day: string) =>
  createTask(
    harness.db,
    fromWire(CreateTaskRequestSchema, { task: { title, stage: 'committed' }, request_id: randomUUID() }).message,
    at(day),
    ZONE,
  );
const edit = (task: Task, change: Record<string, unknown>, day: string) =>
  updateTask(
    harness.db,
    fromWire(UpdateTaskRequestSchema, {
      task: { name: task.name, ...change },
      etag: task.etag,
      update_mask: Object.keys(change).join(','),
      request_id: randomUUID(),
    }).message,
    at(day),
    ZONE,
  );
const complete = ({ name, etag }: Task, day: string) =>
  completeTask(harness.db, create(CompleteTaskRequestSchema, { name, etag, requestId: randomUUID() }), at(day), ZONE);
async function stages(day: string): Promise<Record<string, string>> {
  const list = await listTasks(harness.db, create(ListTasksRequestSchema, { view: 'all' }), ZONE, at(day));
  return Object.fromEntries(list.tasks.map((task) => [task.title, task.stage]));
}
async function weeks(id: string) {
  const rows = await harness.db
    .prepare('SELECT week_start FROM gtd_week_commitments WHERE task_id=? ORDER BY week_start')
    .bind(id)
    .all<{ week_start: string }>();
  return rows.results.map((row) => row.week_start);
}

test('Plan says when Committed resets: every Sunday until the owner moves one', async () => {
  expect((await plan(FRIDAY)).commitmentReset).toMatchObject({
    name: 'commitmentReset',
    resetDate: SUNDAY,
    usualDate: SUNDAY,
    etag: '',
  });
  expect((await plan(SUNDAY)).commitmentReset?.resetDate).toBe(NEXT_SUNDAY);
});

test('a reset moved a week later keeps the commitments until then, and Sundays go on after it', async () => {
  const friday = await commit('Chosen on Friday', FRIDAY);
  const moved = await move(NEXT_SUNDAY, '', FRIDAY);
  expect(moved).toMatchObject({ resetDate: NEXT_SUNDAY, usualDate: SUNDAY, etag: '1' });
  await commit('Chosen on Monday', '2030-04-22');
  await commit('Chosen the day before', '2030-04-27');
  const all = {
    'Chosen on Friday': 'committed',
    'Chosen on Monday': 'committed',
    'Chosen the day before': 'committed',
  };
  expect(await stages('2030-04-27')).toEqual(all);
  const saturday = await plan('2030-04-27');
  expect(saturday.nextWeekTaskIds).toHaveLength(1);
  // The coming Sunday is this one again; it only was moved over the last.
  expect(saturday.commitmentReset).toMatchObject({ resetDate: NEXT_SUNDAY, usualDate: NEXT_SUNDAY });
  expect(await stages(NEXT_SUNDAY)).toEqual({
    'Chosen on Friday': 'weekly',
    'Chosen on Monday': 'weekly',
    'Chosen the day before': 'committed',
  });
  expect((await plan(NEXT_SUNDAY)).commitmentReset).toMatchObject({ resetDate: '2030-05-05', usualDate: '2030-05-05' });
  expect((await stages('2030-05-05'))['Chosen the day before']).toBe('weekly');
  // An edit while it is held keeps it committed, and GTD counts it in both weeks.
  const edited = await edit(friday, { area: 'work' }, '2030-04-23');
  expect(edited.stage).toBe('committed');
  expect(await weeks(friday.id)).toEqual(['2030-04-15', '2030-04-22']);
});

test('a reset moved earlier ends the week then; what is chosen after it stays over Sunday', async () => {
  await commit('Chosen on Tuesday', '2030-04-16');
  await move('2030-04-18', '', '2030-04-16');
  await commit('Chosen the day before', '2030-04-17');
  expect(await stages('2030-04-17')).toEqual({
    'Chosen on Tuesday': 'committed',
    'Chosen the day before': 'committed',
  });
  await commit('Chosen after it', FRIDAY);
  const after = { 'Chosen on Tuesday': 'weekly', 'Chosen the day before': 'committed', 'Chosen after it': 'committed' };
  for (const day of [FRIDAY, SUNDAY, '2030-04-27']) expect(await stages(day), day).toEqual(after);
  expect((await plan(FRIDAY)).commitmentReset).toMatchObject({ resetDate: NEXT_SUNDAY, usualDate: NEXT_SUNDAY });
  expect((await stages(NEXT_SUNDAY))['Chosen after it']).toBe('weekly');
});

test('a move can be moved again or taken back, and the saved day replays', async () => {
  await commit('Chosen on Friday', FRIDAY);
  await move('2030-04-24', '', FRIDAY);
  const again = await move('2030-04-30', '1', '2030-04-22');
  expect(again).toMatchObject({ resetDate: '2030-04-30', usualDate: NEXT_SUNDAY, etag: '2' });
  expect(await stages('2030-04-29')).toEqual({ 'Chosen on Friday': 'committed' });
  expect(await stages('2030-04-30')).toEqual({ 'Chosen on Friday': 'weekly' });
  expect(await move('2030-04-30', 'stale', '2030-04-22')).toMatchObject({ etag: '2' });
  await expect(move('2030-04-25', '1', '2030-04-22')).rejects.toMatchObject({ reason: 'ETAG_MISMATCH' });
  const back = await move(NEXT_SUNDAY, '2', '2030-04-22');
  expect(back).toMatchObject({ resetDate: NEXT_SUNDAY, usualDate: NEXT_SUNDAY });
});

test('the next reset is a real day from tomorrow to four weeks ahead', async () => {
  for (const day of ['2030-04-18', FRIDAY, '2030-05-18'])
    await expect(move(day, '', FRIDAY), day).rejects.toMatchObject({ reason: 'PRECONDITION_FAILED' });
  await expect(move('2030-02-30', '', FRIDAY)).rejects.toMatchObject({ reason: 'BAD_REQUEST' });
  await expect(move('2030-05-17', '', FRIDAY)).resolves.toMatchObject({ resetDate: '2030-05-17' });
});

const collect = (day: string) => harness.db.prepare(RECORD_HELD).bind(planningWeekId(day), day, at(day)).run();
async function collectDays(from: string, to: string) {
  for (let day = from; day <= to; day = addDays(day, 1)) await collect(day);
}

test('a choice kept over one reset is not shown as kept over a later one', async () => {
  const saturday = '2030-04-20';
  const task = await commit('Chosen on Saturday', saturday);
  expect((await plan(saturday)).nextWeekTaskIds).toEqual([task.id]);
  await move(NEXT_SUNDAY, '', saturday);
  for (const day of [saturday, '2030-04-27']) expect((await plan(day)).nextWeekTaskIds, day).toEqual([]);
  // The last day before the moved reset offers it again, and then it stays.
  await edit(task, { stage: 'committed' }, '2030-04-27');
  expect((await plan('2030-04-27')).nextWeekTaskIds).toEqual([task.id]);
  expect(await stages(NEXT_SUNDAY)).toEqual({ 'Chosen on Saturday': 'committed' });
  // Taken back to its Sunday, a move leaves Saturday's choice kept.
  const other = await commit('Chosen on the next Saturday', '2030-05-04');
  const { etag } = await move('2030-05-12', '1', '2030-05-04');
  await move('2030-05-05', etag, '2030-05-04');
  expect((await plan('2030-05-04')).nextWeekTaskIds).toEqual([other.id]);
});

test('what was chosen before the reset was moved to tomorrow goes back unless it is kept', async () => {
  await commit('Chosen before the move', FRIDAY);
  const kept = await commit('Kept after the move', FRIDAY);
  await move('2030-04-20', '', FRIDAY);
  expect((await plan(FRIDAY)).nextWeekTaskIds).toEqual([]);
  await edit(kept, { stage: 'committed' }, FRIDAY);
  expect((await plan(FRIDAY)).nextWeekTaskIds).toEqual([kept.id]);
  expect(await stages('2030-04-20')).toEqual({
    'Chosen before the move': 'weekly',
    'Kept after the move': 'committed',
  });
});

test('after an early reset the next one is moved from, and back to, the Sunday it is on', async () => {
  const tuesday = '2030-04-16';
  await move('2030-04-18', '', tuesday);
  await commit('Chosen after it', FRIDAY);
  const again = await move('2030-04-24', '1', FRIDAY);
  expect(again).toMatchObject({ resetDate: '2030-04-24', usualDate: NEXT_SUNDAY });
  expect(await move(again.usualDate, '2', FRIDAY)).toMatchObject({ resetDate: NEXT_SUNDAY, usualDate: NEXT_SUNDAY });
  expect(await stages('2030-04-27')).toEqual({ 'Chosen after it': 'committed' });
  expect(await stages(NEXT_SUNDAY)).toEqual({ 'Chosen after it': 'weekly' });
});

test('GTD counts a commitment in every calendar week an early or late reset holds it in, until it is done', async () => {
  await move('2030-04-16', '', '2030-04-15');
  const open = await commit('Still open', '2030-04-17');
  const done = await commit('Done on Thursday', '2030-04-17');
  const finished = await complete(done, '2030-04-18');
  await collectDays('2030-04-18', '2030-04-23');
  expect(await weeks(open.id)).toEqual(['2030-04-15', '2030-04-22']);
  // Its later edit is no commitment of that week.
  await edit(finished, { area: 'work' }, '2030-04-23');
  expect(await weeks(done.id)).toEqual(['2030-04-15']);
});

test('GTD counts a Saturday choice in no week that never saw it, also after two early resets', async () => {
  await move('2030-04-18', '', '2030-04-16');
  await move('2030-04-20', '1', FRIDAY);
  const task = await commit('Chosen on Saturday', '2030-04-20');
  await collectDays('2030-04-21', '2030-04-22');
  await complete(task, '2030-04-22');
  await collectDays('2030-04-23', '2030-04-30');
  expect(await weeks(task.id)).toEqual(['2030-04-15', '2030-04-22']);
});

test('GTD counts one kept for a reset that was then moved back, and no later week for a Saturday edit', async () => {
  await move('2030-04-16', '', '2030-04-15');
  await move('2030-04-17', '1', '2030-04-16');
  const kept = await commit('Kept on Tuesday', '2030-04-16');
  await move(NEXT_SUNDAY, '2', '2030-04-16');
  const edited = await edit(await commit('Chosen on Friday', FRIDAY), { area: 'work' }, '2030-04-20');
  await complete(edited, '2030-04-20');
  await collectDays('2030-04-17', '2030-04-25');
  expect(await weeks(kept.id)).toEqual(['2030-04-15', '2030-04-22']);
  expect(await weeks(edited.id)).toEqual(['2030-04-15']);
});

test('a move can be taken back however far early resets have put its Sunday', async () => {
  let etag = '';
  for (const day of ['2030-04-16', '2030-04-17', '2030-04-18', '2030-04-19', '2030-04-20'])
    etag = (await move(day, etag, addDays(day, -1))).etag;
  const back = await move('2030-05-19', etag, FRIDAY);
  expect(back).toMatchObject({ resetDate: '2030-05-19', usualDate: '2030-05-19' });
  await expect(move('2030-05-18', back.etag, FRIDAY)).rejects.toMatchObject({ reason: 'PRECONDITION_FAILED' });
});

test('GTD counts a Saturday choice in the later weeks a far reset holds it over', async () => {
  const saturday = '2030-04-20';
  const task = await commit('Chosen on Saturday', saturday);
  await move('2030-05-08', '', saturday);
  await collectDays(saturday, '2030-05-09');
  expect(await weeks(task.id)).toEqual(['2030-04-22', '2030-04-29', '2030-05-06']);
});

test('the daily count records the untouched commitments a moved reset holds over a new week', async () => {
  const held = await commit('Chosen on Friday', FRIDAY);
  await collect(SUNDAY);
  expect(await weeks(held.id)).toEqual(['2030-04-15']);
  await move('2030-04-24', '', FRIDAY);
  await collect('2030-04-20');
  expect(await weeks(held.id)).toEqual(['2030-04-15']);
  await collect(SUNDAY);
  await collect('2030-04-23');
  expect(await weeks(held.id)).toEqual(['2030-04-15', '2030-04-22']);
});

test('the week GetPlan compares in SQL is the one that the next reset begins', async () => {
  for (const day of ['2030-04-17', SUNDAY, '2030-04-24', NEXT_SUNDAY, '2030-05-02']) {
    await harness.db.prepare('DELETE FROM commitment_reset').run();
    const { held, on, next } = moveReset('2030-04-16', '', day);
    await move(day, '', '2030-04-16');
    for (let today = '2030-04-16'; today < '2030-05-12'; today = addDays(today, 1)) {
      const week = planningWeekId(today);
      const read = await harness.db.prepare(`SELECT ${KEPT_WEEK} AS week`).bind(today, week, week).first('week');
      const moved = held + on + next;
      expect(read, `${day} on ${today}`).toBe(commitmentWeek(nextReset(today, moved), moved));
    }
  }
});

test('the page moves it over HTTP with the shown etag', async () => {
  const now = new Date();
  const day = addDays(now.toISOString().slice(0, 10), 9);
  const response = await harness.mutate('PATCH', '/api/tasks/v1/commitmentReset?update_mask=reset_date&etag=', {
    reset_date: day,
  });
  expect(response.status, await response.clone().text()).toBe(200);
  expect(await response.json()).toMatchObject({ name: 'commitmentReset', reset_date: day, etag: '1' });
});
