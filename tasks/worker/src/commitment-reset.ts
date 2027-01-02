/**
 * The weekly reset of Committed (CommitmentReset, proto/tasks/ui/v1/plan.proto): on Sunday unfinished commitments
 * return to weekly by a read rule (planning.ts), with no job and no write. The owner may move the next one to another
 * day; commitment_reset, absent until the first move, keeps that one, and the resets after it are on Sundays again.
 */
import { updatePaths } from '@ziyixi/proto/field-mask';
import { create } from '@ziyixi/proto/protobuf';
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import { CommitmentResetSchema, type CommitmentReset } from '@ziyixi/proto/tasks/ui/v1/plan_pb';
import type { UpdateCommitmentResetRequest } from '@ziyixi/proto/tasks/ui/v1/tasks_ui_service_pb';
import { addDays, localDate, validDate } from '@ziyixi/task-dates';
import { conflict, invalid, precondition, storage } from './errors.ts';
import { movedReset } from './model.ts';
import { MAX_RESET_DAYS, moveReset, nextReset, usualReset } from './planning.ts';

const NAME = 'commitmentReset';

/** The stored move, as GetPlan's batch and the update read it; both null while none was made. */
export interface ResetRow {
  moved_reset: string | null;
  reset_revision: number | null;
  reset_updated_at: number | null;
}
export const resetColumns = `${movedReset},(SELECT revision FROM commitment_reset WHERE id='reset') AS reset_revision,
  (SELECT updated_at FROM commitment_reset WHERE id='reset') AS reset_updated_at`;
/** The week the next reset begins, in SQL of today (?) and its calendar week (?, ?): the reset keeps one for it. */
export const KEPT_WEEK = `COALESCE((SELECT CASE WHEN ?<reset_on THEN next_week
  ELSE date(max(?,next_week),'+7 days') END FROM commitment_reset WHERE id='reset'),date(?,'+7 days'))`;

/** The moved reset as planning.ts reads it from a task's row. */
export async function readMovedReset(db: D1Database): Promise<string> {
  const row = await storage(() => db.prepare(`SELECT ${movedReset}`).first<Pick<ResetRow, 'moved_reset'>>());
  return row?.moved_reset ?? '';
}

export function resetMessage(row: ResetRow, today: string): CommitmentReset {
  const moved = row.moved_reset ?? '';
  return create(CommitmentResetSchema, {
    name: NAME,
    resetDate: nextReset(today, moved),
    usualDate: usualReset(today, moved),
    etag: row.reset_revision === null ? '' : String(row.reset_revision),
    ...(row.reset_updated_at === null ? {} : { updateTime: timestampFromMs(row.reset_updated_at) }),
  });
}

export async function updateCommitmentReset(
  db: D1Database,
  input: UpdateCommitmentResetRequest,
  zone: string,
  now: number,
) {
  const reset = input.commitmentReset;
  if (reset?.name !== NAME) invalid(`The weekly reset is named ${NAME}`);
  const paths = input.updateMask?.paths.length ? updatePaths(input.updateMask) : ['reset_date'];
  if (paths === '*' || paths.some((path) => path !== 'reset_date')) invalid('Only the day of the reset changes');
  const day = reset.resetDate;
  if (!validDate(day)) invalid('The reset is on a day, YYYY-MM-DD');
  const today = localDate(now, zone);
  const stored = await storage(() => db.prepare(`SELECT ${resetColumns}`).first<ResetRow>());
  const current = stored ?? { moved_reset: null, reset_revision: null, reset_updated_at: null };
  const moved = current.moved_reset ?? '';
  // Sending the saved day again answers it as saved.
  if (nextReset(today, moved) === day) return resetMessage(current, today);
  // A move can always be taken back, however far several early resets have put the usual Sunday.
  const tooFar = day > addDays(today, MAX_RESET_DAYS) && day !== usualReset(today, moved);
  if (day <= today || tooFar) precondition(`The next reset is tomorrow or up to ${String(MAX_RESET_DAYS)} days ahead`);
  if (input.etag !== (current.reset_revision === null ? '' : String(current.reset_revision))) conflict();
  const { held, on, next } = moveReset(today, moved, day);
  const written = await storage(() =>
    db
      .prepare(
        `INSERT INTO commitment_reset(id,held_week,reset_on,next_week,revision,created_at,updated_at)
        VALUES('reset',?,?,?,1,?,?) ON CONFLICT(id) DO UPDATE SET held_week=excluded.held_week,
          reset_on=excluded.reset_on,next_week=excluded.next_week,revision=commitment_reset.revision+1,
          updated_at=excluded.updated_at WHERE commitment_reset.revision=?
        RETURNING held_week||reset_on||next_week AS moved_reset,revision AS reset_revision,updated_at AS reset_updated_at`,
      )
      .bind(held, on, next, now, now, current.reset_revision ?? 0)
      .first<ResetRow>(),
  );
  // Moved by someone else since it was read.
  return written ? resetMessage(written, today) : conflict();
}

/**
 * A moved reset holds commitments in Committed over a new calendar week, or begins their week before the calendar's:
 * GTD counts those still open on day ?2 in its calendar week ?1 too (recordCommitment counts the ones written in it).
 * Not on a Saturday, whose choices are for the week after: the others were counted the days before.
 */
export const RECORD_HELD = `INSERT OR IGNORE INTO gtd_week_commitments(week_start,task_id,created_at)
  SELECT ?1,t.id,?3 FROM (SELECT CASE WHEN ?2<reset_on THEN held_week ELSE max(?1,next_week) END AS week
    FROM commitment_reset WHERE id='reset' AND ?2<date(?1,'+5 days')) AS counting CROSS JOIN tasks AS t INDEXED BY tasks_committed
  WHERE t.stage='committed' AND t.deleted_at IS NULL AND t.completed=0 AND t.recurrence=''
    AND t.committed_week>=counting.week`;
