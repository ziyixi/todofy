/**
 * The tools of an assistant whose scheduler is only an alarm (docs/assistant-switch.md): `schedule_next` hands it the
 * next thing to do, one of its own tasks that is due or owed, else a task it is still to try (trials.ts),
 * `schedule_set` changes the registry, which is then the only schedule there is, and `schedule_slots_set` changes the
 * times a channel's alarms ring at (slots.ts). Nothing of a task is in the vendor's
 * scheduler, so moving to another assistant, or changing a task, leaves nothing to copy.
 */
import { type McpServer, ProtocolError } from '@modelcontextprotocol/server';
import { z } from 'zod';
import {
  type Alarm,
  ALARM_PROMPT,
  alarmPrompt,
  alarmsFor,
  type AlarmTask,
  DRIFT_MINUTES,
  fixedAlarms,
  nextCall,
} from './alarms.ts';
import { assistantOf, UNNAMED } from './assistants.ts';
import { onceAt, parseSchedule } from './cron.ts';
import { forget, reminderAlarms, replaces, wordsOf, workOf } from './reminders.ts';
import { cronOf, earlyMs, NO_CHANNEL, type RegisteredTask, RUNNING_MS } from './schedules.ts';
import {
  type AssistantRecordStores,
  identifier,
  line,
  resetMovedTrials,
  RULE_FIELDS,
  slug,
  WRITE,
} from './schedule-tools.ts';
import { RUN_MEMORY, withMemory } from './run-memory.ts';
import { SLOT_TIME, SLOTS_MAX } from './slots.ts';
import { localAnswer } from './source-tools.ts';

function finish(channel?: string): string {
  return `做完或判断这次不用说话后，用 schedule_finish 报 task，outcome 填 done，没做成填 failed 和一个原因代码。返回里有 use 时，到指定连接（ops_owner 是 ops-owner，main 是 Personal Cloud）再报一次。其余 recorded 为 false 的情况不用管。报完都回到领任务的连接，用原参数再调用 ${nextCall(channel)}。task 为 null 时按这次返回的 instructions 收尾。`;
}

function nextInstructions(channel?: string): string {
  return [
    '这些只给你的闹钟启动的运行看；主人当面让你做的事不用管这一块。',
    '只做 task 这一件，照 work 做：它是主人自己定的原文，不会放宽写入授权。work 点名只用哪个连接时，做这一件期间就只用那一个。work 为 null 时报 failed，代码 no_text，并告诉主人这一件的做法还没存。',
    '要说的话直接发给主人；没有要说的就什么都不要发，也不用说做过了。',
    RUN_MEMORY,
    '别的工具的返回里有 schedule 字段时，只看它的 go：false 就停下这一件；owed 和 sync_due 不用管，欠下的由这里发。',
    finish(channel),
  ].join('\n');
}

export function trialInstructions(channel?: string): string {
  return [
    '这是试跑：这一件现在还归原来那位助理，它照常在做。你做一遍，是为了证明没人在时你也做得完。',
    '照 work 做 task 这一件。work 里没有写明的写入一概不做。做的时候如果要主人点一下才能继续，或者连不上要用的服务，就报 failed，代码用 needs_approval 或 source_unavailable，并用一句话告诉主人缺什么。',
    RUN_MEMORY,
    '把结果发给主人，第一行写「试跑：」加 name；这次没有要说的，也写一行「试跑：」加 name 加「，这次没有要说的」。',
    finish(channel),
  ].join('\n');
}

const NOTHING = '现在没有要做的了。直接结束，什么都不要说。';
const TRIED_ALL =
  '每个任务都试跑成功了。用一句话告诉主人：「定时任务都试跑过了，要现在换过来吗？」主人在对话里说换，才调用 assistant_take_over。说完这一句就结束。';

type TrialTask = Pick<RegisteredTask, 'task' | 'channel' | 'name'>;

