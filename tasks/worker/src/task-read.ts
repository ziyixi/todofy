import { decodePageToken, encodePageToken, type PageParameters } from '@ziyixi/proto/page-token';
import { create } from '@ziyixi/proto/protobuf';
import { ListTasksResponseSchema, type ListTasksRequest } from '@ziyixi/proto/tasks/ui/v1/tasks_ui_service_pb';
import { addDays, localDate, validDate } from '@ziyixi/task-dates';
import { invalid, missing, storage } from './errors.ts';
import { filterReferences, taskFilter } from './filters.ts';
import { SEARCH_IN_TEXT, SEARCH_MATCH, SEARCH_WORDS, searchWords } from './task-search.ts';
import {
  goalLinks,
  childCounts,
  dependencyList,
  movedReset,
  taskProjection,
  checkedId,
  taskMessage,
  type TaskRow,
} from './model.ts';

export function pageSize(value: number, fallback = 50): number {
  if (!Number.isInteger(value) || value < 0) invalid('Invalid page size');
  return Math.min(value || fallback, 100);
}
export async function getTask(db: D1Database, id: string): Promise<TaskRow> {
  const row = await storage(() =>
    db
      .prepare(
        `SELECT t.*,${movedReset},${childCounts},${goalLinks},${dependencyList},
        (SELECT json_group_array(json_object('task_id',task_id,'title',title)) FROM
          (SELECT d.task_id,w.title FROM task_dependencies d JOIN tasks w ON w.id=d.task_id
          WHERE d.prerequisite_id=t.id AND d.deleted_at IS NULL AND w.deleted_at IS NULL
          AND w.completed=0 AND w.project_archived=0 ORDER BY d.created_at,d.rowid)) AS dependents
        FROM tasks t WHERE t.id=? AND t.deleted_at IS NULL`,
      )
      .bind(checkedId(id))
      .first<TaskRow>(),
  );
  return row ?? missing('This task was deleted.');
}
/** A query's WHERE terms and their bound values, in placeholder order. */
interface Where {
  conditions: string[];
  values: (string | number)[];
  /** The search's words, which SEARCH_WORDS binds ahead of every other value. */
  words?: string;
}

function textSearch(where: Where, query: string): void {
  if (query.length > 200) invalid('Search needs 1–200 characters');
  where.conditions.push(SEARCH_MATCH);
  where.words = searchWords(query);
}

function projectScope(where: Where, projectId: string): void {
  if (!projectId) return;
  where.conditions.push('t.project_id=?');
  where.values.push(checkedId(projectId));
}

/** A saved filter's query (by id), or the request's own, as SQL. */
async function filterWhere(db: D1Database, request: ListTasksRequest, today: string, where: Where): Promise<void> {
  let query = request.query;
  if (request.filterId) {
    const row = await storage(() =>
      db
        .prepare('SELECT query FROM filters WHERE id=? AND deleted_at IS NULL')
        .bind(checkedId(request.filterId))
        .first<{ query: string }>(),
    );
    query = row?.query ?? missing();
  }
  const filter = taskFilter(query, today);
  if (!request.filterId) await checkFilterNames(db, query);
  where.conditions.push(filter.sql);
  where.values.push(...filter.values);
}

async function checkFilterNames(db: D1Database, query: string) {
  const terms = filterReferences(query);
  if (!terms.length) return;
  const unknown = await storage(() =>
    db
      .prepare(
        `SELECT value FROM json_each(?) WHERE
        (substr(value,1,1)='@' AND NOT EXISTS(SELECT 1 FROM labels WHERE deleted_at IS NULL AND title=substr(value,2) COLLATE NOCASE))
        OR (substr(value,1,1)='#' AND NOT EXISTS(SELECT 1 FROM projects WHERE deleted_at IS NULL AND title=substr(value,2) COLLATE NOCASE))
        LIMIT 1`,
      )
      .bind(JSON.stringify(terms))
      .first<string>('value'),
  );
  if (unknown) invalid(`Unknown ${unknown.startsWith('@') ? 'label' : 'project'} ${unknown}`);
}

