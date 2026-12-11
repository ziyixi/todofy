#!/usr/bin/env node
/**
 * Restore a backup of Tasks (worker/src/backup-runner.ts; docs/backup.md) into a new, empty D1.
 *
 *   download  fetch a backup's manifest and parts from R2 with `wrangler r2 object get` into a private directory
 *           outside the repository, and check every part. By default the newest backup of `tasks-backups` (its
 *           latest.json); `--backup backups/<job start>` names a weekly one and `--backup manual/<job start>` the
 *           manual one (backup_now), and `--bucket todofy-backups` reads one of the older backups Todofy made of Tasks
 *           (its `tasks` section) until they rotate out.
 *   config  write the restore target's wrangler config: its DB binding, the committed account and the absolute
 *           tasks/migrations. It refuses the production database's id or name, a path inside the repository and an
 *           existing file. It has no Worker, so nothing can be deployed with it.
 *   sql     check every Tasks part against the manifest again and write one SQL file of INSERTs, parents first;
 *           the triggers rebuild task_labels, project_archived and the change feed. It refuses a live row whose
 *           project, section, parent or label is not in the backup (naming ids only) and a statement over D1's limit.
 *   verify  compare the restored database's row counts with the manifest and check that its migration is applied.
 *
 * A backup made before 0005_focus.sql has no Focus tables; it restores with them empty and the migration's idle timer.
 * One made before 0006_planning.sql has no planning columns or tables: its tasks take the columns' defaults (no
 * planning facts) and the tables restore empty, but for the migration's empty Review board. One made before
 * 0007_timer_pause.sql has no focus_timer.paused_at: the INSERT names the backup's columns, so a paused timer restores
 * with it NULL and resumes now, as a pause made before that release does. One made before 0008_mail_gtd_inbox.sql has
 * no mail categories, GTD days, weekly reviews or TaskInbox tables: they restore as migrated (no categories).
 * One made before 0009_goals.sql restores the annual goal tables empty and task/Bet links unset.
 * One made before 0010_gtd_report.sql restores commitment history empty and starts reporting coverage at restore.
 *
 *   node tools/backup-restore.ts download --out <outside>/restore --remote
 *   node tools/backup-restore.ts config --database-name tasks-restore --database-id <uuid> --out <outside>/restore.toml
 *   node tools/backup-restore.ts sql --in <outside>/restore --out <outside>/tasks-restore.sql
 *   node tools/backup-restore.ts verify --in <outside>/restore --config <outside>/restore.toml --remote
 *
 * A download directory holds manifest.json and parts/<key>. `--local --persist-to <dir>` in place of `--remote`
 * works on a local copy. Files are written owner-only and row contents are never printed. Node only, no dependencies;
 * the steps every app's tool takes alike (wrangler, owner-only files, part checks) are tools/backup-restore's.
 */
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  bucketOf,
  bucketThrough,
  chosenBackup,
  d1Query,
  familyRows,
  fetchParts,
  MAX_STATEMENT_BYTES,
  privateDirectory,
  privateText,
  readManifestFile,
  required,
  RestoreError,
  restoreConfig as kitRestoreConfig,
  runTool,
  sqlLiteral,
} from '../../tools/backup-restore/restore-kit.mts';

export { MAX_STATEMENT_BYTES, RestoreError };