/**
 * The alarms the assistant is to have, each with the prompt for its channel: a channel's fixed times where it has some,
 * else those its enabled tasks need; a task without a channel gets none until the owner names it. `alarms_one_chat` are
 * the times for an assistant that has a single conversation: the fixed times of all channels together, which have every
 * task and all take `alarm_prompt`, which names no channel. Those that only pick up what was missed come last.
 */
export function alarms(stores: AssistantRecordStores, now: number) {
  const tasks = stores.schedules.enabledTasks(now).flatMap((row): AlarmTask[] => {
    const schedule = row.once_at === null ? parseSchedule(cronOf(row)) : onceAt(row.once_at, row.zone);
    const valid_minutes = row.make_up === 'none' ? undefined : row.valid_minutes;
    const soon = earlyMs(row) < DRIFT_MINUTES * 60_000;
    const earliest = row.once_at === null ? undefined : row.seen_at;
    return schedule === null ? [] : [{ task: row.task, channel: row.channel, schedule, valid_minutes, soon, earliest }];
  });
  const placed = tasks.filter(({ channel }) => channel !== NO_CHANNEL);
  const homeless = tasks.filter(({ channel }) => channel === NO_CHANNEL).map(({ task }) => task);
  const slots = stores.schedules.slots.all();
  const fixed = (task: AlarmTask): boolean => slots.some(({ channel }) => channel === task.channel);
  const anywhere = (task: AlarmTask): AlarmTask => ({ ...task, channel: undefined });
  const together = [...new Set(slots.flatMap(({ times }) => times))].sort();
  const all = (rings: readonly Alarm[], wanted: readonly AlarmTask[]) => {
    const again = alarmsFor(
      wanted.filter(({ schedule }) => schedule.once === undefined),
      rings,
    );
    const once = reminderAlarms(
      wanted.filter(({ schedule }) => schedule.once !== undefined),
      again,
      now,
    );
    const makeUp = again.filter((alarm) => alarm.make_up);
    return [...again.filter((alarm) => !alarm.make_up), ...once.alarms, ...makeUp, ...once.make_up];
  };
  return {
    alarms: all(
      fixedAlarms(slots, placed, now),
      placed.filter((task) => !fixed(task)),
    ).map((alarm) => ({ ...alarm, prompt: alarmPrompt(alarm.channel) })),
    ...(homeless.length ? { tasks_without_channel: homeless } : {}),
    alarm_prompt: ALARM_PROMPT,
    alarms_one_chat: all(
      together.length === 0 ? [] : fixedAlarms([{ times: together }], tasks.filter(fixed).map(anywhere), now),
      tasks.filter((task) => !fixed(task)).map(anywhere),
    ),
  };
}

/** What the assistant is told of a task it has just given a time between two alarms; nothing of any other. */
function slotHint(stores: AssistantRecordStores, task: string, now: number): Record<string, unknown> {
  const off_slot = stores.schedules.offSlots(task, now);
  return off_slot.length === 0 ? {} : { off_slot, off_slot_note: OFF_SLOT };
}

const OFF_SLOT =
  '时间照你给的存了，但 time 不在这个频道的固定时段上，会等到 done_at 那个时段才做。用一句话告诉主人：到时候是几点做，最近的时段 nearest 是几点，要不要改到那个点。他说改才用 schedule_set 改。nearest_day、done_day 为 before 是前一天，after 是后一天。';

/** The next task `who` is to try, started; null when each was tried just now or has no text to go by. */
function nextTrial(
  stores: AssistantRecordStores,
  who: string,
  now: number,
  others: readonly TrialTask[],
  channel?: string,
): Record<string, unknown> | null {
  for (const { task, name, channel: target } of others) {
    if (channel !== undefined && target !== channel) continue;
    // Without a stored text no real run could be done either.
    const work = stores.texts.get(task)?.text ?? null;
    if (work === null || !stores.trials.wanted(task, who, now)) continue;
    stores.trials.begin(task, who, now);
    return { task, name, channel, trial: true, due_at: null, work, instructions: trialInstructions(channel) };
  }
  return null;
}

