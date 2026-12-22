/**
 * Bindings, vars and secrets of the Worker "home" (../wrangler.toml, docs/design.md §2). The apps are
 * reached only through their `Ops` entrypoints (contracts/ops-v1), typed by the generated services of
 * proto/ops/v1 that each one implements; nothing here imports app code.
 */
import type { BackupObjects } from '@ziyixi/backup-copy';
import type { AssistantRecordsService } from '@ziyixi/proto/assistant/records/v1/records_service_wire';
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import type * as ops from '@ziyixi/proto/ops/v1/ops_wire';
import type { TracesQueryService } from '@ziyixi/proto/traces/query/v1/traces_query_service_wire';
import type { WebsiteSyncService } from '@ziyixi/proto/website/sync/v1/sync_wire';
import type { OpsBinding } from './api-types.ts';
import type { OpsPolicySecrets } from './ops-policy.ts';
import type { PrivateCatalogSecrets } from './private-catalog.ts';
import type { HomeState } from './state.ts';

/** Mail Hero's Ops entrypoint also answers ops.catalog.v1 (capability `op_catalog`; op-catalog-client.ts). */
export interface MailHeroOpsEntrypoint
  extends Rpc.WorkerEntrypointBranded, ops.OpsService, ops.CanaryProducerService, catalog.OpCatalogService {}
/** Todofy's Ops entrypoint also answers ops.catalog.v1 (capability `op_catalog`; op-catalog-client.ts). */
export interface TodofyOpsEntrypoint
  extends Rpc.WorkerEntrypointBranded, ops.OpsService, ops.CanaryConsumerService, catalog.OpCatalogService {}
export interface WatchOpsEntrypoint extends Rpc.WorkerEntrypointBranded, ops.OpsService {}
/** Tasks' Ops entrypoint also answers ops.catalog.v1 (capability `op_catalog`; op-catalog-client.ts). */
export interface TasksOpsEntrypoint extends Rpc.WorkerEntrypointBranded, ops.OpsService, catalog.OpCatalogService {}
/** Watch's Ops entrypoint also answers ops.catalog.v1 (capability `op_catalog`; op-catalog-client.ts). */
export interface WatchCatalogOpsEntrypoint
  extends Rpc.WorkerEntrypointBranded, ops.OpsService, catalog.OpCatalogService {}
/** Model Router's Ops entrypoint also answers ops.catalog.v1 (capability `op_catalog`; op-catalog-client.ts). */
export interface ModelRouterOpsEntrypoint
  extends Rpc.WorkerEntrypointBranded, ops.OpsService, catalog.OpCatalogService {}
/** recall's Ops entrypoint also answers ops.catalog.v1 (capability `op_catalog`; op-catalog-client.ts). */
export interface RecallOpsEntrypoint extends Rpc.WorkerEntrypointBranded, ops.OpsService, catalog.OpCatalogService {}
/** mailsort's Ops entrypoint also answers ops.catalog.v1 (capability `op_catalog`; op-catalog-client.ts). */
export interface MailsortOpsEntrypoint extends Rpc.WorkerEntrypointBranded, ops.OpsService, catalog.OpCatalogService {}
/** Personal MCP's Ops entrypoint also answers ops.catalog.v1 (capability `op_catalog`; op-catalog-client.ts). */
export interface PersonalMcpOpsEntrypoint
  extends Rpc.WorkerEntrypointBranded, ops.OpsService, catalog.OpCatalogService {}
/** The links app's Ops entrypoint also answers ops.catalog.v1 (capability `op_catalog`; op-catalog-client.ts). */
export interface LinksOpsEntrypoint extends Rpc.WorkerEntrypointBranded, ops.OpsService, catalog.OpCatalogService {}
/** Storage's Ops entrypoint also answers ops.catalog.v1 (capability `op_catalog`; op-catalog-client.ts). */
export interface StorageOpsEntrypoint extends Rpc.WorkerEntrypointBranded, ops.OpsService, catalog.OpCatalogService {}
export interface WebsiteSyncEntrypoint extends Rpc.WorkerEntrypointBranded, WebsiteSyncService {}
export interface AssistantRecordsEntrypoint extends Rpc.WorkerEntrypointBranded, AssistantRecordsService {}
export interface TracesEntrypoint extends Rpc.WorkerEntrypointBranded, TracesQueryService {}

/**
 * The optional private registration and desired configuration arrive as the secrets PRIVATE_CATALOG and
 * PRIVATE_CATALOG_01 to PRIVATE_CATALOG_07 (private-catalog.ts PrivateCatalogSecrets), never exposed anonymously.
 * The ops agent's policy arrives as the secrets OPS_POLICY_00 to OPS_POLICY_23 (ops-policy.ts OpsPolicySecrets), the
 * private generator's compiled text in parts, injected by the release, until DB holds a later one (settings.ts); never
 * logged, served or sent. Without a valid one the agent is off and the owner's commands read-only.
 */
