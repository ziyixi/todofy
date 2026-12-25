import { ProtocolError, type CallToolResult, type McpServer } from '@modelcontextprotocol/server';
import { createHttpClient, RpcStatusError } from '@ziyixi/proto/http-client';
import { FocusTimerSchema } from '@ziyixi/proto/tasks/ui/v1/focus_pb';
import { PlanSchema, WeeklyBetSchema } from '@ziyixi/proto/tasks/ui/v1/plan_pb';
import { TaskSchema, type Task } from '@ziyixi/proto/tasks/ui/v1/task_pb';
import {
  CatalogSchema,
  ListFocusDaysResponseSchema,
  ListTasksResponseSchema,
  MoveFocusStepResponseSchema,
  TasksUiService,
} from '@ziyixi/proto/tasks/ui/v1/tasks_ui_service_pb';
import { fromWire, toWire, type WireOf } from '@ziyixi/proto/wire-json';
import { z } from 'zod';

export interface TaskToolEnv {
  TASKS: Fetcher;
}

/** The DO freezes Step identities before writing and remembers confirmed task revisions. */
export interface TaskWriteState {
  planSteps(requestId: string, input: string, count: number): Promise<readonly { taskId: string; requestId: string }[]>;
  rememberTask(id: string, etag: string): Promise<void>;
}

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const optionalId = z.union([id, z.literal('')]).optional();
const requestId = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[45][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
const etag = z.string().min(1).max(64);
const day = z.iso.date();
const optionalDay = z.union([day, z.literal('')]).optional();
const pageSize = z.number().int().min(1).max(100).default(50);
const pageToken = z.string().max(4096).default('');
const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const write = { ...readOnly, readOnlyHint: false };
const flags = z.array(z.enum(['quick', 'waiting', 'parked', 'active', 'onhold', 'task'])).max(6);

/** Generated routes and wire JSON remain the only Tasks transport contract. */
export function createTasksClient(env: TaskToolEnv) {
  return createHttpClient(TasksUiService, (call) =>
    env.TASKS.fetch(
      new Request(`https://tasks.internal${call.url}`, {
        method: call.httpMethod,
        ...(call.body === undefined ? {} : { body: call.body, headers: { 'content-type': 'application/json' } }),
      }),
    ),
  );
}

async function answer(action: () => Promise<Record<string, unknown>>): Promise<CallToolResult> {
  try {
    const result = await action();
    return { structuredContent: result, content: [{ type: 'text', text: JSON.stringify(result) }] };
  } catch (error) {
    if (error instanceof ProtocolError) throw error;
    const result = {
      error:
        error instanceof RpcStatusError
          ? {
              code: error.status.reason ?? error.status.status ?? 'TASKS_REQUEST_FAILED',
              message: error.status.message,
            }
          : {
              code: 'TASKS_REQUEST_UNCONFIRMED',
              message: 'Could not confirm the Tasks request. Retry a write with the same request_id and input.',
            },
    };
    return { isError: true, structuredContent: result, content: [{ type: 'text', text: JSON.stringify(result) }] };
  }
}

const changesSchema = z
  .strictObject({
    title: z.string().min(1).max(500).optional(),
    description: z.string().max(16000).optional(),
    project_id: optionalId,
    section_id: optionalId,
    parent_id: optionalId,
    label_ids: z.array(id).max(30).optional(),
    priority: z.number().int().min(1).max(4).optional(),
    due_date: optionalDay,
    due_datetime: z.string().max(100).optional(),
    due_timezone: z.string().max(100).optional(),
    deadline: optionalDay,
    duration_minutes: z.number().int().min(0).max(10080).optional(),
    recurrence: z.string().max(1000).optional(),
    effort: z.enum(['', 'deep', 'shallow']).optional(),
    stage: z.enum(['none', 'quarterly', 'monthly', 'weekly', 'committed']).optional(),
    area: z.enum(['unassigned', 'work', 'personal']).optional(),
    lead_days: z.number().int().min(0).max(365).optional(),
    planning_flags: flags.optional(),
    dependencies: z
      .array(z.strictObject({ prerequisite_id: id }))
      .max(5)
      .optional(),
  })
  .refine((changes) => Object.keys(changes).length > 0, 'Supply at least one field to change.');

/** Each tool names an owner action; none accepts an arbitrary RPC or changes planning implicitly. */
/** What the task tools share: the Tasks client, the write state, and how a written task is remembered and answered. */
interface TaskTools {
  readonly tasks: ReturnType<typeof createTasksClient>;
  readonly writes: TaskWriteState;
  readonly saved: (task: Task) => Promise<{ task: WireOf<typeof TaskSchema> }>;
}

/** Tasks reads: a bounded task page, and one task with its Steps. */
function registerTaskReads(server: McpServer, { tasks }: TaskTools): void {
  server.registerTool(
    'tasks_list',
    {
      title: 'List tasks',
      description:
        'A page of tasks by one view. all and parent_id include Steps, the other views leave them out. include_catalog names projects, sections and labels.',
      inputSchema: z
        .strictObject({
          view: z
            .enum(['inbox', 'today', 'upcoming', 'project', 'label', 'filter', 'search', 'all', 'completed'])
            .default('inbox'),
          project_id: optionalId,
          parent_id: optionalId,
          label_id: optionalId,
          filter_id: optionalId,
          query: z.string().max(1000).default(''),
          date: optionalDay,
          page_size: pageSize,
          page_token: pageToken,
          include_completed: z.boolean().default(false),
          include_catalog: z.boolean().default(false),
        })
        .refine((input) => input.view === 'filter' || input.query.length <= 200, 'Search is at most 200 characters.'),
      annotations: readOnly,
    },
    (input) =>
      answer(async () => {
        const [page, catalog] = await Promise.all([
          tasks.listTasks({
            view: input.view,
            projectId: input.project_id ?? '',
            parentId: input.parent_id ?? '',
            labelId: input.label_id ?? '',
            filterId: input.filter_id ?? '',
            query: input.query,
            date: input.date ?? '',
            pageSize: input.page_size,
            pageToken: input.page_token,
            includeCompleted: input.include_completed,
          }),
          input.include_catalog ? tasks.getCatalog({ name: 'catalog', includeTaskCounts: false }) : undefined,
        ]);
        return {
          ...toWire(ListTasksResponseSchema, page),
          ...(catalog ? { catalog: toWire(CatalogSchema, catalog) } : {}),
        };
      }),
  );

  server.registerTool(
    'tasks_get',
    {
      title: 'Read task details',
      description:
        'One task in full: etag, dependencies, planning facts, and with include_children its Subtasks and Steps.',
      inputSchema: z.strictObject({
        task_id: id,
        include_children: z.boolean().default(true),
        child_page_size: pageSize,
        child_page_token: pageToken,
        include_catalog: z.boolean().default(true),
      }),
      annotations: readOnly,
    },
    (input) =>
      answer(async () => {
        const [task, catalog] = await Promise.all([
          tasks.getTask({ name: `tasks/${input.task_id}` }),
          input.include_catalog ? tasks.getCatalog({ name: 'catalog', includeTaskCounts: false }) : undefined,
        ]);
        const children =
          input.include_children && task.childCount > 0
            ? await tasks.listTasks({
                parentId: task.id,
                pageSize: input.child_page_size,
                pageToken: input.child_page_token,
              })
            : undefined;
        return {
          task: toWire(TaskSchema, task),
          ...(children ? { children: toWire(ListTasksResponseSchema, children) } : {}),
          ...(catalog ? { catalog: toWire(CatalogSchema, catalog) } : {}),
        };
      }),
  );
}

/** Tasks additions: an Inbox task and its Steps. */
function registerTaskAdds(server: McpServer, { tasks, writes, saved }: TaskTools): void {
  server.registerTool(
    'tasks_create_inbox',
    {
      title: 'Create Inbox task',
      description:
        'Create an Inbox task, only when the owner asks for it. Set dates, recurrence and labels only as the owner chose. Supports RFC 5545 RRULEs (monthly nth/last weekday, business/weekend day, multi-day, yearly multi-month, UNTIL=YYYYMMDD, COUNT=N) and English phrases (e.g. "every 2 months on the 1st saturday", "every 1st and 15th until 2027-12-31", "every saturday for 6 times"); setting recurrence without due_date fills the first matching date.',
      inputSchema: z.strictObject({
        request_id: requestId,
        title: z.string().min(1).max(500),
        description: z.string().max(16000).default(''),
        label_ids: z.array(id).max(30).default([]),
        priority: z.number().int().min(1).max(4).default(4),
        due_date: optionalDay,
        deadline: optionalDay,
        recurrence: z.string().max(1000).default(''),
      }),
      annotations: write,
    },
    (input) =>
      answer(async () => {
        let dueDate = input.due_date ?? '';
        const recurrence = input.recurrence.trim();
        if (recurrence && !dueDate) {
          const preview = await tasks.previewDate({ text: recurrence });
          dueDate = preview.dueDate;
        }
        return saved(
          await tasks.createTask({
            taskId: input.request_id,
            requestId: input.request_id,
            task: {
              title: input.title,
              description: input.description,
              labelIds: input.label_ids,
              priority: input.priority,
              dueDate,
              deadline: input.deadline ?? '',
              recurrence,
            },
          }),
        );
      }),
  );

  server.registerTool(
    'tasks_add_steps',
    {
      title: 'Add task Steps',
      description: 'Add 1 to 8 Steps under a task, only when the owner asks. It does not schedule or commit them.',
      inputSchema: z.strictObject({
        request_id: requestId,
        task_id: id,
        steps: z
          .array(
            z.strictObject({
              title: z.string().min(1).max(500),
              estimated_minutes: z.number().int().min(0).max(10080).default(30),
            }),
          )
          .min(1)
          .max(8),
      }),
      annotations: write,
    },
    (input) =>
      answer(async () => {
        const identities = await writes.planSteps(
          input.request_id,
          JSON.stringify({ task_id: input.task_id, steps: input.steps }),
          input.steps.length,
        );
        const created = [];
        for (const [index, step] of input.steps.entries()) {
          const identity = identities[index];
          if (!identity) throw new Error('Missing persisted Step identity');
          const task = await tasks.createTask({
            ...identity,
            task: { title: step.title, parentId: input.task_id, kind: 'step', durationMinutes: step.estimated_minutes },
          });
          await writes.rememberTask(task.id, task.etag);
          created.push(toWire(TaskSchema, task));
        }
        return { tasks: created };
      }),
  );
}

/** Tasks changes: an update, completion and deletion. */
function registerTaskChanges(server: McpServer, { tasks, saved }: TaskTools): void {
  server.registerTool(
    'tasks_update',
    {
      title: 'Update task',
      description:
        'Change only the fields the owner asked to change. What is left out stays. Empty text or an empty list clears. Setting recurrence (RFC 5545 RRULE or English phrase, incl. monthly nth/last weekday, business/weekend day, multi-day, yearly multi-month, UNTIL, COUNT) makes a task an automatic Routine with stage none.',
      inputSchema: z.strictObject({ request_id: requestId, task_id: id, etag, changes: changesSchema }),
      annotations: write,
    },
    (input) =>
      answer(async () =>
        saved(
          await tasks.updateTask({
            requestId: input.request_id,
            etag: input.etag,
            task: fromWire(TaskSchema, { name: `tasks/${input.task_id}`, ...input.changes }, { strict: true }).message,
            updateMask: { paths: Object.keys(input.changes) },
          }),
        ),
      ),
  );

  server.registerTool(
    'tasks_complete',
    {
      title: 'Complete task',
      description:
        "Complete a task, only when the owner says so. It completes open children and moves a recurring task on. focus_day: the queue's day, default today.",
      inputSchema: z.strictObject({ request_id: requestId, task_id: id, etag, focus_day: optionalDay }),
      annotations: { ...write, destructiveHint: true },
    },
    (input) =>
      answer(async () =>
        saved(
          await tasks.completeTask({
            name: `tasks/${input.task_id}`,
            etag: input.etag,
            requestId: input.request_id,
            focusDay: input.focus_day ?? '',
          }),
        ),
      ),
  );

  server.registerTool(
    'tasks_delete',
    {
      title: 'Soft-delete task',
      description: 'Delete a task and everything under it, only when the owner says so. It can be restored in Tasks.',
      inputSchema: z.strictObject({ request_id: requestId, task_id: id, etag }),
      annotations: { ...write, destructiveHint: true },
    },
    (input) =>
      answer(async () => {
        await tasks.deleteTask({ name: `tasks/${input.task_id}`, etag: input.etag, requestId: input.request_id });
        return { deleted_task_id: input.task_id };
      }),
  );
}

/** Plan and Focus: the day queue, its arrangement, the weekly bet and the running timer. */
function registerPlanTools(server: McpServer, { tasks }: TaskTools): void {
  server.registerTool(
    'plan_get',
    {
      title: 'Read Plan',
      description:
        "The weekly goals (Bets), saved lane orders, a page of active tasks with planning facts, and the daily queues. Default: this week, Sunday to Saturday. It does not work out the page's candidate lanes.",
      inputSchema: z.strictObject({
        page_size: pageSize,
        page_token: pageToken,
        start_day: optionalDay,
        end_day: optionalDay,
      }),
      annotations: readOnly,
    },
    (input) =>
      answer(async () => {
        const [plan, taskPage, days] = await Promise.all([
          tasks.getPlan({ name: 'plan' }),
          tasks.listTasks({ view: 'all', pageSize: input.page_size, pageToken: input.page_token }),
          tasks.listFocusDays({ startDay: input.start_day ?? '', endDay: input.end_day ?? '' }),
        ]);
        return {
          plan: toWire(PlanSchema, plan),
          task_page: toWire(ListTasksResponseSchema, taskPage),
          focus_days: toWire(ListFocusDaysResponseSchema, days),
        };
      }),
  );

  server.registerTool(
    'plan_arrange',
    {
      title: 'Arrange daily queue',
      description:
        'Add, move, remove or reorder one Step, Standalone action or Quick task in the daily queues (at most 20 a day). No source_day adds, no destination_day removes, the same day reorders. Before_task_id says where, otherwise last. Dates and deadlines stay.',
      inputSchema: z
        .strictObject({
          request_id: requestId,
          task_id: id,
          source_day: optionalDay,
          destination_day: optionalDay,
          before_task_id: optionalId,
        })
        .refine((input) => Boolean(input.source_day || input.destination_day), 'Name a source or destination day.'),
      annotations: write,
    },
    (input) =>
      answer(async () => {
        const result = await tasks.moveFocusStep({
          requestId: input.request_id,
          taskId: input.task_id,
          sourceDay: input.source_day ?? '',
          destinationDay: input.destination_day ?? '',
          beforeTaskId: input.before_task_id ?? '',
        });
        return toWire(MoveFocusStepResponseSchema, result);
      }),
  );

  server.registerTool(
    'plan_set_bet',
    {
      title: 'Set weekly Bet',
      description:
        "Save the one-line goal (Bet) of a week and area, only when the owner says so. This week or next only. Week_start is plan_get's plan.week_start, or 7 days later. Empty text clears it. etag is the Bet's, empty when there is none. At most 160 characters.",
      inputSchema: z.strictObject({
        week_start: day,
        area: z.enum(['work', 'personal']),
        text: z.string().max(1000),
        etag: z.string().max(64),
      }),
      annotations: write,
    },
    (input) =>
      answer(async () => {
        const bet = await tasks.updateWeeklyBet({
          etag: input.etag,
          updateMask: { paths: ['text'] },
          weeklyBet: fromWire(
            WeeklyBetSchema,
            { name: `weeklyBets/${input.week_start}-${input.area}`, text: input.text },
            { strict: true },
          ).message,
        });
        return { weekly_bet: toWire(WeeklyBetSchema, bet) };
      }),
  );

  server.registerTool(
    'focus_get',
    {
      title: 'Read Focus',
      description: 'Queues, recorded focus time and the running timer of 1 to 7 days (default this week).',
      inputSchema: z.strictObject({ start_day: optionalDay, end_day: optionalDay }),
      annotations: readOnly,
    },
    (input) =>
      answer(async () => {
        const [days, timer] = await Promise.all([
          tasks.listFocusDays({ startDay: input.start_day ?? '', endDay: input.end_day ?? '' }),
          tasks.getFocusTimer({ name: 'focusTimer' }),
        ]);
        return { focus_days: toWire(ListFocusDaysResponseSchema, days), timer: toWire(FocusTimerSchema, timer) };
      }),
  );
}

export function registerTaskTools(server: McpServer, env: TaskToolEnv, writes: TaskWriteState): void {
  const tasks = createTasksClient(env);
  async function saved(task: Task) {
    await writes.rememberTask(task.id, task.etag);
    return { task: toWire(TaskSchema, task) };
  }
  const tools: TaskTools = { tasks, writes, saved };
  registerTaskReads(server, tools);
  registerTaskAdds(server, tools);
  registerTaskChanges(server, tools);
  registerPlanTools(server, tools);
}
