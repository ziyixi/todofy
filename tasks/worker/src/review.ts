/**
 * The weekly review read (proto/tasks/ui/v1/gtd.proto) behind Plan's weekly review checklist: the week's review row,
 * if one exists, and the mail awaiting a decision. Tasks stopped creating a weekly review task on Sundays
 * (owner, 2026-12-07); earlier rows, and reviews copied from Todofy, keep their states and still read here.
 */
import { create } from '@ziyixi/proto/protobuf';
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import { WeeklyReview_State, WeeklyReviewSchema, type WeeklyReview } from '@ziyixi/proto/tasks/ui/v1/gtd_pb';
import type { GetWeeklyReviewRequest } from '@ziyixi/proto/tasks/ui/v1/tasks_ui_service_pb';
import { addDays, validDate } from '@ziyixi/task-dates';
import type { Env } from './env.ts';
import { invalid, storage } from './errors.ts';
import { DAY_MS, mailInbox } from './gtd.ts';

// ---- weeks -----------------------------------------------------------------------------------------------------

/** The ISO week (2026-W43) of a calendar day. */
export function isoWeek(day: string): string {
  const date = new Date(`${day}T00:00:00Z`);
  // The week's Thursday decides its year.
  const thursday = new Date(date.getTime() + (3 - ((date.getUTCDay() + 6) % 7)) * DAY_MS);
  const year = thursday.getUTCFullYear();
  const week = Math.floor((thursday.getTime() - Date.UTC(year, 0, 1)) / DAY_MS / 7) + 1;
  return `${String(year)}-W${String(week).padStart(2, '0')}`;
}
/** The Monday of an ISO week. */
export function weekMonday(week: string): string {
  const january4 = `${week.slice(0, 4)}-01-04`;
  const firstMonday = addDays(january4, -((new Date(`${january4}T00:00:00Z`).getUTCDay() + 6) % 7));
  return addDays(firstMonday, (Number(week.slice(6)) - 1) * 7);
}
/** weeklyReviews/{monday}: the week it names. */
function namedWeek(name: string): string {
  const monday = name.startsWith('weeklyReviews/') ? name.slice('weeklyReviews/'.length) : '';
  if (!validDate(monday) || new Date(`${monday}T00:00:00Z`).getUTCDay() !== 1) invalid('Name a week by its Monday');
  return isoWeek(monday);
}

// ---- reads -----------------------------------------------------------------------------------------------------

interface ReviewRow {
  week: string;
  state: 'created' | 'unknown' | 'failed';
  task_id: string;
  created_at: number;
  completed_at: number | null;
}
/** A review with its completion: copied, or its task's while the task exists. */
const REVIEWS = `SELECT r.week,r.state,r.task_id,r.created_at,
  coalesce(r.completed_at,CASE WHEN t.completed=1 THEN t.completed_at END) AS completed_at
  FROM weekly_reviews r LEFT JOIN tasks t ON t.id=r.task_id AND t.deleted_at IS NULL`;
const STATES = {
  created: WeeklyReview_State.CREATED,
  unknown: WeeklyReview_State.UNKNOWN,
  failed: WeeklyReview_State.FAILED,
} as const;

function reviewMessage(row: ReviewRow): WeeklyReview {
  return create(WeeklyReviewSchema, {
    name: `weeklyReviews/${weekMonday(row.week)}`,
    state: STATES[row.state],
    reviewTaskId: row.task_id,
    createTime: timestampFromMs(row.created_at),
    ...(row.completed_at === null ? {} : { completeTime: timestampFromMs(row.completed_at) }),
  });
}
/** One week's review and the mail awaiting a decision; without a task of its own, the week before's task. */
export async function getWeeklyReview(env: Env, input: GetWeeklyReviewRequest): Promise<WeeklyReview> {
  const week = namedWeek(input.name);
  const previous = isoWeek(addDays(weekMonday(week), -7));
  const [rows, mail] = await Promise.all([
    storage(() => env.DB.prepare(`${REVIEWS} WHERE r.week IN (?,?)`).bind(week, previous).all<ReviewRow>()),
    mailInbox(env),
  ]);
  const current = rows.results.find((row) => row.week === week);
  const before = rows.results.find((row) => row.week === previous);
  const review = current ? reviewMessage(current) : create(WeeklyReviewSchema, { name: input.name });
  review.name = input.name;
  review.reviewTaskId = review.reviewTaskId || before?.task_id || '';
  if (mail) review.mailPendingCount = mail.pending;
  return review;
}
