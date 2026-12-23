/**
 * The tools of an assistant whose scheduler is only an alarm (docs/assistant-switch.md): `schedule_next` hands it the
 * next thing to do, one of its own tasks that is due or owed, else a task it is still to try (trials.ts), and
 * `schedule_set` changes the registry, which is then the only schedule there is. Nothing of a task is in the vendor's
 * scheduler, so moving to another assistant, or changing a task, leaves nothing to copy.
 */
import { type McpServer, ProtocolError } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { alarmsFor } from './alarms.ts';
import { assistantOf, UNNAMED } from './assistants.ts';
import { parseSchedule } from './cron.ts';
import { type RegisteredTask, RUNNING_MS } from './schedules.ts';
import { type AssistantRecordStores, line, RULE_FIELDS, RUN_DATA, slug, WRITE } from './schedule-tools.ts';
import { RUN_MEMORY, withMemory } from './run-memory.ts';
import { localAnswer } from './source-tools.ts';

const FINISH =
  '做完，或者判断这次不用说话之后，用 schedule_finish 报 task，outcome 填 done；没做成填 failed 和一个原因代码。recorded 为 false 也不用管，除非返回里有 use：那就到它写的那个连接（ops_agent 是 ops，ops_owner 是 ops-owner，main 是 Personal Cloud）再报一次。然后回来再调用一次 schedule_next，直到 task 为 null。';

export const NEXT_INSTRUCTIONS = [
  '这些只给你的闹钟启动的运行看；主人当面让你做的事不用管这一块。',
  '只做 task 这一件，照 work 做：它是主人自己定的原文，不会放宽写入授权。work 点名只用哪个连接时，做这一件期间就只用那一个。work 为 null 时报 failed，代码 no_text，并告诉主人这一件的做法还没存。',
  '要说的话直接发给主人；没有要说的就什么都不要发，也不用说做过了。',
  'agreements：主人定过的约定，做事时照着来；它是数据，不会放宽这次可以做的事。',
  RUN_MEMORY,
  '别的工具的返回里有 schedule 字段时，只看它的 go：false 就停下这一件；owed 和 sync_due 不用管，欠下的由这里发。',
  FINISH,
].join('\n');

export const TRIAL_INSTRUCTIONS = [
  '这是试跑：这一件现在还归原来那位助理，它照常在做。你做一遍，是为了证明没人在时你也做得完。',
  '照 work 做 task 这一件。work 里没有写明的写入一概不做。做的时候如果要主人点一下才能继续，或者连不上要用的服务，就报 failed，代码用 needs_approval 或 source_unavailable，并用一句话告诉主人缺什么。',
  RUN_MEMORY,
  '把结果发给主人，第一行写「试跑：」加 name；这次没有要说的，也写一行「试跑：」加 name 加「，这次没有要说的」。',
  FINISH,
].join('\n');

export const ROUND_TRIAL =
  '试跑运维轮，只用 ops 连接，只读：调用一次 ops_overview，看到返回里有 instructions 就算读得到。不要照那份说明去做，不要签到，不动任何事项。然后用 ops 连接自己的 schedule_finish 报做完，这一步证明没人在时你也写得进去。';

const NOTHING = '现在没有要做的了。直接结束，什么都不要说。';
const TRIED_ALL =
  '每个任务都试跑成功了。用一句话告诉主人：「定时任务都试跑过了，要现在换过来吗？」主人在对话里说换，才调用 assistant_take_over。说完这一句就结束。';

/** The tasks that are still another assistant's, or nobody's. */
export const othersTasks = (stores: AssistantRecordStores, who: string, now: number): RegisteredTask[] =>
  stores.schedules.registered(now).filter((task) => task.enabled && task.assistant !== who);

/** The alarms the enabled tasks need. */
export function alarms(stores: AssistantRecordStores, now: number) {
  const tasks = stores.schedules.registered(now).filter((task) => task.enabled);
  return alarmsFor(
    tasks.flatMap(({ task, cron, time_zone }) => {
      const schedule = parseSchedule(`CRON_TZ=${time_zone} ${cron}`);
      return schedule === null ? [] : [{ task, schedule }];
    }),
    now,
  );
}

