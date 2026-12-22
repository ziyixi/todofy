/** Tasks: its tasks and plan in D1, its reminders in the object that keeps the clock. */
import {
  CommandFocusTimerRequest_Action as Action,
  TasksUiService,
} from '@ziyixi/proto/tasks/ui/v1/tasks_ui_service_pb';
import type { HttpClient } from '@ziyixi/proto/http-client';
import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { statusOf, type AppRebuild } from '../src/account.ts';
import type { Cloud } from '../src/cloud.ts';
import { documented } from './documented.ts';

type Client = HttpClient<typeof TasksUiService>;
type Call = (request: object) => Promise<unknown>;
/** Every change needs an ID of its own; a read has no such field. */
const api = (account: Cloud): Client =>
  new Proxy(account.client('tasks', TasksUiService), {
    get: (client, method) => (request: object) =>
      (client as unknown as Record<string | symbol, Call>)[method]?.({ requestId: randomUUID(), ...request }),
  });
/** What a change of a resource that exists has to name. */
const seen = ({ name, etag }: { name: string; etag: string }) => ({ name, etag });
/** More tasks than one page of the backup holds. */
const PLAIN = 1100;
const NOTE = 'Synthetic “notes” 笔记 🙂\nit\'s the second line \\ "quoted"\t';

async function makePlaces(client: Client): Promise<void> {
  await client.createProject({ projectId: 'home', project: { title: '家务 “home”', color: '#336699' } });
  await client.createProject({ projectId: 'attic', project: { title: 'Attic', parentId: 'home' } });
  const old = await client.createProject({ projectId: 'old', project: { title: 'Old' } });
  await client.updateProject({
    project: { ...old, archived: true },
    etag: old.etag,
    updateMask: { paths: ['archived'] },
  });
  await client.createSection({ sectionId: 'soon', section: { title: 'Soon', projectId: 'home' } });
  await client.createLabel({ labelId: 'errand', label: { title: 'errand', color: '#cc3300' } });
  await client.deleteLabel(seen(await client.createLabel({ labelId: 'gone', label: { title: 'gone' } })));
  await client.createSavedFilter({ savedFilterId: 'urgent', savedFilter: { title: 'Urgent', query: 'p1' } });
}

async function makeGoals(client: Client, year: number): Promise<void> {
  await client.createObjective({ objectiveId: 'health', objective: { title: '健康', year, description: NOTE } });
  const keyResult = { objectiveId: 'health', year, title: 'Run', milestones: [{ id: 'm1', title: '10 km' }] };
  await client.createKeyResult({ keyResultId: 'run', keyResult });
  await client.createGoalProgress({ goalProgress: { keyResultId: 'run', note: NOTE } });
  await client.deleteGoalProgress(
    seen(await client.createGoalProgress({ goalProgress: { keyResultId: 'run', note: 'Wrong' } })),
  );
}

async function makeTasks(client: Client, today: string): Promise<void> {
  const task = {
    title: '买 “shelf” 🙂',
    description: NOTE,
    projectId: 'home',
    sectionId: 'soon',
    labelIds: ['errand'],
  };
  await client.createTask({ taskId: 'shelf', task: { ...task, priority: 1, dueDate: today, area: 'personal' } });
  for (const id of ['one', 'two', 'three'])
    await client.createTask({ taskId: id, task: { title: `Step ${id}`, parentId: 'shelf', kind: 'step' } });
  const daily = { title: 'Water', dueDate: today, recurrence: 'every day' };
  await client.completeTask(seen(await client.createTask({ taskId: 'water', task: daily })));
  await client.completeTask(seen(await client.getTask({ name: 'tasks/one' })));
  await client.createTask({ taskId: 'paint', task: { title: 'Paint', keyResultId: 'run' } });
  await client.deleteTask(seen(await client.createTask({ taskId: 'dropped', task: { title: 'Dropped' } })));
  const at = { dueDate: '2027-03-01', dueDatetime: '2027-03-01T14:30:00Z', dueTimezone: 'America/New_York' };
  await client.createTask({ taskId: 'call', task: { title: 'Call', ...at, durationMinutes: 30 } });
}

