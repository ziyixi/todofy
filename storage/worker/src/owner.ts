import { create, type MessageShape } from '@ziyixi/proto/protobuf';
import { EmptySchema, timestampFromDate } from '@ziyixi/proto/protobuf/wkt';
import { FieldMaskError, updatePaths } from '@ziyixi/proto/field-mask';
import { decodePageToken, encodePageToken, PageTokenError } from '@ziyixi/proto/page-token';
import type { ServiceHandlers } from '@ziyixi/proto/http-transcoder';
import { Code } from '@ziyixi/proto/rpc-status';
import { fieldRules, formatMatches, fromWire, wireEnum } from '@ziyixi/proto/wire-json';
import { backupStatusView, restoreView, RESTORE_REFUSALS } from '@ziyixi/backup-kit';
import { BackupStatusSchema } from '@ziyixi/proto/common/backup/v1/backup_pb';
import type { BackupService } from '@ziyixi/proto/common/backup/v1/backup_service_pb';
import { ClientSchema, Client_Access, SettingsSchema } from '@ziyixi/proto/storage/ui/v1/client_pb';
import {
  CleanupBatch_State,
  CleanupBatchSchema,
  DropboxSpace_State,
  DropboxSpaceSchema,
  FolderObjectsSchema,
  Namespace_Tier,
  Namespace_TierSchema,
  NamespaceObjectsSchema,
  NamespaceSchema,
  ObjectScan_State,
  ObjectScanSchema,
  OverviewSchema,
  Quota_State,
  QuotaSchema,
  RequestFailureSchema,
  UsageCountSchema,
} from '@ziyixi/proto/storage/ui/v1/overview_pb';
import {
  ConnectDropboxResponseSchema,
  DisconnectDropboxResponseSchema,
  ListClientsResponseSchema,
  ListNamespaceDaysResponseSchema,
  type StorageUiService,
} from '@ziyixi/proto/storage/ui/v1/storage_ui_service_pb';
import { patternList, updateKeys } from './access.ts';
import { backupStatus, type BackupStorage } from './backup.ts';
import type { BatchRow, Cleanup, Phase } from './cleanup.ts';
import type { CopyFacts } from './copies.ts';
import type { Dropbox, ProviderError, Space } from './dropbox.ts';
import { MAX_CLIENTS } from './env.ts';
import { badRequest, failure } from './errors.ts';
import { FIXED_NAMESPACES } from './fixed-clients.ts';
import { digest, namespace, randomText } from './keys.ts';
import { copyMessage, dayMessages } from './owner-history.ts';
import { MAX_QUOTA_BYTES, quotaState, type NamespaceRow, type Quota, type Tier } from './quota.ts';
import { restoreProgress, restoreState, type StartedRestore } from './restore.ts';
import { storedScan, type Scan, type Totals } from './scan.ts';
import type { ClientRow, FailureRow, Store, UsageRow } from './store.ts';
import { DAY_MS, OPERATIONS, OUTCOMES, utcDay } from './usage.ts';
import type { WriteDays } from './write-days.ts';

/** What the owner API asks the provider: its space, and to connect or disconnect. */
export type OwnerDropbox = Pick<Dropbox, 'space' | 'connect' | 'disconnect'>;

export interface OwnerContext {
  readonly store: Store;
  readonly dropbox: OwnerDropbox;
  readonly quota: Quota;
  /** What was written into each namespace by day. */
  readonly writes: Pick<WriteDays, 'days' | 'firstCounted'>;
  /** The second copies held and their drills. */
  readonly copies: () => readonly CopyFacts[];
  readonly cleanup: Pick<Cleanup, 'batches'>;
  readonly redirectUri: string;
  /** Writes the pending in-memory counters, so an overview includes them. */
  readonly flushUsage: () => void;
  readonly buildSha: string;
  readonly stateSizeBytes: () => number;
  /** Starts the object scan, or answers the running one; the Durable Object's alarm runs it. */
  readonly beginScan: () => Promise<Scan>;
  /** The object's own storage and backup bucket, which GetBackupStatus reads. */
  readonly backup: { readonly storage: BackupStorage; readonly bucket: R2Bucket | undefined };
  /** Starts or resumes a restore (restore.ts) and arms the alarm that runs it. */
  readonly restoreBackup: (backup: string) => Promise<StartedRestore>;
}

