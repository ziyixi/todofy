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

const NAME = 'plan/commitmentReset';

/** The stored move, as GetPlan's batch and the update read it; both null while none was made. */
export interface ResetRow {
  moved_reset: string | null;
  reset_revision: number | null;
  reset_updated_at: number | null;
}
export const resetColumns = `${movedReset},(SELECT revision FROM commitment_reset WHERE id='reset') AS reset_revision,
  (SELECT updated_at FROM commitment_reset WHERE id='reset') AS reset_updated_at`;
/** planning.ts's commitmentWeek in SQL, of today (?) and its calendar week (?, ?). */
export const COMMITMENT_WEEK = `COALESCE((SELECT CASE WHEN ?<reset_on THEN held_week ELSE max(?,next_week) END
  FROM commitment_reset WHERE id='reset'),?)`;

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
  if (day <= today || day > addDays(today, MAX_RESET_DAYS))
    precondition(`The next reset is tomorrow or up to ${String(MAX_RESET_DAYS)} days ahead`);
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
 * While a moved reset holds last week's commitments in Committed, they are in the calendar's week too: GTD counts
 * those still open on its day ?2, a day of week ?1 (recordCommitment records the ones written meanwhile).
 */
export const RECORD_HELD = `INSERT OR IGNORE INTO gtd_week_commitments(week_start,task_id,created_at)
  SELECT ?1,id,?3 FROM tasks INDEXED BY tasks_committed WHERE stage='committed' AND deleted_at IS NULL AND completed=0
  AND recurrence='' AND committed_week=(SELECT held_week FROM commitment_reset
    WHERE id='reset' AND held_week<?1 AND reset_on>?2)`;
