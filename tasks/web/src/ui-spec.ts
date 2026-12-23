import { shiftDate } from './dates';

/**
 * Facts of Tasks' screens that the web and the Mac app share (rule TASKS-UI-PARITY): tasks/parity/fixtures/ui.json
 * holds them; ui-spec.test.ts here and the Mac app's UiSpecTests read it. Change a value
 * there, here and in UiSpec.swift together.
 */

/** How long the notice of a completion, edit or deletion stays, offering Undo. */
export const UNDO_MS = 10_000;
/** How long any other notice stays: long enough to read a line. A pointer or focus on it keeps it longer. */
export const NOTICE_MS = 6_000;

/** The task details dialog at most, a step's narrower one, and the window's margins around them (task-dialog.css). */
export const DIALOG = {
  task: { width: 920, height: 840 },
  step: { width: 640, height: 520 },
  margin: { x: 36, y: 56 },
  twoColumnsFrom: 700,
} as const;

export type TaskMenuDate = 'today' | 'tomorrow' | 'this-weekend' | 'next-week' | 'no-date' | 'more';
export type TaskMenuItem =
  | 'edit'
  | 'open-details'
  | 'deadline'
  | 'do-today'
  | 'complete'
  | 'move'
  | 'duplicate'
  | 'copy-link'
  | 'go-to-project'
  | 'select'
  | 'delete'
  | '-';

/** A task's menu: the date icons, then (after the priority flags) the items, `-` a divider. */
export const TASK_MENU_DATES: readonly TaskMenuDate[] = [
  'today',
  'tomorrow',
  'this-weekend',
  'next-week',
  'no-date',
  'more',
];
export const TASK_MENU_ITEMS: readonly TaskMenuItem[] = [
  'edit',
  'open-details',
  'deadline',
  'do-today',
  'complete',
  '-',
  'move',
  'duplicate',
  'copy-link',
  'go-to-project',
  '-',
  'select',
  '-',
  'delete',
];

export type DetailsProperty = 'project' | 'date' | 'deadline' | 'start-ahead' | 'priority' | 'labels' | 'estimate';
export type PlanningRow = 'stage' | 'context' | 'goal' | 'effort' | 'execution' | 'routine';
/** The details dialog's side column, its Planning group and a step's rows, in order. */
export const DETAILS_PROPERTIES: readonly DetailsProperty[] = [
  'project',
  'date',
  'deadline',
  'start-ahead',
  'priority',
  'labels',
  'estimate',
];
export const PLANNING_ROWS: readonly PlanningRow[] = ['stage', 'context', 'goal', 'effort', 'execution', 'routine'];
export const STEP_ROWS: readonly ('date' | 'estimate')[] = ['date', 'estimate'];

/** The date panel's shortcuts and the times it offers under the month. */
export const DATE_PANEL_SHORTCUTS = ['today', 'tomorrow', 'this-weekend', 'next-week', 'no-date'] as const;
export const DATE_PANEL_TIMES = ['09:00', '12:00', '14:00', '18:00'] as const;

export type DateTone = 'overdue' | 'today' | 'tomorrow' | 'later' | 'quiet';

/**
 * A date's colour by its day against today: overdue, today and tomorrow everywhere; a later day is quiet in a row and
 * purple in a date field or chooser (cool colours ahead, so none looks overdue). A completed task's row date is quiet.
 */
export function dateTone(date: string, today: string, place: 'row' | 'field', completed = false): DateTone {
  if (!date || (completed && place === 'row')) return 'quiet';
  if (date < today) return 'overdue';
  if (date === today) return 'today';
  if (date === shiftDate(today, 1)) return 'tomorrow';
  return place === 'row' ? 'quiet' : 'later';
}

/** The design token of a tone. */
export const TONE_COLOR: Record<DateTone, string> = {
  overdue: 'var(--tasks-overdue)',
  today: 'var(--tasks-green)',
  tomorrow: 'var(--tasks-violet)',
  later: 'var(--tasks-purple)',
  quiet: 'var(--muted)',
};

/** An estimate as both clients write it (Mac TaskDates.minutes): 45m, 2h, 1h 30m. */
export function minutesLabel(minutes: number): string {
  if (minutes < 60) return `${String(minutes)}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${String(hours)}h ${String(rest)}m` : `${String(hours)}h`;
}

/** The minutes an estimate is picked from in the details dialog (Mac UiSpec.estimateMinutes); 0 is None. */
export const ESTIMATE_MINUTES = [15, 30, 45, 60, 90, 120, 180, 240] as const;

/**
 * The Estimate list of a task or step whose estimate is `current`: None, the shared minutes, and `current` in its
 * place when it is not one of them (Mac UiSpec.estimateOptions).
 */
export function estimateOptions(current: number): number[] {
  const options: number[] = [0, ...ESTIMATE_MINUTES];
  if (current > 0 && !options.includes(current)) options.push(current);
  return options.sort((a, b) => a - b);
}

// ui: mail/row
/**
 * When a mail came, as both clients write it on its row (Mac UiSpec.mailReceived): today its time on 24 hours, this
 * year its day (Dec 13), older its day and year (Dec 31, 2025), all in `timeZone` (the browser's when omitted).
 */
export function mailReceivedLabel(seconds: number, now: Date, timeZone?: string): string {
  const time = new Date(seconds * 1000);
  const day = (date: Date) => date.toLocaleDateString('en-CA', { timeZone });
  if (day(time) === day(now))
    return time.toLocaleTimeString('en', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone });
  return time.toLocaleDateString('en', {
    month: 'short',
    day: 'numeric',
    year: day(time).slice(0, 4) === day(now).slice(0, 4) ? undefined : 'numeric',
    timeZone,
  });
}

// ui: gtd/metrics
export type GtdView = 'overview' | 'completion' | 'time';
export type GtdMetric =
  | 'planned-tasks'
  | 'planned-steps'
  | 'tasks-completed'
  | 'steps-completed'
  | 'routines'
  | 'recorded'
  | 'routine-time'
  | 'work'
  | 'personal';

/** The GTD metric strip of each view, in order, and each figure's title (Mac UiSpec.gtdMetrics). */
export const GTD_METRICS: Record<GtdView, readonly GtdMetric[]> = {
  overview: ['planned-tasks', 'planned-steps', 'tasks-completed', 'steps-completed', 'routines'],
  completion: ['tasks-completed', 'steps-completed', 'routines'],
  time: ['recorded', 'routine-time', 'work', 'personal'],
};
export const GTD_METRIC_TITLES: Record<GtdMetric, string> = {
  'planned-tasks': 'Planned tasks',
  'planned-steps': 'Planned steps',
  'tasks-completed': 'Tasks completed',
  'steps-completed': 'Steps completed',
  routines: 'Routines',
  recorded: 'Recorded',
  'routine-time': 'Routines',
  work: 'Work',
  personal: 'Personal',
};
