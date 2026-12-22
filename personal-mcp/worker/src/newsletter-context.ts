/**
 * What the daily newsletter may know about the owner's day (`NewsletterBridge.context`, index.ts), read right before
 * it renders an edition: `today` lists the open tasks that carry a real deadline or a time of day, for today and the
 * week ahead, and `agreements` what the owner has settled about reminders. Todofy's hooks host relays the answer
 * under the newsletter's existing credential.
 *
 * The rest of the day has its own owner: a task the owner only planned for a day belongs to the Focus queue and the
 * morning brief, and mail reaches the newsletter through Todofy's report. Each source is read on its own; one that
 * fails is named in `unavailable` and the edition goes out without it. The titles are the owner's data: they are
 * never logged, and the newsletter prints them itself instead of showing them to a model.
 */
import type { Task } from '@ziyixi/proto/tasks/ui/v1/task_pb';
import { createTasksClient, type TaskToolEnv } from './tasks.ts';

/** Where the owner lives: the days and times of the answer are read in this zone. */
export const OWNER_TIME_ZONE = 'America/Los_Angeles';
/** Today and the seven days after it. */
export const CONTEXT_DAYS = 8;
/** Bounds of the answer; the newsletter shows far fewer. */
export const MAX_DATED_TASKS = 40;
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

/** An open task on a day: `timed` when it has a time that day, `deadline` when it has to be done by then. */
export interface DatedTask {
  /** Stable across days, `todo.tasks.<task ID>`: what an edition says it has already shown. */
  key: string;
  title: string;
  kind: 'timed' | 'deadline';
  /** YYYY-MM-DD. */
  day: string;
  /** HH:MM, or '' for a deadline. */
  time: string;
}

/** Something the owner settled (the assistant's records); none until those records exist. */
export interface Agreement {
  key: string;
  kind: 'preference' | 'decision' | 'in_progress';
  text: string;
  decided_on: string;
  expires_on: string | null;
  /** Prefixes of the reminder keys the owner no longer wants to see. */
  mutes: string[];
}

export interface NewsletterContext {
  version: 1;
  as_of: string;
  day: string;
  today: { tasks: DatedTask[] };
  agreements: Agreement[];
  unavailable: ('today' | 'agreements')[];
}

/** The owner's calendar day at a moment, YYYY-MM-DD. */
export const ownerDay = (at: Date): string => DAY_FORMAT.format(at);

function addDays(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

/** When a task falls: its time if it has one, else its deadline; null for a task that is only planned for a day. */
function dated(task: Task): Pick<DatedTask, 'kind' | 'day' | 'time'> | null {
  const at = task.dueDatetime ? new Date(task.dueDatetime) : null;
  if (at && !Number.isNaN(at.getTime())) return { kind: 'timed', day: ownerDay(at), time: TIME_FORMAT.format(at) };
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
      const when = dated(task);
      if (task.completed || task.archived || !when || when.day < day || when.day > last) return [];
      return [{ key: `todo.tasks.${task.id}`, title: Array.from(task.title).slice(0, MAX_TITLE).join(''), ...when }];
    })
    .sort((a, b) => (`${a.day}${a.time || '~'}${a.title}` < `${b.day}${b.time || '~'}${b.title}` ? -1 : 1))
    .slice(0, MAX_DATED_TASKS);
}

/** The context as of `now`. Never rejects: a source that cannot be read is empty and named. */
export async function newsletterContext(
  env: TaskToolEnv,
  agreements: () => Agreement[] | Promise<Agreement[]>,
  now: Date = new Date(),
): Promise<NewsletterContext> {
  const day = ownerDay(now);
  const unavailable: NewsletterContext['unavailable'] = [];
  const read = async <T>(name: 'today' | 'agreements', source: () => T[] | Promise<T[]>): Promise<T[]> => {
    try {
      return await source();
    } catch {
      unavailable.push(name);
      return [];
    }
  };
  const [tasks, settled] = await Promise.all([
    read('today', () => datedTasks(env, day)),
    read('agreements', agreements),
  ]);
  return { version: 1, as_of: now.toISOString(), day, today: { tasks }, agreements: settled, unavailable };
}