/**
 * Every ops_v1 entry's binding (api-types.ts OpsBinding, generated from the app.toml files) as a plain Ops entrypoint:
 * a new app's binding is typed without an edit here; Env names a richer entrypoint for the apps that have one.
 */
type OpsBindings = { readonly [Binding in OpsBinding]?: Service<WatchOpsEntrypoint> };

export interface Env extends OpsPolicySecrets, PrivateCatalogSecrets, OpsBindings {
  readonly MAIL_HERO: Service<MailHeroOpsEntrypoint>;
  readonly TODOFY: Service<TodofyOpsEntrypoint>;
  readonly WATCH: Service<WatchCatalogOpsEntrypoint>;
  readonly FLEET: Service<WatchOpsEntrypoint>;
  /** The website relay's Ops entrypoint: status() (the sync signals). */
  readonly NOTION_PUBLISH: Service<WatchOpsEntrypoint>;
  /** The relay's WebsiteSync entrypoint: the sync evidence each status poll reads, and the owner's sync requests. */
  readonly WEBSITE_SYNC: Service<WebsiteSyncEntrypoint>;
  /** mailsort's Ops entrypoint: status(), setGuard() and its operation runs (counts and codes of the Gmail sorting). */
  readonly MAILSORT: Service<MailsortOpsEntrypoint>;
  /**
   * recall's Ops entrypoint: status() (counts and codes of the browsing record) and its operation runs
   * (archive_sync_now); its setGuard always refuses.
   */
  readonly RECALL: Service<RecallOpsEntrypoint>;
  /** Native Tasks health and its operation runs (backup_now); no user content and no operational guard. */
  readonly TASKS: Service<TasksOpsEntrypoint>;
  /**
   * Personal MCP connection and delivery observations and its operation runs (backup_now); no owner or
   * business-content API.
   */
  readonly PERSONAL_MCP: Service<PersonalMcpOpsEntrypoint>;
  /**
   * Personal MCP's AssistantRecords entrypoint: the assistant's schedule registry and the owner's agreements, read for
   * their two pages alone (assistant-records.ts). Absent in tests without it: the pages say it is unavailable.
   */
  readonly ASSISTANT_RECORDS?: Service<AssistantRecordsEntrypoint>;
  /**
   * The trace store's TracesApi entrypoint: what the services ran, read for the page 请求 alone (requests.ts); names,
   * times and states only. Absent in tests without it: the page says it is unavailable.
   */
  readonly TRACES?: Service<TracesEntrypoint>;
  /** Unified inference health and its operation runs (backup_now); no prompts, results or guard capability. */
  readonly MODEL_ROUTER?: Service<ModelRouterOpsEntrypoint>;
  /**
   * The links app's Ops entrypoint: its database, its daily backup and its operation runs (backup_now); no link
   * content and no guard.
   */
  readonly LINKS: Service<LinksOpsEntrypoint>;
  /**
   * Storage's Ops entrypoint: StorageState's quota, provider, scan and backup facts and its operation runs (scan_sizes,
   * and the manifest cleanup only from Home); no object content and no guard.
   */
  readonly STORAGE: Service<StorageOpsEntrypoint>;
  /** The Newsletter console's Ops entrypoint: its own availability only (the engine is Fleet's NEWSLETTER); no guard. */
  readonly NEWSLETTER_CONSOLE: Service<WatchOpsEntrypoint>;
  readonly HOME: DurableObjectNamespace<HomeState>;
  /** The settings pushed without a release (settings.ts); absent in tests without a database: the release's hold. */
  readonly DB?: D1Database;
  /**
   * HomeState's own daily backup (backup.ts, docs/backup.md), which a restore also reads; only HomeState's Alarm and
   * the owner's restore call use it. Absent in tests without a bucket: no backup runs.
   */
  readonly HOME_BACKUPS?: R2Bucket;
  /**
   * Storage's BackupObjects, props {app: home, namespace: home-copies}: the second copy of HomeState's newest backup
   * (second-copy.ts); only HomeState's Alarm calls it. Absent in tests without it: nothing is copied.
   */
  readonly BACKUP_COPIES?: BackupObjects;
  readonly ASSETS: Fetcher;

