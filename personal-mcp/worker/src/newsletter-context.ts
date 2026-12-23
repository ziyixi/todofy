/**
 * What the daily newsletter may know about the owner's day (`NewsletterBridge.context`, index.ts), read right before
 * it renders an edition: `today` lists the open tasks that carry a real deadline or a time of day, for today and the
 * two weeks ahead, and those the owner put on today without either; `agreements` what the owner's memory says for the
 * newsletter. Todofy's hooks host relays the answer under the newsletter's existing credential.
 *
 * The rest has its own owner: overdue tasks and what is planned for later days belong to the morning brief, and mail
 * reaches the newsletter through Todofy's report. Each source is read on its own; one that fails is named in
 * `unavailable` and the edition goes out without it. The titles are the owner's data: they are never logged, and the
 * newsletter prints them itself instead of showing them to a model.
 */
import { createHttpClient } from '@ziyixi/proto/http-client';
import { Memory_Kind as Kind, Memory_State as State, type Memory } from '@ziyixi/proto/memory/ui/v1/memory_pb';
import { MemoryUiService } from '@ziyixi/proto/memory/ui/v1/memory_ui_service_pb';
import type { Task } from '@ziyixi/proto/tasks/ui/v1/task_pb';
import { bindingTransport } from './source-tools.ts';
import { createTasksClient, type TaskToolEnv } from './tasks.ts';

/** Where the owner lives: the days and times of the answer are read in this zone. */
export const OWNER_TIME_ZONE = 'America/Los_Angeles';
/** Today and the two weeks after it. */
export const CONTEXT_DAYS = 15;
/** Bounds of the answer; the newsletter shows far fewer. */
export const MAX_DATED_TASKS = 40;
export const MAX_AGREEMENTS = 30;
const PAGE_SIZE = 100;
const MAX_TITLE = 200;

const DAY_FORMAT = new Intl.DateTimeFormat('en-CA', {
  timeZone: OWNER_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
const TIME_FORMAT = new Intl.DateTimeFormat('en-GB', {
  timeZone: OWNER_TIME_ZONE,
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

/** An open task on a day: `timed` has a time that day, `deadline` is due by then, `planned` is only put on today. */
export interface DatedTask {
  /** Stable across days, `todo.tasks.<task ID>`: what an edition says it has already shown. */
  key: string;
  title: string;
  kind: 'timed' | 'deadline' | 'planned';
  /** YYYY-MM-DD. */
  day: string;
  /** HH:MM, or '' for a deadline and a planned task. */
  time: string;
}

/** A memory for the newsletter, in the words version 1 of the answer has for it. */
export interface Agreement {
  key: string;
  kind: 'fact' | 'preference' | 'decision' | 'in_progress';
  /** '' when the owner opened no more of it than its mutes: only a memory marked for the newsletter leaves with its text. */
  text: string;
  decided_on: string;
  expires_on: string | null;
  /** Prefixes of the reminder keys it silences. */
  mutes: string[];
}

/** `ASSISTANT_MEMORY` is the memory app, which Personal MCP's tools read and write too (tools/assistant). */
export type NewsletterContextEnv = TaskToolEnv & { ASSISTANT_MEMORY?: Fetcher };

export interface NewsletterContext {
  version: 1;
  as_of: string;
  day: string;
  today: { tasks: DatedTask[] };
  /** The memories in force that are marked for the newsletter or silence some of its reminders, the newest first. */
  agreements: Agreement[];
  unavailable: ('today' | 'agreements')[];
}

/** The owner's calendar day at a moment, YYYY-MM-DD. */
export const ownerDay = (at: Date): string => DAY_FORMAT.format(at);

function addDays(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

/** When a task falls: its time if it has one, else today if it is planned for today, else its deadline. */
function dated(task: Task, today: string): Pick<DatedTask, 'kind' | 'day' | 'time'> | null {
  const at = task.dueDatetime ? new Date(task.dueDatetime) : null;
  if (at && !Number.isNaN(at.getTime())) return { kind: 'timed', day: ownerDay(at), time: TIME_FORMAT.format(at) };
  if (task.dueDate === today && task.deadline !== today) return { kind: 'planned', day: today, time: '' };
  return task.deadline ? { kind: 'deadline', day: task.deadline, time: '' } : null;
}

async function datedTasks(env: TaskToolEnv, day: string): Promise<DatedTask[]> {
  const last = addDays(day, CONTEXT_DAYS - 1);
  const page = await createTasksClient(env).listTasks({
    view: 'filter',
    query: `next ${String(CONTEXT_DAYS)} days | (deadline after: ${addDays(day, -1)} & deadline before: ${addDays(last, 1)})`,
    orderBy: 'due_date',
    pageSize: PAGE_SIZE,
  });
  return page.tasks
    .flatMap((task): DatedTask[] => {
      const when = dated(task, day);
      if (task.completed || task.archived || !when || when.day < day || when.day > last) return [];
      return [{ key: `todo.tasks.${task.id}`, title: Array.from(task.title).slice(0, MAX_TITLE).join(''), ...when }];
    })
    .sort((a, b) => (`${a.day}${a.time || '~'}${a.title}` < `${b.day}${b.time || '~'}${b.title}` ? -1 : 1))
    .slice(0, MAX_DATED_TASKS);
}

const KINDS: Partial<Record<Kind, Agreement['kind']>> = {
  [Kind.PREFERENCE]: 'preference',
  [Kind.DECISION]: 'decision',
  [Kind.ONGOING]: 'in_progress',
};

async function agreements({ ASSISTANT_MEMORY }: NewsletterContextEnv): Promise<Agreement[]> {
  if (ASSISTANT_MEMORY === undefined) throw new Error('unavailable');
  const client = createHttpClient(MemoryUiService, bindingTransport(ASSISTANT_MEMORY, 'https://memory.internal'));
  const memories: Memory[] = [];
  let pageToken = '';
  do {
    const page = await client.listMemories({ pageToken });
    memories.push(...page.memories);
    pageToken = page.nextPageToken;
  } while (pageToken !== '');
  return memories
    .filter(({ state, newsletter, mutes }) => state === State.ACTIVE && (newsletter || mutes.length > 0))
    .map(({ name, kind, newsletter, summary, firstDay, lastDay, mutes }) => ({
      key: name.replace(/^memories\//, ''),
      kind: KINDS[kind] ?? 'fact',
      text: newsletter ? summary : '',
      decided_on: firstDay,
      expires_on: lastDay || null,
      mutes,
    }))
    .sort((a, b) => b.decided_on.localeCompare(a.decided_on) || a.key.localeCompare(b.key))
    .slice(0, MAX_AGREEMENTS);
}

/** The context as of `now`. Never rejects: a source that cannot be read is empty and named. */
export async function newsletterContext(env: NewsletterContextEnv, now: Date = new Date()): Promise<NewsletterContext> {
  const day = ownerDay(now);
  const unavailable: NewsletterContext['unavailable'] = [];
  const read = async <T>(name: 'today' | 'agreements', source: () => Promise<T[]>): Promise<T[]> => {
    try {
      return await source();
    } catch {
      unavailable.push(name);
      return [];
    }
  };
  const [tasks, settled] = await Promise.all([
    read('today', () => datedTasks(env, day)),
    read('agreements', () => agreements(env)),
  ]);
  return { version: 1, as_of: now.toISOString(), day, today: { tasks }, agreements: settled, unavailable };
}
