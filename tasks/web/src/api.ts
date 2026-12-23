import { askingAlways } from '@ziyixi/offline-shell/quick';
import { createHttpClient, HttpResponseError, RpcStatusError, type HttpCall } from '@ziyixi/proto/http-client';
import { TasksUiService, type Catalog as ApiCatalog } from '@ziyixi/proto/tasks/ui/v1/tasks_ui_service_pb';
import type { Task as ApiTask, Project, Section, Label, SavedFilter } from '@ziyixi/proto/tasks/ui/v1/task_pb';
import { checkBuild, isGone } from './outdated';

export type Task = ApiTask;
export type Catalog = Pick<ApiCatalog, 'projects' | 'sections' | 'labels' | 'filters' | 'timeZone'> &
  Partial<Pick<ApiCatalog, 'taskCounts'>>;
export type TaskDraft = Pick<
  Task,
  | 'title'
  | 'description'
  | 'projectId'
  | 'sectionId'
  | 'parentId'
  | 'labelIds'
  | 'priority'
  | 'dueDate'
  | 'dueDatetime'
  | 'dueTimezone'
  | 'deadline'
  | 'durationMinutes'
  | 'recurrence'
  | 'kind'
  | 'effort'
> &
  Partial<Pick<Task, 'keyResultId'>>;
export type CatalogItem = Project | Section | Label | SavedFilter;
export type CatalogKind = 'project' | 'section' | 'label' | 'filter';
export const EMPTY_CATALOG: Catalog = {
  projects: [],
  sections: [],
  labels: [],
  filters: [],
  timeZone: '',
};
/** A read that did not reach Tasks; the page itself opens from the device without a connection. */
export class NotReached extends Error {}
async function ask(call: HttpCall): Promise<Response> {
  const mutation = !['GET', 'HEAD'].includes(call.httpMethod);
  const headers = new Headers({ Accept: 'application/json' });
  if (mutation || call.body !== undefined) headers.set('Content-Type', 'application/json');
  if (mutation) headers.set('X-CSRF-Token', '1');
  const response = await fetch(call.url, {
    method: call.httpMethod,
    body: call.body,
    headers,
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
  }).catch((cause: unknown) => {
    throw mutation ? cause : new NotReached('Tasks could not be reached', { cause });
  });
  await checkBuild(response);
  return response;
}
/** No answer is kept: the page opens from the device, so a login that ran out is found and renewed here. */
export const send = askingAlways(ask);
export const api = createHttpClient(TasksUiService, send);
/** A write refused because what it changes was changed elsewhere since it was read. */
export function changedElsewhere(reason: unknown): boolean {
  return reason instanceof RpcStatusError && reason.status.reason === 'ETAG_MISMATCH';
}
/** Such a refusal, once the page has read what it shows again: its message says so to the owner. */
export class ReadAgain extends Error {
  constructor(message = 'This was changed on another device. It is up to date here now; try again.') {
    super(message);
  }
}
export function describeError(reason: unknown): string {
  if (isGone()) return 'Tasks was updated. Reload to continue.';
  if (reason instanceof NotReached) return 'Tasks could not be reached. Check your connection and try again.';
  if (reason instanceof ReadAgain) return reason.message;
  if (reason instanceof RpcStatusError) return reason.status.localizedMessage?.message || reason.status.message;
  if (reason instanceof HttpResponseError && (reason.httpStatus === 401 || reason.httpStatus === 403))
    return 'Your session needs attention. Refresh to sign in again.';
  return reason instanceof Error && reason.message.startsWith('Could not verify')
    ? reason.message
    : 'Could not confirm this change. Check your connection and try again.';
}
export const TASK_EDIT_FIELDS = [
  'title',
  'description',
  'project_id',
  'section_id',
  'parent_id',
  'label_ids',
  'priority',
  'due_date',
  'due_datetime',
  'due_timezone',
  'deadline',
  'duration_minutes',
  'recurrence',
  'kind',
  'effort',
  'key_result_id',
];
