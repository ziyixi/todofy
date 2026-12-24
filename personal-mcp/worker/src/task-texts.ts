/**
 * What each of the assistant's scheduled tasks does, in the owner's words (docs/assistant-switch.md): the text a
 * scheduler would otherwise hold as the task's prompt. It is kept here because a prompt that only the assistant holds is
 * lost with the assistant. The scheduler keeps an alarm with one fixed line (alarms.ts); the run is handed the text when
 * it starts.
 *
 * A text is private to the owner and their assistant. Home can read only the current text for one registered task. A
 * changed text is a new version and the older ones stay, so a change that nobody meant can be seen and put back.
 */
import { ProtocolError } from '@modelcontextprotocol/server';

export type TaskTextStorage = Pick<DurableObjectStorage, 'sql' | 'transactionSync'>;

export const TEXT_MAX = 8_000;
export const TASK_TEXTS_MAX = 40;
/** Versions kept for a task, the newest ones. */
export const TEXT_VERSIONS = 20;

type TextRow = { task: string; version: number; text: string; recorded_at: number; assistant: string | null };

export interface TaskText {
  task: string;
  version: number;
  text: string;
  changed_at: string;
  /** The assistant that recorded it. */
  assistant: string | null;
}

const shown = ({ recorded_at, ...row }: TextRow): TaskText => ({
  ...row,
  changed_at: new Date(recorded_at).toISOString(),
});

export class TaskTextStore {
  private readonly storage: TaskTextStorage;

  constructor(storage: TaskTextStorage) {
    this.storage = storage;
    storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS task_texts (
        task TEXT NOT NULL,
        version INTEGER NOT NULL,
        text TEXT NOT NULL,
        recorded_at INTEGER NOT NULL,
        assistant TEXT,
        PRIMARY KEY (task, version)
      );
    `);
  }

  /** Records what `task` does; the text it already has is no new version. */
  set(task: string, text: string, assistant: string | null, now: number): Record<string, unknown> {
    return this.storage.transactionSync(() => {
      const before = this.row(task);
      if (before?.text === text) return { task, version: before.version, changed: false };
      if (before === undefined && this.all().length >= TASK_TEXTS_MAX)
        throw new ProtocolError(-32602, 'The store holds as many task texts as it takes.');
      const version = (before?.version ?? 0) + 1;
      this.storage.sql.exec(
        'INSERT INTO task_texts (task, version, text, recorded_at, assistant) VALUES (?,?,?,?,?)',
        task,
        version,
        text,
        now,
        assistant,
      );
      this.storage.sql.exec('DELETE FROM task_texts WHERE task=? AND version<=?', task, version - TEXT_VERSIONS);
      return { task, version, changed: true };
    });
  }

  /** Forgets what `tasks` do, every version. */
  drop(tasks: readonly string[]): void {
    for (const task of tasks) this.storage.sql.exec('DELETE FROM task_texts WHERE task=?', task);
  }

  /** What `task` does now, or as `version` had it. */
  get(task: string, version?: number): TaskText | null {
    const row = this.row(task, version);
    return row === undefined ? null : shown(row);
  }

  /** The newest text of every task. */
  all(): TaskText[] {
    return this.storage.sql
      .exec<TextRow>(
        `SELECT * FROM task_texts AS t WHERE version=(SELECT max(version) FROM task_texts WHERE task=t.task) ORDER BY task`,
      )
      .toArray()
      .map(shown);
  }

  /** The tasks whose text changed after `since` (a first text is no change), for the owner to be told. */
  changedSince(since: string): { task: string; version: number; changed_at: string }[] {
    return this.all()
      .filter((text) => text.version > 1 && text.changed_at >= since)
      .map(({ task, version, changed_at }) => ({ task, version, changed_at }));
  }

  private row(task: string, version?: number): TextRow | undefined {
    const rows = this.storage.sql
      .exec<TextRow>('SELECT * FROM task_texts WHERE task=? ORDER BY version DESC', task)
      .toArray();
    return version === undefined ? rows[0] : rows.find((row) => row.version === version);
  }
}
