/**
 * What the daily newsletter may know about the owner's day (`NewsletterBridge.context`, index.ts), read right before
 * it renders an edition: `today` lists the open tasks that carry a real deadline or a time of day, for today and the
 * two weeks ahead, and those the owner put on today without either; `agreements` what the owner has settled about
 * reminders. Todofy's hooks host relays the answer under the newsletter's existing credential.
 *
 * The rest has its own owner: overdue tasks and what is planned for later days belong to the morning brief, and mail
 * reaches the newsletter through Todofy's report. Each source is read on its own; one that fails is named in
 * `unavailable` and the edition goes out without it. The titles are the owner's data: they are never logged, and the
 * newsletter prints them itself instead of showing them to a model.
 */
import type { Task } from '@ziyixi/proto/tasks/ui/v1/task_pb';
import type { ActiveAgreement } from './agreements.ts';
import { createTasksClient, type TaskToolEnv } from './tasks.ts';

/** Where the owner lives: the days and times of the answer are read in this zone. */
export const OWNER_TIME_ZONE = 'America/Los_Angeles';
/** Today and the two weeks after it. */
export const CONTEXT_DAYS = 15;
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

export interface NewsletterContext {
  version: 1;
  as_of: string;
  day: string;
  today: { tasks: DatedTask[] };
  /** What the owner said the newsletter should go by (the assistant's records, agreements.ts). */
  agreements: ActiveAgreement[];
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

/** The context as of `now`. Never rejects: a source that cannot be read is empty and named. */
export async function newsletterContext(
  env: TaskToolEnv,
  agreements: () => ActiveAgreement[] | Promise<ActiveAgreement[]>,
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
