/**
 * The owner API (proto/api/ui/v1) and the shared backup methods (proto/common/backup/v1): one handler per rpc, inside
 * ApiState (state.ts), after the Worker's checks (index.ts). A key is in the answer that made it and nowhere else; a
 * program's title never reaches a log.
 */
import { RESTORE_REFUSALS } from '@ziyixi/backup-kit';
import type { StoreHost } from '@ziyixi/backup-kit/store';
import {
  ListCallsResponseSchema,
  ListProgramsResponseSchema,
  type ApiUiService,
} from '@ziyixi/proto/api/ui/v1/api_ui_service_pb';
import { CallSchema, ProgramSchema, type Call as CallMessage, type Program } from '@ziyixi/proto/api/ui/v1/program_pb';
import { BackupStatusSchema } from '@ziyixi/proto/common/backup/v1/backup_pb';
import type { BackupService } from '@ziyixi/proto/common/backup/v1/backup_service_pb';
import type { ServiceHandlers, ShapeOf } from '@ziyixi/proto/http-transcoder';
import { encodePageToken } from '@ziyixi/proto/page-token';
import { create } from '@ziyixi/proto/protobuf';
import { EmptySchema, timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import { fromWire } from '@ziyixi/proto/wire-json';
import type { OwnerCall } from '@ziyixi/worker-kit/owner-service';
import { badRequest, namedFields, namedIds, notFound } from '@ziyixi/worker-kit/request';
import { cursorOf } from '@ziyixi/worker-kit/status';
import { directory } from './directory.ts';
import { checkedGrant } from './grants.ts';
import { idOfRequest, newKey, PROGRAM_ID } from './keys.ts';
import { CALLS_KEPT_MS, CALLS_PAGE, PROGRAMS_MAX, TITLE_MAX } from './limits.ts';
import { apiError } from './reasons.ts';
import type { CallRow, ListedProgram, Program as StoredProgram, Store } from './store.ts';

/** What ApiState gives every handler. */
export interface HandlerState {
  readonly store: Store;
  readonly transact: <T>(fn: () => T) => T;
  readonly backup: StoreHost;
  /** Sets the Alarm for work a call left. */
  readonly arm: () => Promise<void>;
}

type Call = OwnerCall<HandlerState>;

function programMessage(row: StoredProgram & Partial<ListedProgram>, key = ''): Program {
  const { granted, last_call_at: last = null } = row;
  return create(ProgramSchema, {
    name: `programs/${row.id}`,
    title: row.title,
    grant: { readApps: [...granted.read_apps], changeApps: [...granted.change_apps], methods: [...granted.methods] },
    stopped: row.stopped,
    createTime: timestampFromMs(row.created_at),
    keyCreateTime: timestampFromMs(row.key_created_at),
    ...(last === null ? {} : { lastCallTime: timestampFromMs(last) }),
    key,
  });
}

function callMessage(row: CallRow): CallMessage {
  return create(CallSchema, {
    name: `calls/${String(row.id)}`,
    createTime: timestampFromMs(row.at),
    program: `programs/${row.program}`,
    method: row.method,
    httpStatus: row.status,
    refusal: row.refusal,
    durationMs: row.duration_ms,
    replayed: row.replayed === 1,
  });
}

const programId = (name: string): string => namedIds(name, 'programs/*', PROGRAM_ID)[0] ?? notFound();
const named = (store: Store, name: string): StoredProgram => store.program(programId(name)) ?? notFound();

function titleOf(title: string): string {
  const words = title.trim();
  if (words === '' || words.length > TITLE_MAX) badRequest(`the title is not 1 to ${String(TITLE_MAX)} characters`);
  return words;
}

const FIELDS = ['title', 'grant', 'stopped'] as const;

/** What each field an update may name does to the row. */
const CHANGES: Readonly<Record<(typeof FIELDS)[number], (program: Program) => Partial<StoredProgram>>> = {
  title: ({ title }) => ({ title: titleOf(title) }),
  grant: ({ grant }) => ({ granted: checkedGrant(grant) }),
  stopped: ({ stopped }) => ({ stopped }),
};

/** The number of the call a page of the list ends with. */
const cursor = (token: string, program: string): number | null =>
  cursorOf(badRequest, token, { program }, (value) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null,
  );

export const handlers: ServiceHandlers<ShapeOf<typeof ApiUiService>, Call> = {
  getDirectory: ({ name }) => Promise.resolve(name === 'directory' ? directory() : notFound()),

  listPrograms: (_request, { env }) =>
    Promise.resolve(
      create(ListProgramsResponseSchema, { programs: env.store.programs().map((row) => programMessage(row)) }),
    ),

  async createProgram({ program, requestId }, { env: { store, transact }, now }) {
    if (program === undefined) badRequest('program is missing');
    const id = idOfRequest(requestId) ?? badRequest('request_id is no UUID4');
    const { title, grant, stopped } = program;
    const made = { id, title: titleOf(title), granted: checkedGrant(grant), stopped };
    const { key, digest } = await newKey(id);
    return transact(() => {
      const before = store.program(id);
      // The same request again: its program is there, and its key was in the first answer.
      if (before !== undefined) return programMessage(before);
      if (store.programCount() >= PROGRAMS_MAX) throw apiError('PROGRAMS_FULL');
      const row = { ...made, digest, created_at: now, key_created_at: now };
      store.putProgram(row);
      return programMessage(row, key);
    });
  },

  updateProgram({ program, updateMask }, { env: { store } }) {
    if (program === undefined) badRequest('program is missing');
    let row = named(store, program.name);
    for (const field of namedFields(updateMask, FIELDS)) row = { ...row, ...CHANGES[field](program) };
    store.putProgram(row);
    return Promise.resolve(programMessage(row));
  },

  async rotateProgramKey({ name }, { env: { store, transact }, now }) {
    const { key, digest } = await newKey(programId(name));
    return transact(() => {
      const row = { ...named(store, name), digest, key_created_at: now };
      store.putProgram(row);
      return programMessage(row, key);
    });
  },

  deleteProgram({ name }, { env: { store, transact } }) {
    if (!transact(() => store.deleteProgram(programId(name)))) notFound();
    return Promise.resolve(create(EmptySchema));
  },

  listCalls({ pageSize, pageToken, program }, { env: { store }, now }) {
    if (pageSize < 0) badRequest('page_size is negative');
    const id = program === '' ? '' : programId(program);
    const limit = Math.min(pageSize === 0 ? CALLS_PAGE.usual : pageSize, CALLS_PAGE.most);
    const before = cursor(pageToken, program) ?? Number.MAX_SAFE_INTEGER;
    const rows = store.calls(id, { before, since: now - CALLS_KEPT_MS, limit: limit + 1 });
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    const more = rows.length > limit && last !== undefined;
    const nextPageToken = more ? encodePageToken(last.id, { program }) : '';
    return Promise.resolve(create(ListCallsResponseSchema, { calls: page.map(callMessage), nextPageToken }));
  },
};

export const backupHandlers: ServiceHandlers<ShapeOf<typeof BackupService>, Call> = {
  getBackupStatus: (_request, { env, now }) =>
    Promise.resolve(fromWire(BackupStatusSchema, env.backup.status(now)).message),

  async restoreBackup({ backup }, { env, now }) {
    const started = await env.backup.start(backup, now);
    if (!started.ok) throw apiError(RESTORE_REFUSALS[started.code].reason);
    await env.arm();
    return fromWire(BackupStatusSchema, env.backup.status(now)).message;
  },
};
