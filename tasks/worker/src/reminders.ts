/**
 * Reminders: Web Push (web-push.ts) to the devices that turned notifications on, sent from the jobs object's Alarm
 * (jobs.ts). Two kinds: a push for each open task with a time, the settings' lead before it, and a morning summary of
 * Today. D1 holds reminder settings. TaskJobs keeps its VAPID key, devices and delivery progress.
 * Without a device nothing reads D1. Due work reads settings and one batch of three statements.
 * One wake pushes to at most PUSH_BUDGET endpoints. More due tasks
 * than fit go out as one grouped push. Task mutations clear the cached next time (remindersChanged in jobs.ts), so an
 * edited time is pushed on time, also one saved while a wake is still pushing. A push service that no longer knows a
 * subscription (404, 410) deletes its device.
 */
import { addDays, localDate } from '@ziyixi/task-dates';
import { accountZone, type Env } from './env.ts';
import { atLocal } from './schedule.ts';
import { newVapidKeys, sendPush, type PushTarget, type VapidKeys } from './web-push.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Endpoints one wake may push to (each push is a subrequest; the wake's other steps wait for the next one). */
export const PUSH_BUDGET = 20;
export const MAX_DEVICES = 10;
/** A timed reminder more than this late is skipped, as after a long outage. */
const LATE_MS = 30 * MINUTE;
/** A summary more than this late is skipped until tomorrow. */
const SUMMARY_LATE_MS = 3 * HOUR;
const RETRY_MS = MINUTE;
const TITLE_CHARS = 120;

const OLD_SETTINGS_KEY = 'reminders.settings';
const VAPID_KEY = 'reminders.vapid';
const DEVICES_KEY = 'reminders.devices';
const CURSOR_KEY = 'reminders.cursor';
const SUMMARY_KEY = 'reminders.summary_day';
const NEXT_KEY = 'reminders.next';

/** What each reminder key of the jobs object's storage holds. */
export interface ReminderStore {
  [OLD_SETTINGS_KEY]: Partial<ReminderValues>;
  [VAPID_KEY]: VapidKeys;
  [DEVICES_KEY]: DeviceRecord[];
  [CURSOR_KEY]: number;
  [SUMMARY_KEY]: string;
  [NEXT_KEY]: number;
}
/** The jobs object's synchronous storage (ctx.storage.kv), read and written only at the reminder keys. */
export interface ReminderKv {
  get<K extends keyof ReminderStore>(key: K): ReminderStore[K] | undefined;
  put<K extends keyof ReminderStore>(key: K, value: ReminderStore[K]): void;
  delete(key: keyof ReminderStore): boolean;
}
export interface ReminderValues {
  timed: boolean;
  timedLeadMinutes: number;
  dailySummary: boolean;
  summaryHour: number;
}
export const DEFAULT_SETTINGS: ReminderValues = {
  timed: true,
  timedLeadMinutes: 0,
  dailySummary: true,
  summaryHour: 9,
};
export interface DeviceRecord extends PushTarget {
  id: string;
  displayName: string;
  pushService: string;
  createTime: number;
  lastPushTime: number | null;
  lastError: string;
}
/** A device as the API answers it: never its subscription. */
export type DeviceView = Omit<DeviceRecord, keyof PushTarget>;
/** What a push carries to the service worker (web/push-worker.js). */
export interface PushMessage {
  title: string;
  body: string;
  /** A same-origin path the notification opens. */
  url: string;
  /** One notification per tag: a newer one replaces it. */
  tag: string;
  /** Today's open tasks, for the app icon's badge; absent leaves the badge alone. */
  badge?: number;
}
interface Send {
  message: PushMessage;
  ttl: number;
  urgency: 'high' | 'normal';
  topic?: string;
}

interface SettingsRow {
  timed: number;
  timed_lead_minutes: number;
  daily_summary: number;
  summary_hour: number;
}
const INSERT_SETTINGS = `INSERT INTO reminder_settings(id,timed,timed_lead_minutes,daily_summary,summary_hour)
  VALUES('settings',?1,?2,?3,?4) ON CONFLICT(id) DO`;
