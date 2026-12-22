import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { create } from '@ziyixi/proto/protobuf';
import { TaskSchema } from '@ziyixi/proto/tasks/ui/v1/task_pb';
import { dueToday } from '@ziyixi/planning-ui/today';
import { api, type Task } from './api';
import { ALREADY_TODAY, pickToday, plannedNotice, planToday, type TodayPick } from './task-today';

interface TodayFixture {
  today: string;
  pick: {
    name: string;
    task: { id: string; kind: string; flags: string[] };
    steps: { id: string; kind: string; completed: boolean }[];
    days: { day: string; taskIds: string[]; doneTaskIds: string[] }[];
    expect: TodayPick | null;
  }[];
  notice: { planned: string; plannedStep: { title: string; expect: string }; already: string };
  due: {
    tasks: { id: string; kind: 'task' | 'step'; parentId: string; due: string; priority: number }[];
    expect: string[];
  };
}
// The Mac app's TodayPlanTests runs the same cases.
const cases = JSON.parse(
  readFileSync(join(import.meta.dirname, '../../parity/fixtures/today.json'), 'utf8'),
) as TodayFixture;

afterEach(() => {
  vi.restoreAllMocks();
});

it.each(cases.pick)('$name', ({ task, steps, days, expect: picked }) => {
  const { flags: planningFlags, ...rest } = task;
  expect(pickToday({ ...rest, planningFlags }, steps, days, cases.today) ?? null).toEqual(picked);
});

it('names a step chosen for its task', () => {
  expect(plannedNotice()).toBe(cases.notice.planned);
  expect(plannedNotice(cases.notice.plannedStep.title)).toBe(cases.notice.plannedStep.expect);
  expect(ALREADY_TODAY).toBe(cases.notice.already);
});

it("offers today's due tasks by priority, and a step only without its task", () => {
  // Plan's priority order is the reverse of a task's: 4 is P1.
  const tasks = cases.due.tasks.map((task) => ({ ...task, priority: 5 - task.priority }));
  expect(dueToday(tasks, cases.today).map((task) => task.id)).toEqual(cases.due.expect);
});

const task = create(TaskSchema, { id: 'one', name: 'tasks/one', etag: '1', kind: 'task', planningFlags: ['active'] });
function mocked(days: { day: string; taskIds: string[]; doneTaskIds: string[] }[] = [], children: Task[] = []) {
  type Answer<K extends keyof typeof api> = Awaited<ReturnType<(typeof api)[K]>>;
  vi.spyOn(api, 'listFocusDays').mockResolvedValue({ days } as unknown as Answer<'listFocusDays'>);
  return {
    list: vi.spyOn(api, 'listTasks').mockResolvedValue({ tasks: children } as unknown as Answer<'listTasks'>),
    update: vi.spyOn(api, 'updateTask').mockResolvedValue({ ...task, etag: '2', planningFlags: ['task', 'active'] }),
    move: vi.spyOn(api, 'moveFocusStep').mockResolvedValue({} as Answer<'moveFocusStep'>),
  };
}

it('makes an ordinary task Standalone without touching its date, and Undo puts both back', async () => {
  const { list, update, move } = mocked();
  const { notice, undo } = await planToday({ ...task, openChildren: false }, cases.today);
  expect(notice).toBe(cases.notice.planned);
  expect(list).not.toHaveBeenCalled();
  expect(update.mock.calls.map(([request]) => request)).toMatchObject([
    { etag: '1', task: { planningFlags: ['active', 'task'] }, updateMask: { paths: ['planning_flags'] } },
  ]);
  expect(move.mock.lastCall?.[0]).toMatchObject({ taskId: 'one', sourceDay: '', destinationDay: cases.today });
  await undo?.();
  expect(move.mock.lastCall?.[0]).toMatchObject({ taskId: 'one', sourceDay: cases.today, destinationDay: '' });
  expect(update.mock.lastCall?.[0]).toMatchObject({ etag: '2', task: { planningFlags: ['active'] } });
});

it('plans the next step of a task that has some, and leaves the task alone', async () => {
  const step = create(TaskSchema, { id: 'step', kind: 'step', title: cases.notice.plannedStep.title });
  const { update, move } = mocked([{ day: '2030-04-17', taskIds: ['step'], doneTaskIds: [] }], [step]);
  const { notice, undo } = await planToday({ ...task, openChildren: true }, cases.today);
  expect(notice).toBe(cases.notice.plannedStep.expect);
  expect(update).not.toHaveBeenCalled();
  expect(move.mock.lastCall?.[0]).toMatchObject({ sourceDay: '2030-04-17', destinationDay: cases.today });
  await undo?.();
  expect(move.mock.lastCall?.[0]).toMatchObject({ sourceDay: cases.today, destinationDay: '2030-04-17' });
});

it('writes nothing for a task that is there, and puts the task back when the day is full', async () => {
  const there = mocked([{ day: cases.today, taskIds: ['one'], doneTaskIds: [] }]);
  expect(await planToday({ ...task, openChildren: false }, cases.today)).toEqual({ notice: ALREADY_TODAY });
  expect(there.update).not.toHaveBeenCalled();
  expect(there.move).not.toHaveBeenCalled();
  const { update, move } = mocked();
  move.mockRejectedValue(new Error('A day holds at most 20 steps'));
  await expect(planToday({ ...task, openChildren: false }, cases.today)).rejects.toThrow('at most 20 steps');
  expect(update.mock.lastCall?.[0]).toMatchObject({ etag: '2', task: { planningFlags: ['active'] } });
});