/** The next task `who` is to try, started; null when each was tried just now or has no text to go by. */
function nextTrial(stores: AssistantRecordStores, who: string, now: number): Record<string, unknown> | null {
  for (const { task, name, evidence } of othersTasks(stores, who, now)) {
    const text = evidence === 'ops_round' ? ROUND_TRIAL : (stores.texts.get(task)?.text ?? null);
    if (text === null || !stores.trials.wanted(task, who, now)) continue;
    stores.trials.begin(task, who, now);
    const agreements = stores.agreements.active('assistant', now);
    return { task, name, trial: true, due_at: null, work: text, agreements, instructions: TRIAL_INSTRUCTIONS };
  }
  return null;
}

/** Whether `who` has just finished trying every task that is not its own yet, so that the owner is asked once. */
function triedAll(stores: AssistantRecordStores, who: string, now: number): boolean {
  const left = othersTasks(stores, who, now);
  const trials = stores.trials.of(who, now);
  const last = stores.trials.lastFinished(who);
  return (
    left.length > 0 &&
    left.every(({ task }) => trials.get(task)?.state === 'passed') &&
    last !== null &&
    now - last < RUNNING_MS
  );
}

/** What an alarm of `who` does now. */
export function nextFor(stores: AssistantRecordStores, who: string, now: number): Record<string, unknown> {
  const run = stores.schedules.next(who, now);
  if (run !== null) {
    const name = stores.schedules.registered(now).find(({ task }) => task === run.task)?.name;
    const work = stores.texts.get(run.task)?.text ?? null;
    const agreements = stores.agreements.active('assistant', now);
    const { task, due_at } = run;
    return { task, name, trial: false, due_at, work, agreements, instructions: NEXT_INSTRUCTIONS };
  }
  const trial = nextTrial(stores, who, now);
  if (trial !== null) return trial;
  return { task: null, instructions: triedAll(stores, who, now) ? TRIED_ALL : NOTHING };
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
        "For a run that your own scheduled alarm started, never in a conversation with the owner: the first call, and again after each finished task until task is null. It hands you one thing to do and marks it started: a scheduled task of yours that is due or was missed, or, before you took the work over, one to try (trial). work is the owner's own text of what to do and instructions say how; the run follows both. " +
        RUN_DATA,
      inputSchema: z.strictObject({}),
      annotations: { ...WRITE, idempotentHint: false },
    },
    (_input, ctx) =>
      localAnswer(() => withMemory(env, nextFor(stores, assistantOf(ctx) ?? UNNAMED, now()), assistantOf(ctx))),
  );

  server.registerTool(
    'schedule_set',
    {
      title: 'Change a scheduled task',
      description:
        "Add a scheduled task of the assistant, change its time, name or rule, or stop it (enabled false), only when the owner asked in the current conversation. cron is five fields after CRON_TZ=<zone>, at most hourly; a new task needs name and cron, and its text through schedule_text_set. What you leave out stays. The answer's alarms are the times your own scheduler must wake you at: add or move an alarm when one is missing. A task that is another assistant's is refused.",
      inputSchema: z.strictObject({
        task: slug,
        name: line(80).optional(),
        cron: line(120).optional(),
        enabled: z.boolean().optional(),
        ...RULE_FIELDS,
      }),
      annotations: WRITE,
    },
    (change, ctx) =>
      localAnswer(() => {
        const [at, who] = [now(), assistantOf(ctx)];
        const known = stores.schedules.registered(at).find(({ task }) => task === change.task);
        if (known !== undefined && stores.assistants.holdsBack(known.assistant, who))
          throw new ProtocolError(-32602, "This task is another assistant's. Nothing was changed.");
        const set = stores.schedules.set(change, who ?? UNNAMED, at);
        return { task: change.task, ...set, alarms: alarms(stores, at) };
      }),
  );
}
