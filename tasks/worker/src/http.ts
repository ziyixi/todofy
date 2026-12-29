import { shellAssets } from '@ziyixi/ui-shell/inject';
import { STRICT_CSP, accessRelogin, withPrivateHeaders } from '@ziyixi/edge-auth';
import { HttpTranscoder } from '@ziyixi/proto/http-transcoder';
import { TasksUiService } from '@ziyixi/proto/tasks/ui/v1/tasks_ui_service_pb';
import { Code, RpcError } from '@ziyixi/proto/rpc-status';
import { authenticate, checkCsrf, isMacApp } from './auth.ts';
import { handlers, type ApiContext } from './api.ts';
import { checkRestored } from './gate.ts';
import { mailRequest } from './mail-proxy.ts';
import { remindersChanged } from './reminder-api.ts';
import type { Env } from './env.ts';
import { BUILD_HEADER, UNKNOWN_ROUTE } from '../../shared/build.ts';

export const api = new HttpTranscoder(TasksUiService, handlers, {
  domain: 'tasks.ziyixi.science',
  maxBodyBytes: 65536,
  // The Mac app reports itself (UpdateMacApp), which the owner's agent does not.
  ownProgram: (program, { env }) => isMacApp(program, env),
  async authorize(request, route, context) {
    if (context.methods !== null && !context.methods.has(route.method.name))
      throw new RpcError(Code.PERMISSION_DENIED, 'FORBIDDEN', 'This Tasks service operation is not permitted');
    if (!route.safe && !context.internal) await checkCsrf(request, context.env, context.bypassed);
    await checkRestored(context.env);
  },
});
/**
 * `build` is the Worker's BUILD_TREE (the code tree its web bundle is stamped with), or BUILD_SHA from a release
 * that predates it, once the owner is authenticated; else empty: nothing anonymous shows it.
 */
function secure(response: Response, build: string, cacheControl = 'private, no-store'): Response {
  const result = withPrivateHeaders(response, {
    csp: STRICT_CSP,
    cacheControl,
  });
  result.headers.set('x-robots-tag', 'noindex');
  if (build) result.headers.set(BUILD_HEADER, build);
  return result;
}
/** The writes that complete, reopen or change tasks: the Task methods, and CheckFocusStep. */
const TASK_WRITES = /^\/api\/tasks\/v1\/(?:tasks(?:$|[/:])|focusDays:checkStep$)/;
/** A task write may move a reminder: after the response, the jobs object reads the next one again. */
function afterTaskWrite(request: Request, response: Response | undefined, env: Env, ctx?: ExecutionContext): void {
  if (!ctx || request.method === 'GET' || request.method === 'HEAD' || !response?.ok) return;
  if (TASK_WRITES.test(new URL(request.url).pathname)) ctx.waitUntil(remindersChanged(env));
}
const rpcError = (error: unknown): RpcError =>
  error instanceof RpcError ? error : new RpcError(Code.INTERNAL, 'INTERNAL', 'Unexpected Tasks error');
/** Where an authenticated owner request goes: its id, the build it answers for and the Worker's execution context. */
interface OwnerRoute {
  requestId: string;
  build: string;
  ctx: ExecutionContext | undefined;
}
/** An authenticated owner request: Mail's proxy, the API, then the static assets. */
async function ownerRoute(request: Request, context: ApiContext, route: OwnerRoute): Promise<Response> {
  const { env } = context;
  const { requestId, build } = route;
  const path = new URL(request.url).pathname;
  if (path.startsWith('/api/mail/')) {
    if (request.method !== 'GET' && request.method !== 'HEAD') await checkCsrf(request, env, context.bypassed);
    return secure(await mailRequest(request, env, requestId), build);
  }
  if (path.startsWith('/api/')) {
    const result = await api.handle(request, context, requestId);
    afterTaskWrite(request, result?.response, env, route.ctx);
    return secure(
      result?.response ?? api.errorResponse(new RpcError(Code.NOT_FOUND, 'NOT_FOUND', UNKNOWN_ROUTE), requestId),
      build,
    );
  }
  if (request.method !== 'GET' && request.method !== 'HEAD')
    throw new RpcError(Code.UNIMPLEMENTED, 'METHOD_NOT_ALLOWED', 'Method not allowed', { httpStatus: 405 });
  const response = await shellAssets(env.ASSETS, env.SHELL).fetch(request);
  const immutable = response.status === 200 && /^\/assets\/[^/]+-[\w-]+\.(?:js|css)$/.test(path);
  return secure(response, build, immutable ? 'private, max-age=31536000, immutable' : 'private, no-store');
}
export async function ownerRequest(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  const requestId = crypto.randomUUID();
  let build = '';
  try {
    const auth = await authenticate(request, env);
    if (!auth.ok) {
      const tokenFailure = auth.failure === 'missing_token' || auth.failure === 'invalid_token';
      // A page load Access let through but this check refused: Access logs in again (edge-auth SPEC.md §5.6).
      const relogin = tokenFailure ? accessRelogin(request, auth, requestId) : null;
      if (relogin !== null) return secure(relogin, build);
      throw new RpcError(
        tokenFailure ? Code.UNAUTHENTICATED : Code.UNAVAILABLE,
        'UNAUTHORIZED',
        'A valid owner session is required',
      );
    }
    build = env.BUILD_TREE ?? env.BUILD_SHA ?? '';
    const context: ApiContext = {
      env,
      now: Date.now(),
      owner: auth.owner,
      bypassed: auth.bypassed,
      internal: false,
      methods: null,
    };
    return await ownerRoute(request, context, { requestId, build, ctx });
  } catch (error) {
    return secure(api.errorResponse(rpcError(error), requestId), build);
  }
}
/**
 * Only the named Worker service binding reaches this function. Public fetch always verifies Access. `methods`, when
 * given, names the only TasksUiService methods the binding may call; any other is PERMISSION_DENIED.
 */
export async function serviceRequest(
  request: Request,
  env: Env,
  ctx?: ExecutionContext,
  methods: ReadonlySet<string> | null = null,
): Promise<Response> {
  const requestId = crypto.randomUUID();
  const context: ApiContext = {
    env,
    now: Date.now(),
    owner: 'service-binding',
    bypassed: false,
    internal: true,
    methods,
  };
  // The Mail page's part of Todofy's API, for a binding that has all of the page's.
  if (methods === null && new URL(request.url).pathname.startsWith('/api/mail/'))
    return mailRequest(request, env, requestId).catch((error: unknown) =>
      api.errorResponse(rpcError(error), requestId),
    );
  const result = await api.handle(request, context, requestId);
  afterTaskWrite(request, result?.response, env, ctx);
  return result?.response ?? api.errorResponse(new RpcError(Code.NOT_FOUND, 'NOT_FOUND', UNKNOWN_ROUTE), requestId);
}
