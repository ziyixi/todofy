/**
 * The owner surface (docs/design.md §6, docs/design-v2.md §5), an owner service of the framework (@ziyixi/worker-kit
 * owner-service): GET /health, the Access login on every other path, the API under /api/v1/ and the UI's static files,
 * with the private headers on every answer and one log line for each refusal.
 *
 * The API is DashboardUiService (proto/dashboard/ui/v1) and Home's own backup, common.backup.v1's BackupService, with
 * the handlers and the reasons of api.ts. A failed dependency (HomeState, Access's keys) is UNAVAILABLE, which the UI
 * may repeat; anything else unexpected is a bug, INTERNAL. This handler never decodes a view: HomeState serializes each
 * one once (api.ts).
 */
import { BackupService } from '@ziyixi/proto/common/backup/v1/backup_service_pb';
import { DashboardUiService } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_pb';
import { Code, RpcError } from '@ziyixi/proto/rpc-status';
import { shellAssets } from '@ziyixi/ui-shell/inject';
import { objectApi, ownerApi, ownerService, type ApiHooks } from '@ziyixi/worker-kit/owner-service';
import { backupHandlers, handlers, REASONS } from './api.ts';
import type { Env } from './env.ts';
import { homeCatalog, joinPrivateCatalog, PRIVATE_CATALOG_ERROR } from './private-catalog.ts';
import { ownShellApps } from './shell-apps.ts';

/**
 * The largest request body: 1 KiB until the passkey ceremonies, whose answers are base64url bytes within passkeys.ts'
 * bounds (FinishPasskeyRegistration at most about 1.8 KiB).
 */
export const MAX_BODY_BYTES = 2048;
/** ErrorInfo.domain: the API's name (DashboardUiService's default_host), whatever host serves it. */
export const API_DOMAIN = 'home.ziyixi.science';

const CATALOG_INVALID = {
  code: Code.FAILED_PRECONDITION,
  message: 'private service catalog configuration is invalid; check PRIVATE_CATALOG',
  zh: '私人服务清单配置无效，请检查 PRIVATE_CATALOG',
};

const HOOKS: ApiHooks<Env> = {
  /** No answer from half a registry: an invalid private registration refuses every call, and says so. */
  ready: ({ env }) => {
    try {
      homeCatalog(joinPrivateCatalog(env));
    } catch {
      throw new RpcError(CATALOG_INVALID.code, PRIVATE_CATALOG_ERROR, CATALOG_INVALID.message);
    }
  },
};

const API = {
  domain: API_DOMAIN,
  maxBodyBytes: MAX_BODY_BYTES,
  reasons: { ...REASONS, [PRIVATE_CATALOG_ERROR]: CATALOG_INVALID },
};
const SERVICES = [ownerApi(BackupService, backupHandlers, HOOKS), ownerApi(DashboardUiService, handlers, HOOKS)];

/** The pages' API for another Worker of the account, whose binding has said what it opens (index.ts HomeUiApi). */
export const answerApi = objectApi<Env>(API, ...SERVICES);

export const { fetch: handleRequest } = ownerService<Env>({
  ...API,
  app: 'home',
  api: SERVICES,
  // The page carries the private apps' switcher rows (shell-apps.ts), as every owner app's page does.
  pages: (env) => shellAssets(env.ASSETS, ownShellApps(env)),
});
