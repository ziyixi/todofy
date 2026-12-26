/**
 * What the daily newsletter may know about the owner's day (`NewsletterBridge.context`, index.ts), read right before
 * it renders an edition: `today` lists the open tasks that carry a real deadline or a time of day, for today and the
 * two weeks ahead, and those the owner put on today without either; `agreements` what the owner's memory says for the
 * newsletter; `missing` what they are missing now by Home's errors, and only while Claude is away. Todofy's hooks host
 * relays the answer under the newsletter's existing credential.
 *
 * The rest has its own owner: overdue tasks and what is planned for later days belong to the morning brief, and mail
 * reaches the newsletter through Todofy's report. Each source is read on its own; one that fails is named in
 * `unavailable` and the edition goes out without it. The titles are the owner's data: they are never logged, and the
 * newsletter prints them itself instead of showing them to a model.
 */
import { within } from '@ziyixi/worker-kit/dependency';
import { createHttpClient } from '@ziyixi/proto/http-client';
import { Memory_Kind as Kind, Memory_State as State, type Memory } from '@ziyixi/proto/memory/ui/v1/memory_pb';
import { MemoryUiService } from '@ziyixi/proto/memory/ui/v1/memory_ui_service_pb';
import type { Task } from '@ziyixi/proto/tasks/ui/v1/task_pb';
import { OWNER_TIME_ZONE } from './cron.ts';
import type { OpsOwnerToolEnv } from './ops-owner-tools.ts';
import { bindingTransport } from './source-tools.ts';
import { createTasksClient, type TaskToolEnv } from './tasks.ts';

/** Today and the two weeks after it. */
export const CONTEXT_DAYS = 15;
/** Bounds of the answer; the newsletter shows far fewer. */
export const MAX_DATED_TASKS = 40;
export const MAX_AGREEMENTS = 30;
export const MAX_MISSING = 5;
/**
 * The assistant tells the owner once a day what they are missing; so long without its report, nobody did. The
 * newsletter is written by another provider's model, so it still goes out while Claude's quota is used up.
 */
export const REPORT_LATE_MS = 26 * 3_600_000;
// Leave room for both HTTP hops inside the reader's eight-second budget.
const SOURCE_MS = 5_000;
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

/** Something the owner is missing now, in the words of its error's card. */
export interface Missing {
  text: string;
  /** Since when, and that moment on the owner's clock, HH:MM. */
  day: string;
  time: string;
}

/** `ASSISTANT_MEMORY` is the memory app, which Personal MCP's tools read and write too (tools/assistant). */
export type NewsletterContextEnv = TaskToolEnv &
  Pick<OpsOwnerToolEnv, 'HOME_OPS_OWNER'> & { ASSISTANT_MEMORY?: Fetcher };

export interface NewsletterContext {
  version: 1;
  as_of: string;
  day: string;
  today: { tasks: DatedTask[] };
  /** The memories in force that are marked for the newsletter or silence some of its reminders, the newest first. */
  agreements: Agreement[];
  /** The longest missing first; empty while the assistant reports as usual and a repair run answers Home. */
  missing: Missing[];
  unavailable: ('today' | 'agreements' | 'missing')[];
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

/**
 * What the owner is missing now, while Claude is away: Home wakes the repair run and nobody answers, or the assistant
 * has not taken Home's daily report for REPORT_LATE_MS. A light read leaves the next report's start where it is. What
 * is repaired and only waits to show is left out.
 */
async function missingNow({ HOME_OPS_OWNER }: NewsletterContextEnv, now: Date): Promise<Missing[]> {
  const { broken, health } = await HOME_OPS_OWNER.readBrief({ mode: 'light' });
  const told = health.brief_read_at ? Date.parse(health.brief_read_at) : null;
  const away = health.repair_unanswered === true || told === null || now.getTime() - told > REPORT_LATE_MS;
  if (!away) return [];
  return (broken?.items ?? [])
    .filter(({ repaired }) => !repaired)
    .slice(0, MAX_MISSING)
    .map(({ loss_text, opened_at }) => {
      const since = new Date(opened_at);
      return { text: loss_text, day: ownerDay(since), time: TIME_FORMAT.format(since) };
    });
}

/** The context as of `now`. Never rejects: a source that cannot be read is empty and named. */
export async function newsletterContext(env: NewsletterContextEnv, now: Date = new Date()): Promise<NewsletterContext> {
  const day = ownerDay(now);
  const unavailable: NewsletterContext['unavailable'] = [];
  const read = async <T>(name: NewsletterContext['unavailable'][number], source: () => Promise<T[]>): Promise<T[]> => {
    try {
      return await within(name, SOURCE_MS, source());
    } catch {
      unavailable.push(name);
      return [];
    }
  };
  const [tasks, settled, missing] = await Promise.all([
    read('today', () => datedTasks(env, day)),
    read('agreements', () => agreements(env)),
    read('missing', () => missingNow(env, now)),
  ]);
  return { version: 1, as_of: now.toISOString(), day, today: { tasks }, agreements: settled, missing, unavailable };
}
