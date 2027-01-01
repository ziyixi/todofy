import { create } from '@ziyixi/proto/protobuf';
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import {
  TaskSchema,
  TaskDependencySchema,
  TaskDependentSchema,
  ProjectSchema,
  SectionSchema,
  LabelSchema,
  SavedFilterSchema,
  type Task,
  type Project,
  type Section,
  type Label,
  type SavedFilter,
} from '@ziyixi/proto/tasks/ui/v1/task_pb';
import { invalid } from './errors.ts';
import { planningView } from './planning.ts';

export type Table =
  | 'tasks'
  | 'projects'
  | 'sections'
  | 'labels'
  | 'filters'
  | 'focus_entries'
  | 'focus_timer'
  | 'plan_board'
  | 'objectives'
  | 'key_results'
  | 'goal_progress';
export type CatalogTable = 'projects' | 'sections' | 'labels' | 'filters';
export interface BaseRow {
  id: string;
  title: string;
  revision: number;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
  sort_order: number;
}
export interface TaskRow extends BaseRow {
  description: string;
  project_id: string;
  section_id: string;
  parent_id: string;
  label_ids: string;
  priority: number;
  due_date: string;
  due_datetime: string;
  due_timezone: string;
  deadline: string;
  duration_minutes: number;
  recurrence: string;
  kind: string;
  effort: string;
  stage: string;
  committed_week: string;
  area: string;
  lead_days: number;
  planning_flags: string;
  key_result_id: string;
  /** The date a moved repeating task's interval counts from; '' when it is the due date. Read by getTask only. */
  recurrence_anchor?: string;
  /** JSON [project, parent, section, place] of the list the task last left, or ''. Read by getTask only. */
  left_place?: string;
  effective_key_result_id?: string;
  key_result_title?: string;
  completed: number;
  completed_at: number | null;
  project_archived?: number;
  parent_title?: string;
  completed_count?: number;
  child_count?: number;
  completed_child_count?: number;
  /** JSON from `dependencyList`: [{prerequisite_id,title,done}], oldest first. */
  dependencies?: string;
  /** GetTask's indexed reverse links, not part of ordinary task lists. */
  dependents?: string;
  /** From `movedReset`. */
  moved_reset?: string | null;
}
export interface CatalogRow extends BaseRow {
  parent_id?: string;
  project_id?: string;
  color?: string;
  favorite?: number;
  archived?: number;
  inbox?: number;
  query?: string;
}
export const taskColumns = [
  'title',
  'description',
  'project_id',
  'section_id',
  'parent_id',
  'label_ids',
  'priority',
  'sort_order',
  'due_date',
  'due_datetime',
  'due_timezone',
  'deadline',
  'duration_minutes',
  'recurrence',
  'kind',
  'effort',
  'stage',
  'area',
  'lead_days',
  'planning_flags',
  'key_result_id',
] as const;
export const catalogColumns = {
  projects: ['title', 'parent_id', 'color', 'favorite', 'archived', 'inbox', 'sort_order'],
  sections: ['title', 'project_id', 'archived', 'sort_order'],
  labels: ['title', 'color', 'favorite', 'sort_order'],
  filters: ['title', 'query', 'color', 'favorite', 'sort_order'],
} as const;
/** The weekly reset the owner moved (planning.ts reads it), once per statement: every planning view counts with it. */
export const movedReset =
  "(SELECT held_week||reset_on||next_week FROM commitment_reset WHERE id='reset') AS moved_reset";
export function taskProjection(includeDescription: boolean, prefix = 't.'): string {
  const columns = [
    'id',
    ...taskColumns,
    'committed_week',
    'completed',
    'completed_at',
    'project_archived',
    'revision',
    'created_at',
    'updated_at',
    'deleted_at',
  ];
  return [
    ...columns.map((column) =>
      column === 'description' && !includeDescription
        ? `substr(${prefix}description,1,240) AS description`
        : `${prefix}${column}`,
    ),
    movedReset,
  ].join(',');
}
const effectiveGoal =
  "CASE WHEN t.kind='step' THEN COALESCE((SELECT p.key_result_id FROM tasks p WHERE p.id=t.parent_id AND p.deleted_at IS NULL),'') ELSE t.key_result_id END";
export const goalLinks = `${effectiveGoal} AS effective_key_result_id,
  CASE WHEN (${effectiveGoal})='' THEN '' ELSE COALESCE((SELECT k.title FROM key_results k
    WHERE k.id=(${effectiveGoal}) AND k.deleted_at IS NULL),'') END AS key_result_title`;
export const childCounts = `(SELECT p.title FROM tasks p WHERE p.id=t.parent_id) AS parent_title,
  t.completed_base_count+(SELECT count(*) FROM completions h WHERE h.task_id=t.id AND h.imported=0) AS completed_count,
  (SELECT count(*) FROM tasks c WHERE c.parent_id=t.id AND c.deleted_at IS NULL) AS child_count,
  (SELECT count(*) FROM tasks c WHERE c.parent_id=t.id AND c.deleted_at IS NULL AND c.completed=1) AS completed_child_count`;
