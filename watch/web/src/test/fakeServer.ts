/**
 * An in-memory stand-in for the Worker's owner API (proto/watch/ui/v1), served by the same shared transcoder the Worker
 * uses, so every request is routed, decoded strictly and answered in the wire JSON profile as in production. Faithful
 * where the UI depends on it: etags (ETAG_MISMATCH with the watch), update masks, CSRF on mutations, AIP-155 replays of
 * CreateWatch (logged under the collection without a watch_id, as the Worker does), the state filter and time range of the changes,
 * acknowledge, and a scripted preview. Every request must be a same-origin /api path. `loseNextResponse` commits the
 * next matching request and then fails its fetch, as a dropped connection would.
 */
import { expect, vi } from 'vitest';
import { updatePaths } from '@ziyixi/proto/field-mask';
import { HttpTranscoder, type ServiceHandlers, type ShapeOf } from '@ziyixi/proto/http-transcoder';
import { clone, create, type MessageInitShape } from '@ziyixi/proto/protobuf';
import { EmptySchema, timestampFromMs, timestampMs } from '@ziyixi/proto/protobuf/wkt';
import { Code, errorDetail, RpcError } from '@ziyixi/proto/rpc-status';
import { ActivitySchema, type Activity } from '@ziyixi/proto/watch/ui/v1/activity_pb';
import { Change_State, ChangeSchema, type Change } from '@ziyixi/proto/watch/ui/v1/change_pb';
import {
  SnapshotSchema,
  SnapshotImageSchema,
  type Snapshot,
  type SnapshotImage,
} from '@ziyixi/proto/watch/ui/v1/snapshot_pb';
import {
  Watch_State,
  WatchHealth_Outcome,
  WatchHealthSchema,
  WatchSchema,
  type Watch,
} from '@ziyixi/proto/watch/ui/v1/watch_pb';
import {
  BackupRestore_State,
  BackupRestoreSchema,
  BackupStatus_State,
  BackupStatusSchema,
  type BackupRestore,
  type BackupStatus,
} from '@ziyixi/proto/common/backup/v1/backup_pb';
import { BackupService } from '@ziyixi/proto/common/backup/v1/backup_service_pb';
import {
  AcknowledgeChangesResponseSchema,
  CapturePageResponseSchema,
  ListChangesResponseSchema,
  ListWatchesResponseSchema,
  PreviewWatchResponseSchema,
  ServiceStatusSchema,
  UnacknowledgeChangesResponseSchema,
  WatchUiService,
  type CapturePageRequest,
  type CapturePageResponse,
  type PreviewWatchResponse,
  type ServiceStatus,
} from '@ziyixi/proto/watch/ui/v1/watch_ui_service_pb';
import { fromWire, toWire } from '@ziyixi/proto/wire-json';
import { mountApp } from '../app.ts';

export interface Call {
  readonly method: string;
  /** Path and query, as sent. */
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Record<string, unknown> | null;
}

export const NOW = Date.parse('2026-10-01T08:00:00Z');

function fail(code: Code, reason: string, watch?: Watch): never {
  throw new RpcError(code, reason, reason, { details: watch === undefined ? [] : [errorDetail(WatchSchema, watch)] });
}

/** A watch fixture. */
export function watch(id: string, init: MessageInitShape<typeof WatchSchema> = {}): Watch {
  return create(WatchSchema, {
    name: `watches/${id}`,
    displayName: `Watch ${id}`,
    uri: `https://${id}.example.com/page`,
    state: Watch_State.ACTIVE,
    etag: `etag-${id}-1`,
    createTime: timestampFromMs(NOW),
    updateTime: timestampFromMs(NOW),
    health: create(WatchHealthSchema, {
      lastCheckTime: timestampFromMs(NOW - 3_600_000),
      lastOutcome: WatchHealth_Outcome.UNCHANGED,
      nextCheckTime: timestampFromMs(NOW + 3_600_000),
    }),
    ...init,
  });
}