/** Copy pre-migration preferences once. A restored row takes precedence, and a failed write keeps the old key. */
export async function moveSettings(db: D1Database, kv: ReminderKv): Promise<void> {
  const old = kv.get(OLD_SETTINGS_KEY);
  if (old === undefined) return;
  await db
    .prepare(`${INSERT_SETTINGS} NOTHING`)
    .bind(...columnsOf({ ...DEFAULT_SETTINGS, ...old }))
    .run();
  kv.delete(OLD_SETTINGS_KEY);
}
export async function readSettings(db: D1Database, kv: ReminderKv): Promise<ReminderValues> {
  await moveSettings(db, kv);
  const row = await db
    .prepare("SELECT timed,timed_lead_minutes,daily_summary,summary_hour FROM reminder_settings WHERE id='settings'")
    .first<SettingsRow>();
  if (!row) return DEFAULT_SETTINGS;
  return {
    timed: row.timed === 1,
    timedLeadMinutes: row.timed_lead_minutes,
    dailySummary: row.daily_summary === 1,
    summaryHour: row.summary_hour,
  };
}
/** Stores the named settings in one statement: two requests that change different ones at once both keep their change. */
export async function changeSettings(db: D1Database, kv: ReminderKv, change: Partial<ReminderValues>): Promise<void> {
  await moveSettings(db, kv);
  await db
    .prepare(
      `${INSERT_SETTINGS} UPDATE SET timed=coalesce(?5,timed),
      timed_lead_minutes=coalesce(?6,timed_lead_minutes),daily_summary=coalesce(?7,daily_summary),
      summary_hour=coalesce(?8,summary_hour)`,
    )
    .bind(...columnsOf({ ...DEFAULT_SETTINGS, ...change }), ...columnsOf(change))
    .run();
  kv.delete(NEXT_KEY);
}
const columnsOf = (values: Partial<ReminderValues>): (number | null)[] => [
  values.timed === undefined ? null : Number(values.timed),
  values.timedLeadMinutes ?? null,
  values.dailySummary === undefined ? null : Number(values.dailySummary),
  values.summaryHour ?? null,
];
/** The VAPID key pair, made the first time a caller needs it. */
export async function vapidKeys(kv: ReminderKv): Promise<VapidKeys> {
  const stored = kv.get(VAPID_KEY);
  if (stored) return stored;
  const keys = await newVapidKeys();
  kv.put(VAPID_KEY, keys);
  return keys;
}
export function readDevices(kv: ReminderKv): DeviceRecord[] {
  return kv.get(DEVICES_KEY) ?? [];
}
function writeDevices(kv: ReminderKv, devices: DeviceRecord[]): void {
  if (devices.length) kv.put(DEVICES_KEY, devices);
  else kv.delete(DEVICES_KEY);
}
export function deviceView({ endpoint: _e, p256dh: _p, auth: _a, ...view }: DeviceRecord): DeviceView {
  return view;
}
/** Saves a device under its ID, keeping its creation time; undefined when a new one would pass MAX_DEVICES. */
export function saveDevice(
  kv: ReminderKv,
  input: Omit<DeviceRecord, 'createTime' | 'lastPushTime' | 'lastError'>,
  now: number,
): DeviceRecord | undefined {
  const devices = readDevices(kv);
  const old = devices.find((device) => device.id === input.id);
  if (!old && devices.length >= MAX_DEVICES) return undefined;
  const device: DeviceRecord = { createTime: now, lastPushTime: null, lastError: '', ...old, ...input };
  writeDevices(kv, [device, ...devices.filter((item) => item.id !== input.id)]);
  kv.delete(NEXT_KEY);
  return device;
}
export function deleteDevice(kv: ReminderKv, id: string): boolean {
  const devices = readDevices(kv);
  if (!devices.some((device) => device.id === id)) return false;
  writeDevices(
    kv,
    devices.filter((device) => device.id !== id),
  );
  return true;
}
/** Task mutations: the next reminder is read again at the next wake. */
export function remindersChanged(kv: ReminderKv): boolean {
  kv.delete(NEXT_KEY);
  return readDevices(kv).length > 0;
}

