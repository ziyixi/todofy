/**
 * An in-memory stand-in for the Worker's owner API, served by the transcoder the Worker uses, so every request is routed,
 * decoded strictly and answered in the wire JSON profile as in production. Synthetic data only.
 */
import { HttpTranscoder, type ServiceHandlers, type ShapeOf } from '@ziyixi/proto/http-transcoder';
import { clone, create, type MessageInitShape } from '@ziyixi/proto/protobuf';
import { EmptySchema, timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import { Code, RpcError } from '@ziyixi/proto/rpc-status';
import { Client_Access, ClientSchema, SettingsSchema } from '@ziyixi/proto/storage/ui/v1/client_pb';
import {
  BackupCopy_DrillState as Drill,
  type NamespaceDay,
  type NamespaceDaySchema,
} from '@ziyixi/proto/storage/ui/v1/history_pb';
import {
  CleanupBatch_State,
  DropboxSpace_State,
  Namespace_Tier,
  ObjectScan_State,
  OverviewSchema,
  Quota_State,
  UsageCount_Operation,
  UsageCount_Outcome,
  NamespaceSchema,
  ObjectScanSchema,
  QuotaSchema,
  type Namespace,
  type Overview,
} from '@ziyixi/proto/storage/ui/v1/overview_pb';
import {
  ConnectDropboxResponseSchema,
  DisconnectDropboxResponseSchema,
  ListClientsResponseSchema,
  ListNamespaceDaysResponseSchema,
  StorageUiService,
} from '@ziyixi/proto/storage/ui/v1/storage_ui_service_pb';
import { vi } from 'vitest';
import { mountApp } from '../app.ts';
import { NOW } from './now.ts';
import { endPage } from './page.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const GB = 1e9;
const at = (back: number) => timestampFromMs(NOW - back);

export const KEY = '00000000-0000-4000-8000-000000000001';

type Day = Exclude<MessageInitShape<typeof NamespaceDaySchema>, NamespaceDay>;
type OverviewInit = Exclude<MessageInitShape<typeof OverviewSchema>, Overview>;

/** `namespace`'s record of the day `back` days ago. */
export function dayOf(namespace: string, back: number, init: Omit<Day, 'name' | '$typeName'> = {}): Day {
  const day = new Date(NOW - back * DAY).toISOString().slice(0, 10);
  return { name: `namespaces/${namespace}/days/${day}`, ...init };
}

export function overviewOf(init: OverviewInit = {}): Overview {
  return create(OverviewSchema, {
    name: 'overview',
    generateTime: at(0),
    buildSha: '0123456789abcdef',
    stateSizeBytes: 2048,
    settings: {
      name: 'settings',
      connected: true,
      appKey: 'syntheticappkey',
      connectTime: at(30 * DAY),
      lastSuccessTime: at(180_000),
      lastWriteSuccessTime: at(HOUR),
    },
    clients: [
      {
        name: `clients/${KEY}`,
        label: '样例写入',
        namespace: 'sample-data',
        access: Client_Access.READ_WRITE,
        createTime: at(20 * DAY),
        lastUseTime: at(180_000),
      },
    ],
    usage: [
      {
        day: '2026-10-03',
        client: `clients/${KEY}`,
        namespace: 'sample-data',
        operation: UsageCount_Operation.PUT,
        outcome: UsageCount_Outcome.OK,
        requestCount: 12,
        objectCount: 12,
        uploadBytes: 4_000_000,
      },
      {
        day: '2026-10-03',
        client: 'clients/vps-backup',
        namespace: 'vps-copies',
        operation: UsageCount_Operation.BATCH_CREATE,
        outcome: UsageCount_Outcome.RATE_LIMITED,
        requestCount: 2,
      },
    ],
    recentFailures: [
      {
        failureTime: at(HOUR),
        client: 'clients/vps-backup',
        namespace: 'vps-copies',
        operation: UsageCount_Operation.BATCH_CREATE,
        reason: 'UNAVAILABLE',
        httpStatus: 429,
        retryAfterSeconds: 2,
      },
    ],
    space: {
      state: DropboxSpace_State.OBSERVED,
      usedBytes: 2 ** 40,
      allocatedBytes: 2 ** 41,
      observeTime: at(60_000),
    },
    objectScan: {
      name: 'objectScan',
      state: ObjectScan_State.SUCCEEDED,
      startTime: at(3 * DAY + 600_000),
      updateTime: at(3 * DAY),
      endTime: at(3 * DAY),
      objectCount: 1300,
      totalBytes: 120 * GB,
      namespaces: [
        {
          namespace: 'tasks-copies',
          objectCount: 300,
          totalBytes: 20 * GB,
          folders: [{ folder: 'backups', objectCount: 300, totalBytes: 20 * GB }],
        },
      ],
    },
    quota: {
      name: 'quota',
      limitBytes: 500 * GB,
      maxLimitBytes: 500 * GB,
      usedBytes: 120 * GB,
      state: Quota_State.OK,
      namespaces: [
        { name: 'namespaces/sample-data', tier: Namespace_Tier.B, usedBytes: 100 * GB },
        { name: 'namespaces/tasks-copies', tier: Namespace_Tier.A, usedBytes: 20 * GB, cleanupEnabled: true },
      ],
    },
    cleanupBatches: [
      {
        namespace: 'tasks-copies',
        manifestId: 'sample-1',
        state: CleanupBatch_State.TRASHED,
        entryCount: 9,
        totalBytes: 3 * GB,
        purgeTime: at(-5 * DAY),
      },
    ],
    days: [
      dayOf('sample-data', 7, { startBytes: 90 * GB, objectCount: 10, writtenBytes: GB }),
      dayOf('tasks-copies', 7, { startBytes: 16 * GB }),
      dayOf('tasks-copies', 1, {
        startBytes: 19 * GB,
        objectCount: 5,
        writtenBytes: GB,
        failureCount: 1,
        lastWriteTime: at(DAY),
      }),
      dayOf('tasks-copies', 0, { startBytes: 20 * GB, objectCount: 7, writtenBytes: GB / 2, lastWriteTime: at(HOUR) }),
    ],
    firstCountedDay: '2026-09-28',
    copies: [
      {
        app: 'tasks',
        namespace: 'tasks-copies',
        drillState: Drill.PASSED,
        drillTime: at(9 * DAY),
        lastPassTime: at(9 * DAY),
        provenBackup: 'backups/2026-10-02T050000Z/',
        tableCount: 4,
        rowCount: 120,
        checkedBytes: GB,
      },
      { app: 'vps', namespace: 'vps-copies', drillState: Drill.WAITING },
      { app: 'storage', drillState: Drill.PASSED, drillTime: at(9 * DAY), lastPassTime: at(9 * DAY) },
    ],
    ...init,
  });
}

export interface Call {
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
}

/** Stands behind the page's fetch; `overview` is what it answers next, `calls` what it was asked. */
export class FakeServer {
  overview: Overview;
  readonly calls: Call[] = [];
  /** The next change is refused with this reason. */
  refusal: string | null = null;
  /** The next change is made, but its answer never reaches the page. */
  loseAnswer = false;
  private held: Promise<void> = Promise.resolve();

  /** From now on a read of an app's days waits until the function this gives back is called. */
  holdDays(): () => void {
    let release: () => void = () => undefined;
    this.held = new Promise((resolve) => {
      release = resolve;
    });
    return release;
  }

  constructor(overview: Overview = overviewOf()) {
    this.overview = overview;
    const api = new HttpTranscoder<ShapeOf<typeof StorageUiService>, undefined>(StorageUiService, this.handlers(), {
      domain: 'storage.example.test',
      maxBodyBytes: 65_536,
      authorize: (request) => {
        if (request.method === 'GET') return;
        if (request.headers.get('x-csrf-token') !== '1')
          throw new RpcError(Code.PERMISSION_DENIED, 'CSRF_FAILED', 'No.');
        if (this.refusal !== null) throw new RpcError(Code.FAILED_PRECONDITION, this.refusal, 'Refused.');
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string, init: RequestInit = {}) => {
        const url = new URL(input, window.location.href);
        const body = typeof init.body === 'string' ? (JSON.parse(init.body) as unknown) : null;
        this.calls.push({ method: init.method ?? 'GET', path: url.pathname + url.search, body });
        if (url.pathname.endsWith('/days')) await this.held;
        const answer = await api.handle(new Request(url, init), undefined);
        if (answer === null) throw new Error(`no route for ${url.pathname}`);
        if (this.loseAnswer && init.method === 'POST') {
          this.loseAnswer = false;
          throw new TypeError('connection lost');
        }
        return answer.response;
      }),
    );
  }

  private handlers(): ServiceHandlers<ShapeOf<typeof StorageUiService>, undefined> {
    const changed = (change: (overview: Overview) => void) => {
      const next = clone(OverviewSchema, this.overview);
      change(next);
      this.overview = next;
    };
    const answer = <T>(value: T): Promise<T> => Promise.resolve(value);
    return {
      getOverview: () => answer(this.overview),
      getSettings: () => answer(this.overview.settings ?? create(SettingsSchema)),
      listClients: () => answer(create(ListClientsResponseSchema, { clients: this.overview.clients })),
      createClient: ({ client, requestId }) => {
        // As the Worker answers a request it has served already: the key itself is shown once and not kept.
        const existing = this.overview.clients.find((each) => each.name === `clients/${requestId}`);
        if (existing !== undefined) return answer(existing);
        const made = clone(ClientSchema, client ?? create(ClientSchema));
        made.name = `clients/${requestId}`;
        made.createTime = at(0);
        changed((next) => next.clients.push(made));
        const shown = clone(ClientSchema, made);
        shown.apiKey = `sto_${'k'.repeat(43)}`;
        return answer(shown);
      },
      deleteClient: ({ name }) => {
        changed((next) => (next.clients = next.clients.filter((client) => client.name !== name)));
        return answer(create(EmptySchema));
      },
      connectDropbox: () => answer(create(ConnectDropboxResponseSchema, { authorizeUrl: '#authorize' })),
      disconnectDropbox: () => {
        changed((next) => {
          if (next.settings !== undefined) next.settings.connected = false;
        });
        return answer(create(DisconnectDropboxResponseSchema));
      },
      startObjectScan: () => {
        changed((next) => {
          if (next.objectScan === undefined) return;
          next.objectScan.state = ObjectScan_State.RUNNING;
          next.objectScan.updateTime = at(0);
        });
        return answer(this.overview.objectScan ?? create(ObjectScanSchema));
      },
      updateQuota: ({ quota }) => {
        changed((next) => {
          if (next.quota !== undefined) next.quota.limitBytes = quota?.limitBytes ?? 0;
        });
        return answer(this.overview.quota ?? create(QuotaSchema));
      },
      updateNamespace: ({ namespace, updateMask }) => {
        const named = (each: Namespace) => each.name === namespace?.name;
        changed((next) => {
          const stored = next.quota?.namespaces.find(named);
          if (stored === undefined || namespace === undefined) return;
          if (updateMask?.paths.includes('tier') === true) stored.tier = namespace.tier;
          if (updateMask?.paths.includes('cleanup_enabled') === true) stored.cleanupEnabled = namespace.cleanupEnabled;
        });
        return answer(this.overview.quota?.namespaces.find(named) ?? create(NamespaceSchema));
      },
      listNamespaceDays: ({ parent }) =>
        answer(
          create(ListNamespaceDaysResponseSchema, {
            namespaceDays: this.overview.days.filter((day) => day.name.startsWith(`${parent}/`)).reverse(),
          }),
        ),
    };
  }
}

/** The console mounted at `#hash`, its first page drawn. */
export async function open(hash = 'overview', server = new FakeServer()): Promise<FakeServer> {
  endPage();
  window.history.replaceState(null, '', `/#${hash}`);
  const root = document.createElement('div');
  document.body.append(root);
  await mountApp(root);
  return server;
}

/** Lets a click's request, its answer and the redraw run. */
export const settled = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

export const dialog = (): HTMLDialogElement | null => document.querySelector('dialog.pc-dialog[open]');

/** The button (or link) whose text holds `text`. */
export function press(text: string, scope: ParentNode = document): void {
  const found = [...scope.querySelectorAll<HTMLElement>('button, a')].find((each) => each.textContent.includes(text));
  if (found === undefined) throw new Error(`nothing to press named ${text}`);
  found.click();
}
