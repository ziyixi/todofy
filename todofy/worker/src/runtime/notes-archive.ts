/**
 * The daily mail report's archive copy, run by the coordinator's alarm loop.
 */
import { within } from '@ziyixi/worker-kit/dependency';
import * as rules from '../core/notes-archive.ts';
import * as sql from '../core/sql/reports.ts';
import { reportDefaultTop, type Env } from '../env.ts';

export const DO_SCHEMA = [
  'CREATE TABLE IF NOT EXISTS notes_archive_state (id INTEGER PRIMARY KEY CHECK (id = 1), doc TEXT NOT NULL)',
] as const;

/** The notes application's limit, as ../../../app.toml declares. Its longest write takes nearly two minutes, and giving
 * up before that only sends the same copy again beside the first; a mail that comes meanwhile waits for the end. */
const NOTES_ARCHIVE_MS = 110_000;
const CODE_PATTERN = /^[a-z0-9_]{1,48}$/;

function log(fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ notes_archive: fields }));
}

export function isConfigured(env: Env): boolean {
  return env.NOTES_ARCHIVE !== undefined;
}

export function loadArchiveState(store: SqlStorage): rules.NotesArchiveState {
  const rows = store.exec('SELECT doc FROM notes_archive_state WHERE id = 1').toArray();
  const first = rows[0];
  if (first === undefined || typeof first['doc'] !== 'string') return rules.emptyState();
  try {
    return rules.loadState(JSON.parse(first['doc']));
  } catch {
    return rules.emptyState();
  }
}

function saveArchiveState(store: SqlStorage, state: rules.NotesArchiveState): void {
  store.exec(
    'INSERT INTO notes_archive_state (id, doc) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET doc = excluded.doc',
    JSON.stringify(state),
  );
}

export function archiveDueS(env: Env, store: SqlStorage): number {
  if (!isConfigured(env)) return Number.POSITIVE_INFINITY;
  return loadArchiveState(store).next_at;
}

export function deferArchive(store: SqlStorage, now: number): void {
  const state = loadArchiveState(store);
  state.next_at = now + rules.RETRY_BASE_S;
  saveArchiveState(store, state);
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

async function latestPayload(env: Env, kind: string, topN: number): Promise<unknown> {
  const row = await env.DB.prepare(sql.LATEST_REPORT.sql).bind(kind, topN).first<{ payload_json: string }>();
  return row === null ? null : JSON.parse(row.payload_json);
}

function recordFailure(
  store: SqlStorage,
  state: rules.NotesArchiveState,
  now: number,
  code: string,
  delay: number,
): void {
  state.attempts += 1;
  state.error = CODE_PATTERN.test(code) ? code : 'unavailable';
  state.next_at = now + delay;
  saveArchiveState(store, state);
  log({ outcome: 'failed', error: state.error, attempts: state.attempts });
}

export async function runNotesArchive(env: Env, store: SqlStorage, now: number): Promise<void> {
  const binding = env.NOTES_ARCHIVE;
  if (binding === undefined) return;
  const state = loadArchiveState(store);
  let summary: unknown;
  let recommendation: unknown;
  try {
    summary = await latestPayload(env, 'summary', 0);
    recommendation = await latestPayload(env, 'recommendation', reportDefaultTop(env));
  } catch {
    recordFailure(store, state, now, 'd1_unavailable', rules.retryDelay(state.attempts + 1));
    return;
  }
  const value = rules.buildArchiveRequest(summary, recommendation);
  if (value === null) {
    state.next_at = now + rules.CHECK_S;
    saveArchiveState(store, state);
    return;
  }
  const fp = await rules.fingerprint(value);
  if (fp === state.sent) {
    state.next_at = now + rules.CHECK_S;
    saveArchiveState(store, state);
    return;
  }
  let answer: unknown;
  try {
    const request = { ...value, folders: [...value.folders], attributes: { ...value.attributes } };
    answer = await within('notes_archive', NOTES_ARCHIVE_MS, binding.archiveDocument(request));
  } catch (error) {
    const code = rules.refusal(errorMessage(error));
    if (code === 'invalid_input') {
      recordFailure(store, state, now, code, rules.REFUSED_S);
    } else {
      recordFailure(store, state, now, code || 'unavailable', rules.retryDelay(state.attempts + 1));
    }
    return;
  }
  if (!rules.answerValid(answer)) {
    recordFailure(store, state, now, 'invalid_answer', rules.retryDelay(state.attempts + 1));
    return;
  }
  saveArchiveState(store, {
    sent: fp,
    document_id: answer.document_id,
    next_at: now + rules.CHECK_S,
    attempts: 0,
    error: '',
  });
  log({ outcome: answer.outcome });
}
