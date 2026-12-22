import type { BackupObjects } from '@ziyixi/backup-copy';
import type { SubscriptionStore } from './store.ts';
import type { ContentToolEnv } from './content.ts';
import type { GraphToolEnv } from './graph.ts';
import type { GraphReviewToolEnv } from './graph-review.ts';
import type { LedgerToolEnv } from './ledger.ts';
import type { NotesToolEnv } from './notes.ts';
import type { OpsAgentToolEnv } from './ops-agent-tools.ts';
import type { OpsOwnerToolEnv } from './ops-owner-tools.ts';
import type { WatchToolEnv } from './watch.ts';

/**
 * The one SubscriptionStore object that serves the app. A restore fills an empty store, so after losing this one's data
 * a release points the app at a new name (docs/backup.md); the old object then goes quiet but keeps its data.
 */
export const STORE_OBJECT = 'owner';

export interface Env
  extends
    ContentToolEnv,
    NotesToolEnv,
    GraphToolEnv,
    GraphReviewToolEnv,
    LedgerToolEnv,
    WatchToolEnv,
    OpsAgentToolEnv,
    OpsOwnerToolEnv {
  SUBSCRIPTIONS: DurableObjectNamespace<SubscriptionStore>;
  /** The daily backup's private bucket (backup.ts), which a restore also reads; without it there is no backup. */
  BACKUPS?: R2Bucket;
  /**
   * Storage's BackupObjects, props {app: personal-mcp, namespace: personal-mcp-copies}: the second copy of the newest
   * backup (second-copy.ts); without it there is none.
   */
  BACKUP_COPIES?: BackupObjects;
  PUBLIC_HOST: string;
  ACCESS_ISSUER: string;
  ACCESS_AUDIENCE?: string;
  ACCESS_OWNER?: string;
  ACCESS_OWNER_ALIASES?: string;
  /**
   * The two operations connections (connections.ts): each one's host and its own Access application's audience, which a
   * token must name exactly. While an audience is empty (not yet recorded) its connection refuses every request.
   */
  OPS_HOST?: string;
  OPS_ACCESS_AUDIENCE?: string;
  OPS_OWNER_HOST?: string;
  OPS_OWNER_ACCESS_AUDIENCE?: string;
  /** The Access service tokens (comma-separated client IDs) the agent's connection accepts beside the owner; a secret. */
  OPS_ACCESS_SERVICE_TOKENS?: string;
  /**
   * The Access service tokens (comma-separated client IDs) allowed on the main host for narrow unattended maintenance
   * runs (`run_report`, `inbox_*`, `graph_review_*`, `cloud_status` / `cloud_app_status` only); a secret.
   */
  AUTOMATION_ACCESS_SERVICE_TOKENS?: string;
  BUILD_SHA?: string;
  CALLBACK_HOSTS: string;
  /**
   * "true" freezes the ChatGPT push path (docs/connection.md "Subscription behavior"): `events/list` is empty and
   * `events/subscribe` refuses with reason `events_frozen`; unsubscribing, the tools and existing state are unchanged.
   */
  EVENTS_FROZEN?: string;
  DEV_AUTH_BYPASS?: string;
}
