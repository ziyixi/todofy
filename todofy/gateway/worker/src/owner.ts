/**
 * The owner's page and todofy.ui.v1 at PUBLIC_HOST, on the shared kit (@ziyixi/worker-kit owner-service, which checks
 * the login on every request, and Origin and CSRF of a change). Beside the proto it answers GET /task/<id>: a 302 to
 * that task in Tasks (TASKS_PUBLIC_URL), the link the page shows for a task.
 */
import type { FetchTarget, RouteContext, Routed } from '@ziyixi/worker-kit';
import type { ShapeOf } from '@ziyixi/proto/http-transcoder';
import { TodofyUiService } from '@ziyixi/proto/todofy/ui/v1/todofy_ui_service_pb';
import { shellAssets } from '@ziyixi/ui-shell/inject';
import { objectApi, ownerApi, ownerService } from '@ziyixi/worker-kit/owner-service';
import { flag, variable, type Env } from './env.ts';
import { API_DOMAIN, handlers, MAINTENANCE_RETRY_AFTER_S, REASONS, uiError } from './ui.ts';

/** A reconcile or a recompute is a few hundred bytes. */
const MAX_BODY_BYTES = 16 * 1024;
const TASK_PREFIX = '/task/';
/** A Tasks task ID (its imported Todoist IDs included). */
const TASK_ID = /^[A-Za-z0-9_-]{1,128}$/;

function taskLink({ env, url, head, request, fail, methodNotAllowed }: RouteContext<Env>): Promise<Routed | undefined> {
  if (!url.pathname.startsWith(TASK_PREFIX)) return Promise.resolve(undefined);
  const id = url.pathname.slice(TASK_PREFIX.length);
  const tasks = variable(env, 'TASKS_PUBLIC_URL').replace(/\/+$/, '');
  let answer: Routed;
  if (request.method !== 'GET' && !head) answer = methodNotAllowed('GET, HEAD');
  else if (!TASK_ID.test(id)) answer = fail(uiError('NOT_FOUND'));
  else if (tasks === '') answer = fail(uiError('NOT_CONFIGURED'));
  else answer = { response: new Response(null, { status: 302, headers: { location: `${tasks}/?task=${id}` } }) };
  return Promise.resolve(answer);
}

const API = { domain: API_DOMAIN, reasons: REASONS, maxBodyBytes: MAX_BODY_BYTES };
const UI = ownerApi<ShapeOf<typeof TodofyUiService>, Env>(TodofyUiService, handlers, {
  // TodofyCore refuses writes in maintenance too; the page shows MAINTENANCE until Retry-After.
  ready: ({ env, request }) => {
    if (flag(env, 'MAINTENANCE_MODE') && request.method !== 'GET' && request.method !== 'HEAD')
      throw uiError('MAINTENANCE', [], { 'retry-after': MAINTENANCE_RETRY_AFTER_S });
  },
});

/** The page's API for another Worker of the account, whose binding has said what it opens (index.ts TodofyUiApi). */
export const answerApi = objectApi<Env>(API, UI);

export const service = ownerService<Env>({
  ...API,
  app: 'todofy',
  api: UI,
  owner: taskLink,
  pages: (env): FetchTarget => shellAssets(env.ASSETS, env.SHELL),
});