/**
 * Whether a prerequisite is done: completed, in an archived project (it left the list, as Plan sees it), or recurring
 * and completed again since the dependency was added. Unarchiving its project makes it hold again.
 */
export const prerequisiteDone = `(p.completed=1 OR p.project_archived=1 OR (p.recurrence<>'' AND
  p.completed_base_count+(SELECT count(*) FROM completions h WHERE h.task_id=p.id AND h.imported=0)>d.baseline_count))`;
/** A row's dependencies on live tasks, oldest first: one primary-key seek for a task that has none. */
export const dependencyList = `(SELECT json_group_array(json_object('prerequisite_id',id,'title',title,'done',done))
  FROM (SELECT p.id,p.title,${prerequisiteDone} AS done FROM task_dependencies d JOIN tasks p ON p.id=d.prerequisite_id
  WHERE d.task_id=t.id AND d.deleted_at IS NULL AND p.deleted_at IS NULL ORDER BY d.created_at,d.rowid)) AS dependencies`;
export interface DependencyRow {
  prerequisite_id: string;
  title: string;
  done: number | boolean;
}
export function resourceId(name: string, table: Table): string {
  const prefix = `${table}/`;
  if (!name.startsWith(prefix)) invalid();
  return checkedId(name.slice(prefix.length));
}
export function checkedId(id: string): string {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) invalid('Invalid resource ID');
  return id;
}
function base(row: BaseRow, table: Table) {
  return {
    name: `${table}/${row.id}`,
    id: row.id,
    title: row.title,
    sortOrder: row.sort_order,
    etag: String(row.revision),
    createTime: timestampFromMs(row.created_at),
    updateTime: timestampFromMs(row.updated_at),
  };
}
/** `today` is Tasks' today, which the planning rollover and the derived planning fields count from. */
export function taskMessage(row: TaskRow, today: string): Task {
  const dependencies = JSON.parse(row.dependencies ?? '[]') as DependencyRow[];
  const planning = planningView(row, today);
  return create(TaskSchema, {
    ...base(row, 'tasks'),
    description: row.description,
    descriptionPreview: row.description.slice(0, 240),
    projectId: row.project_id,
    sectionId: row.section_id,
    parentId: row.parent_id,
    labelIds: JSON.parse(row.label_ids) as string[],
    priority: row.priority,
    dueDate: row.due_date,
    dueDatetime: row.due_datetime,
    dueTimezone: row.due_timezone,
    deadline: row.deadline,
    durationMinutes: row.duration_minutes,
    recurrence: row.recurrence,
    kind: row.kind || 'task',
    effort: row.effort || '',
    completed: row.completed === 1,
    archived: row.project_archived === 1,
    parentTitle: row.parent_title ?? '',
    keyResultId: row.key_result_id || '',
    effectiveKeyResultId: row.effective_key_result_id ?? row.key_result_id,
    keyResultTitle: row.key_result_title ?? '',
    completedCount: row.completed_count ?? 0,
    childCount: row.child_count ?? 0,
    completedChildCount: row.completed_child_count ?? 0,
    ...(row.completed_at === null ? {} : { completeTime: timestampFromMs(row.completed_at) }),
    stage: planning.stage,
    area: row.area,
    leadDays: row.lead_days,
    planningFlags: planning.flags,
    dependencies: dependencies.map((value) =>
      create(TaskDependencySchema, {
        prerequisiteId: value.prerequisite_id,
        title: value.title,
        done: Boolean(value.done),
      }),
    ),
    dependents: row.dependents
      ? (JSON.parse(row.dependents) as { task_id: string; title: string }[]).map((value) =>
          create(TaskDependentSchema, { taskId: value.task_id, title: value.title }),
        )
      : [],
    boardStage: planning.boardStage,
    mustStart: planning.mustStart,
    missingLead: planning.missingLead,
  });
}
export function catalogMessage(table: 'projects', row: CatalogRow): Project;
export function catalogMessage(table: 'sections', row: CatalogRow): Section;
export function catalogMessage(table: 'labels', row: CatalogRow): Label;
export function catalogMessage(table: 'filters', row: CatalogRow): SavedFilter;
export function catalogMessage(table: CatalogTable, row: CatalogRow): Project | Section | Label | SavedFilter;
export function catalogMessage(table: CatalogTable, row: CatalogRow) {
  const common = base(row, table);
  switch (table) {
    case 'projects':
      return create(ProjectSchema, {
        ...common,
        parentId: row.parent_id ?? '',
        color: row.color ?? '',
        favorite: row.favorite === 1,
        archived: row.archived === 1,
        inbox: row.inbox === 1,
      });
    case 'sections':
      return create(SectionSchema, {
        ...common,
        projectId: row.project_id ?? '',
        archived: row.archived === 1,
      });
    case 'labels':
      return create(LabelSchema, {
        ...common,
        color: row.color ?? '',
        favorite: row.favorite === 1,
      });
    case 'filters':
      return create(SavedFilterSchema, {
        ...common,
        query: row.query ?? '',
        color: row.color ?? '',
        favorite: row.favorite === 1,
      });
  }
}
export function camelCase(field: string): string {
  return field.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());
}
