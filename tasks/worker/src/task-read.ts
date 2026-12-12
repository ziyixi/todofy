import { decodePageToken, encodePageToken, type PageParameters } from '@ziyixi/proto/page-token';
import { create } from '@ziyixi/proto/protobuf';
import { ListTasksResponseSchema, type ListTasksRequest } from '@ziyixi/proto/tasks/ui/v1/tasks_ui_service_pb';
import { addDays, localDate, validDate } from '@ziyixi/task-dates';
import { invalid, missing, storage } from './errors.ts';
import { taskFilter } from './filters.ts';
import {
  goalLinks,
  childCounts,
  dependencyList,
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
        `SELECT t.*,${childCounts},${goalLinks},${dependencyList},
        (SELECT json_group_array(json_object('task_id',task_id,'title',title)) FROM
          (SELECT d.task_id,w.title FROM task_dependencies d JOIN tasks w ON w.id=d.task_id
          WHERE d.prerequisite_id=t.id AND d.deleted_at IS NULL AND w.deleted_at IS NULL
          AND w.completed=0 AND w.project_archived=0 ORDER BY d.created_at,d.rowid)) AS dependents
        FROM tasks t WHERE t.id=? AND t.deleted_at IS NULL`,
      )
      .bind(checkedId(id))
      .first<TaskRow>(),
  );
  return row ?? missing();
}
/** A query's WHERE terms and their bound values, in placeholder order. */
interface Where {
  conditions: string[];
  values: (string | number)[];
}

function textSearch(where: Where, query: string): void {
  where.conditions.push('(instr(lower(t.title),lower(?))>0 OR instr(lower(t.description),lower(?))>0)');
  where.values.push(query, query);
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
  where.conditions.push(filter.sql);
  where.values.push(...filter.values);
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
      if (!request.query.trim() || request.query.length > 200) invalid('Search needs 1–200 characters');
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
      if (view === 'all' && request.query.trim()) {
        if (request.query.length > 200) invalid('Search needs 1–200 characters');
        textSearch(where, request.query);
      }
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

/** The page token's position: the last row's sort value and id. */
function pageCursor(token: string, parameters: PageParameters): [string | number, string] {
  let cursor;
  try {
    cursor = decodePageToken(token, parameters);
  } catch {
    invalid('Page token does not match this view');
  }
  if (
    !Array.isArray(cursor) ||
    cursor.length !== 2 ||
    !['string', 'number'].includes(typeof cursor[0]) ||
    typeof cursor[1] !== 'string'
  )
    invalid('Invalid page token');
  return [cursor[0] as string | number, cursor[1]];
}

function taskOrder(orderBy: string): { column: string; direction: 'ASC' | 'DESC' } {
  const sort = /^(sort_order|title|priority|due_date)(?: (asc|desc))?$/.exec(orderBy || 'sort_order');
  if (!sort) invalid('Unsupported task order');
  return { column: sort[1] ?? 'sort_order', direction: sort[2] === 'desc' ? 'DESC' : 'ASC' };
}

export async function listTasks(db: D1Database, request: ListTasksRequest, zone: string, now: number) {
  const accountToday = localDate(now, zone);
  const today = request.date || accountToday;
  if (!validDate(today)) invalid('Invalid reference date');
  const view = request.view || 'inbox';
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
  const { column, direction } = taskOrder(request.orderBy);
  const parameters = {
    view,
    project: request.projectId,
    parent: request.parentId,
    ...(request.keyResultId ? { keyResult: request.keyResultId } : {}),
    query: request.query,
    label: request.labelId,
    filter: request.filterId,
    date: today,
    order: `${column} ${direction}`,
    includeCompleted: request.includeCompleted,
    includeDescription: request.includeDescription,
    taskIds: JSON.stringify(request.taskIds),
  };
  if (request.pageToken) {
    const cursor = pageCursor(request.pageToken, parameters);
    // A row value seeks the order index; every sortable column is NOT NULL.
    const operator = direction === 'DESC' ? '<' : '>';
    conditions.push(`(t.${column},t.id)${operator}(?,?)`);
    values.push(cursor[0], checkedId(cursor[1]));
  }
  const size = Math.min(pageSize(request.pageSize), request.includeDescription ? 20 : 100);
  const rows = await storage(() =>
    db
      .prepare(
        `SELECT ${taskProjection(request.includeDescription)},${childCounts},${goalLinks},${dependencyList} FROM ${source} WHERE ${conditions.join(' AND ')} ORDER BY t.${column} ${direction},t.id ${direction} LIMIT ?`,
      )
      .bind(...values, size + 1)
      .all<TaskRow>(),
  );
  const page = rows.results.slice(0, size);
  const last = page.at(-1);
  const key = last ? ((last as unknown as Record<string, string | number>)[column] ?? '') : '';
  return create(ListTasksResponseSchema, {
    tasks: page.map((row) => {
      const task = taskMessage(row, accountToday);
      if (!request.includeDescription) task.description = '';
      return task;
    }),
    nextPageToken: rows.results.length > size && last ? encodePageToken([key, last.id], parameters) : '',
  });
}
