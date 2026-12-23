/**
 * The Tasks sink (../../docs/design.md §7): the outbox becomes tasks in Tasks through its create-only TaskInbox (the
 * TASKS service binding, `props.source = "watch"`; proto/tasks/inbox/v1). It replaced Todofy's task intents on
 * 2026-10-21.
 *
 * - The digest: once a UTC day, at the first alarm from DIGEST_UTC_HOUR, every pending event (both policies) becomes
 *   one task `digest-<day>` with one subtask per watch.
 * - Urgent changes: each watch with a change confirmed on an URGENT watch becomes its own task `urgent-<change id>` in
 *   the same alarm, while the tasks still open (of any day) plus those created this UTC day plus one for a digest not
 *   yet frozen stay below INTENTS_PER_DAY. One past them waits for the digest. BROKEN and auto-paused watches are only
 *   in the digest.
 *
 * What a task says (the owner decision of 2026-10-01): only the owner's name for the watch, the trigger type and a
 * count, and a link to the watch in this app (`https://<host>/watches/<id>`). Never the page's text, the watched URL or
 * a summary: page content is untrusted (a page could address an assistant that reads the owner's tasks), and the
 * watched URL stays in the object.
 *
 * Delivery is the shared outbox (@ziyixi/notify-kit): `take` adds each task to it in the transaction that marks its
 * events delivered (notify.ts), and `flush` sends what is due, the digest first, each task once whatever fails.
 */
import { outboxOps, TaskOutbox, type NewTask, type TaskInbox } from '@ziyixi/notify-kit';
import type { InboxSubtask, TaskInboxService } from '@ziyixi/proto/tasks/inbox/v1/task_inbox_wire';
import type { TriggerKind } from './config.ts';
import { nextUtcMidnight, utcDay } from './etiquette.ts';
import {
  AUTO_PAUSE_AFTER_MS,
  DAY,
  DIGEST_UTC_HOUR,
  HOUR,
  INTENTS_PER_DAY,
  SUBTASKS_MAX,
  TASK_TITLE_MAX,
} from './limits.ts';
import { eventsByIds, urgentWaiting, type NotificationSink, type SinkWants, type WatchEvent } from './notify.ts';
import type { Store } from './store.ts';

/** Tasks' named entrypoint "TaskInbox" as this app sees it: the generated TaskInboxService (wire JSON in and out). */
export interface TaskInboxEntrypoint extends Rpc.WorkerEntrypointBranded, TaskInboxService {}

// ---- the text of a task ---------------------------------------------------------------------------------------------

/** The trigger types as the UI names them (web/src/format.ts TRIGGERS), in the order of watch.ui.v1's enum. */
export const TRIGGER_LABELS: Readonly<Record<TriggerKind, string>> = {
  any_change: '任何变化',
  text_appears: '出现文字',
  text_disappears: '文字消失',
  new_item: '新条目',
  number: '数值',
  availability: '供货状态',
  date: '日期',
  picture: '画面',
};
const KIND_ORDER = Object.keys(TRIGGER_LABELS);

/** One watch in a task: the owner's name for it and what happened, counted. */
export interface WatchLine {
  readonly watchId: string;
  /** The owner's display name (owner input, not page text). */
  readonly name: string;
  /** Confirmed changes by the trigger type that fired. */
  readonly changes: ReadonlyMap<TriggerKind, number>;
  readonly broken: boolean;
  readonly paused: boolean;
}

// Only U+0000-U+001F, U+007F, U+2028, U+2029 and white space are replaced: a linear scan, whatever the input.
// eslint-disable-next-line no-control-regex -- the control characters are what oneLine removes
const LINE_BREAKS = /[\u0000-\u001f\u007f\u2028\u2029\s]+/gu;

/**
 * A title's text: control characters, the line and paragraph separators and runs of white space become one space,
 * at most `max` code points.
 */
export function oneLine(text: string, max: number): string {
  // A lone surrogate becomes U+FFFD first (Tasks refuses text that is not well formed).
  const flat = text.toWellFormed().replace(LINE_BREAKS, ' ').trim();
  // Code points (an emoji sequence may be cut between its points).
  const points = Array.from(flat);
  return points.length <= max
    ? flat
    : `${points
        .slice(0, max - 1)
        .join('')
        .trimEnd()}…`;
}

function changeCount(line: WatchLine): number {
  let total = 0;
  for (const n of line.changes.values()) total += n;
  return total;
}

/** `<name> · 数值 2 次变化 · 检查失效`: the owner's name, each trigger type with its count, and the watch's trouble. */
export function lineTitle(line: WatchLine): string {
  const kinds = [...line.changes]
    .filter(([, n]) => n > 0)
    .sort(([a, n], [b, m]) => m - n || KIND_ORDER.indexOf(a) - KIND_ORDER.indexOf(b));
  const parts = kinds.map(([kind, n]) => `${TRIGGER_LABELS[kind]} ${String(n)} 次变化`);
  if (line.broken) parts.push('检查失效');
  if (line.paused) parts.push(`已自动暂停（失效 ${String(Math.round(AUTO_PAUSE_AFTER_MS / DAY))} 天）`);
  const name = oneLine(line.name, 120) || `监视 ${line.watchId}`;
  return oneLine([name, ...parts].join(' · '), TASK_TITLE_MAX);
}