/** Sends each message to each device, records the outcomes and answers how many pushes went out. */
async function deliver(env: Env, kv: ReminderKv, sends: Send[], now: number, only?: string): Promise<number> {
  if (!sends.length) return 0;
  const keys = await vapidKeys(kv);
  const devices = readDevices(kv).filter((device) => only === undefined || device.id === only);
  const gone = new Set<string>();
  let pushes = 0;
  for (const device of devices) {
    for (const send of sends) {
      if (gone.has(device.id)) break;
      pushes++;
      try {
        const result = await sendPush(device, send.message, keys, {
          subject: `https://${env.PUBLIC_HOST}`,
          now,
          ttl: send.ttl,
          urgency: send.urgency,
          ...(send.topic ? { topic: send.topic } : {}),
        });
        if (result.gone) gone.add(device.id);
        else if (result.ok) {
          device.lastPushTime = now;
          device.lastError = '';
        } else device.lastError = `HTTP ${String(result.status)}`;
      } catch {
        device.lastError = 'Push failed';
      }
    }
  }
  // Read again: a device saved or removed while the pushes were on their way stays saved or removed.
  const pushed = new Map(devices.map((device) => [device.id, device]));
  writeDevices(
    kv,
    readDevices(kv)
      .filter((device) => !gone.has(device.id))
      .map((device) => {
        const { lastPushTime, lastError } = pushed.get(device.id) ?? device;
        return { ...device, lastPushTime, lastError };
      }),
  );
  return pushes;
}

/** One test push to a device: its record afterwards, or undefined when it is gone. */
export async function testDevice(env: Env, kv: ReminderKv, id: string, now: number): Promise<DeviceRecord | undefined> {
  if (!readDevices(kv).some((device) => device.id === id)) return undefined;
  const message: PushMessage = {
    title: 'Notifications are on',
    body: 'Tasks will remind you of timed tasks here, and sum up Today each morning.',
    url: '/',
    tag: 'test',
  };
  await deliver(env, kv, [{ message, ttl: 600, urgency: 'high' }], now, id);
  return readDevices(kv).find((device) => device.id === id);
}

interface DueRow {
  id: string;
  title: string;
  due_datetime: string;
  due_timezone: string;
}
interface TodayRow {
  title: string;
  late: number;
  total: number;
  overdue: number;
}
const OPEN = 'deleted_at IS NULL AND completed=0 AND project_archived=0';
const FIRE = 'unixepoch(due_datetime)*1000-?1';

/** The timed tasks due in (from, now], the next time after now, and Today's count with its first titles. */
async function readFacts(db: D1Database, window: { lead: number; from: number; now: number; zone: string }) {
  const { lead, from, now, zone } = window;
  const first = addDays(localDate(from + lead, zone), -1);
  const last = addDays(localDate(now + lead, zone), 1);
  const today = localDate(now, zone);
  const [due, next, counts] = await db.batch([
    db
      .prepare(
        `SELECT id,title,due_datetime,due_timezone FROM tasks WHERE ${OPEN} AND due_datetime<>''
        AND due_date BETWEEN ?2 AND ?3 AND ${FIRE}>?4 AND ${FIRE}<=?5 ORDER BY ${FIRE},id LIMIT 21`,
      )
      .bind(lead, first, last, from, now),
    db
      .prepare(
        `SELECT MIN(${FIRE}) AS fire FROM tasks WHERE ${OPEN} AND due_datetime<>''
        AND due_date BETWEEN ?2 AND ?3 AND ${FIRE}>?4`,
      )
      .bind(lead, addDays(localDate(now + lead, zone), -1), addDays(last, 7), now),
    db
      .prepare(
        `SELECT title,due_date<?1 AS late,COUNT(*) OVER () AS total,SUM(due_date<?1) OVER () AS overdue FROM tasks
        WHERE ${OPEN} AND kind='task' AND due_date<>'' AND due_date<=?1 ORDER BY due_date,priority,sort_order,id LIMIT 3`,
      )
      .bind(today),
  ]);
  return {
    due: (due?.results ?? []) as DueRow[],
    next: ((next?.results[0] ?? {}) as { fire?: number | null }).fire ?? null,
    today: (counts?.results ?? []) as TodayRow[],
  };
}

