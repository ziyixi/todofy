/**
 * BackupObjects (README "BackupObjects"): a named WorkerEntrypoint for apps in the same Cloudflare account that keep a
 * second copy of their backups in Dropbox through a service binding instead of an application key. The namespace comes
 * from the binding's props, `{ app, namespace }`, and only when Storage's own allowlist (the deployment variable
 * BACKUP_OBJECT_CALLERS, a JSON object of app name to namespace, one namespace per app) names exactly that pair: an app
 * can neither choose another namespace nor reach one it was not given. No argument can change the namespace.
 *
 * It creates objects (create-only, a streamed body of at most 32 MiB whose length and Dropbox content hash Storage and
 * Dropbox both check), reads one object's metadata, lists a prefix and reads an object back (a restore on a new account,
 * whose own bucket is empty, fetches its copy: only what the app itself wrote); there is no replacement and no delete.
 * A namespace under rolling retention (BACKUP_ROLLING_RETENTION) whose plan Storage does not write itself
 * (copy-retention.ts: every one but Mail Hero's) may also `retire`: start the manifest cleanup of a deletion manifest
 * it wrote, with no approval per run; the cleanup checks it like any other, and its objects wait the grace period in
 * the trash (README "Manifest cleanup"). Its writes count in the namespace's quota total and are refused at the quota
 * like any write into a tier-B namespace. A refusal rejects with the Storage reason of the HTTP routes (QUOTA_EXCEEDED, REVISION_CONFLICT, ...), or
 * CALLER_NOT_ALLOWED; answers are storage.objects.v1 wire JSON written by the codec.
 */
import { WorkerEntrypoint } from 'cloudflare:workers';
import { callerNamespace, callers, type CallerProps } from './backup-callers.ts';
import { STATE_NAME, type Env } from './env.ts';
import type { StorageState } from './state.ts';

/** A storage.objects.v1 message as wire JSON (ObjectMetadata, ListObjectsResponse). */
export type WireObject = Record<string, unknown>;
/** Rejects with a Storage reason only: StorageState's (state.ts sends only reasons), else INTERNAL. */
async function reasoned<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    // eslint-disable-next-line preserve-caught-error -- only a Storage reason crosses the binding, never the cause
    throw new Error(error instanceof Error && /^[A-Z][A-Z_]{0,47}$/.test(error.message) ? error.message : 'INTERNAL');
  }
}

export class BackupObjects extends WorkerEntrypoint<Env, CallerProps> {
  private namespace(): string {
    const namespace = callerNamespace(callers(this.env.BACKUP_OBJECT_CALLERS), this.ctx.props);
    if (namespace === null) throw new Error('CALLER_NOT_ALLOWED');
    return namespace;
  }

  private state(): DurableObjectStub<StorageState> {
    const namespace = this.env.STORAGE as DurableObjectNamespace<StorageState>;
    return namespace.get(namespace.idFromName(STATE_NAME));
  }

  /** Creates `key` from `body`: exactly `sizeBytes` bytes whose Dropbox content hash is `contentHash`. */
  create(key: string, sizeBytes: number, contentHash: string, body: ReadableStream<Uint8Array>): Promise<WireObject> {
    return reasoned(async () => {
      let namespace: string;
      try {
        namespace = this.namespace();
      } catch (error) {
        await body.cancel().catch(() => undefined);
        throw error;
      }
      return JSON.parse(
        await this.state().backupObjectCreate(namespace, key, sizeBytes, contentHash, body),
      ) as WireObject;
    });
  }

  /** `key`'s metadata, or null when it is absent. */
  stat(key: string): Promise<WireObject | null> {
    return reasoned(async () => {
      const answer = await this.state().backupObjectStat(this.namespace(), key);
      return answer === null ? null : (JSON.parse(answer) as WireObject);
    });
  }

  /** `key`'s metadata and content, or null when it is absent: the caller reads back what it copied. */
  get(key: string): Promise<{ metadata: WireObject; body: ReadableStream<Uint8Array> } | null> {
    return reasoned(async () => {
      const answer = await this.state().backupObjectGet(this.namespace(), key);
      return answer === null ? null : { metadata: JSON.parse(answer.metadata) as WireObject, body: answer.body };
    });
  }

  /**
   * Starts the cleanup of `.storage-cleanup/<manifestId>.json`, which the caller wrote; refused outside rolling retention
   * and where Storage writes the plan itself (RETENTION_NOT_ALLOWED), and while the owner's restore_trash keeps the
   * namespace's cleanup off (CLEANUP_PAUSED).
   */
  retire(manifestId: string): Promise<WireObject> {
    return reasoned(
      async () => JSON.parse(await this.state().backupObjectRetire(this.namespace(), manifestId)) as WireObject,
    );
  }

  /** Only a caller that plans its own rotation can read its last successful drill prefix. */
  provenBackup(): Promise<string | null> {
    return reasoned(async () => this.state().backupObjectProven(this.namespace()));
  }

  /** One listing page under `prefix`, with the continuation of the HTTP list route. */
  list(prefix: string, cursor: string, pageSize: number): Promise<WireObject> {
    return reasoned(
      async () =>
        JSON.parse(await this.state().backupObjectList(this.namespace(), prefix, cursor, pageSize)) as WireObject,
    );
  }
}