/**
 * The owner's name for a watch as a task may carry it: '' (so the title says `监视 <id>`) when the name holds the watched
 * URL, its origin, its host or a parent domain of it (`shop.example.com`, `example.com`; a public suffix like `co.uk`
 * too, which only costs the name), compared case-insensitively on the one-line form. A name copied
 * from the URL (an older UI defaulted to the host; an owner may paste the address) would otherwise put the watched
 * site, or the whole URL with its query, into Tasks, and a host from a shared link is text the owner never wrote.
 * `host` is the stored host column (the URL's, kept by url-policy.ts). An internationalized host is compared in its
 * ASCII form only, as the URL keeps it.
 */
export function taskName(name: string, uri: string, host: string): string {
  const flat = oneLine(name, 4 * TASK_TITLE_MAX).toLowerCase();
  if (flat === '') return '';
  const candidates = new Set<string>([oneLine(uri, 4096).toLowerCase(), host.toLowerCase()]);
  try {
    const url = new URL(uri);
    for (const value of [url.href, url.origin, url.host]) candidates.add(value.toLowerCase());
    // The host and each parent domain of two labels or more.
    const labels = url.hostname.toLowerCase().split('.');
    for (let start = 0; start <= labels.length - 2; start++) candidates.add(labels.slice(start).join('.'));
  } catch {
    // Not a URL (never stored, url-policy.ts normalizes it): the raw text and the host column still count.
  }
  for (const candidate of candidates) {
    // A host has a dot (url-policy.ts refuses single-label hosts and IP literals); a shorter text is no address.
    if (candidate.includes('.') && flat.includes(candidate)) return '';
  }
  return name;
}

/** Most changes first, then by watch ID: the same lines always give the same task. */
export function orderLines(lines: readonly WatchLine[]): WatchLine[] {
  return [...lines].sort(
    (a, b) => changeCount(b) - changeCount(a) || (a.watchId < b.watchId ? -1 : a.watchId > b.watchId ? 1 : 0),
  );
}

const watchLink = (host: string, watchId: string): string => `https://${host}/watches/${watchId}`;

/** The digest of `day`: one task, one subtask per watch; past SUBTASKS_MAX watches the last subtask names the rest. */
export function digestTask(day: string, lines: readonly WatchLine[], host: string): NewTask {
  const ordered = orderLines(lines);
  const subtask = (line: WatchLine): InboxSubtask => ({
    title: lineTitle(line),
    description: watchLink(host, line.watchId),
  });
  const subtasks =
    ordered.length <= SUBTASKS_MAX
      ? ordered.map(subtask)
      : [
          ...ordered.slice(0, SUBTASKS_MAX - 1).map(subtask),
          {
            title: `另有 ${String(ordered.length - SUBTASKS_MAX + 1)} 个监视有变化或问题`,
            description: `https://${host}/`,
          },
        ];
  return {
    title: `网页监视 ${day} · ${String(ordered.length)} 个监视`,
    description: `只有名称、类型和次数；变化的内容请在网页监视中查看。\nhttps://${host}/`,
    subtasks,
  };
}

/** An urgent change of one watch: its own task. */
export function urgentTask(line: WatchLine, host: string): NewTask {
  return {
    title: lineTitle(line),
    description: `网页监视 · 紧急变化\n${watchLink(host, line.watchId)}`,
  };
}

// ---- the sink -------------------------------------------------------------------------------------------------------

interface ChangeKindRow {
  id: string;
  trigger_kind: string;
  [column: string]: SqlStorageValue;
}

function isTriggerKind(value: string): value is TriggerKind {
  return Object.hasOwn(TRIGGER_LABELS, value);
}

/** The start of `day`'s digest hour (UTC). */
function digestTime(now: number): number {
  return Math.floor(now / DAY) * DAY + DIGEST_UTC_HOUR * HOUR;
}

export class TasksSink implements NotificationSink {
  private readonly store: Store;
  private readonly outbox: TaskOutbox;
  private readonly host: string;

  constructor(store: Store, tasks: TaskInbox, host: string) {
    this.store = store;
    // The digest first: it is the one task a day that must fit (urgent ones wait for a slot).
    this.outbox = new TaskOutbox(store, tasks, { first: 'digest' });
    this.host = host;
  }

  private digestDone(day: string): boolean {
    return this.store.getMeta('digest_day') === day;
  }

  /** Urgent tasks that fit today: below INTENTS_PER_DAY with one slot kept for a digest not yet frozen. */
  private urgentRoom(now: number): number {
    return INTENTS_PER_DAY - this.outbox.slotsTaken(now) - (this.digestDone(utcDay(now)) ? 0 : 1);
  }

  wants(now: number): SinkWants {
    if (now >= digestTime(now) && !this.digestDone(utcDay(now))) return { urgent: false, digest: true };
    return { urgent: urgentWaiting(this.store) && this.urgentRoom(now) > 0, digest: false };
  }

