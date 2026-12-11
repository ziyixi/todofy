import { expect, type APIRequestContext, type APIResponse, type Request } from '@playwright/test';

const ORIGIN = 'http://127.0.0.1:8798';

export interface SeededResource {
  id: string;
  name: string;
  title: string;
  etag: string;
}

/**
 * A task as the Tasks API's JSON carries it: proto field names, with empty fields left out. Only the fields the
 * browser tests read are named.
 */
export interface WireTask extends SeededResource {
  description?: string;
  project_id?: string;
  section_id?: string;
  parent_id?: string;
  label_ids?: string[];
  priority?: number;
  due_date?: string;
  due_datetime?: string;
  due_timezone?: string;
  deadline?: string;
  duration_minutes?: number;
  recurrence?: string;
  kind?: string;
  stage?: string;
  lead_days?: number;
  planning_flags?: string[];
  key_result_id?: string;
  effective_key_result_id?: string;
  completed?: boolean;
  completed_count?: number;
  dependencies?: { prerequisite_id: string; title?: string; done?: boolean }[];
}

/** A page of tasks as the Tasks API answers a list or search. */
export interface WireTaskList {
  tasks: WireTask[];
}

/** A catalog entry (project, section or label) as the Tasks API's JSON carries it. */
export interface WireCatalogItem extends SeededResource {
  color?: string;
  project_id?: string;
}

/** The catalog as the Tasks API answers it. */
export interface WireCatalog {
  time_zone?: string;
  projects?: WireCatalogItem[];
  sections?: WireCatalogItem[];
  labels?: WireCatalogItem[];
}

/**
 * An answer's JSON body as the wire shape the caller names. The Tasks API's answers follow its proto messages,
 * and each test's expectations check the fields it reads.
 */
export async function jsonBody<T>(response: Pick<APIResponse, 'json'>): Promise<T> {
  return (await response.json()) as T;
}

/** A request's JSON body as the page sent it, in the wire shape the caller names; none for a request without one. */
export function sentBody<T>(request: Request): Partial<T> {
  return (request.postDataJSON() ?? {}) as Partial<T>;
}

/** One task as Tasks has saved it. */
export async function readTask(request: APIRequestContext, id: string): Promise<WireTask> {
  return jsonBody<WireTask>(await request.get(`/api/tasks/v1/tasks/${id}`));
}

/** The CSRF token every write sends. */
export async function csrfToken(request: APIRequestContext, origin = ''): Promise<string> {
  return (await jsonBody<{ token: string }>(await request.get(`${origin}/api/tasks/csrf`))).token;
}

export async function createResource<T = SeededResource>(
  request: APIRequestContext,
  kind: string,
  fields: Record<string, unknown>,
): Promise<T> {
  const token = await csrfToken(request);
  const response = await request.post(`/api/tasks/v1/${kind}?request_id=${crypto.randomUUID()}`, {
    headers: { 'x-csrf-token': token, origin: ORIGIN },
    data: fields,
  });
  expect(response.status(), await response.text()).toBe(200);
  return jsonBody<T>(response);
}

export async function seedTask<T = SeededResource>(
  request: APIRequestContext,
  fields: Record<string, unknown>,
): Promise<T> {
  return createResource<T>(request, 'tasks', fields);
}