const OVERVIEW_DAYS = 14;
/** Days of history the overview's charts show. */
const CHART_DAYS = 28;
const MAX_CHART_ROWS = fieldRules(OverviewSchema.field.days).maxItems;
const MAX_LISTED_DAYS = fieldRules(ListNamespaceDaysResponseSchema.field.namespaceDays).maxItems;
const SHOWN_FOLDERS = fieldRules(NamespaceObjectsSchema.field.folders).maxItems;
const MAX_USAGE_COUNTS = fieldRules(OverviewSchema.field.usage).maxItems;

const timestamp = (milliseconds: number) => timestampFromDate(new Date(milliseconds));

function clientMessage(row: ClientRow, apiKey = ''): MessageShape<typeof ClientSchema> {
  return create(ClientSchema, {
    name: 'clients/' + row.id,
    label: row.label,
    namespace: row.namespace,
    access: row.access as Client_Access,
    updateKeys: updateKeys(row),
    createTime: timestamp(row.create_time),
    ...(apiKey === '' ? {} : { apiKey }),
    ...(row.last_use_time > 0 ? { lastUseTime: timestamp(row.last_use_time) } : {}),
  });
}

function settingsMessage(store: Store): MessageShape<typeof SettingsSchema> {
  const appKey = store.get('app_key');
  const failed = store.get('provider_error') as ProviderError | null;
  const connection = store.connection();
  const success = store.get('last_success');
  const writeSuccess = store.get('last_write_success');
  return create(SettingsSchema, {
    name: 'settings',
    connected: connection !== null,
    appKey: typeof appKey === 'string' ? appKey : '',
    ...(failed === null ? {} : { lastProviderError: failed.reason, lastProviderErrorTime: timestamp(failed.time) }),
    ...(connection?.connectTime === undefined ? {} : { connectTime: timestamp(connection.connectTime) }),
    ...(typeof success === 'number' && connection !== null ? { lastSuccessTime: timestamp(success) } : {}),
    ...(typeof writeSuccess === 'number' && connection !== null
      ? { lastWriteSuccessTime: timestamp(writeSuccess) }
      : {}),
  });
}

function usageMessage(row: UsageRow): MessageShape<typeof UsageCountSchema> | null {
  const operation = OPERATIONS.value(row.operation);
  const outcome = OUTCOMES.value(row.outcome);
  if (operation === undefined || outcome === undefined) return null;
  return create(UsageCountSchema, {
    day: row.day,
    client: 'clients/' + row.client_id,
    namespace: row.namespace,
    operation,
    outcome,
    requestCount: row.requests,
    objectCount: row.objects,
    uploadBytes: row.upload_bytes,
    downloadBytes: row.download_bytes,
    maxBatchObjectCount: row.max_batch,
  });
}

function failureMessage(row: FailureRow): MessageShape<typeof RequestFailureSchema> | null {
  const operation = OPERATIONS.value(row.operation);
  if (operation === undefined) return null;
  return create(RequestFailureSchema, {
    failureTime: timestamp(row.time),
    client: 'clients/' + row.client_id,
    namespace: row.namespace,
    operation,
    reason: row.reason,
    httpStatus: row.http_status,
    retryAfterSeconds: row.retry_after,
  });
}

const SPACE_STATES = {
  observed: DropboxSpace_State.OBSERVED,
  scope_missing: DropboxSpace_State.SCOPE_MISSING,
  unavailable: DropboxSpace_State.UNAVAILABLE,
} as const;
const SCAN_STATES = {
  running: ObjectScan_State.RUNNING,
  succeeded: ObjectScan_State.SUCCEEDED,
  failed: ObjectScan_State.FAILED,
} as const;

function spaceMessage(space: Space): MessageShape<typeof DropboxSpaceSchema> {
  return create(DropboxSpaceSchema, {
    state: SPACE_STATES[space.state],
    usedBytes: space.used,
    allocatedBytes: space.allocated,
    ...(space.time > 0 ? { observeTime: timestamp(space.time) } : {}),
  });
}

const totals = (value: Totals) => ({
  objectCount: value.objects,
  totalBytes: value.bytes,
  recentObjectCount: value.recentObjects,
  recentBytes: value.recentBytes,
});

