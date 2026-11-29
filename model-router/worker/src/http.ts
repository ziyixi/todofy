/** Owner Access and machine Bearer checks run before model request bodies are read. */
import {
  createAccessVerifier,
  verifyCsrf,
  withPrivateHeaders,
  constantTimeEqual,
} from '@ziyixi/edge-auth';
import { statusBody } from '@ziyixi/proto/rpc-status';
import { Code, RpcError } from './errors.ts';
import { handlePrivateInference, pausedCall, PRIVATE_INFERENCE_APP, type RouterEngine } from './engine.ts';
import type { CallerPause } from './ops-catalog.ts';
import type { Env } from './types.ts';

const verifier = createAccessVerifier();
const machinePath =
  /^\/api\/model\/v1\/(models|generations:generate|embeddings:embed|conversations|conversations\/[0-9a-f-]+:close)$/;
export function errorResponse(error: RpcError): Response {
  const response = Response.json(statusBody(error, { domain: 'modelrouter.inference.v1' }), { status: error.httpStatus });
  for (const [name, value] of Object.entries(error.headers)) response.headers.set(name, value);
  return response;
}
/** How long an isolate keeps the engine's pause_background_callers answer for the private-app route. */
export const PAUSE_CACHE_MS = 30_000;
let pauseCache: { readonly pause: CallerPause | null; readonly at: number } | null = null;
/** pause_background_callers' pause, from the engine (one RPC per PAUSE_CACHE_MS); an engine that fails answers none. */
async function privatePause(env: Env): Promise<CallerPause | null> {
  const now = Date.now();
  if (pauseCache === null || now - pauseCache.at >= PAUSE_CACHE_MS) {
    let pause: CallerPause | null = null;
    try {
      const engine = env.ENGINE.get(env.ENGINE.idFromName('router-v1')) as DurableObjectStub<RouterEngine>;
      pause = await engine.callerPause();
    } catch {
      // The engine's own route is unaffected; a stateless call goes on rather than fail on the read.
    }
    pauseCache = { pause, at: now };
  }
  return pauseCache.pause !== null && pauseCache.pause.until > now ? pauseCache.pause : null;
}
export async function forward(request: Request, env: Env, app: string, owner = false): Promise<Response> {
  const path = new URL(request.url).pathname;
  if (env.MAINTENANCE_MODE === 'true' && request.method === 'POST' && !path.endsWith(':close') && machinePath.test(path))
    return withPrivateHeaders(
      errorResponse(new RpcError(Code.UNAVAILABLE, 'MODEL_MAINTENANCE', 'Model Router is temporarily under maintenance.')),
    );
  if (app === PRIVATE_INFERENCE_APP) {
    // pause_background_callers holds this stateless route too, read from the engine at most every PAUSE_CACHE_MS.
    const held = pausedCall(request, app, await privatePause(env));
    if (held) return withPrivateHeaders(errorResponse(held));
    return handlePrivateInference(request, env);
  }
  const headers = new Headers(request.headers);
  headers.set('x-router-app', app);
  headers.set('x-router-owner', String(owner));
  const stub = env.ENGINE.get(env.ENGINE.idFromName('router-v1'));
  return stub.fetch(new Request(request, { headers }));
}
async function handle(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === '/health' && request.method === 'GET')
    return Response.json({ service: 'model-router', status: 'ok', build: env.BUILD_SHA ?? 'dev' });
  const bearer = request.headers.get('authorization')?.match(/^Bearer (.+)$/)?.[1];
  if (bearer && machinePath.test(url.pathname)) {
    const key = env.MODEL_ROUTER_NEWSLETTER_TOKEN;
    if (!key || !constantTimeEqual(bearer, key))
      throw new RpcError(Code.UNAUTHENTICATED, 'MODEL_AUTH', 'Invalid model client token.');
    return forward(request, env, 'newsletter');
  }
  const auth = await verifier.verify(request, {
    issuer: env.ACCESS_ISSUER,
    audience: env.ACCESS_AUDIENCE,
    owner: env.ACCESS_OWNER,
    aliases: env.ACCESS_OWNER_ALIASES,
    emailMatch: 'case-insensitive',
    nbfLeewaySeconds: 60,
    tokenSource: { emptyHeader: 'use-cookie', cookie: 'last' },
    jwks: { ttlMs: 600000, refreshCooldownMs: 60000 },
    devBypass: {
      enabled: env.DEV_AUTH_BYPASS === 'true',
      hosts: 'loopback-http',
      principal: env.ACCESS_OWNER ?? 'owner',
      whenNotLocal: 'refuse',
    },
  });
  if (!auth.ok)
    throw new RpcError(
      auth.failure === 'keys_unavailable' ? Code.UNAVAILABLE : Code.UNAUTHENTICATED,
      'OWNER_AUTH_REQUIRED',
      'Sign in to open Model Router.',
    );
  if (url.pathname.startsWith('/api/model/v1/')) {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method)) {
      const origins = [`https://${env.PUBLIC_HOST}`];
      if (auth.bypassed) origins.push(url.origin);
      if (!(await verifyCsrf(request, { allowedOrigins: origins })).ok)
        throw new RpcError(Code.PERMISSION_DENIED, 'CSRF_FAILED', 'Refresh the page and retry.');
    }
    return forward(request, env, 'console', true);
  }
  if (url.pathname.startsWith('/api/')) return new Response(null, { status: 404 });
  if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405 });
  return env.ASSETS.fetch(request);
}
export async function handleRequest(request: Request, env: Env): Promise<Response> {
  try {
    return withPrivateHeaders(await handle(request, env));
  } catch (error) {
    const rpc =
      error instanceof RpcError
        ? error
        : new RpcError(Code.INTERNAL, 'INTERNAL', 'The request could not be completed.');
    return withPrivateHeaders(errorResponse(rpc));
  }
}