/** A change fixture. */
export function change(watchId: string, id: string, init: MessageInitShape<typeof ChangeSchema> = {}): Change {
  const made = create(ChangeSchema, {
    name: `watches/${watchId}/changes/${id}`,
    state: Change_State.CONFIRMED,
    summary: '新增 1 行，删除 1 行',
    addedLineCount: 1,
    removedLineCount: 1,
    diffLines: [
      { kind: 2, text: 'Price 100' },
      { kind: 1, text: 'Price 80' },
    ],
    detectTime: timestampFromMs(NOW - 600_000),
    watchDisplayName: `Watch ${watchId}`,
    ...init,
  });
  // Decided as soon as it was found, unless a test says when.
  if (made.state !== Change_State.PENDING_CONFIRMATION && made.detectTime !== undefined)
    made.resolveTime ??= made.detectTime;
  return made;
}

const CHANGE_FILTERS: Readonly<Record<string, Change_State>> = {
  NEW: Change_State.CONFIRMED,
  CONFIRMED: Change_State.CONFIRMED,
  PENDING_CONFIRMATION: Change_State.PENDING_CONFIRMATION,
  SUPPRESSED: Change_State.SUPPRESSED,
  ACKNOWLEDGED: Change_State.ACKNOWLEDGED,
};

export class FakeServer {
  readonly calls: Call[] = [];
  readonly watches = new Map<string, Watch>();
  readonly changes: Change[] = [];
  readonly snapshots = new Map<string, Snapshot>();
  readonly images = new Map<string, SnapshotImage>();
  /** What GetActivity answers: nothing counted yet, until a test sets it; null fails. */
  activity: Activity | null = create(ActivitySchema, { name: 'activity', recordStartTime: timestampFromMs(NOW) });
  /** What the health view says of today's tasks. */
  tasks: MessageInitShape<typeof ServiceStatusSchema> = {};
  /** What PreviewWatch answers (a function of the request's watch). */
  preview: (watch: Watch) => PreviewWatchResponse = () => create(PreviewWatchResponseSchema, {});
  /** What CapturePage answers. */
  capture: (request: CapturePageRequest) => CapturePageResponse = () => create(CapturePageResponseSchema, {});
  /** The next request whose path (before the query) ends with this is handled, and its response lost. */
  loseNextResponse: string | null = null;
  /** What the answer to a request for this path and query waits for, once it is handled. */
  slow: (path: string) => Promise<void> = () => Promise.resolve();
  private readonly created = new Map<string, Watch>();
  private etags = 1;
  private readonly api: HttpTranscoder<ShapeOf<typeof WatchUiService>, undefined>;
  /** BackupService (common.backup.v1), beside the owner API as the Worker serves it. */
  private readonly backupApi: HttpTranscoder<ShapeOf<typeof BackupService>, undefined>;

  constructor(watches: Watch[] = [], changes: Change[] = []) {
    for (const item of watches) this.watches.set(item.name, item);
    this.changes.push(...changes);
    const options = {
      domain: 'watch.ziyixi.science',
      maxBodyBytes: 64 * 1024,
      authorize: (request: Request, route: { safe: boolean }) => {
        if (
          !route.safe &&
          (request.headers.get('x-csrf-token') !== '1' ||
            request.headers.get('content-type')?.split(';', 1)[0] !== 'application/json')
        )
          fail(Code.PERMISSION_DENIED, 'CSRF_FAILED');
      },
    };
    this.api = new HttpTranscoder<ShapeOf<typeof WatchUiService>, undefined>(WatchUiService, this.handlers(), options);
    this.backupApi = new HttpTranscoder<ShapeOf<typeof BackupService>, undefined>(
      BackupService,
      this.backupHandlers(),
      options,
    );
  }

  existing(name: string): Watch {
    return this.watches.get(name) ?? fail(Code.NOT_FOUND, 'NOT_FOUND');
  }

  /** The watch, for an action on the version the client read. */
  private current(request: { readonly name: string; readonly etag: string }): Watch {
    const watch = this.existing(request.name);
    if (request.etag !== '' && request.etag !== watch.etag) fail(Code.ABORTED, 'ETAG_MISMATCH', watch);
    return watch;
  }

