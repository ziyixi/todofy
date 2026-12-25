/** Tasks restores its D1 database from the newest complete copy, with no owner-side import. */
import {
  CommandFocusTimerRequest_Action as Action,
  TasksUiService,
} from '@ziyixi/proto/tasks/ui/v1/tasks_ui_service_pb';
import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { statusOf, taken, type AppRebuild } from '../src/account.ts';
import type { Cloud } from '../src/cloud.ts';

const api = (account: Cloud) => account.client('tasks', TasksUiService);
type Client = ReturnType<typeof api>;
/** What a change of a resource that exists has to name. */
const seen = ({ name, etag }: { name: string; etag: string }) => ({ name, etag, requestId: randomUUID() });
/** More tasks than one page of the backup holds. */
const PLAIN = 1100;
const NOTE = 'Synthetic “notes” 笔记 🙂\nit\'s the second line \\ "quoted"\t';

let previousPage: string;
let previousKey: string;

const losses: Record<string, string> = {
  'DB changes':
    'The transient change feed restarts beyond the last saved cursor. Tasks and completion history are preserved.',
  'TaskJobs kv:reminders.vapid': 'A new account generates a new push key. Devices reconnect with the new key.',
  'TaskJobs kv:since': 'The new jobs object records its own start time.',
};
const days = async (account: Cloud) => account.sql('tasks', 'SELECT * FROM gtd_days ORDER BY day,scope');
let dayAtRecovery: string;
let initialCheckAt: number;
let copiedDays: Record<string, unknown>[];
let laterDays: Record<string, unknown>[];

/** A day's two counts can be made after the 10:00 UTC copy. Keep every row present at the copy for exact comparison. */
async function recordDays(account: Cloud): Promise<void> {
  const cutoff = (await statusOf(account, 'tasks')).counters['second_copy_backup_at_ms'];
  if (!cutoff || cutoff > account.now) throw new Error('No completed Tasks copy on the account clock');
  const original = await days(account);
  copiedDays = original.filter((row) => Number(row['computed_at']) <= cutoff);
  laterDays = original.filter((row) => Number(row['computed_at']) > cutoff);
  expect(original.length).toBeGreaterThan(0);
  expect(copiedDays.length + laterDays.length).toBe(original.length);
  if (laterDays.length === 0) return;
  expect(laterDays.map((row) => row['scope'])).toEqual(['all', 'inbox']);
  expect(laterDays[0]?.['day']).toBe(laterDays[1]?.['day']);
  expect(laterDays[0]?.['computed_at']).toBe(laterDays[1]?.['computed_at']);
}

/** Use the restored source records, before exercising writes, to check the two rolling time windows. */
async function rollingCounts(account: Cloud, at: number, scope: unknown) {
  const day = 86_400_000;
  const [counts] = await account.sql(
    'tasks',
    `
    SELECT min(created_at) AS oldest,
      (SELECT count(*) FROM completions WHERE completed_at>=?1) +
      (SELECT count(*) FROM tasks WHERE deleted_at>=?1) AS closed
    FROM tasks WHERE deleted_at IS NULL AND completed=0 AND project_archived=0
      AND (?2='all' OR project_id='' OR project_id IN (SELECT id FROM projects WHERE inbox=1 AND deleted_at IS NULL))
  `,
    at - day,
    scope,
  );
  return {
    oldest_days: counts?.['oldest'] == null ? 0 : Math.floor((at - Number(counts['oldest'])) / day),
    closed_1d: scope === 'all' ? counts?.['closed'] : null,
  };
}

async function verifyDays(account: Cloud): Promise<void> {
  const current = await days(account);
  expect(current.slice(0, copiedDays.length)).toEqual(copiedDays);
  if (laterDays.length === 0) return;
  const day = String(laterDays[0]?.['day']);
  const measured = current.slice(copiedDays.length).filter((row) => String(row['day']) <= day);
  if (measured.length === laterDays.length && measured[0]?.['computed_at'] === laterDays[0]?.['computed_at']) {
    // A newer backup finished its second copy while the old account was being snapshotted and already holds these rows.
    expect(measured).toEqual(laterDays);
    return;
  }
  if (dayAtRecovery > day) {
    // Collection only runs for the current local day. A missed past day's two scopes cannot be recreated.
    expect(measured).toEqual([]);
    losses['DB gtd_days'] =
      `Both counts on ${day} were taken after the backup. The account resumed on ${dayAtRecovery}.`;
    return;
  }
  expect(dayAtRecovery).toBe(day);
  expect(measured).toHaveLength(2);
  const at = Number(measured[0]?.['computed_at']);
  expect(at).toBeGreaterThan(initialCheckAt);
  expect(at).toBeLessThanOrEqual(account.now);
  for (const [index, row] of laterDays.entries()) {
    const rolling = await rollingCounts(account, at, row['scope']);
    expect(measured[index]).toEqual({ ...row, ...rolling, computed_at: at });
  }
  losses['DB gtd_days'] = `Both counts on ${day} were taken after the backup and recomputed on the same local day.`;
}

