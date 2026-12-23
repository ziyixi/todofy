import { create, type DescMessage, type Message, type MessageShape } from '@ziyixi/proto/protobuf';
import { updatePaths } from '@ziyixi/proto/field-mask';
import { fromWire, toWire } from '@ziyixi/proto/wire-json';
import { ProjectSchema, SectionSchema, LabelSchema, SavedFilterSchema } from '@ziyixi/proto/tasks/ui/v1/task_pb';
import { CatalogSchema } from '@ziyixi/proto/tasks/ui/v1/tasks_ui_service_pb';
import { renameFilterTerm, taskFilter } from './filters.ts';
import { type Check, commitChecked } from './focus.ts';
import { catalogCounts } from './catalog-counts.ts';
import {
  catalogColumns,
  catalogMessage,
  camelCase,
  checkedId,
  resourceId,
  type CatalogRow,
  type CatalogTable,
} from './model.ts';
import { conflict, invalid, missing, precondition, storage } from './errors.ts';
import { fingerprint, replay } from './receipts.ts';
import { moveSectionTasks } from './task-moves.ts';
export { deleteCatalog } from './catalog-delete.ts';

const schemas = {
  projects: ProjectSchema,
  sections: SectionSchema,
  labels: LabelSchema,
  filters: SavedFilterSchema,
} as const;
export async function getCatalog(db: D1Database, zone: string, now = Date.now(), includeTaskCounts = true) {
  const tables = Object.keys(schemas) as CatalogTable[];
  const results = await storage(() =>
    db.batch(
      tables.map((table) =>
        db.prepare(`SELECT * FROM ${table} WHERE deleted_at IS NULL ORDER BY sort_order,id LIMIT 501`),
      ),
    ),
  );
  if (results.some((r) => r.results.length > 500)) precondition('Catalog exceeds the 500 entries per kind limit');
  const [projectResult, sectionResult, labelResult, filterResult] = results;
  if (!projectResult || !sectionResult || !labelResult || !filterResult) throw new Error('Incomplete catalog batch');
  const projects = projectResult.results as unknown as CatalogRow[];
  const sections = sectionResult.results as unknown as CatalogRow[];
  const labels = labelResult.results as unknown as CatalogRow[];
  const filters = filterResult.results as unknown as CatalogRow[];
  return create(CatalogSchema, {
    name: 'catalog',
    projects: projects.map((r) => catalogMessage('projects', r)),
    sections: sections.map((r) => catalogMessage('sections', r)),
    labels: labels.map((r) => catalogMessage('labels', r)),
    filters: filters.map((r) => catalogMessage('filters', r)),
    timeZone: zone,
    taskCounts: includeTaskCounts ? await catalogCounts(db, { projects, labels, filters }, zone, now) : [],
  });
}
function validateCatalogFields(table: CatalogTable, row: CatalogRow): void {
  if (
    !row.title.trim() ||
    row.title.length > (table === 'projects' || table === 'sections' ? 200 : 100) ||
    !Number.isFinite(row.sort_order)
  )
    invalid();
  if (row.color && !/^#[0-9a-fA-F]{6}$/.test(row.color)) invalid('Color must be a six-digit hex color');
  if (table === 'filters') taskFilter(row.query ?? '', '2026-01-01');
}
async function validate(db: D1Database, table: CatalogTable, row: CatalogRow): Promise<void> {
  validateCatalogFields(table, row);
  if (table === 'sections' || (table === 'projects' && row.parent_id)) {
    const parent = table === 'sections' ? row.project_id : row.parent_id;
    if (!parent) invalid('Section needs a project');
    checkedId(parent);
    const project = await storage(() =>
      db.prepare('SELECT id FROM projects WHERE id=? AND deleted_at IS NULL').bind(parent).first(),
    );
    if (!project) precondition('Parent project does not exist');
    if (table === 'projects') {
      const cycle = await storage(() =>
        db
          .prepare(
            `WITH RECURSIVE ancestors(id,parent_id,depth) AS (
        SELECT id,parent_id,1 FROM projects WHERE id=? UNION ALL SELECT p.id,p.parent_id,a.depth+1 FROM projects p JOIN ancestors a ON p.id=a.parent_id WHERE a.depth<32
      ) SELECT id FROM ancestors WHERE id=? OR depth=32 LIMIT 1`,
          )
          .bind(parent, row.id)
          .first(),
      );
      if (cycle) invalid('Project hierarchy would contain a cycle or exceed 32 levels');
    }
  }
}
interface SaveInput {
  etag?: string;
  requestId: string;
  id: string;
  resource: { name: string; etag: string };
  updateMask?: { paths: string[] };
  /** The request message itself: its wire JSON identifies the receipt. */
  request: Message;
}
/** Whether a save creates the resource or updates it, and the request's time. */
export interface SaveMode {
  createNew: boolean;
  now: number;
}

/** The id a save writes, and the live row an update changes (null for a create), with an update's preconditions. */
async function saveTarget(
  db: D1Database,
  table: CatalogTable,
  input: SaveInput,
  createNew: boolean,
): Promise<{ id: string; existing: CatalogRow | null }> {
  if (createNew) return { id: input.id ? checkedId(input.id) : crypto.randomUUID(), existing: null };
  const id = resourceId(input.resource.name, table);
  const existing = await storage(() =>
    db.prepare(`SELECT * FROM ${table} WHERE id=? AND deleted_at IS NULL`).bind(id).first<CatalogRow>(),
  );
  if (!existing) missing();
  if (String(existing.revision) !== input.etag) conflict();
  if (!input.updateMask?.paths.length) invalid('An explicit update_mask is required');
  return { id, existing };
}

/** The row with the masked fields of the resource written over it (a boolean as 0 or 1), its revision advanced. */
function savedRow(
  table: CatalogTable,
  input: SaveInput,
  target: { id: string; existing: CatalogRow | null },
  now: number,
): CatalogRow {
  const resource = input.resource as unknown as Record<string, unknown>;
  const fields = catalogColumns[table];
  const requested = target.existing ? updatePaths(input.updateMask) : '*';
  const paths = requested === '*' ? fields : requested;
  const row: CatalogRow = target.existing
    ? { ...target.existing }
    : {
        id: target.id,
        title: '',
        sort_order: 0,
        revision: 0,
        created_at: now,
        updated_at: now,
        deleted_at: null,
      };
  for (const field of paths) {
    if (!(fields as readonly string[]).includes(field)) invalid('Unsupported catalog field');
    const value = resource[camelCase(field)];
    Object.assign(row, {
      [field]: typeof value === 'boolean' ? Number(value) : value,
    });
  }
  row.title = row.title.trim();
  row.revision++;
  row.updated_at = now;
  return row;
}

/** The column that a list of siblings shares; labels and filters are one list each. */
const SIBLINGS: Partial<Record<CatalogTable, 'parent_id' | 'project_id'>> = {
  projects: 'parent_id',
  sections: 'project_id',
};

/** Puts a new item, and one that moved to another parent or project, after its last sibling unless the save placed it. */
async function placeLast(db: D1Database, table: CatalogTable, row: CatalogRow, existing: CatalogRow | null) {
  const group = SIBLINGS[table];
  const unplaced = existing
    ? group && row[group] !== existing[group] && row.sort_order === existing.sort_order
    : !row.sort_order;
  if (!unplaced) return;
  const last = await storage(() =>
    db
      .prepare(
        `SELECT max(sort_order) AS place FROM ${table} WHERE deleted_at IS NULL${group ? ` AND ${group}=?` : ''} AND id<>?`,
      )
      .bind(...(group ? [row[group] ?? ''] : []), row.id)
      .first<{ place: number | null }>(),
  );
  row.sort_order = (last?.place ?? 0) + 1;
}

/** The statements that store the row: an insert, or an update with a moved section's tasks and archive flag. */
async function saveWrites(
  db: D1Database,
  table: CatalogTable,
  row: CatalogRow,
  existing: CatalogRow | null,
  now: number,
): Promise<D1PreparedStatement[]> {
  const fields = catalogColumns[table];
  const data = row as unknown as Record<string, string | number>;
  if (!existing) {
    const columns = ['id', ...fields, 'revision', 'created_at', 'updated_at'];
    return [
      db
        .prepare(`INSERT INTO ${table}(${columns.join(',')}) VALUES(${columns.map(() => '?').join(',')})`)
        .bind(...columns.map((c) => data[c])),
    ];
  }
  const sectionMove = table === 'sections' && row.project_id !== existing.project_id;
  const movedTasks = sectionMove ? await moveSectionTasks(db, row.id, row.project_id ?? '', now) : [];
  // Apply archive visibility after moving tasks to their section's new project.
  const writtenFields = sectionMove ? fields.filter((field) => field !== 'archived') : fields;
  const write = db
    .prepare(
      `UPDATE ${table} SET ${writtenFields.map((c) => `${c}=?`).join(',')},revision=revision+1,updated_at=? WHERE id=?`,
    )
    .bind(...writtenFields.map((c) => data[c]), now, row.id);
  const writes = [write, ...movedTasks];
  if (sectionMove && row.archived !== existing.archived)
    writes.push(db.prepare('UPDATE sections SET archived=? WHERE id=?').bind(row.archived ?? 0, row.id));
  return writes;
}

/** All affected queries and the rename share one receipt. Reject stale editor snapshots in that batch. */
async function renameReferences(
  db: D1Database,
  table: 'labels' | 'projects',
  old: CatalogRow,
  row: CatalogRow,
  writes: D1PreparedStatement[],
): Promise<Check[]> {
  const marker = table === 'labels' ? '@' : '#';
  const { results } = await storage(() =>
    db
      .prepare('SELECT id,query,revision FROM filters WHERE deleted_at IS NULL LIMIT 501')
      .all<{ id: string; query: string; revision: number }>(),
  );
  if (results.length > 500) precondition('Catalog exceeds the 500 entries per kind limit');
  // Project titles, unlike labels, need not be unique. A shared title used to match both projects.
  const shared =
    table === 'projects' &&
    Boolean(
      await storage(() =>
        db
          .prepare('SELECT 1 FROM projects WHERE deleted_at IS NULL AND id<>? AND title=? COLLATE NOCASE LIMIT 1')
          .bind(old.id, old.title)
          .first(),
      ),
    );
  const updates = results.flatMap((filter) => {
    const query = renameFilterTerm(filter.query, marker + old.title, marker + row.title, shared);
    return query === filter.query ? [] : [{ id: filter.id, query }];
  });
  if (updates.length)
    writes.push(
      db
        .prepare(
          `UPDATE filters SET query=j.value->>'query',revision=filters.revision+1,updated_at=?
     FROM json_each(?) j WHERE filters.id=j.value->>'id'`,
        )
        .bind(row.updated_at, JSON.stringify(updates)),
    );
  return [
    {
      sql: `(SELECT count(*) FROM filters WHERE deleted_at IS NULL)=? AND
      (SELECT count(*) FROM json_each(?) j JOIN filters f ON f.id=j.key
      WHERE f.revision=j.value AND f.deleted_at IS NULL)=?`,
      values: [
        results.length,
        JSON.stringify(Object.fromEntries(results.map(({ id, revision }) => [id, revision]))),
        results.length,
      ],
      message: 'A saved filter changed. Refresh and try again.',
    },
  ];
}

export async function saveCatalog<S extends DescMessage>(
  db: D1Database,
  table: CatalogTable,
  schema: S,
  input: SaveInput,
  { createNew, now }: SaveMode,
): Promise<MessageShape<S>> {
  // Receipts written before the wire hash hashed this input object without the request.
  const { request, ...saved } = input;
  const hash = await fingerprint(`${createNew ? 'create' : 'update'}:${table}`, request, saved);
  const previous = await replay(db, input.requestId, hash);
  if (previous !== null) return fromWire(schema, JSON.parse(previous)).message;
  const target = await saveTarget(db, table, input, createNew);
  const row = savedRow(table, input, target, now);
  await validate(db, table, row);
  await placeLast(db, table, row, target.existing);
  const writes = await saveWrites(db, table, row, target.existing, now);
  const body = JSON.stringify(toWire(schema, catalogMessage(table, row) as unknown as MessageShape<S>));
  const checks =
    target.existing && row.title !== target.existing.title && (table === 'projects' || table === 'labels')
      ? await renameReferences(db, table, target.existing, row, writes)
      : [];
  const answer = await commitChecked(
    db,
    {
      requestId: input.requestId,
      hash,
      table,
      id: target.id,
      revision: target.existing?.revision ?? null,
      response: body,
      now,
    },
    writes,
    checks,
  );
  return fromWire(schema, JSON.parse(answer)).message;
}
