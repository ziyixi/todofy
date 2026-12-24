import type { Catalog } from './api';
import { dateLabel, todayDate } from './dates';
import type { Route } from './routes';
import { scheduledTime } from './task-schedule';

/** The page a row is listed on; its heading already says part of what the row would. */
export type RowPlace = Pick<Route, 'page' | 'id'>;

/** Whether a row names its project: not on that project's own page, nor an Inbox task on Inbox. */
export function namesProject(projectId: string, place?: RowPlace): boolean {
  if (place?.page === 'inbox') return false;
  return place?.page !== 'project' || place.id !== projectId;
}

/** The project a row names, or Inbox, with the colour of its dot. */
export function rowProject(catalog: Catalog, projectId: string): { title: string; color: string } {
  const project = catalog.projects.find((item) => item.id === projectId);
  return { title: project?.title || 'Inbox', color: project?.color || '#9a9a92' };
}

/** Whether a row names its day: not for a task due today on Today. */
export function namesDate(due: string, today: string, place?: RowPlace): boolean {
  return place?.page !== 'today' || due !== today;
}

/** When a completed task was done, as "Today 09:05". */
export function completedLabel(task: { completeTime?: { seconds: bigint } }, timeZone: string, today: string): string {
  if (!task.completeTime) return '';
  const time = new Date(Number(task.completeTime.seconds) * 1000);
  return `${dateLabel(todayDate(time, timeZone || undefined), today)} ${scheduledTime(time.toISOString(), timeZone)}`;
}

/** The button of a search that found completed tasks only. */
export function completedMatchesLabel(count: number): string {
  return count === 1 ? '1 completed match' : `${count} completed matches`;
}

/** Saved filter queries to start from. */
export const FILTER_EXAMPLES = 'For example: today & p1, #Work & no date, 7 days & !@waiting.';

/** How many open tasks a filter's query has; `more` says that its first page was not all of them. */
export function filterMatchesLabel(count: number, more: boolean): string {
  if (more) return `${count}+ open tasks match`;
  return count === 1 ? '1 open task matches' : `${count} open tasks match`;
}
