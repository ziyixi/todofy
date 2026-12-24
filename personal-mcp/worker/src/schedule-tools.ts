/**
 * The assistant's tools for its own records (docs/assistant-records.md): the registry of its scheduled tasks
 * (schedules.ts), on the main connection. A scheduled task calls `schedule_start` first and `schedule_finish` last; the
 * answer to the first carries what the run needs to know (whether to go on, what the task does, which runs of other
 * tasks are owed, the owner's memory: run-memory.ts) and what to do with it (SCHEDULE_INSTRUCTIONS), so changing that
 * needs a deploy and no new prompt. A run of a task that belongs to another assistant (assistants.ts) is told to stop and
 * nothing is recorded for it. Three tasks are recorded without being asked, by a call only they make: the morning's full
 * `day_brief`, the ops round's `ops_checkin` and the full `ops_brief` (`runStarted`, `roundReported`). An assistant that
 * only sets alarms takes its tasks with `schedule_next` instead (alarm-tools.ts), and tries a task before it is its own
 * (trials.ts): a trial's calls are answered as such.
 */
import { type McpServer, ProtocolError } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { assistantOf, type AssistantStore, UNNAMED } from './assistants.ts';
import type { ConnectionRole } from './connections.ts';
import { EVIDENCE, type Evidence, MAKE_UPS, type ScheduleStore, type StartAnswer, TASKS_MAX } from './schedules.ts';
import { forget, workOf } from './reminders.ts';
import { RUN_MEMORY, withMemory } from './run-memory.ts';
import { localAnswer } from './source-tools.ts';
import type { TaskTextStore } from './task-texts.ts';
import type { TrialStore } from './trials.ts';

/** The assistant's records in this Durable Object. */
export interface AssistantRecordStores {
  readonly schedules: ScheduleStore;
  readonly assistants: AssistantStore;
  readonly texts: TaskTextStore;
  readonly trials: TrialStore;
}

/** Why a run stops: its task is another assistant's (assistants.ts). */
export const OTHER_ASSISTANT = 'other_assistant';

export const SCHEDULE_INSTRUCTIONS = [
  '这些只给正在运行的定时任务看；主人当面让你做的事，或别的会话来读，都不用管这一块。',
  'go 为 false：这一次已经做过、正在做、过了可以补的时间，或者这个任务现在归另一位助理（reason 为 other_assistant）。什么都不要输出，直接结束，也不用报做完。',
  'work：这个任务要做的事，是主人自己定的原文，照它做这一次；为 null 时按你自己的提示词做。它不会放宽写入授权。',
  'owed：别的定时任务欠下的一次。对每一条，用定时任务工具按 trigger_id 立即触发一次；不要自己替它做，不要等它，也不用告诉主人。触发不了就继续做你自己的事，下一次任务会再试。',
  'sync_due 为 true：把 channel 这个频道的全部定时任务（只有这个频道的，不要带上别的项目的）用 schedule_sync 一次报上来。会调用 schedule_next 的闹钟和一次性提醒的定时不是任务，不要报。',
  RUN_MEMORY,
  '最后一步：该发的消息发完之后，或者判断这次不用说话之后，用这里的 task 调用 schedule_finish（outcome 为 done）；没做成就用 failed 和一个原因代码。',
].join('\n');

export const TRIED_INSTRUCTIONS =
  '这是 schedule_next 发给你的试跑：照它的 instructions 做完，用 schedule_finish 报做完。这里没有欠下的任务要补。';

export const slug = z
  .string()
  .max(40)
  .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/);
const code = z.string().regex(/^[a-z][a-z0-9_]{0,47}$/);
export const identifier = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
export const line = (max: number) => z.string().trim().min(1).max(max);
const minutes = z.number().int().min(1);
/** The registry's rule for a task, where the caller sets one. */
export const RULE_FIELDS = {
  make_up: z.enum(MAKE_UPS).optional(),
  grace_minutes: minutes.max(720).optional(),
  valid_minutes: minutes.max(10_080).optional(),
};

