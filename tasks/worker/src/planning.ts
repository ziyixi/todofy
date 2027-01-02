/**
 * Planning rules (migrations/0006_planning.sql, proto/tasks/ui/v1/task.proto fields 31-38 and plan.proto), pure
 * functions ported from Todofy's core/plus.py (native branch), core/native_plan.py and core/plan.py. Days are
 * account-local YYYY-MM-DD; `today` is Tasks' today and `week` its stable Monday ID.
 */
import { addDays, daysBetween } from '@ziyixi/task-dates';
import { invalid, precondition } from './errors.ts';

export const STAGES = ['none', 'quarterly', 'monthly', 'weekly', 'committed'] as const;
export const AREAS = ['unassigned', 'work', 'personal'] as const;
/** The planning flags, in the order Task.planning_flags lists them. */
export const FLAGS = ['quick', 'waiting', 'parked', 'active', 'onhold', 'routine', 'task'] as const;
/** Plan's Review lanes, in board order. */
export const LANES = ['start', 'waiting', 'parked', 'quarterly', 'monthly', 'weekly', 'committed'] as const;
export const MAX_LEAD_DAYS = 365;
/** Dependencies one task keeps, done ones included, and the most there are in all. */
export const MAX_DEPENDENCIES = 5;
export const MAX_ALL_DEPENDENCIES = 300;
export const MAX_LANE_TASKS = 100;
/** How far ahead the next weekly reset may be put. */
export const MAX_RESET_DAYS = 28;
/** In UTF-16 code units, as Plan's input counts them. */
export const MAX_BET_LENGTH = 160;
export const BET_AREAS = ['work', 'personal'] as const;

/** A task row's planning columns. */
export interface PlanningRow {
  stage: string;
  committed_week: string;
  area: string;
  lead_days: number;
  planning_flags: string;
  deadline: string;
  due_date: string;
  recurrence: string;
  /** The moved weekly reset (movedReset in model.ts), read beside the row; '' or absent when none was moved. */
  moved_reset?: string | null;
}

/** A task is a Routine iff it has a non-empty recurrence rule. */
export function isRoutine(row: Pick<PlanningRow, 'recurrence'>): boolean {
  return Boolean(row.recurrence.trim());
}

/** The Monday of a day's week. */
export function mondayOf(day: string): string {
  return addDays(day, -((new Date(`${day}T12:00:00Z`).getUTCDay() + 6) % 7));
}
/** The stable Monday ID of a Sunday-to-Saturday planning week. */
export function planningWeekId(day: string): string {
  return mondayOf(addDays(day, 1));
}
/** The Sunday that starts a planning week. Stored week IDs remain Mondays. */
export function planningWeekStart(day: string): string {
  return addDays(planningWeekId(day), -1);
}
export function flagsOf(row: Pick<PlanningRow, 'planning_flags'>): string[] {
  return JSON.parse(row.planning_flags) as string[];
}
/** commitment_reset as movedReset reads it: three days run together, or '' when the owner never moved a reset. */
function movedDays(moved: string) {
  return { held: moved.slice(0, 10), on: moved.slice(10, 20), next: moved.slice(20) };
}
/**
 * The planning week commitments count in on `today`; one for an earlier week reads as weekly. It is the calendar's
 * Sunday-to-Saturday week but around the one reset the owner moved: until that day the week before it goes on, and
 * from that day the week after it has begun, early or not.
 */
export function commitmentWeek(today: string, moved = ''): string {
  const week = planningWeekId(today);
  const { held, on, next } = movedDays(moved);
  if (today < on) return held;
  return next > week ? next : week;
}
/** The next day at whose start unfinished commitments return to weekly: a Sunday, unless the owner moved it. */
export function nextReset(today: string, moved = ''): string {
  const { on } = movedDays(moved);
  return today < on ? on : addDays(commitmentWeek(today, moved), 6);
}
/**
 * Where that reset would be had it not been moved: the Sunday after the week it ends, or this Sunday when it is held
 * past that one; the same day once a moved one is over.
 */
