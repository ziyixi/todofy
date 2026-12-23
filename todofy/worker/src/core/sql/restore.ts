/** The tables discarded by the applied migrations, and data rewrites that an older backup still needs.
 * schema-sql.test.ts compares both with the shipped migrations. The offline restore tool keeps the same rules.
 */
import type { D1RestoreConfig } from '@ziyixi/backup-kit';

export const RETIRED_TABLES = {
  plus_connections: '0012_drop_plus_idle.sql',
  plus_actions: '0012_drop_plus_idle.sql',
  plan_task_state: '0013_drop_plan_store.sql',
  plan_edges: '0013_drop_plan_store.sql',
  plan_marks: '0013_drop_plan_store.sql',
  plan_notes: '0013_drop_plan_store.sql',
  plan_tasks: '0013_drop_plan_store.sql',
  plus_weeks: '0013_drop_plan_store.sql',
  plus_settings: '0013_drop_plan_store.sql',
  task_intent_tasks: '0014_retire_task_writes.sql',
  task_intents: '0014_retire_task_writes.sql',
  gtd_snapshot_tasks: '0014_retire_task_writes.sql',
  gtd_snapshots: '0014_retire_task_writes.sql',
  gtd_daily: '0015_drop_copied_stores.sql',
  gtd_reviews: '0015_drop_copied_stores.sql',
  plan_categories: '0015_drop_copied_stores.sql',
  plan_settings: '0015_drop_copied_stores.sql',
} as const;

export const ROW_REWRITES = {
  '0017_native_model_ids.sql': `WITH legacy(old, new) AS (VALUES ('models/sol-6-1', 'gpt-6.1-sol'), ('models/claude-opus-5-5', 'claude-opus-5-5'), ('models/claude-haiku-5-5', 'claude-haiku-5-5'), ('models/gemini-email', 'gemini-3.5-flash-lite'), ('models/gemini-report', 'gemini-3.8-flash'), ('models/gemini-3-5-flash-lite', 'gemini-3.5-flash-lite'), ('models/gemini-3-8-flash', 'gemini-3.8-flash'), ('models/gemini-3-7-flash', 'gemini-3.8-flash'), ('gemini-3.7-flash', 'gemini-3.8-flash'))
UPDATE model_settings SET email_model = coalesce((SELECT new FROM legacy WHERE old = email_model), email_model), report_model = coalesce((SELECT new FROM legacy WHERE old = report_model), report_model);`,
} as const;

export const LEDGER_RESTORE: D1RestoreConfig = {
  retiredTables: RETIRED_TABLES,
  finish: ({ schema_version }) =>
    Object.entries(ROW_REWRITES)
      .filter(([name]) => schema_version < name)
      .map(([, statement]) => statement),
};