async function makePlaces(client: Client): Promise<void> {
  await client.createProject({
    requestId: randomUUID(),
    projectId: 'home',
    project: { title: '家务 “home”', color: '#336699' },
  });
  await client.createProject({
    requestId: randomUUID(),
    projectId: 'attic',
    project: { title: 'Attic', parentId: 'home' },
  });
  const old = await client.createProject({ requestId: randomUUID(), projectId: 'old', project: { title: 'Old' } });
  await client.updateProject({
    requestId: randomUUID(),
    project: { ...old, archived: true },
    etag: old.etag,
    updateMask: { paths: ['archived'] },
  });
  await client.createSection({
    requestId: randomUUID(),
    sectionId: 'soon',
    section: { title: 'Soon', projectId: 'home' },
  });
  await client.createLabel({
    requestId: randomUUID(),
    labelId: 'errand',
    label: { title: 'errand', color: '#cc3300' },
  });
  await client.deleteLabel(
    seen(await client.createLabel({ requestId: randomUUID(), labelId: 'gone', label: { title: 'gone' } })),
  );
  await client.createSavedFilter({
    requestId: randomUUID(),
    savedFilterId: 'urgent',
    savedFilter: { title: 'Urgent', query: 'p1' },
  });
}

async function makeGoals(client: Client, year: number): Promise<void> {
  await client.createObjective({
    requestId: randomUUID(),
    objectiveId: 'health',
    objective: { title: '健康', year, description: NOTE },
  });
  const keyResult = { objectiveId: 'health', year, title: 'Run', milestones: [{ id: 'm1', title: '10 km' }] };
  await client.createKeyResult({ requestId: randomUUID(), keyResultId: 'run', keyResult });
  await client.createGoalProgress({ requestId: randomUUID(), goalProgress: { keyResultId: 'run', note: NOTE } });
  await client.deleteGoalProgress(
    seen(
      await client.createGoalProgress({ requestId: randomUUID(), goalProgress: { keyResultId: 'run', note: 'Wrong' } }),
    ),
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
  await client.createTask({
    requestId: randomUUID(),
    taskId: 'shelf',
    task: { ...task, priority: 1, dueDate: today, area: 'personal' },
  });
  for (const id of ['one', 'two', 'three'])
    await client.createTask({
      requestId: randomUUID(),
      taskId: id,
      task: { title: `Step ${id}`, parentId: 'shelf', kind: 'step' },
    });
  const daily = { title: 'Water', dueDate: today, recurrence: 'every day' };
  await client.completeTask(seen(await client.createTask({ requestId: randomUUID(), taskId: 'water', task: daily })));
  await client.completeTask(seen(await client.getTask({ name: 'tasks/one' })));
  await client.createTask({ requestId: randomUUID(), taskId: 'paint', task: { title: 'Paint', keyResultId: 'run' } });
  await client.deleteTask(
    seen(await client.createTask({ requestId: randomUUID(), taskId: 'dropped', task: { title: 'Dropped' } })),
  );
  const at = { dueDate: '2027-03-01', dueDatetime: '2027-03-01T14:30:00Z', dueTimezone: 'America/New_York' };
  await client.createTask({
    requestId: randomUUID(),
    taskId: 'call',
    task: { title: 'Call', ...at, durationMinutes: 30 },
  });
}

async function makeWeek(client: Client, today: string, weekStart: string): Promise<void> {
  const paint = await client.getTask({ name: 'tasks/paint' });
  const dependencies = [{ prerequisiteId: 'shelf' }];
  await client.updateTask({
    requestId: randomUUID(),
    task: { name: paint.name, stage: 'committed', area: 'work', planningFlags: ['task'], dependencies },
    etag: paint.etag,
    updateMask: { paths: ['stage', 'area', 'planning_flags', 'dependencies'] },
  });
  for (const taskId of ['two', 'three'])
    await client.moveFocusStep({ requestId: randomUUID(), taskId, destinationDay: today });
  await client.updateWeeklyBet({ weeklyBet: { name: `weeklyBets/${weekStart}-work`, text: NOTE } });
  const command = async (action: Action, taskId = ''): Promise<void> => {
    const { etag } = await client.getFocusTimer({ name: 'focusTimer' });
    await client.commandFocusTimer({ requestId: randomUUID(), name: 'focusTimer', etag, action, taskId });
  };
  await command(Action.START, 'two');
  await command(Action.PAUSE);
  const focusEntry = { taskId: 'three', day: today, seconds: 1500 };
  await client.createFocusEntry({ requestId: randomUUID(), focusEntry: { ...focusEntry, seconds: 900 } });
  await client.deleteFocusEntry(seen(await client.createFocusEntry({ requestId: randomUUID(), focusEntry })));
}

export const tasks: AppRebuild = {
  name: 'tasks',
  namespace: 'tasks-copies',
  async fill(account) {
    const client = api(account);
    const { today, weekStart } = await taken(account, () => client.getPlan({ name: 'plan' }));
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
    const settings = await client.updateReminderSettings({
      reminderSettings: { name: 'reminderSettings', summaryHour: 7, timedLeadMinutes: 15 },
      updateMask: { paths: ['summary_hour', 'timed_lead_minutes'] },
    });
    previousKey = settings.webPushKey;
    for (let start = 0; start < PLAIN; start += 50)
      await Promise.all(
        Array.from({ length: 50 }, (_, index) =>
          client.createTask({
            requestId: randomUUID(),
            task: { title: `第 ${String(start + index)} 件`, projectId: 'attic' },
          }),
        ),
      );
    // Seed only the old account with the results of service calls and past weekly runs.
    await account.sql('tasks', "INSERT INTO task_inbox_routes VALUES ('home', 'attic', 5)");
    await account.sql('tasks', "INSERT INTO task_inbox_days VALUES ('home', ?, 3)", today);
    await account.sql(
      'tasks',
      "INSERT INTO weekly_reviews VALUES ('2026-W40', 'created', 'dropped', 5, 6), ('2026-W41', 'failed', '', 7, NULL)",
    );
    previousPage = (await client.listChanges({ baseline: true })).nextPageToken;
  },
  beforeSnapshot: recordDays,
  async early(account) {
    initialCheckAt = account.now;
    const response = await account.fetch('tasks', '/api/tasks/v1/catalog');
    expect(response.status).toBe(503);
    expect(await response.text()).toContain('RESTORE_RUNNING');
    expect((await statusOf(account, 'tasks')).modes['maintenance']).toBe(true);
  },
  async restored(account) {
    const { modes, health } = await statusOf(account, 'tasks');
    if (health === 'down' || modes['maintenance'] !== false) return false;
    const client = api(account);
    if ((await client.getCatalog({ name: 'catalog' })).projects.length < 2) return false;
    dayAtRecovery = (await client.getPlan({ name: 'plan' })).today;
    return true;
  },
  async works(account) {
    const client = api(account);
    await verifyDays(account);
    const reminders = await client.getReminderSettings({ name: 'reminderSettings' });
    expect(reminders).toMatchObject({ timedLeadMinutes: 15, summaryHour: 7 });
    expect(reminders.webPushKey).toBeTruthy();
    expect(reminders.webPushKey).not.toBe(previousKey);
    const shelf = await client.getTask({ name: 'tasks/shelf' });
    expect(shelf).toMatchObject({ description: NOTE, labelIds: ['errand'], childCount: 3, completedChildCount: 1 });
    // Labels are found through a table that no backup holds.
    expect((await client.listTasks({ labelId: 'errand', view: 'label' })).tasks.map(({ id }) => id)).toContain('shelf');
    const { nextPageToken } = await client.listChanges({ baseline: true });
    const request = { requestId: randomUUID(), task: { title: 'After 恢复', projectId: 'home' } };
    const made = await client.createTask(request);
    expect((await client.createTask(request)).name).toBe(made.name);
    await client.completeTask(seen(made));
    const { changes } = await client.listChanges({ pageToken: nextPageToken });
    expect(changes.map(({ name }) => name)).toContain(made.name);
    const afterOldCursor = await client.listChanges({ pageToken: previousPage });
    expect(afterOldCursor.changes.map(({ name }) => name)).toContain(made.name);
    expect((await client.listCompletions({ taskId: 'one' })).completions).toHaveLength(1);
  },
  lost: (had, copied) => ({
    ...losses,
    ...(laterDays.length === 0 &&
    (had.get('DB gtd_days') ?? []).some(
      (row) => Number((JSON.parse(row) as { computed_at?: unknown }).computed_at) > copied.getTime(),
    )
      ? {
          'DB gtd_days': {
            why: 'Counts taken after the backup while snapshotting are omitted or recomputed on recovery.',
            rows: (row) => Number(row['computed_at']) > copied.getTime(),
          },
        }
      : {}),
  }),
};