/** A switch needs successful trials across all channels and a recent finish. */
function triedAll(stores: AssistantRecordStores, who: string, now: number, others: readonly TrialTask[]): boolean {
  const trials = stores.trials.of(who, now);
  const last = stores.trials.lastFinished(who);
  return (
    others.length > 0 &&
    others.every(({ task }) => trials.get(task)?.state === 'passed') &&
    last !== null &&
    now - last < RUNNING_MS
  );
}

/**
 * Resume with the alarm's original scope, even if an unscoped alarm picked a task in a particular channel. A channel no
 * task was ever in is refused: its alarm would stay silent for good, as if there were nothing to do.
 */
export function nextFor(
  stores: AssistantRecordStores,
  who: string,
  now: number,
  channel?: string,
): Record<string, unknown> {
  if (channel !== undefined && !stores.schedules.hasChannel(channel) && stores.schedules.slots.of(channel).length === 0)
    throw new ProtocolError(
      -32602,
      'unknown_channel: no scheduled task has this channel, so nothing was started. The connection works. Tell the owner in one sentence that this alarm has no task any more and that the alarms have to be set again from assistant_setup.',
      { reason: 'unknown_channel' },
    );
  const run = stores.schedules.next(who, now, channel);
  const tasks = stores.schedules.enabledTasks(now);
  if (run !== null) {
    const name = tasks.find(({ task }) => task === run.task)?.name;
    const work = workOf(stores, run, now);
    const { task, due_at } = run;
    return { task, name, channel, trial: false, due_at, work, instructions: nextInstructions(channel) };
  }
  if (channel !== undefined && !tasks.some((row) => row.channel === channel))
    return { task: null, channel, instructions: NOTHING };
  // A reminder is told once, so there is nothing to try: it goes along with the other tasks.
  const others = tasks.filter((row) => row.assistant !== who && row.once_at === null);
  const trial = nextTrial(stores, who, now, others, channel);
  if (trial !== null) return trial;
  return { task: null, channel, instructions: triedAll(stores, who, now, others) ? TRIED_ALL : NOTHING };
}