/** The view's own terms: Inbox, a project, Today, Upcoming, a label, a search, a filter, reminders, all or completed. */
async function viewWhere(
  db: D1Database,
  request: ListTasksRequest,
  view: string,
  today: string,
  where: Where,
): Promise<void> {
  switch (view) {
    case 'inbox':
      where.conditions.push(
        "(t.project_id='' OR t.project_id IN (SELECT id FROM projects WHERE inbox=1 AND deleted_at IS NULL)) AND t.parent_id=''",
      );
      break;
    case 'project':
      where.conditions.push("t.project_id=? AND t.parent_id=''");
      where.values.push(checkedId(request.projectId));
      break;
    case 'today':
      where.conditions.push("t.due_date<>'' AND t.due_date<=?");
      where.values.push(today);
      break;
    case 'upcoming':
      where.conditions.push('t.due_date>=? AND t.due_date<?');
      where.values.push(today, addDays(today, 7));
      break;
    case 'label':
      where.conditions.push('EXISTS(SELECT 1 FROM task_labels tl WHERE tl.task_id=t.id AND tl.label_id=?)');
      where.values.push(checkedId(request.labelId));
      break;
    case 'search':
      projectScope(where, request.projectId);
      if (!request.query.trim()) invalid('Search needs 1–200 characters');
      textSearch(where, request.query);
      break;
    case 'filter':
      await filterWhere(db, request, today, where);
      break;
    case 'reminders':
      where.conditions.push("t.due_datetime<>''");
      break;
    case 'all':
    case 'completed':
      if (view === 'all' && request.query.trim()) textSearch(where, request.query);
      projectScope(where, request.projectId);
      break;
    default:
      invalid('Unsupported task view');
  }
}

/** Ordinary views are outcomes. Explicit IDs, parent reads, all and reminders preserve executable Steps. */
async function outcomeWhere(
  db: D1Database,
  request: ListTasksRequest,
  view: string,
  today: string,
  where: Where,
): Promise<void> {
  if (view !== 'all' && view !== 'reminders' && !request.taskIds.length) where.conditions.push("t.kind='task'");
  if (view === 'completed' || view === 'reminders' || !request.includeCompleted)
    where.conditions.push(`t.completed=${view === 'completed' ? '1' : '0'}`);
  if (view !== 'completed' && view !== 'project') where.conditions.push('t.project_archived=0');
  await viewWhere(db, request, view, today, where);
}

type Position = (string | number)[];
type ListedRow = TaskRow & { search_rank?: number };

/** The page token's position: the last row's value in each of the order's `terms`, the id last. */
function pageCursor(token: string, parameters: PageParameters, terms: number): Position {
  let cursor;
  try {
    cursor = decodePageToken(token, parameters);
  } catch {
    invalid('Page token does not match this view');
  }
  if (
    !Array.isArray(cursor) ||
    cursor.length !== terms ||
    !cursor.every((value) => ['string', 'number'].includes(typeof value))
  )
    invalid('Invalid page token');
  const position = cursor as Position;
  return [...position.slice(0, -1), checkedId(String(position.at(-1)))];
}

/**
 * The order's `terms`, from the first to the last. A search first lists the tasks that have every word themselves, then
 * those that take one from their project or a label.
 */
function taskOrder(orderBy: string, search: boolean) {
  const sort = /^(sort_order|title|priority|due_date)(?: (asc|desc))?$/.exec(orderBy || 'sort_order');
  if (!sort) invalid('Unsupported task order');
  const column = (sort[1] ?? 'sort_order') as 'sort_order' | 'title' | 'priority' | 'due_date';
  const direction = sort[2] === 'desc' ? 'DESC' : 'ASC';
  const rank = direction === 'DESC' ? SEARCH_IN_TEXT : `1-(${SEARCH_IN_TEXT})`;
  return {
    name: `${column} ${direction}`,
    direction,
    terms: [...(search ? [rank] : []), `t.${column}`, 't.id'],
    selected: search ? `,${rank} AS search_rank` : '',
    position: (row: ListedRow): Position => [...(search ? [row.search_rank ?? 0] : []), row[column], row.id],
  };
}