export function usualReset(today: string, moved = ''): string {
  const { held, on } = movedDays(moved);
  if (today >= on) return nextReset(today, moved);
  const week = planningWeekId(today);
  return addDays(held > week ? held : week, 6);
}
/** The reset moved to `day`, as commitment_reset keeps it: the week it ends, its day and the week it begins. */
export function moveReset(today: string, moved: string, day: string) {
  const held = commitmentWeek(today, moved);
  const [following, week] = [addDays(held, 7), planningWeekId(day)];
  return { held, on: day, next: week > following ? week : following };
}
/** The stored stage after the weekly reset: a commitment for a week that has ended is weekly. */
export function rolledStage(row: Pick<PlanningRow, 'stage' | 'committed_week'>, week: string): string {
  return row.stage === 'committed' && row.committed_week < week ? 'weekly' : row.stage;
}
/** A task's planning fields as Task answers them on `today`, with its flags read once. */
export interface PlanningView {
  flags: string[];
  /** The rolled stage, except that a Quick or recurring task has none. */
  stage: string;
  /**
   * The Review lane: the stage, or weekly for an unstaged task scheduled, or else with a deadline, before seven days
   * from today, overdue included, unless it is a standalone or Quick action, on hold or recurring.
   */
  boardStage: string;
  /** Past the deadline, or inside its lead days while not waiting; never while recurring, active or parked. */
  mustStart: boolean;
  /** A deadline without lead days, on a task that is neither recurring, active nor parked. */
  missingLead: boolean;
}
/** A day's commitment week and the day seven days on, which every row's planning fields on that day count from. */
interface PlanningDay {
  today: string;
  moved: string;
  week: string;
  horizon: string;
}
let lastDay: PlanningDay | undefined;
/**
 * The planning day of `today`. An answer maps up to hundreds of rows on one day, and deriving these dates parses and
 * validates them, so the last day's are kept (they depend on `today` and the moved reset only).
 */
function planningDay(today: string, movedReset: string | null | undefined): PlanningDay {
  const moved = movedReset ?? '';
  if (lastDay?.today !== today || lastDay.moved !== moved)
    lastDay = { today, moved, week: commitmentWeek(today, moved), horizon: addDays(today, 7) };
  return lastDay;
}
export function planningView(row: PlanningRow, today: string): PlanningView {
  const { week, horizon } = planningDay(today, row.moved_reset);
  const routine = isRoutine(row);
  const stored = flagsOf(row).filter((flag) => flag !== 'routine');
  const flags = FLAGS.filter((flag) => (flag === 'routine' ? routine : stored.includes(flag)));
  const has = (flag: (typeof FLAGS)[number]) => flags.includes(flag);
  const stage = routine || has('quick') ? 'none' : rolledStage(row, week);
  const date = row.due_date || row.deadline;
  const dated = Boolean(date) && !(['task', 'quick', 'onhold', 'routine'] as const).some(has) && date < horizon;
  const resting = has('active') || has('parked');
  const days = row.deadline ? daysBetween(today, row.deadline) : 0;
  return {
    flags,
    stage,
    boardStage: routine ? 'none' : stage === 'none' && dated ? 'weekly' : stage,
    mustStart:
      !routine &&
      Boolean(row.deadline) &&
      !resting &&
      (days < 0 || (!has('waiting') && row.lead_days > 0 && days <= row.lead_days)),
    missingLead: !routine && Boolean(row.deadline) && !row.lead_days && !resting,
  };
}

/** Checked, deduplicated planning flags in FLAGS order; quick implies task, routine is derived and never stored. */
export function checkedFlags(flags: readonly string[]): string[] {
  if (flags.includes('blocked')) invalid('Dependencies say what blocks a task; blocked cannot be set');
  for (const flag of flags) if (!(FLAGS as readonly string[]).includes(flag)) invalid('Unknown planning flag');
  const set = new Set(flags);
  set.delete('routine');
  if (set.has('quick')) set.add('task');
  return FLAGS.filter((flag) => set.has(flag));
}
/**
 * A write's planning columns (apply_plan, apply_lead): `next` holds the written values over `old`, the stored row,
 * and `stageWritten` says whether the write named the stage. A stage it did not name takes the rollover, so the next
 * write of a commitment for an ended week stores it as weekly. Newly setting parked clears the stage and active, a
 * Quick or recurring task stores no stage (whatever the write names), a recurring task clears parked as well, and no
 * deadline leaves no lead days. A commitment is for membershipWeek's week, which never moves back; any other stage
 * keeps no week. `old` carries the moved reset those weeks follow.
 */
export function plannedRow<T extends PlanningRow>(old: PlanningRow, next: T, today: string, stageWritten: boolean): T {
  if (!(STAGES as readonly string[]).includes(next.stage)) invalid('Choose a planning stage');
  if (!(AREAS as readonly string[]).includes(next.area)) invalid('Choose work, personal or unassigned');
  if (!Number.isInteger(next.lead_days) || next.lead_days < 0 || next.lead_days > MAX_LEAD_DAYS)
    invalid(`Start ahead takes 0 to ${String(MAX_LEAD_DAYS)} days`);
  const moved = old.moved_reset ?? '';
  const week = commitmentWeek(today, moved);
  let flags = checkedFlags(flagsOf(next));
  const recurring = isRoutine(next);
  let stage = stageWritten ? next.stage : rolledStage(old, week);
  if (flags.includes('parked') && !flagsOf(old).includes('parked')) {
    stage = 'none';
    flags = flags.filter((flag) => flag !== 'active');
  }
  if (recurring) {
    stage = 'none';
    flags = flags.filter((flag) => flag !== 'parked');
  }
  if (flags.includes('quick')) stage = 'none';
  let committedWeek = '';
  if (stage === 'committed') {
    const chosen = stageWritten ? membershipWeek(today, moved) : '';
    committedWeek = old.committed_week > chosen ? old.committed_week : chosen;
  }
  return {
    ...next,
    stage,
    committed_week: committedWeek,
    lead_days: next.deadline ? next.lead_days : 0,
    planning_flags: JSON.stringify(flags),
  };
}
/**
 * The week a commitment made today is for: on the last day before the reset (a Saturday, unless it was moved) a
 * commitment is a choice for the next week, so the reset leaves it in place.
 */