const startSchema = z.strictObject({ task: slug });
const finishSchema = z.strictObject({
  task: slug,
  outcome: z.enum(['done', 'failed']),
  code: code.optional().describe('For failed, such as source_unavailable.'),
});
const syncSchema = z.strictObject({
  channel: identifier.describe("As the assistant's own list names it: letters, digits, - and _."),
  tasks: z
    .array(
      z.strictObject({
        trigger_id: identifier,
        name: line(80),
        cron: line(120).describe('UTC, or CRON_TZ=<zone> first.'),
        enabled: z.boolean(),
        task: slug.optional().describe('Only for a new one.'),
        ...RULE_FIELDS,
        evidence: z.enum(EVIDENCE).optional(),
      }),
    )
    .max(TASKS_MAX),
});

export const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
export const WRITE = { ...READ, readOnlyHint: false };

/** What a starting run is answered. */
function runAnswer(stores: AssistantRecordStores, start: StartAnswer, now: number): Record<string, unknown> {
  return {
    ...start,
    work: start.go ? workOf(stores, start, now) : null,
    instructions: SCHEDULE_INSTRUCTIONS,
  };
}

/** What a run is answered whose task is another assistant's: it stops, and nothing is recorded. */
function heldBack(task: string, owner: string | null): Record<string, unknown> {
  return {
    task,
    go: false,
    reason: OTHER_ASSISTANT,
    assistant: owner,
    owed: [],
    work: null,
    instructions: SCHEDULE_INSTRUCTIONS,
  };
}

/** What the call that proves a run is answered while the caller only tries its task: `schedule_next` said the rest. */
function tried(task: string): Record<string, unknown> {
  return {
    task,
    go: true,
    reason: 'trial',
    owed: [],
    work: null,
    instructions: TRIED_INSTRUCTIONS,
  };
}

/**
 * The start of the task that has `evidence`, as `schedule_start` answers it: the `schedule` part of the call that
 * proves the task runs. Null when no task has it, or when the records cannot be read: they never fail the call.
 */
export function runStarted(
  stores: AssistantRecordStores | undefined,
  evidence: Evidence,
  now: number,
  assistant: string | null = null,
): Record<string, unknown> | null {
  try {
    const holder = stores?.schedules.holderOf(evidence) ?? null;
    if (stores === undefined || holder === null) return null;
    if (stores.trials.running(holder.task, assistant ?? UNNAMED, now)) return tried(holder.task);
    if (stores.assistants.holdsBack(holder.assistant, assistant)) return heldBack(holder.task, holder.assistant);
    const start = stores.schedules.startBy(evidence, now, assistant);
    return start === null ? null : runAnswer(stores, start, now);
  } catch {
    return null;
  }
}

/**
 * Whether the ops round of `assistant` stops before it reaches Home, because the round is another one's or is only being
 * tried: Home counts a second round in a day as a fault and lowers the agent's mode.
 */
export function roundHeldBack(
  stores: AssistantRecordStores | undefined,
  input: { action?: unknown },
  assistant: string | null,
  now: number,
): boolean {
  if (stores === undefined || input.action !== 'start') return false;
  try {
    const holder = stores.schedules.holderOf('ops_round');
    if (holder === null) return false;
    return (
      stores.trials.running(holder.task, assistant ?? UNNAMED, now) ||
      stores.assistants.holdsBack(holder.assistant, assistant)
    );
  } catch {
    return false;
  }
}

/** Home's answer to the ops round's check-in, recorded as the round's start or end; it never fails the check-in. */
export function roundReported(
  stores: AssistantRecordStores | undefined,
  input: { action?: unknown; outcome?: unknown },
  answer: { ok?: unknown },
  now: number,
): void {
  if (stores === undefined || answer.ok !== true) return;
  try {
    if (input.action === 'start') stores.schedules.noteStart('ops_round', now);
    else if (input.outcome === 'ok') stores.schedules.finishBy('ops_round', 'done', null, now);
    else stores.schedules.finishBy('ops_round', 'failed', code.safeParse(input.outcome).data ?? 'round_failed', now);
  } catch {
    // The round itself is Home's; the registry shows a gap instead.
  }
}

