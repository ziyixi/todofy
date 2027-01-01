/**
 * The weekly reset of Committed moved once (src/commitment-reset.ts) over workerd's real D1, with an injected clock:
 * what every read and write of a commitment then answers, and GTD's membership. Synthetic rows only.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { create } from '@ziyixi/proto/protobuf';
import { fromWire } from '@ziyixi/proto/wire-json';
import {
  CreateTaskRequestSchema,
  GetPlanRequestSchema,
  ListTasksRequestSchema,
  UpdateCommitmentResetRequestSchema,
  UpdateTaskRequestSchema,
} from '@ziyixi/proto/tasks/ui/v1/tasks_ui_service_pb';
import { addDays } from '@ziyixi/task-dates';
import { COMMITMENT_WEEK, RECORD_HELD, updateCommitmentReset } from '../../src/commitment-reset.ts';
import { getPlan } from '../../src/plan.ts';
import { commitmentWeek, moveReset, planningWeekId } from '../../src/planning.ts';
import { listTasks } from '../../src/task-read.ts';
import { createTask, updateTask } from '../../src/task-write.ts';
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
      commitment_reset: { name: 'plan/commitmentReset', reset_date: day },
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
    name: 'plan/commitmentReset',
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
  const edited = await updateTask(
    harness.db,
    fromWire(UpdateTaskRequestSchema, {
      task: { name: friday.name, area: 'work' },
      etag: friday.etag,
      update_mask: 'area',
      request_id: randomUUID(),
    }).message,
    at('2030-04-23'),
    ZONE,
  );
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

test('the daily count records the untouched commitments a moved reset holds over a new week', async () => {
  const held = await commit('Chosen on Friday', FRIDAY);
  const collect = (day: string) => harness.db.prepare(RECORD_HELD).bind(planningWeekId(day), day, at(day)).run();
  await collect(SUNDAY);
  expect(await weeks(held.id)).toEqual(['2030-04-15']);
  await move('2030-04-24', '', FRIDAY);
  await collect('2030-04-20');
  expect(await weeks(held.id)).toEqual(['2030-04-15']);
  await collect(SUNDAY);
  await collect('2030-04-23');
  expect(await weeks(held.id)).toEqual(['2030-04-15', '2030-04-22']);
});

test('the week GetPlan compares in SQL is the one every task is read with', async () => {
  for (const day of ['2030-04-17', SUNDAY, '2030-04-24', NEXT_SUNDAY, '2030-05-02']) {
    await harness.db.prepare('DELETE FROM commitment_reset').run();
    const { held, on, next } = moveReset('2030-04-16', '', day);
    await move(day, '', '2030-04-16');
    for (let today = '2030-04-16'; today < '2030-05-12'; today = addDays(today, 1)) {
      const week = planningWeekId(today);
      const read = await harness.db.prepare(`SELECT ${COMMITMENT_WEEK} AS week`).bind(today, week, week).first('week');
      expect(read, `${day} on ${today}`).toBe(commitmentWeek(today, held + on + next));
    }
  }
});

test('the page moves it over HTTP with the shown etag', async () => {
  const now = new Date();
  const day = addDays(now.toISOString().slice(0, 10), 9);
  const response = await harness.mutate('PATCH', '/api/tasks/v1/plan/commitmentReset?update_mask=reset_date&etag=', {
    reset_date: day,
  });
  expect(response.status, await response.clone().text()).toBe(200);
  expect(await response.json()).toMatchObject({ name: 'plan/commitmentReset', reset_date: day, etag: '1' });
});
