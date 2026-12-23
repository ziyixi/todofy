/**
 * The trial runs of the assistant's scheduled tasks (docs/assistant-switch.md): before a task changes hands, the next
 * assistant does it once from its own alarm, with nobody there to click, while the last one goes on doing the real one.
 * Only a task whose trial was finished is handed over (`assistant_take_over`), so a switch never leaves a task with an
 * assistant that cannot do it. A trial is no run of the registry: it neither counts as the day's run nor stops it.
 */
import { RUNNING_MS } from './schedules.ts';

export type TrialStorage = Pick<DurableObjectStorage, 'sql' | 'transactionSync'>;

/** A task that was not finished is not tried again before this, so one alarm tries each task once. */
export const TRIAL_AGAIN_MS = 2 * 60 * 60_000;

type TrialRow = {
  task: string;
  assistant: string;
  starts: number;
  started_at: number;
  finished_at: number | null;
  outcome: 'done' | 'failed' | null;
  code: string | null;
};

export interface Trial {
  task: string;
  state: 'passed' | 'failed' | 'running' | 'unfinished';
  starts: number;
  started_at: string;
  code: string | null;
}

export class TrialStore {
  private readonly storage: TrialStorage;

  constructor(storage: TrialStorage) {
    this.storage = storage;
    storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS task_trials (
        task TEXT NOT NULL,
        assistant TEXT NOT NULL,
        starts INTEGER NOT NULL,
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        outcome TEXT,
        code TEXT,
        PRIMARY KEY (task, assistant)
      );
    `);
  }

  /** Whether `assistant` is to try `task` now: it has not passed, and was not started a short while ago. */
  wanted(task: string, assistant: string, now: number): boolean {
    const row = this.row(task, assistant);
    return row === undefined || (row.outcome !== 'done' && now - row.started_at >= TRIAL_AGAIN_MS);
  }

  begin(task: string, assistant: string, now: number): void {
    this.storage.sql.exec(
      `INSERT INTO task_trials (task, assistant, starts, started_at) VALUES (?,?,1,?)
       ON CONFLICT (task, assistant) DO UPDATE SET
         starts=starts+1, started_at=excluded.started_at, finished_at=NULL, outcome=NULL, code=NULL`,
      task,
      assistant,
      now,
    );
  }

  /** Whether `assistant` is trying `task` right now, so that a call of this task belongs to the trial. */
  running(task: string, assistant: string, now: number): boolean {
    const row = this.row(task, assistant);
    return row !== undefined && stateOf(row, now) === 'running';
  }

  finish(task: string, assistant: string, outcome: 'done' | 'failed', code: string | null, now: number): void {
    this.storage.sql.exec(
      'UPDATE task_trials SET finished_at=?, outcome=?, code=? WHERE task=? AND assistant=?',
      now,
      outcome,
      outcome === 'failed' ? code : null,
      task,
      assistant,
    );
  }

  /**
   * Forgets every assistant's trials of `tasks`, which have just changed hands: the new owner's runs are real ones from
   * now on, and an assistant that is to have the task again shows anew that it can do it.
   */
  forget(tasks: readonly string[]): void {
    for (const task of tasks) this.storage.sql.exec('DELETE FROM task_trials WHERE task=?', task);
  }

  /** What `assistant` tried, by task. */
  of(assistant: string, now: number): Map<string, Trial> {
    return new Map(
      this.storage.sql
        .exec<TrialRow>('SELECT * FROM task_trials WHERE assistant=? ORDER BY task', assistant)
        .toArray()
        .map((row) => [
          row.task,
          {
            task: row.task,
            state: stateOf(row, now),
            starts: row.starts,
            started_at: new Date(row.started_at).toISOString(),
            code: row.code,
          },
        ]),
    );
  }

  /** When `assistant` last finished a trial, or null. */
  lastFinished(assistant: string): number | null {
    return (
      this.storage.sql
        .exec<{
          at: number | null;
        }>('SELECT MAX(finished_at) AS at FROM task_trials WHERE assistant=?', assistant)
        .toArray()[0]?.at ?? null
    );
  }

  private row(task: string, assistant: string): TrialRow | undefined {
    return this.storage.sql
      .exec<TrialRow>('SELECT * FROM task_trials WHERE task=? AND assistant=?', task, assistant)
      .toArray()[0];
  }
}

function stateOf(row: TrialRow, now: number): Trial['state'] {
  if (row.outcome !== null) return row.outcome === 'done' ? 'passed' : 'failed';
  return now - row.started_at < RUNNING_MS ? 'running' : 'unfinished';
}