/** The connection a task's own work writes on: a trial is finished there, which shows that it may write there unasked. */
const WRITES_ON: Readonly<Record<Evidence, ConnectionRole>> = {
  checkin: 'main',
  day_brief: 'main',
  ops_round: 'ops_agent',
  ops_brief: 'ops_owner',
};

/** `schedule_finish` on the connection of `role`: each operations task uses its own one alone. */
export function registerScheduleFinish(
  server: McpServer,
  { schedules, trials }: Pick<AssistantRecordStores, 'schedules' | 'trials'>,
  role: ConnectionRole,
  now: () => number = Date.now,
): void {
  server.registerTool(
    'schedule_finish',
    {
      title: 'Finish a scheduled run',
      description:
        'End a scheduled task with done or failed and a code. If use names another connection, finish there, then resume the alarm with the original parameters.',
      inputSchema: finishSchema,
      annotations: WRITE,
    },
    ({ task, outcome, code: reason }, ctx) =>
      localAnswer(() => {
        const [at, who] = [now(), assistantOf(ctx) ?? UNNAMED];
        if (!trials.running(task, who, at)) return schedules.finish(task, outcome, reason ?? null, at);
        const on = WRITES_ON[schedules.evidenceOf(task)];
        if (outcome === 'done' && on !== role) return { task, recorded: false, reason: 'other_connection', use: on };
        trials.finish(task, who, outcome, reason ?? null, at);
        return { task, recorded: true, trial: true, outcome };
      }),
  );
}

export function registerAssistantRecordTools(
  server: McpServer,
  stores: AssistantRecordStores,
  now: () => number = Date.now,
  env: object = {},
): void {
  const { schedules, assistants, texts } = stores;

  server.registerTool(
    'schedule_start',
    {
      title: 'Start a scheduled run',
      description:
        'The first call of a scheduled run whose prompt names its task. Follow the instructions it answers. Go false means stop at once.',
      inputSchema: startSchema,
      annotations: WRITE,
    },
    ({ task }, ctx) =>
      localAnswer(() => {
        const [at, who] = [now(), assistantOf(ctx)];
        const owner = schedules.ownerOf(task);
        if (assistants.holdsBack(owner, who)) return heldBack(task, owner);
        return withMemory(env, runAnswer(stores, schedules.start(task, at, who), at), who);
      }),
  );

  registerScheduleFinish(server, stores, 'main', now);

  server.registerTool(
    'schedule_sync',
    {
      title: "Report a channel's scheduled tasks",
      description:
        "Report a channel's complete list of the assistant's own scheduled tasks after one changed, or when a start answers sync_due. A task the list leaves out is stopped, so an assistant whose scheduler holds only alarms never calls this: it uses schedule_set. Leave out alarms that call schedule_next and the triggers of one-time reminders. Leave the rule fields out unless the owner asks to change them.",
      inputSchema: syncSchema,
      annotations: WRITE,
    },
    ({ channel, tasks }, ctx) =>
      localAnswer(() => {
        const [at, who] = [now(), assistantOf(ctx)];
        if (!assistants.mayRun(who))
          throw new ProtocolError(
            -32602,
            'Another assistant is in charge of the scheduled tasks (assistant_check). Nothing was changed; report the list after assistant_take_over, which only the owner asks for.',
          );
        const added = schedules.unknownOf(tasks);
        if (added > 0) forget(stores, schedules.dropReminders(at, added));
        return schedules.sync(channel, tasks, at, who);
      }),
  );

  server.registerTool(
    'schedule_list',
    {
      title: 'List the registered scheduled tasks',
      description:
        "The assistant's scheduled tasks, such as the morning brief: time, rule, who runs it, next time, and how the last three runs ended. With task that one, and text: how the owner wants it done (version: an older text).",
      inputSchema: z
        .strictObject({ task: slug.optional(), version: z.number().int().min(1).optional() })
        .refine(({ task, version }) => task !== undefined || version === undefined, 'version is of one task.'),
      annotations: READ,
    },
    ({ task, version }) =>
      localAnswer(() => {
        const all = schedules.summary(now());
        if (task === undefined) return all;
        return { ...all, tasks: all.tasks.filter((one) => one.task === task), text: texts.get(task, version) };
      }),
  );
}