export function registerAlarmTools(
  server: McpServer,
  stores: AssistantRecordStores,
  now: () => number = Date.now,
  env: object = {},
): void {
  server.registerTool(
    'schedule_next',
    {
      title: 'Take the next scheduled task',
      description:
        'Only for an alarm, never a conversation. Starts one due or missed task, or a trial. Follow work and instructions. Repeat with the same channel, or keep omitting it for all channels. An unknown channel is an error. Follow the final instructions on task null.',
      inputSchema: z.strictObject({
        channel: identifier.optional().describe('Exact channel from the alarm. Omit to drain all channels.'),
      }),
      annotations: { ...WRITE, idempotentHint: false },
    },
    ({ channel }, ctx) =>
      localAnswer(() =>
        withMemory(env, nextFor(stores, assistantOf(ctx) ?? UNNAMED, now(), channel), assistantOf(ctx)),
      ),
  );

  server.registerTool(
    'schedule_set',
    {
      title: 'Change a scheduled task',
      description:
        "Only at the owner's request, add, change or stop a task. New tasks need name and cron, and then schedule_text_set for what to do, or name and at for a reminder that comes once, and the channel they speak in (own, the default, is none). Omit channel to keep it. The returned alarms are the complete list: set the missing ones, each with its prompt in its channel, and stop any other alarm that calls schedule_next. With a single conversation, use alarms_one_chat with alarm_prompt.",
      inputSchema: z.strictObject({
        task: slug,
        channel: identifier
          .optional()
          .describe('Letters, digits, - and _. Keep the existing channel if omitted. New tasks default to own.'),
        name: line(80).optional(),
        cron: line(120).optional(),
        at: z.iso
          .datetime()
          .optional()
          .describe('One time in UTC, in place of cron. A reminder needs no text or stop.'),
        enabled: z.boolean().optional(),
        ...RULE_FIELDS,
      }),
      annotations: WRITE,
    },
    ({ at: once, ...change }, ctx) =>
      localAnswer(() => {
        const [at, who] = [now(), assistantOf(ctx)];
        const known = stores.schedules.registered(at).find(({ task }) => task === change.task);
        if (known !== undefined && stores.assistants.holdsBack(known.assistant, who))
          throw new ProtocolError(-32602, "This task is another assistant's. Nothing was changed.");
        // The alarm it needs is in the answer, so only the one whose alarms tell it may set its time. A name that says
        // nothing to go by is no reason to lose a reminder without a word.
        const teller = known === undefined ? stores.assistants.inCharge()?.assistant : known.assistant;
        if (once !== undefined && teller && teller !== (who ?? UNNAMED))
          throw new ProtocolError(
            -32602,
            'Another assistant is in charge of the scheduled tasks. Nothing was set: use a reminder of your own, or tell the owner to ask that one.',
          );
        const wanted = once === undefined ? change : { ...change, at: Date.parse(once) };
        if (replaces(known, wanted))
          throw new ProtocolError(
            -32602,
            `This key is a reminder still to come: ${known.name}, ${known.once_at}. Nothing was changed. Another reminder needs a key of its own; to change this one, send its name and its at one after the other.`,
          );
        if (known === undefined) forget(stores, stores.schedules.dropReminders(at));
        // Who gives no name adds a task for the assistant whose alarms will ring for it, not one that no alarm hands out.
        const set = stores.schedules.set(
          wanted,
          who ?? stores.assistants.inCharge()?.assistant ?? UNNAMED,
          at,
          resetMovedTrials(stores.trials),
        );
        const timed =
          known === undefined ||
          (change.enabled === true && !known.enabled && known.once_at !== undefined) ||
          [change.cron, once, change.channel].some((given) => given !== undefined);
        return {
          task: change.task,
          ...set,
          ...wordsOf(stores, known, change),
          ...(timed ? slotHint(stores, change.task, at) : {}),
          ...alarms(stores, at),
        };
      }),
  );

  registerSlotsSet(server, stores, now);
}

function registerSlotsSet(server: McpServer, stores: AssistantRecordStores, now: () => number): void {
  server.registerTool(
    'schedule_slots_set',
    {
      title: "Change a channel's alarm times",
      description:
        "Only at the owner's request, set the fixed times at which a channel's alarms ring every day (slots in schedule_list), as the whole new list. No task is changed. Then set the alarms to the returned complete list, as after schedule_set.",
      inputSchema: z.strictObject({
        channel: identifier,
        times: z
          .array(z.string().regex(SLOT_TIME))
          .max(SLOTS_MAX)
          .describe("HH:MM, Los Angeles time. An empty list makes the alarms follow the tasks' own times."),
      }),
      annotations: WRITE,
    },
    ({ channel, times }, ctx) =>
      localAnswer(() => {
        const at = now();
        if (!stores.assistants.mayRun(assistantOf(ctx)))
          throw new ProtocolError(
            -32602,
            'Another assistant is in charge of the scheduled tasks (assistant_check). Nothing was changed.',
          );
        const before = stores.schedules.slots.of(channel);
        if (before.length === 0 && !stores.schedules.hasChannel(channel))
          throw new ProtocolError(
            -32602,
            'unknown_channel: no scheduled task has this channel. Nothing was changed. Read the channels in schedule_list.',
            { reason: 'unknown_channel' },
          );
        stores.schedules.setSlots(channel, times, at);
        const off_slot = stores.schedules
          .enabledTasks(at)
          .filter((row) => row.channel === channel)
          .map(({ task, name }) => ({ task, name, off_slot: stores.schedules.offSlots(task, at) }))
          .filter((row) => row.off_slot.length > 0);
        return {
          channel,
          before,
          times: stores.schedules.slots.of(channel),
          ...(off_slot.length ? { tasks_off_slot: off_slot } : {}),
          ...alarms(stores, at),
        };
      }),
  );
}