const APP = resolve(dirname(fileURLToPath(import.meta.url)), '..');
/** Tasks' own backups, and the ones Todofy made of Tasks before (their `tasks` section). */
const FORMATS = ['tasks-d1-backup-v1', 'todofy-d1-backup-v1'];
const BUCKET = 'tasks-backups';
/** A daily backup's prefix, or the manual one's (backup_now). */
const PREFIX = /^(?:backups|manual)\/[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{6}Z\/$/;
/** Each table after the tables its rows reference. */
export const RESTORE_ORDER = [
  'projects',
  'sections',
  'labels',
  'filters',
  'objectives',
  'key_results',
  'goal_progress',
  'tasks',
  'completions',
  'requests',
  'day_steps',
  'focus_entries',
  'focus_timer',
  'task_dependencies',
  'weekly_bets',
  'plan_board',
  'mail_settings',
  'gtd_days',
  'gtd_week_commitments',
  'gtd_reporting',
  'weekly_reviews',
  'task_inbox_routes',
  'task_inbox_days',
];
/** The tables 0005_focus.sql added. Older backups lack all three; the migration seeds the one timer row. */
export const FOCUS_TABLES = ['day_steps', 'focus_entries', 'focus_timer'];
/** The tables 0006_planning.sql added. Older backups lack all three; the migration seeds the one board row. */
export const PLANNING_TABLES = ['task_dependencies', 'weekly_bets', 'plan_board'];
/** The tables 0008_mail_gtd_inbox.sql added. Older backups lack all five; the migration seeds the one settings row. */
export const MAIL_GTD_TABLES = ['mail_settings', 'gtd_days', 'weekly_reviews', 'task_inbox_routes', 'task_inbox_days'];
/** The tables 0009_goals.sql added. Older backups restore them empty and task/Bet links unset. */
export const GOAL_TABLES = ['objectives', 'key_results', 'goal_progress'];
/** Historical weekly Task membership and the first recording timestamp. */
export const GTD_REPORT_TABLES = ['gtd_week_commitments', 'gtd_reporting'];
/** The tables later migrations added, oldest first: a backup lacks every table added after it was made. */
const ADDED = [
  { migration: '0005_focus.sql', tables: FOCUS_TABLES },
  { migration: '0006_planning.sql', tables: PLANNING_TABLES },
  { migration: '0008_mail_gtd_inbox.sql', tables: MAIL_GTD_TABLES },
  { migration: '0009_goals.sql', tables: GOAL_TABLES },
  { migration: '0010_gtd_report.sql', tables: GTD_REPORT_TABLES },
];
/** The one row a migration seeds, which a backed-up row of that table replaces. */
const SEEDED = ['focus_timer', 'plan_board', 'mail_settings', 'gtd_reporting'];

interface Part {
  key: string;
  rows: number;
  sha256: string;
}
interface Table {
  name: string;
  columns: string[];
  rows: number;
  parts: Part[];
}
interface TasksSection {
  schema_version: string;
  change_sequence: { start: number; end: number };
  tables: Table[];
}
type Row = Record<string, unknown>;
export interface Backup {
  section: TasksSection;
  rows: Map<string, Row[]>;
}

/** The manifest's Tasks section with every part checked (SHA-256, width and row counts), as rows by table. */
export function readBackup(root: string): Backup {
  const manifest = readManifestFile(root) as { format?: unknown; tasks?: TasksSection };
  if (!FORMATS.includes(manifest.format as string))
    throw new RestoreError(`manifest.json: format is not ${FORMATS.join(' or ')}`);
  const section = manifest.tasks;
  if (!section)
    throw new RestoreError('manifest.json has no tasks section: Todofy made the backup before Tasks was in it');
  const names = section.tables.map((table) => table.name);
  const given = [...names].sort().join();
  const generations = ADDED.map((_, index) => ADDED.slice(index).flatMap((added) => added.tables));
  if (
    ![[], ...generations].some(
      (later) =>
        given ===
        RESTORE_ORDER.filter((name) => !later.includes(name))
          .sort()
          .join(),
    )
  )
    throw new RestoreError(`unexpected Tasks tables: ${names.join(', ')}`);
  section.tables.sort((a, b) => RESTORE_ORDER.indexOf(a.name) - RESTORE_ORDER.indexOf(b.name));
  const rows = new Map<string, Row[]>();
  for (const table of section.tables) {
    if (!table.columns.every((column) => /^[a-z_][a-z0-9_]*$/.test(column)))
      throw new RestoreError(`${table.name}: invalid column name`);
    const values = familyRows(root, { ...table, width: table.columns.length }).map((row): Row =>
      Object.fromEntries(table.columns.map((column, index) => [column, row[index]])),
    );
    rows.set(table.name, values);
  }
  return { section, rows };
}

/** Rows with every parent (same table, `parent_id`) that the backup holds before them. */
function parentsFirst(table: string, rows: Row[]): Row[] {
  const byId = new Map(rows.map((row) => [row.id as string, row]));
  const placed = new Set<string>();
  const ordered: Row[] = [];
  for (const start of rows) {
    const chain: Row[] = [];
    let row: Row | undefined = start;
    while (row && !placed.has(row.id as string)) {
      if (chain.includes(row)) {
        if (chain.some((item) => item.deleted_at === null))
          throw new RestoreError(`${table}/${row.id as string}: its parents form a cycle`);
        break;
      }
      chain.push(row);
      row = row.parent_id ? byId.get(row.parent_id as string) : undefined;
    }
    for (const item of chain.reverse()) {
      placed.add(item.id as string);
      ordered.push(item);
    }
  }
  return ordered;
}

type LiveRows = Map<string, Row>;

/** A table's rows that are not deleted, by id. */
function liveRows(rows: Map<string, Row[]>, table: string): LiveRows {
  return new Map(
    (rows.get(table) ?? []).filter((row) => row.deleted_at === null).map((row) => [row.id as string, row]),
  );
}

/** Goals' references: a Key Result's Objective, and the Key Result of each progress entry and weekly Bet. */
function goalReferences(rows: Map<string, Row[]>, results: LiveRows): string[] {
  const objectives = liveRows(rows, 'objectives');
  const missing: string[] = [];
  for (const [id, result] of results)
    if (!objectives.has(result.objective_id as string))
      missing.push(`keyResults/${id}: objective ${result.objective_id as string}`);
  for (const [id, progress] of liveRows(rows, 'goal_progress'))
    if (!results.has(progress.key_result_id as string))
      missing.push(`goalProgress/${id}: Key Result ${progress.key_result_id as string}`);
  for (const bet of rows.get('weekly_bets') ?? [])
    if (bet.key_result_id && !results.has(bet.key_result_id as string))
      missing.push(
        `weeklyBets/${bet.week_start as string}-${bet.area as string}: Key Result ${bet.key_result_id as string}`,
      );
  return missing;
}

interface TaskTargets {
  projects: LiveRows;
  sections: LiveRows;
  labels: LiveRows;
  tasks: LiveRows;
  results: LiveRows;
}

/** One task's references: its Key Result, project, section, parent (in the same project) and labels. */
function taskReferences(id: string, task: Row, targets: TaskTargets): string[] {
  const missing: string[] = [];
  if (task.key_result_id && !targets.results.has(task.key_result_id as string))
    missing.push(`tasks/${id}: Key Result ${task.key_result_id as string}`);
  const project = task.project_id as string;
  if (project && !targets.projects.has(project)) missing.push(`tasks/${id}: project ${project}`);
  const section = task.section_id as string;
  if (section && targets.sections.get(section)?.project_id !== project) missing.push(`tasks/${id}: section ${section}`);
  const parent = task.parent_id as string;
  if (parent && targets.tasks.get(parent)?.project_id !== project) missing.push(`tasks/${id}: parent ${parent}`);
  for (const label of JSON.parse(task.label_ids as string) as string[])
    if (!targets.labels.has(label)) missing.push(`tasks/${id}: label ${label}`);
  return missing;
}

/** The references Tasks' insert triggers check on live rows, checked first so a load never stops halfway. */
function missingReferences(rows: Map<string, Row[]>): string[] {
  const projects = liveRows(rows, 'projects');
  const results = liveRows(rows, 'key_results');
  const targets: TaskTargets = {
    projects,
    sections: liveRows(rows, 'sections'),
    labels: liveRows(rows, 'labels'),
    tasks: liveRows(rows, 'tasks'),
    results,
  };
  const missing = goalReferences(rows, results);
  for (const [id, project] of projects)
    if (project.parent_id && !projects.has(project.parent_id as string))
      missing.push(`projects/${id}: parent ${project.parent_id as string}`);
  for (const [id, task] of targets.tasks) missing.push(...taskReferences(id, task, targets));
  return missing;
}

/** The tables a backup lacks, with the rows a migrated database holds in them: none, or the one seeded row. */
export function missingTables(section: TasksSection): { name: string; rows: number; migration: string }[] {
  const names = new Set(section.tables.map((table) => table.name));
  return ADDED.flatMap(({ migration, tables }) =>
    tables.filter((name) => !names.has(name)).map((name) => ({ name, rows: SEEDED.includes(name) ? 1 : 0, migration })),
  );
}

/** The restore SQL: every row once, as an INSERT that a re-run leaves alone. */
export function restoreSql({ section, rows }: Backup): { sql: string; statements: number } {
  const missing = missingReferences(rows);
  if (missing.length)
    throw new RestoreError(`live rows reference rows the backup lacks or holds deleted: ${missing.join('; ')}`);
  const lines = [
    `-- Tasks restore of schema ${section.schema_version}. Load it into a new D1 with that migration (or a later,` +
      ' additive one) applied and no rows.',
  ];
  for (const table of section.tables) {
    const values = rows.get(table.name) ?? [];
    const ordered = table.name === 'projects' || table.name === 'tasks' ? parentsFirst(table.name, values) : values;
    const insert = `INSERT INTO ${table.name}(${table.columns.join(',')}) VALUES`;
    // The migration seeded an idle timer, an empty board and no mail categories; the backed-up ones take their place.
    if (SEEDED.includes(table.name) && ordered.length) lines.push(`DELETE FROM ${table.name};`);
    for (const row of ordered) {
      const statement = `${insert}(${table.columns.map((column) => sqlLiteral(row[column])).join(',')}) ON CONFLICT DO NOTHING;`;
      if (Buffer.byteLength(statement) > MAX_STATEMENT_BYTES)
        throw new RestoreError(
          `${table.name}/${String(row[table.columns[0] ?? ''])}: the row exceeds D1's statement limit`,
        );
      lines.push(statement);
    }
  }
  return { sql: `${lines.join('\n')}\n`, statements: lines.length - 1 };
}

/** The restore target's config: only the new database's DB binding and this checkout's migrations. */
export function restoreConfig(name: string, id: string): string {
  return kitRestoreConfig(APP, name, id);
}

/** Row counts and the applied migration of the restored database, compared with the manifest. */
function verifyLines(section: TasksSection, found: Row): { ok: boolean; lines: string[] } {
  const applied = JSON.parse(found.migrations as string) as string[];
  let ok = applied.includes(section.schema_version);
  const lines = [`${ok ? 'PASS' : 'FAIL'} schema_version ${section.schema_version}${ok ? '' : ' (not applied)'}`];
  for (const table of [...section.tables, ...missingTables(section)]) {
    const matches = found[table.name] === table.rows;
    ok &&= matches;
    lines.push(`${matches ? 'PASS' : 'FAIL'} ${table.name} rows=${String(found[table.name])}/${String(table.rows)}`);
  }
  return { ok, lines };
}

function verify(root: string, args: string[]): { ok: boolean; lines: string[] } {
  const { section } = readBackup(root);
  const counts = [...section.tables, ...missingTables(section)].map(
    (table) => `(SELECT count(*) FROM ${table.name}) AS ${table.name}`,
  );
  const query = `SELECT (SELECT json_group_array(name) FROM d1_migrations) AS migrations, ${counts.join(', ')}`;
  const found = d1Query(APP, args, query)[0];
  if (!found) throw new RestoreError('wrangler returned an unexpected result shape');
  return verifyLines(section, found);
}

/**
 * The backup's manifest and parts from R2 into `root` (manifest.json and parts/<key>), each object owner-only: the
 * newest one (latest.json) unless `--backup` names a prefix. Every part is then checked against the manifest.
 */
function download(root: string, args: string[]): string[] {
  const bucket = bucketThrough(APP, args, bucketOf(args, BUCKET));
  const backup = chosenBackup(args, root, bucket, PREFIX, 'backups/2026-10-25T100000Z/');
  bucket.get(`${backup}manifest.json`, resolve(root, 'manifest.json'));
  const manifest = readManifestFile(root) as { tasks?: TasksSection };
  const keys = (manifest.tasks?.tables ?? []).flatMap((table) => table.parts.map((part) => part.key));
  fetchParts(bucket, root, backup, keys);
  const { section } = readBackup(root);
  return [
    `backup ${backup}`,
    ...section.tables.map(
      (table) => `PASS ${table.name} rows=${String(table.rows)} parts=${String(table.parts.length)}`,
    ),
  ];
}

runTool(import.meta.url, {
  download: (args) => download(privateDirectory(APP, required(args, 'download', '--out')), args),
  config: async (args) => {
    const out = required(args, 'config', '--out');
    await privateText(
      APP,
      out,
      restoreConfig(required(args, 'config', '--database-name'), required(args, 'config', '--database-id')),
    );
    return [`wrote ${out}`];
  },
  sql: async (args) => {
    const backup = readBackup(required(args, 'sql', '--in'));
    const { sql, statements } = restoreSql(backup);
    await privateText(APP, required(args, 'sql', '--out'), sql);
    const { start, end } = backup.section.change_sequence;
    const lines = backup.section.tables.map((table) => `PASS ${table.name} rows=${String(table.rows)}`);
    lines.push(`statements=${String(statements)}`);
    for (const migration of ADDED.map((added) => added.migration)) {
      const absent = missingTables(backup.section).filter((table) => table.migration === migration);
      if (absent.length)
        lines.push(
          `NOTE ${absent.map((table) => table.name).join(', ')}: not in this backup (made before ${migration}); they restore as migrated`,
        );
    }
    if (start !== end)
      lines.unshift(
        `WARN Tasks changed while the backup ran (change ${String(start)} to ${String(end)}): rows may mix both`,
      );
    return lines;
  },
  verify: (args) => verify(required(args, 'verify', '--in'), args),
});