function cut(text: string, chars = TITLE_CHARS): string {
  const clean = text.replace(/\s+/g, ' ').trim() || 'Untitled task';
  return clean.length > chars ? `${clean.slice(0, chars - 1)}…` : clean;
}
function leadText(minutes: number): string {
  if (minutes === 0) return '';
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  const parts = [hours ? `${String(hours)} h` : '', rest ? `${String(rest)} min` : ''].filter(Boolean);
  return `In ${parts.join(' ')} · `;
}
function clock(iso: string, zone: string): string {
  return new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', timeZone: zone }).format(
    Date.parse(iso),
  );
}
/** The timed pushes: one each when they fit in `slots`, else one that names them together. */
export function timedSends(rows: DueRow[], slots: number, settings: ReminderValues, zone: string, badge: number) {
  if (!rows.length) return [];
  const sends = (message: Omit<PushMessage, 'badge'>): Send => ({
    message: { ...message, badge },
    ttl: 3600,
    urgency: 'high',
  });
  if (rows.length <= slots)
    return rows.map((row) =>
      sends({
        title: cut(row.title),
        body: `${leadText(settings.timedLeadMinutes)}${clock(row.due_datetime, row.due_timezone || zone)}`,
        url: `/?task=${encodeURIComponent(row.id)}`,
        tag: `task-${row.id}`,
      }),
    );
  const count = rows.length > 20 ? '20+' : String(rows.length);
  return [
    sends({
      title: `${count} tasks due`,
      body: cut(rows.map((row) => cut(row.title, 40)).join(' · '), 240),
      url: '/#/today',
      tag: 'due',
    }),
  ];
}
/** The morning summary, or none when Today is empty. */
export function summarySend(rows: TodayRow[]): Send | undefined {
  const total = rows[0]?.total ?? 0;
  if (!total) return undefined;
  const overdue = rows[0]?.overdue ?? 0;
  const titles = rows.map((row) => cut(row.title, 40)).join(' · ');
  return {
    message: {
      title: `Today · ${String(total)} ${total === 1 ? 'task' : 'tasks'}`,
      body: `${overdue ? `${String(overdue)} overdue · ` : ''}${titles}`,
      url: '/#/today',
      tag: 'summary',
      badge: total,
    },
    ttl: 3 * 3600,
    urgency: 'normal',
    topic: 'summary',
  };
}

/** Today's summary: whether it goes out now, whether today's is settled, and when the next one is due. */
function summaryPlan(kv: ReminderKv, settings: ReminderValues, now: number, zone: string) {
  const today = localDate(now, zone);
  const at = atLocal(today, settings.summaryHour, zone);
  const done = !settings.dailySummary || kv.get(SUMMARY_KEY) === today;
  const reached = now >= at;
  let next = Infinity;
  if (settings.dailySummary) next = done || reached ? atLocal(addDays(today, 1), settings.summaryHour, zone) : at;
  return { today, send: !done && reached && now < at + SUMMARY_LATE_MS, settle: !done && reached, next };
}

/** Runs the reminders due at `now`: when the next is due, and how many pushes this wake sent. */
export async function runReminders(env: Env, kv: ReminderKv, now: number): Promise<{ next: number; pushes: number }> {
  const devices = readDevices(kv);
  if (!devices.length) return { next: Infinity, pushes: 0 };
  const cached = kv.get(NEXT_KEY);
  if (cached !== undefined && cached > now) return { next: cached, pushes: 0 };
  // A write while this wake reads or pushes deletes the key again (remindersChanged): what was read may be stale then.
  kv.put(NEXT_KEY, now);
  const settings = await readSettings(env.DB, kv).catch(() => undefined);
  if (!settings) return { next: now + RETRY_MS, pushes: 0 };
  const zone = accountZone(env);
  const lead = settings.timedLeadMinutes * MINUTE;
  const from = Math.max(kv.get(CURSOR_KEY) ?? now, now - LATE_MS);
  const summary = summaryPlan(kv, settings, now, zone);
  let facts;
  try {
    facts = await readFacts(env.DB, { lead, from, now, zone });
  } catch {
    return { next: now + RETRY_MS, pushes: 0 };
  }
  const sends: Send[] = [];
  const first = summary.send ? summarySend(facts.today) : undefined;
  if (first) sends.push(first);
  const slots = Math.max(2, Math.floor(PUSH_BUDGET / devices.length)) - sends.length;
  const badge = facts.today[0]?.total ?? 0;
  if (settings.timed) sends.push(...timedSends(facts.due, slots, settings, zone, badge));
  const pushes = await deliver(env, kv, sends, now);
  kv.put(CURSOR_KEY, now);
  if (summary.settle) kv.put(SUMMARY_KEY, summary.today);
  if (kv.get(NEXT_KEY) === undefined) return { next: now, pushes };
  const timedNext = settings.timed && facts.next !== null ? facts.next : now + 7 * DAY;
  const next = Math.min(summary.next, timedNext);
  kv.put(NEXT_KEY, next);
  return { next, pushes };
}