  write(next: Watch): Watch {
    this.etags += 1;
    const stored = clone(WatchSchema, next);
    stored.etag = `etag-${stored.name.split('/')[1] ?? ''}-${String(this.etags)}`;
    this.watches.set(stored.name, stored);
    return clone(WatchSchema, stored);
  }

  private handlers(): ServiceHandlers<ShapeOf<typeof WatchUiService>, undefined> {
    return this.handlersOf(this);
  }

  private handlersOf(server: FakeServer): ServiceHandlers<ShapeOf<typeof WatchUiService>, undefined> {
    return {
      getSnapshot: (request) =>
        Promise.resolve(clone(SnapshotSchema, server.snapshots.get(request.name) ?? fail(Code.NOT_FOUND, 'NOT_FOUND'))),
      getSnapshotImage: (request) =>
        Promise.resolve(
          clone(SnapshotImageSchema, server.images.get(request.name) ?? fail(Code.NOT_FOUND, 'NOT_FOUND')),
        ),
      pollWatchEvents: () => fail(Code.PERMISSION_DENIED, 'FORBIDDEN'),
      getWatch: (request) => Promise.resolve(clone(WatchSchema, server.existing(request.name))),
      listWatches: ({ filter }) => {
        const words = filter === '' ? '' : (JSON.parse(filter) as string);
        const watches = [...server.watches.values()].filter(({ displayName }) => displayName.includes(words));
        return Promise.resolve(create(ListWatchesResponseSchema, { watches }));
      },
      createWatch: (request) => {
        const replay = request.requestId === '' ? undefined : server.created.get(request.requestId);
        if (replay !== undefined) return Promise.resolve(clone(WatchSchema, replay));
        const id = request.watchId === '' ? `w${String(server.watches.size + 100)}` : request.watchId;
        if (server.watches.has(`watches/${id}`))
          fail(Code.ALREADY_EXISTS, 'WATCH_EXISTS', server.existing(`watches/${id}`));
        const created = create(WatchSchema, request.watch);
        created.name = `watches/${id}`;
        created.state = Watch_State.ACTIVE;
        const written = server.write(created);
        if (request.requestId !== '') server.created.set(request.requestId, written);
        return Promise.resolve(written);
      },
      updateWatch: (request) => {
        const incoming = request.watch ?? fail(Code.INVALID_ARGUMENT, 'BAD_REQUEST');
        const current = server.existing(incoming.name);
        if (incoming.etag !== '' && incoming.etag !== current.etag) fail(Code.ABORTED, 'ETAG_MISMATCH', current);
        const paths = updatePaths(request.updateMask);
        const wire = toWire(WatchSchema, current) as Record<string, unknown>;
        const update = toWire(WatchSchema, incoming) as Record<string, unknown>;
        if (paths === '*') Object.assign(wire, update);
        else {
          for (const path of paths) {
            const [head, child] = path.split('.');
            if (head === undefined || head === 'etag') continue;
            const parent = { ...(wire[head] as Record<string, unknown> | undefined) };
            const value =
              child === undefined ? update[head] : (update[head] as Record<string, unknown> | undefined)?.[child];
            if (child === undefined && value === undefined) Reflect.deleteProperty(wire, head);
            else if (child === undefined) wire[head] = value;
            else if (value === undefined) Reflect.deleteProperty(parent, child);
            else parent[child] = value;
            if (child !== undefined) wire[head] = parent;
          }
        }
        return Promise.resolve(server.write(fromWire(WatchSchema, wire).message));
      },
      deleteWatch: (request) => {
        server.current(request);
        server.watches.delete(request.name);
        return Promise.resolve(create(EmptySchema));
      },
      pauseWatch: (request) =>
        Promise.resolve(server.write(create(WatchSchema, { ...server.current(request), state: Watch_State.PAUSED }))),
      resumeWatch: (request) =>
        Promise.resolve(server.write(create(WatchSchema, { ...server.current(request), state: Watch_State.ACTIVE }))),
      checkWatch: (request) => Promise.resolve(clone(WatchSchema, server.existing(request.name))),
      previewWatch: (request) =>
        Promise.resolve(server.preview(request.watch ?? fail(Code.INVALID_ARGUMENT, 'BAD_REQUEST'))),
      capturePage: (request) => Promise.resolve(server.capture(request)),
      getChange: (request) =>
        Promise.resolve(server.changes.find((item) => item.name === request.name) ?? fail(Code.NOT_FOUND, 'NOT_FOUND')),
      listChanges: (request) => {
        const [, operator, state = ''] = /^state\s*(!?=)\s*(\w+)$/.exec(request.filter) ?? [];
        const wanted = CHANGE_FILTERS[state];
        const items = server.changes.filter(({ name, state: is, detectTime }) => {
          const at = detectTime === undefined ? 0 : timestampMs(detectTime);
          return (
            (request.parent === 'watches/-' || name.startsWith(`${request.parent}/`)) &&
            (wanted === undefined || (operator === '=' ? is === wanted : is !== wanted)) &&
            (request.startTime === undefined || at >= timestampMs(request.startTime)) &&
            (request.endTime === undefined || at < timestampMs(request.endTime))
          );
        });
        const from = Number(request.pageToken);
        const next = from + (request.pageSize || items.length);
        return Promise.resolve(
          create(ListChangesResponseSchema, {
            changes: items.slice(from, next),
            nextPageToken: next < items.length ? String(next) : '',
          }),
        );
      },
      acknowledgeChange: (request) => {
        const found = server.changes.find((item) => item.name === request.name) ?? fail(Code.NOT_FOUND, 'NOT_FOUND');
        if (found.state !== Change_State.CONFIRMED && found.state !== Change_State.ACKNOWLEDGED)
          fail(Code.FAILED_PRECONDITION, 'BAD_REQUEST');
        found.state = Change_State.ACKNOWLEDGED;
        return Promise.resolve(clone(ChangeSchema, found));
      },
      acknowledgeChanges: ({ startTime, endTime, latestResolveTime }) => {
        if (startTime === undefined || endTime === undefined) fail(Code.INVALID_ARGUMENT, 'BAD_REQUEST');
        const [from, to] = [timestampMs(startTime), timestampMs(endTime)];
        const seen = latestResolveTime === undefined ? Infinity : timestampMs(latestResolveTime);
        const marked = server.changes.filter(({ state, detectTime, resolveTime }) => {
          const at = detectTime === undefined ? 0 : timestampMs(detectTime);
          const resolved = resolveTime === undefined ? 0 : timestampMs(resolveTime);
          return state === Change_State.CONFIRMED && at >= from && at < to && resolved <= seen;
        });
        for (const item of marked) item.state = Change_State.ACKNOWLEDGED;
        return Promise.resolve(create(AcknowledgeChangesResponseSchema, { names: marked.map(({ name }) => name) }));
      },
      unacknowledgeChanges: ({ names }) => {
        const back = server.changes.filter(
          ({ name, state }) => names.includes(name) && state === Change_State.ACKNOWLEDGED,
        );
        for (const item of back) item.state = Change_State.CONFIRMED;
        return Promise.resolve(create(UnacknowledgeChangesResponseSchema, { names: back.map(({ name }) => name) }));
      },
      getServiceStatus: () => Promise.resolve(server.status()),
      getActivity: () =>
        server.activity === null
          ? fail(Code.INTERNAL, 'INTERNAL')
          : Promise.resolve(clone(ActivitySchema, server.activity)),
    };
  }

