/** Bindings of the Worker "flows" (../../wrangler.toml), besides the variables every owner app has. */
import type { ModelBinding } from '@ziyixi/ai-kit';
import type { BackupObjects } from '@ziyixi/backup-copy';
import type { TaskInboxService } from '@ziyixi/proto/tasks/inbox/v1/task_inbox_wire';
import type { ShellAppsSource } from '@ziyixi/ui-shell/inject';
import type { OwnerServiceEnv } from '@ziyixi/worker-kit/owner-service';
import type { FlowsState } from './state.ts';

export interface TaskInboxEntrypoint extends Rpc.WorkerEntrypointBranded, TaskInboxService {}

export interface Env extends OwnerServiceEnv {
  /** The single SQLite-backed object "flows-v1": every flow state, run and step. */
  readonly FLOWS: DurableObjectNamespace<FlowsState>;
  /** The page's static files (web/dist). */
  readonly ASSETS: Fetcher;
  /** Home's ShellApps entrypoint for the shared app switcher. */
  readonly SHELL?: ShellAppsSource;
  /** The private bucket flows-backups for the daily backup. */
  readonly BACKUPS: R2Bucket;
  /** Storage's BackupObjects, props {app: flows, namespace: flows-copies}. */
  readonly BACKUP_COPIES?: BackupObjects;
  /** Books' private BooksApi binding, props {access: "read-write"}. */
  readonly BOOKS?: Fetcher;
  /** Watch's private WatchApi binding, props {access: "read"}. */
  readonly WATCH?: Fetcher;
  /** Tasks' create-only TaskInbox binding, props {source: "flows"}. */
  readonly TASKS?: TaskInboxEntrypoint;
  /** Model Router's Inference binding, props {app: "flows"}. */
  readonly MODEL_ROUTER?: ModelBinding;
}

export const flowsState = (env: Env): DurableObjectStub<FlowsState> => env.FLOWS.get(env.FLOWS.idFromName('flows-v1'));