/** How many completed tasks a search has, for one that found no open task. */
async function completedMatches(db: D1Database, request: ListTasksRequest, today: string): Promise<number> {
  const where: Where = { conditions: ['t.deleted_at IS NULL', 't.completed=1'], values: [] };
  await outcomeWhere(db, { ...request, includeCompleted: true }, 'search', today, where);
  const row = await storage(() =>
    db
      .prepare(`${SEARCH_WORDS} SELECT count(*) AS matches FROM tasks t WHERE ${where.conditions.join(' AND ')}`)
      .bind(where.words, ...where.values)
      .first<{ matches: number }>(),
  );
  return row?.matches ?? 0;
}

/** The tasks a request asks for, and the table or index to read them from. */
async function requestedTasks(db: D1Database, request: ListTasksRequest, view: string, today: string) {
  const where: Where = { conditions: ['t.deleted_at IS NULL'], values: [] };
  const { conditions, values } = where;
  if (request.taskIds.length > 100) invalid('At most 100 task IDs may be requested');
  let source = 'tasks t';
  if (request.keyResultId) {
    conditions.push("t.key_result_id=? AND t.kind='task'");
    values.push(checkedId(request.keyResultId));
    source = 'tasks t INDEXED BY tasks_key_result';
  }
  if (request.taskIds.length) {
    // Each requested ID is one primary-key lookup, whatever the view's order would otherwise prefer.
    source = 'json_each(?) j CROSS JOIN tasks t ON t.id=j.value';
    values.unshift(JSON.stringify([...new Set(request.taskIds.map(checkedId))]));
  }
  if (request.parentId) {
    conditions.push('t.parent_id=?');
    values.push(checkedId(request.parentId));
  } else await outcomeWhere(db, request, view, today, where);
  return { where, source };
}

export async function listTasks(db: D1Database, request: ListTasksRequest, zone: string, now: number) {
  const accountToday = localDate(now, zone);
  const today = request.date || accountToday;
  if (!validDate(today)) invalid('Invalid reference date');
  const view = request.view || 'inbox';
  const { where, source } = await requestedTasks(db, request, view, today);
  const { conditions, values, words } = where;
  const order = taskOrder(request.orderBy, words !== undefined);
  const parameters = {
    view,
    project: request.projectId,
    parent: request.parentId,
    ...(request.keyResultId ? { keyResult: request.keyResultId } : {}),
    query: request.query,
    label: request.labelId,
    filter: request.filterId,
    date: today,
    order: order.name,
    includeCompleted: request.includeCompleted,
    includeDescription: request.includeDescription,
    taskIds: JSON.stringify(request.taskIds),
  };
  if (request.pageToken) {
    const position = pageCursor(request.pageToken, parameters, order.terms.length);
    // A row value seeks the order index; every sortable column is NOT NULL.
    const operator = order.direction === 'DESC' ? '<' : '>';
    conditions.push(`(${order.terms.join(',')})${operator}(${order.terms.map(() => '?').join(',')})`);
    values.push(...position);
  }
  const size = Math.min(pageSize(request.pageSize), request.includeDescription ? 20 : 100);
  const orderBy = order.terms.map((term) => `${term} ${order.direction}`).join(',');
  const rows = await storage(() =>
    db
      .prepare(
        `${words ? SEARCH_WORDS : ''} SELECT ${taskProjection(request.includeDescription)},${childCounts},${goalLinks},${dependencyList}${order.selected} FROM ${source} WHERE ${conditions.join(' AND ')} ORDER BY ${orderBy} LIMIT ?`,
      )
      .bind(...(words ? [words] : []), ...values, size + 1)
      .all<ListedRow>(),
  );
  const page = rows.results.slice(0, size);
  const last = page.at(-1);
  // Only a plain search has words of its own; the children or named tasks of one are asked for by ID.
  const plain = words !== undefined && !request.keyResultId && !request.taskIds.length;
  const noneOpen = !page.length && plain && !request.includeCompleted && !request.pageToken;
  return create(ListTasksResponseSchema, {
    tasks: page.map((row) => {
      const task = taskMessage(row, accountToday);
      if (!request.includeDescription) task.description = '';
      return task;
    }),
    nextPageToken: rows.results.length > size && last ? encodePageToken(order.position(last), parameters) : '',
    completedMatchCount: noneOpen ? await completedMatches(db, request, today) : 0,
  });
}