function scanMessage(scan: Scan): MessageShape<typeof ObjectScanSchema> {
  return create(ObjectScanSchema, {
    name: 'objectScan',
    state: SCAN_STATES[scan.state],
    startTime: timestamp(scan.start),
    updateTime: timestamp(scan.update),
    ...(scan.end > 0 ? { endTime: timestamp(scan.end) } : {}),
    pageCount: scan.pages,
    runCount: scan.runs,
    failureReason: scan.reason,
    objectCount: scan.objects,
    totalBytes: scan.bytes,
    namespaces: scan.namespaces
      .toSorted((a, b) => a.name.localeCompare(b.name))
      .map((item) =>
        create(NamespaceObjectsSchema, {
          namespace: item.name,
          ...totals(item),
          folders: item.folders
            .toSorted((a, b) => b.bytes - a.bytes)
            .slice(0, SHOWN_FOLDERS)
            .map((folder) => create(FolderObjectsSchema, { folder: folder.name, ...totals(folder) })),
        }),
      ),
  });
}

const TIERS = wireEnum(Namespace_TierSchema, Namespace_Tier);
const QUOTA_STATES = { ok: Quota_State.OK, warning: Quota_State.WARNING, exceeded: Quota_State.EXCEEDED } as const;

function namespaceMessage(row: NamespaceRow): MessageShape<typeof NamespaceSchema> {
  return create(NamespaceSchema, {
    name: 'namespaces/' + row.namespace,
    tier: TIERS.value(row.tier) ?? Namespace_Tier.B,
    usedBytes: row.bytes,
    cleanupEnabled: row.cleanup === 1,
    ...(row.reconcile_time > 0 ? { reconcileTime: timestamp(row.reconcile_time) } : {}),
  });
}

function quotaMessage(quota: Quota): MessageShape<typeof QuotaSchema> {
  const limit = quota.limit(),
    used = quota.used();
  return create(QuotaSchema, {
    name: 'quota',
    limitBytes: limit,
    maxLimitBytes: MAX_QUOTA_BYTES,
    usedBytes: used,
    state: QUOTA_STATES[quotaState(used, limit)],
    namespaces: quota.rows().map(namespaceMessage),
  });
}

/**
 * The object's own backup as BackupService answers it (common.backup.v1, @ziyixi/backup-kit status.ts): the daily job and
 * the last restore into this store; Storage keeps no second copy of itself.
 */
function backupStatusMessage(context: OwnerContext): MessageShape<typeof BackupStatusSchema> {
  const facts = backupStatus(context.backup.storage, context.backup.bucket).facts;
  const restore = restoreState(context.backup.storage);
  const view = backupStatusView(facts, {
    restore: restore === undefined ? null : restoreView(restore, restoreProgress(restore)),
  });
  return fromWire(BackupStatusSchema, view).message;
}

const BATCH_STATES: Readonly<Record<Phase, CleanupBatch_State>> = {
  reading: CleanupBatch_State.RUNNING,
  checking: CleanupBatch_State.RUNNING,
  moving: CleanupBatch_State.RUNNING,
  undoing: CleanupBatch_State.RESTORING,
  restoring: CleanupBatch_State.RESTORING,
  trashed: CleanupBatch_State.TRASHED,
  restored: CleanupBatch_State.RESTORED,
  purging: CleanupBatch_State.PURGING,
  purged: CleanupBatch_State.PURGED,
  failed: CleanupBatch_State.FAILED,
  held: CleanupBatch_State.HELD,
};
const SHOWN_BATCHES = fieldRules(OverviewSchema.field.cleanupBatches).maxItems;

function batchMessage(row: BatchRow): MessageShape<typeof CleanupBatchSchema> {
  return create(CleanupBatchSchema, {
    namespace: row.namespace,
    manifestId: row.manifest_id,
    state: BATCH_STATES[row.phase],
    entryCount: row.entry_count,
    totalBytes: row.total_bytes,
    movedCount: row.moved,
    heldCount: row.conflicts,
    createTime: timestamp(row.created_at),
    ...(row.purge_after > 0 ? { purgeTime: timestamp(row.purge_after) } : {}),
    failureReason: row.restore_code || row.code,
  });
}