export function membershipWeek(today: string, moved = ''): string {
  const tomorrow = addDays(today, 1);
  return commitmentWeek(tomorrow === nextReset(today, moved) ? tomorrow : today, moved);
}

/** A dependency as the rules see it: the task that waits and its prerequisite. */
export interface Edge {
  task: string;
  prerequisite: string;
}
/** Whether `from` waits for `to` through `holding` dependencies (a cycle already in them still ends). */
export function waitsThrough(holding: readonly Edge[], from: string, to: string): boolean {
  const seen = new Set([from]);
  const pending = [from];
  for (let current = pending.pop(); current !== undefined; current = pending.pop())
    for (const edge of holding)
      if (edge.task === current && !seen.has(edge.prerequisite)) {
        if (edge.prerequisite === to) return true;
        seen.add(edge.prerequisite);
        pending.push(edge.prerequisite);
      }
  return false;
}
export interface StoredEdge extends Edge {
  /**
   * It still holds back its task: the prerequisite is open, in an active project and, when it repeats, not completed
   * since.
   */
  holding: boolean;
}
/**
 * One task's new set of prerequisites (check_dependency, for a whole set): what to remove and what to add. `edges`
 * are every stored dependency, oldest first. A new prerequisite must not wait for the task through dependencies that
 * hold. Over a limit (MAX_DEPENDENCIES for the task, done ones included, MAX_ALL_DEPENDENCIES in all), the task's
 * oldest done dependency gives way, then the next oldest; with none left to give way the write is refused.
 */
export function dependencyChange(
  edges: readonly StoredEdge[],
  task: string,
  wanted: readonly string[],
): { removed: string[]; added: string[] } {
  const own = edges.filter((edge) => edge.task === task);
  const removed = own.filter((edge) => !wanted.includes(edge.prerequisite)).map((edge) => edge.prerequisite);
  const added = wanted.filter((id) => !own.some((edge) => edge.prerequisite === id));
  const holding = edges.filter((edge) => edge.holding);
  for (const id of added)
    if (id === task || waitsThrough(holding, id, task)) precondition('A task cannot wait for a task that waits for it');
  // Removing only always succeeds, even over a limit (a restored store, say).
  if (!added.length) return { removed, added };
  let count = wanted.length;
  let total = edges.length - removed.length + added.length;
  for (const edge of own.filter((candidate) => !candidate.holding && wanted.includes(candidate.prerequisite))) {
    if (count <= MAX_DEPENDENCIES && total <= MAX_ALL_DEPENDENCIES) break;
    removed.push(edge.prerequisite);
    count--;
    total--;
  }
  if (count > MAX_DEPENDENCIES || total > MAX_ALL_DEPENDENCIES)
    precondition(
      `A task waits for at most ${String(MAX_DEPENDENCIES)} tasks, and there are at most ${String(MAX_ALL_DEPENDENCIES)} dependencies in all`,
    );
  return { removed, added };
}

/** A Bet as stored: one line, each run of whitespace or control characters one space, trimmed. */
export function betText(text: string): string {
  if (/\p{Cs}/u.test(text)) invalid('A goal cannot contain a lone surrogate');
  const line = text
    .replace(/\p{Cc}/gu, ' ')
    .split(/\s+/u)
    .filter(Boolean)
    .join(' ');
  if (line.length > MAX_BET_LENGTH) invalid(`A goal is at most ${String(MAX_BET_LENGTH)} characters`);
  return line;
}
/** The weeks a plan shows Bets for: the previous one, this one and the next one. */
export function betWeeks(week: string): [string, string, string] {
  return [addDays(week, -7), week, addDays(week, 7)];
}
/** Only this week's and the next week's Bets take a write, so an ended week's Bet stays as it was. */
export function betWritable(betWeek: string, week: string): boolean {
  return betWeek === week || betWeek === addDays(week, 7);
}

export type Lanes = Partial<Record<string, string[]>>;
/**
 * The board with `lane` in the order of `ids`, each once and the first MAX_LANE_TASKS: those tasks leave every other
 * lane, since a task is in one lane, and a lane left empty leaves the board.
 */
export function arrangeLane(lanes: Lanes, lane: string, ids: readonly string[]): Lanes {
  const arranged = [...new Set(ids)].slice(0, MAX_LANE_TASKS);
  const taken = new Set(arranged);
  const result: Lanes = {};
  for (const name of LANES) {
    const tasks = name === lane ? arranged : (lanes[name] ?? []).filter((id) => !taken.has(id));
    if (tasks.length) result[name] = tasks;
  }
  return result;
}