  private backupHandlers(): ServiceHandlers<ShapeOf<typeof BackupService>, undefined> {
    return {
      getBackupStatus: () => Promise.resolve(this.backupStatus()),
      // As the Worker: only into an empty store; the restore then runs (here: at once) and the status shows it.
      restoreBackup: (request) => {
        if (this.watches.size > 0 || this.changes.length > 0) fail(Code.FAILED_PRECONDITION, 'STORE_NOT_EMPTY');
        this.restore = create(BackupRestoreSchema, {
          backup: request.backup || 'backups/2026-09-30T112300Z/',
          state: BackupRestore_State.RUNNING,
          startTime: timestampFromMs(NOW),
        });
        return Promise.resolve(this.backupStatus());
      },
    };
  }

  /** The backup facts GetBackupStatus answers (and GetServiceStatus embeds). */
  backup: { last?: number; failed?: boolean } = {};
  /** The last restore RestoreBackup started. */
  restore: BackupRestore | undefined = undefined;

  backupStatus(): BackupStatus {
    return create(BackupStatusSchema, {
      name: 'backupStatus',
      state:
        this.backup.failed === true
          ? BackupStatus_State.FAILED
          : this.backup.last === undefined
            ? BackupStatus_State.NEVER
            : BackupStatus_State.SUCCEEDED,
      ...(this.backup.last === undefined
        ? {}
        : { lastBackupTime: timestampFromMs(this.backup.last), lastBackup: 'backups/2026-09-30T112300Z/' }),
      ...(this.restore === undefined ? {} : { restore: this.restore }),
    });
  }