async function makeWeek(client: Client, today: string, weekStart: string): Promise<void> {
  const paint = await client.getTask({ name: 'tasks/paint' });
  const dependencies = [{ prerequisiteId: 'shelf' }];
  await client.updateTask({
    task: { name: paint.name, stage: 'committed', area: 'work', planningFlags: ['task'], dependencies },
    etag: paint.etag,
    updateMask: { paths: ['stage', 'area', 'planning_flags', 'dependencies'] },
  });
  for (const taskId of ['two', 'three']) await client.moveFocusStep({ taskId, destinationDay: today });
  await client.updateWeeklyBet({ weeklyBet: { name: `weeklyBets/${weekStart}-work`, text: NOTE } });
  const command = async (action: Action, taskId = ''): Promise<void> => {
    const { etag } = await client.getFocusTimer({ name: 'focusTimer' });
    await client.commandFocusTimer({ name: 'focusTimer', etag, action, taskId });
  };
  await command(Action.START, 'two');
  await command(Action.PAUSE);
  const focusEntry = { taskId: 'three', day: today, seconds: 1500 };
  await client.createFocusEntry({ focusEntry: { ...focusEntry, seconds: 900 } });
  await client.deleteFocusEntry(seen(await client.createFocusEntry({ focusEntry })));
}

export const tasks: AppRebuild = {
  name: 'tasks',
  namespace: 'tasks-copies',
  async fill(account) {
    const client = api(account);
    const { today, weekStart } = await client.getPlan({ name: 'plan' });
    await makePlaces(client);
    await makeGoals(client, Number(today.slice(0, 4)));
    await makeTasks(client, today);
    await makeWeek(client, today, weekStart);
    const { etag, categories } = await client.getMailCategories({ name: 'mailCategories' });
    await client.updateMailCategories({
      etag,
      mailCategories: { name: 'mailCategories', categories: [...categories, { labelId: 'errand', priority: 2 }] },
      updateMask: { paths: ['categories'] },
    });
    await client.updateReminderSettings({
      reminderSettings: { name: 'reminderSettings', summaryHour: 7, timedLeadMinutes: 15 },
      updateMask: { paths: ['summary_hour', 'timed_lead_minutes'] },
    });
    for (let start = 0; start < PLAIN; start += 50)
      await Promise.all(
        Array.from({ length: 50 }, (_, index) =>
          client.createTask({ task: { title: `第 ${String(start + index)} 件`, projectId: 'attic' } }),
        ),
      );
    // What other Workers and Sundays write.
    await account.sql('tasks', "INSERT INTO task_inbox_routes VALUES ('home', 'attic', 5)");
    await account.sql('tasks', "INSERT INTO task_inbox_days VALUES ('home', ?, 3)", today);
    await account.sql(
      'tasks',
      "INSERT INTO weekly_reviews VALUES ('2026-W40', 'created', 'dropped', 5, 6), ('2026-W41', 'failed', '', 7, NULL)",
    );
  },
  restore: (account, backup) => documented(account, 'tasks', backup, (manifest) => manifest['tasks']),
  async restored(account) {
    const { modes, health } = await statusOf(account, 'tasks');
    if (health === 'down' || modes['maintenance'] !== false) return false;
    return ((await api(account).getCatalog({ name: 'catalog' })).projects?.length ?? 0) > 1;
  },
  async works(account) {
    const client = api(account);
    const shelf = await client.getTask({ name: 'tasks/shelf' });
    expect(shelf).toMatchObject({ description: NOTE, labelIds: ['errand'], childCount: 3, completedChildCount: 1 });
    // Labels are found through a table that no backup holds.
    expect((await client.listTasks({ labelId: 'errand', view: 'label' })).tasks.map(({ id }) => id)).toContain('shelf');
    const { nextPageToken } = await client.listChanges({ baseline: true });
    const made = await client.createTask({ task: { title: 'After 恢复', projectId: 'home' } });
    await client.completeTask(seen(made));
    const { changes } = await client.listChanges({ pageToken: nextPageToken });
    expect(changes.map(({ name }) => name)).toContain(made.name);
    expect((await client.listCompletions({ taskId: 'one' })).completions).toHaveLength(1);
  },
};