/** The one field an update names, among `fields`; an absent, empty or `*` mask, or any other path, is BAD_REQUEST. */
function maskNames<const F extends string>(mask: { readonly paths: readonly string[] } | undefined, ...fields: F[]): F {
  let paths: '*' | readonly string[];
  try {
    paths = updatePaths(mask);
  } catch (error) {
    if (error instanceof FieldMaskError) badRequest();
    throw error;
  }
  const field = paths === '*' || paths.length !== 1 ? undefined : fields.find((name) => name === paths[0]);
  if (field === undefined) badRequest();
  return field;
}

function clientId(name: string): string {
  if (!/^clients\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(name)) badRequest();
  return name.slice('clients/'.length);
}

export const handlers: ServiceHandlers<typeof StorageUiService.method, OwnerContext> = {
  getSettings: (input, context) => {
    if (input.name !== 'settings') badRequest();
    return Promise.resolve(settingsMessage(context.store));
  },
  getOverview: async (input, context) => {
    if (input.name !== 'overview') badRequest();
    context.flushUsage();
    const now = Date.now();
    const counts = context.store.usage(
      utcDay(now - (OVERVIEW_DAYS - 1) * DAY_MS),
      MAX_USAGE_COUNTS + 1,
      FIXED_NAMESPACES,
    );
    const firstDay = utcDay(now - (CHART_DAYS - 1) * DAY_MS);
    const firstCounted = context.writes.firstCounted();
    const space = context.store.connection() === null ? null : await context.dropbox.space();
    const scan = storedScan(context.store);
    return create(OverviewSchema, {
      name: 'overview',
      generateTime: timestamp(now),
      settings: settingsMessage(context.store),
      clients: context.store.clients('', MAX_CLIENTS).map((row) => clientMessage(row)),
      usage: counts
        .slice(0, MAX_USAGE_COUNTS)
        .map(usageMessage)
        .filter((count) => count !== null),
      usageTruncated: counts.length > MAX_USAGE_COUNTS,
      recentFailures: context.store
        .failures(FIXED_NAMESPACES)
        .map(failureMessage)
        .filter((failed) => failed !== null),
      buildSha: context.buildSha,
      stateSizeBytes: context.stateSizeBytes(),
      ...(space === null ? {} : { space: spaceMessage(space) }),
      ...(scan === null ? {} : { objectScan: scanMessage(scan) }),
      quota: quotaMessage(context.quota),
      backup: backupStatusMessage(context),
      cleanupBatches: context.cleanup.batches(SHOWN_BATCHES).map(batchMessage),
      days: dayMessages(context.quota.days(firstDay), context.writes.days(firstDay)).slice(-MAX_CHART_ROWS),
      ...(firstCounted === null ? {} : { firstCountedDay: firstCounted }),
      copies: context.copies().map(copyMessage),
    });
  },
  listClients: (input, context) => {
    if (input.pageSize < 0) badRequest();
    const limit = Math.min(input.pageSize || 20, 64);
    let after = '';
    if (input.pageToken !== '') {
      try {
        const cursor = decodePageToken(input.pageToken, {});
        if (typeof cursor !== 'string' || !/^[0-9a-f-]{36}$/.test(cursor)) badRequest();
        after = cursor;
      } catch (error) {
        if (error instanceof PageTokenError) badRequest();
        throw error;
      }
    }
    const rows = context.store.clients(after, limit + 1);
    const page = rows.slice(0, limit);
    return Promise.resolve(
      create(ListClientsResponseSchema, {
        clients: page.map((row) => clientMessage(row)),
        nextPageToken: rows.length > limit ? encodePageToken(page[page.length - 1]?.id ?? '', {}) : '',
      }),
    );
  },
  createClient: async (input, context) => {
    const value = input.client;
    if (value === undefined) badRequest();
    const label = value.label.trim();
    if (
      !formatMatches(ClientSchema.file, 'Label', label) ||
      Array.from(label).some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
    )
      badRequest();
    const clientNamespace = namespace(value.namespace);
    const access = value.access;
    if (access !== Client_Access.READ_ONLY && access !== Client_Access.READ_WRITE && access !== Client_Access.APPEND)
      badRequest();
    // Only an append key has update patterns (access.ts).
    const patterns = patternList(Array.isArray(value.updateKeys) ? value.updateKeys : []);
    if (patterns === null || (access !== Client_Access.APPEND && patterns.length > 0)) badRequest();
    const updateKeysText = JSON.stringify(patterns);
    const same = (row: ClientRow) =>
      row.label === label &&
      row.namespace === clientNamespace &&
      row.access === access &&
      JSON.stringify(updateKeys(row)) === updateKeysText;
    const existing = context.store.client(input.requestId);
    if (existing !== null) {
      if (existing.revoked !== 0) throw failure(Code.NOT_FOUND, 'NOT_FOUND');
      if (!same(existing)) badRequest();
      return clientMessage(existing);
    }
    const apiKey = 'sto_' + randomText();
    const row: ClientRow = {
      id: input.requestId,
      label,
      namespace: clientNamespace,
      access,
      token_sha256: await digest(apiKey),
      create_time: Date.now(),
      revoked: 0,
      last_use_time: 0,
      update_keys: updateKeysText,
    };
    // No await separates the second replay check and insert in this object.
    const repeated = context.store.client(input.requestId);
    if (repeated !== null) {
      if (repeated.revoked !== 0 || !same(repeated)) badRequest();
      return clientMessage(repeated);
    }
    context.store.addClient(row);
    return clientMessage(row, apiKey);
  },
  deleteClient: (input, context) => {
    const id = clientId(input.name);
    const existing = context.store.client(id);
    if (existing === null || existing.revoked !== 0) throw failure(Code.NOT_FOUND, 'NOT_FOUND');
    context.store.revokeClient(id);
    return Promise.resolve(create(EmptySchema));
  },
  connectDropbox: async (input, context) => {
    if (input.name !== 'dropbox') badRequest();
    return create(ConnectDropboxResponseSchema, {
      authorizeUrl: await context.dropbox.connect(input.appKey, context.redirectUri),
    });
  },
  disconnectDropbox: async (input, context) => {
    if (input.name !== 'dropbox') badRequest();
    await context.dropbox.disconnect();
    return create(DisconnectDropboxResponseSchema);
  },
  startObjectScan: async (input, context) => {
    if (input.name !== 'objectScan') badRequest();
    return scanMessage(await context.beginScan());
  },
  updateQuota: (input, context) => {
    const quota = input.quota;
    if (quota === undefined || (quota.name !== '' && quota.name !== 'quota')) badRequest();
    maskNames(input.updateMask, 'limit_bytes');
    context.quota.setLimit(quota.limitBytes);
    return Promise.resolve(quotaMessage(context.quota));
  },
  updateNamespace: (input, context) => {
    const value = input.namespace;
    if (value === undefined || !value.name.startsWith('namespaces/')) badRequest();
    const name = namespace(value.name.slice('namespaces/'.length));
    if (maskNames(input.updateMask, 'tier', 'cleanup_enabled') === 'cleanup_enabled') {
      return Promise.resolve(namespaceMessage(context.quota.setCleanup(name, value.cleanupEnabled)));
    }
    const tier = TIERS.name(value.tier);
    if (tier !== 'a' && tier !== 'b') badRequest();
    return Promise.resolve(namespaceMessage(context.quota.setTier(name, tier satisfies Tier)));
  },
  listNamespaceDays: (input, context) => {
    if (input.pageSize < 0 || input.pageToken !== '' || !input.parent.startsWith('namespaces/')) badRequest();
    const name = namespace(input.parent.slice('namespaces/'.length));
    const limit = Math.min(input.pageSize || 90, MAX_LISTED_DAYS);
    const first = utcDay(Date.now() - (limit - 1) * DAY_MS);
    const days = dayMessages(context.quota.days(first, name), context.writes.days(first, name));
    return Promise.resolve(create(ListNamespaceDaysResponseSchema, { namespaceDays: days.reverse().slice(0, limit) }));
  },
};

/** BackupService (common.backup.v1): the object's own backup, and the restore of one into this store. */
export const backupHandlers: ServiceHandlers<typeof BackupService.method, OwnerContext> = {
  getBackupStatus: (input, context) => {
    if (input.name !== 'backupStatus') badRequest();
    return Promise.resolve(backupStatusMessage(context));
  },
  restoreBackup: async (input, context) => {
    if (input.name !== 'backupStatus') badRequest();
    const started = await context.restoreBackup(input.backup);
    if (!started.ok) {
      const { code, reason } = RESTORE_REFUSALS[started.code];
      throw failure(code, reason);
    }
    return backupStatusMessage(context);
  },
};