  status(): ServiceStatus {
    return create(ServiceStatusSchema, {
      name: 'serviceStatus',
      activeWatchCount: [...this.watches.values()].filter((item) => item.state === Watch_State.ACTIVE).length,
      newChangeCount: this.changes.filter((item) => item.state === Change_State.CONFIRMED).length,
      brokenWatchCount: [...this.watches.values()].filter((item) => item.state === Watch_State.BROKEN).length,
      pausedWatchCount: [...this.watches.values()].filter((item) => item.state === Watch_State.PAUSED).length,
      suppressedChangeCount: this.changes.filter((item) => item.state === Change_State.SUPPRESSED).length,
      browserLimitMs: 480_000,
      ...this.tasks,
      build: 'test',
      backup: this.backupStatus(),
    });
  }

  /** Replaces fetch with this server. */
  install(): this {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (!/^\/api\//.test(url)) throw new Error(`unexpected request to ${url}`);
        const headers: Record<string, string> = {};
        new Headers(init.headers).forEach((value, key) => {
          headers[key] = value;
        });
        const body = typeof init.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null;
        this.calls.push({ method: init.method ?? 'GET', path: url, headers, body });
        const request = () =>
          new Request(`https://watch.example.com${url}`, {
            method: init.method ?? 'GET',
            headers: init.headers ?? {},
            ...(typeof init.body === 'string' ? { body: init.body } : {}),
          });
        const result =
          (await this.backupApi.handle(request(), undefined)) ?? (await this.api.handle(request(), undefined));
        if (this.loseNextResponse !== null && (url.split('?')[0] ?? '').endsWith(this.loseNextResponse)) {
          this.loseNextResponse = null;
          throw new TypeError('the connection dropped after the request was handled');
        }
        await this.slow(url);
        return result?.response ?? new Response('{}', { status: 404 });
      }),
    );
    return this;
  }

  /** The mutations sent, or those whose path (before the query) ends with `suffix`. */
  mutations(suffix?: string): Call[] {
    return this.calls.filter(
      (call) => call.method !== 'GET' && (suffix === undefined || (call.path.split('?')[0] ?? '').endsWith(suffix)),
    );
  }
}

export const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** Waits until `check` holds, at most `ms` of real time (withRetry pauses 800 ms before its repeat). */
export async function until(check: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await settle();
  expect(check(), document.body.textContent ?? '').toBe(true);
}

/** Mounts the page at `path`; `wait` is its clock's waiting, which never ends unless the test says so. */
export async function mount(
  server: FakeServer,
  path: string,
  wait: (ms: number) => Promise<void> = () => new Promise(() => undefined),
  now: () => number = () => NOW,
): Promise<HTMLElement> {
  server.install();
  window.history.replaceState(null, '', path);
  const root = document.createElement('div');
  document.body.append(root);
  await mountApp(root, { now, confirm: () => Promise.resolve(true), wait });
  return root;
}

export function buttons(scope: ParentNode, label: string): HTMLButtonElement[] {
  return [...scope.querySelectorAll<HTMLButtonElement>('button')].filter(
    (candidate) => candidate.textContent === label,
  );
}

export function button(scope: ParentNode, label: string): HTMLButtonElement {
  const found = buttons(scope, label)[0];
  if (found === undefined) throw new Error(`no button ${label}`);
  return found;
}