  /** The watches of `events` as lines (a deleted watch's events are taken and dropped: they were deleted with it). */
  private lines(events: readonly WatchEvent[]): { lines: WatchLine[]; taken: number[] } {
    const byWatch = new Map<string, { changes: Map<TriggerKind, number>; broken: boolean; paused: boolean }>();
    const taken: number[] = [];
    for (const event of events) {
      taken.push(event.id);
      const line = byWatch.get(event.watchId) ?? {
        changes: new Map<TriggerKind, number>(),
        broken: false,
        paused: false,
      };
      byWatch.set(event.watchId, line);
      if (event.kind === 'watch_broken') line.broken = true;
      else if (event.kind === 'watch_paused') line.paused = true;
      else {
        const kind =
          event.changeId === null
            ? undefined
            : this.store.one<ChangeKindRow>(`SELECT id, trigger_kind FROM changes WHERE id = ?`, event.changeId)
                ?.trigger_kind;
        const known: TriggerKind = kind !== undefined && isTriggerKind(kind) ? kind : 'any_change';
        line.changes.set(known, (line.changes.get(known) ?? 0) + 1);
      }
    }
    const lines: WatchLine[] = [];
    for (const [watchId, line] of byWatch) {
      const row = this.store.one<{ settings: string; host: string }>(
        `SELECT settings, host FROM watches WHERE id = ?`,
        watchId,
      );
      if (row === undefined) continue;
      const settings = JSON.parse(row.settings) as { display_name?: unknown; uri?: unknown };
      const name = typeof settings.display_name === 'string' ? settings.display_name : '';
      // Never the watched site: a name that holds its URL or host becomes `监视 <id>` (taskName).
      lines.push({
        watchId,
        name: taskName(name, typeof settings.uri === 'string' ? settings.uri : '', row.host),
        ...line,
      });
    }
    return { lines, taken };
  }

  take(events: readonly WatchEvent[], wants: SinkWants, now: number): readonly number[] {
    const day = utcDay(now);
    if (wants.digest) {
      // Open rows Tasks surely never created (never sent, or every answer was daily_limit) are folded into this digest:
      // their events join it and they end as superseded, so a day of refusals leaves one task to send, not ten. A row
      // whose answer was lost may have its task already: it is left alone (folding it could repeat a task).
      const folded = this.outbox.unsent();
      const own = new Set(events.map((event) => event.id));
      const carried = eventsByIds(
        this.store,
        folded.flatMap((row) => row.refs.filter((id) => !own.has(id))),
      );
      const { lines, taken } = this.lines([...events, ...carried]);
      const id = `digest-${day}`;
      if (lines.length === 0 || this.outbox.add({ id, kind: 'digest' }, digestTask(day, lines, this.host), now, taken))
        this.outbox.supersede(folded, id, now);
      this.store.setMeta('digest_day', day);
      return taken.filter((id) => own.has(id));
    }
    // Urgent: confirmed changes only (a broken or paused watch is never urgent), one task per watch, as many watches as
    // today's room; the others wait.
    const room = this.urgentRoom(now);
    const byWatch = new Map<string, WatchEvent[]>();
    for (const event of events) {
      if (event.policy !== 'urgent' || event.kind !== 'change_confirmed' || event.changeId === null) continue;
      const list = byWatch.get(event.watchId);
      if (list !== undefined) list.push(event);
      else if (byWatch.size < room) byWatch.set(event.watchId, [event]);
    }
    const taken: number[] = [];
    for (const watchEvents of byWatch.values()) {
      const { lines, taken: ids } = this.lines(watchEvents);
      const [line] = lines;
      const first = watchEvents.map((event) => event.changeId ?? '').sort()[0];
      if (line !== undefined && first !== undefined)
        this.outbox.add({ id: `urgent-${first}`, kind: 'urgent' }, urgentTask(line, this.host), now, ids);
      taken.push(...ids);
    }
    return taken;
  }

  flush(now: number): Promise<void> {
    return this.outbox.flush(now);
  }

  nextAt(now: number): number | null {
    const retry = this.outbox.nextAt();
    const digest = this.digestDone(utcDay(now)) ? digestTime(now) + DAY : Math.max(digestTime(now), now);
    return retry === null ? digest : Math.min(retry, digest);
  }
}

/** What the health view says of the sink: today's tasks, the changes that wait for the digest, what Tasks did not take. */
export function taskCounts(store: Store, now: number): { sent: number; waiting: number; unsent: number } {
  const count = (query: string, ...params: number[]) => store.one<{ n: number }>(query, ...params)?.n ?? 0;
  return {
    sent: outboxOps(store, now).counters.intents_sent_today,
    waiting: count(
      `SELECT count(*) AS n FROM notifications
       WHERE delivered_at IS NULL AND policy IN ('digest', 'urgent') AND kind = 'change_confirmed'`,
    ),
    unsent: count(
      `SELECT count(*) AS n FROM intents
       WHERE (state = 'open' AND attempts > 0) OR (state IN ('refused', 'expired') AND updated_at >= ?)`,
      nextUtcMidnight(now) - DAY,
    ),
  };
}