  // vars (committed in ../wrangler.toml; BUILD_SHA, CANARY_ENABLED, PASSKEY_REGISTRATION_UNTIL and PASSKEY_RECOVERY
  // added at deploy by deploy/deploy-vars.mjs)
  /** The dashboard's own host, e.g. home.ziyixi.science: the CSRF Origin. */
  readonly PUBLIC_HOST: string;
  readonly ACCESS_ISSUER: string;
  readonly ACCESS_AUDIENCE: string;
  /** Cloudflare account tag for the GraphQL Analytics query. */
  readonly ACCOUNT_ID: string;
  /** `owner/name` of this repository, whose workflows' runs on main Home reads (github-actions.ts). */
  readonly GITHUB_REPOSITORY?: string;
  /** `https://` and the VPS runtime host: the deployment daemon's operations method (platform-ops-client.ts). */
  readonly PLATFORM_OPS_ORIGIN?: string;
  /** UTC hour (0-23) of the daily canary; default 16. */
  readonly CANARY_UTC_HOUR?: string;
  /**
   * `true` (default when unset) or `false`: whether canary runs may start (scheduled and manual). A run
   * already in progress is still polled to its end. Any other value counts as `false`.
   */
  readonly CANARY_ENABLED?: string;
  /**
   * When the passkey registration window closes (passkeys.ts passkeyRegistrationUntil): an RFC 3339 UTC instant, or
   * `closed` (the GitHub variable DASHBOARD_PASSKEY_REGISTRATION_UNTIL, added at deploy by deploy/deploy-vars.mjs).
   */
  readonly PASSKEY_REGISTRATION_UNTIL?: string;
  /**
   * `reset` or `off` (passkeys.ts passkeyRecovery): `reset` lets a registration in the window go without a registered
   * passkey's proof (the GitHub variable DASHBOARD_PASSKEY_RECOVERY, added at deploy by deploy/deploy-vars.mjs).
   */
  readonly PASSKEY_RECOVERY?: string;
  readonly BUILD_SHA?: string;

  // secrets
  readonly ACCESS_OWNER?: string;
  readonly ACCESS_OWNER_ALIASES?: string;
  /**
   * Used only for POST https://api.cloudflare.com/client/v4/graphql (usage.ts) and the drift check's
   * read-only GETs under the same API (drift.ts); never logged or sent elsewhere.
   */
  readonly CF_ANALYTICS_TOKEN?: string;
  /**
   * Optional read-only GitHub token (Actions read and public Contents read on GITHUB_REPOSITORY), sent only with
   * github-actions.ts's GETs of allowlisted workflows and post-merge fix commit scope verification at api.github.com;
   * never logged, served or sent elsewhere. Without it nothing is read.
   */
  readonly GITHUB_ACTIONS_TOKEN?: string;
  /**
   * Optional 64-hex RFC 8032 Ed25519 signing seed (GitHub environment secret DASHBOARD_OPS_FIX_GRANT_KEY): signs
   * `Ops-Fix-Grant` commit trailers issued by `ops_fix_list` (guardrails/fix-grant.ts), verified in CI with the
   * matching public key variable `OPS_FIX_GRANT_PUBLIC_KEY`. Never logged or served.
   */
  readonly OPS_FIX_GRANT_KEY?: string;
  /**
   * Retired with the fallback mail (docs/design.md §5.6): declared so a release accepts the Worker's existing values;
   * nothing reads them and Home sends no mail.
   */
  readonly ALERT_MAIL_API_KEY?: string;
  readonly ALERT_MAIL_FROM?: string;
  /**
   * Optional: the deployment daemon's operations bearer and Home's service token for the operations path's Access
   * application (infra/platform.tf), sent only with platform-ops-client.ts's requests to PLATFORM_OPS_ORIGIN under
   * /api/ops/v1/; never logged, stored or sent elsewhere. Without all three the client is not configured and sends
   * nothing.
   */
  readonly PLATFORM_OPS_TOKEN?: string;
  readonly PLATFORM_OPS_ACCESS_CLIENT_ID?: string;
  readonly PLATFORM_OPS_ACCESS_CLIENT_SECRET?: string;
  /**
   * Optional: the owner's offline copy's fingerprints (vault-copy.ts), a JSON array of 16-hex-digit fingerprints that
   * only the owner's machine writes; no name, no value. Without it the apps' credentials are not compared.
   */
  readonly VAULT_FINGERPRINTS?: string;

  // local development and the workerd tests only (.dev.vars, test/runtime); never in the production config
  readonly DEV_AUTH_BYPASS?: string;
  /**
   * An RFC 3339 UTC instant (`2026-10-01T12:00:00Z`) that a request signed in by the loopback dev bypass
   * takes as now (config.ts devNow). Requests Access verified, and cron ticks, never read it.
   */
  readonly DEV_NOW?: string;
}
