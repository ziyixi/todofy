/**
 * The addresses programs call, outside the owner's login (infra/access.tf): each one answers to a program's key alone,
 * before anything of the page's (@ziyixi/worker-kit owner-service `machine`).
 *
 *   /call/<app>/<the page's own address>   a method of an app, as the app's page calls it, also one that is a file
 *   /openapi/<app>.json                    what the key opens of an app, as an OpenAPI document
 *   /directory                             what the key opens of every app
 *   /mcp                                   the same calls as tools of a coding agent (mcp.ts)
 */
import { toWire } from '@ziyixi/proto/wire-json';
import { DirectorySchema } from '@ziyixi/proto/api/ui/v1/program_pb';
import { PathTemplateError } from '@ziyixi/proto/http-path';
import { readCappedMessage } from '@ziyixi/proto/read-capped';
import { RpcError } from '@ziyixi/proto/rpc-status';
import type { RouteContext, Routed } from '@ziyixi/worker-kit';
import { PART_SHA256_HEADER } from '@ziyixi/worker-kit/file-parts';
import { perform, refuseCaller, type ProgramCall } from './call.ts';
import { appNamed, methodAt, type Found } from './catalog.ts';
import { directory } from './directory.ts';
import { apiState, type Env } from './env.ts';
import { refusalOf, type StoredGrant } from './grants.ts';
import { callerOf, type Caller } from './keys.ts';
import { CALL_BODY_BYTES, CALL_FILE_BYTES } from './limits.ts';
import { serveMcp } from './mcp.ts';
import { openApi } from './openapi.ts';
import { apiError } from './reasons.ts';

type Context = RouteContext<Env>;

const CALL = /^\/call\/([a-z0-9-]+)(\/.*)$/;
const OPENAPI = /^\/openapi\/([a-z0-9-]+)\.json$/;
const SHA256 = /^[0-9a-f]{64}$/;

async function callerIn({ request }: Context): Promise<Caller> {
  return (await callerOf(request)) ?? refuseCaller();
}

async function grantOf(context: Context): Promise<StoredGrant> {
  return (await apiState(context.env).grantOf(await callerIn(context))) ?? refuseCaller();
}

const notAllowed = (allow: string): RpcError => apiError('METHOD_NOT_ALLOWED', { httpStatus: 405, headers: { allow } });

const tooLong = (): RpcError => apiError('BAD_REQUEST', { httpStatus: 413 });

/** The file a call sends. It is not read here, and goes on to the app only once the call is let through. */
function fileIn({ body, headers }: Request): ProgramCall['body'] {
  const sha256 = headers.get(PART_SHA256_HEADER) ?? '';
  const bytes = Number(headers.get('content-length') ?? 0);
  if (body === null || !(bytes > 0) || !SHA256.test(sha256)) throw apiError('FILE_NOT_DESCRIBED');
  if (bytes > CALL_FILE_BYTES) throw tooLong();
  return { stream: body, bytes, sha256 };
}

async function messageIn(request: Request): Promise<ProgramCall['body']> {
  if (request.body === null) return null;
  const body = await readCappedMessage(request, CALL_BODY_BYTES);
  if (body === null) throw tooLong();
  return body;
}

/** The method a request calls, or why there is none. */
function methodOf(app: string, verb: string, path: string): Found | RpcError {
  try {
    const found = methodAt(app, verb, path);
    if (found === null) return apiError('NOT_FOUND');
    return 'allow' in found ? notAllowed(found.allow) : found;
  } catch (error) {
    // A name in the path that is no text: `%zz`.
    if (error instanceof PathTemplateError) return apiError('BAD_REQUEST');
    throw error;
  }
}

/** A method of an app. */
async function call(context: Context, app: string, path: string): Promise<Response> {
  const { request, env, url } = context;
  const caller = await callerIn(context);
  const found = methodOf(app, request.method, path);
  if (found instanceof RpcError) {
    // Only a program hears which addresses there are.
    await grantOf(context);
    throw found;
  }
  return perform(env, {
    ...found,
    caller,
    address: path + url.search,
    body: found.method.takesFile ? fileIn(request) : await messageIn(request),
    contentType: request.headers.get('content-type'),
    number: request.headers.get('idempotency-key'),
  });
}

async function describe(context: Context, id: string): Promise<Response> {
  const grant = await grantOf(context);
  const app = appNamed(id);
  if (app === undefined) throw apiError('NOT_FOUND');
  const methods = app.methods.filter((method) => refusalOf(grant, { app, method }) === null);
  if (methods.length === 0) throw apiError('NOT_GRANTED');
  return Response.json(openApi(app, methods, context.url.origin));
}

async function tools(context: Context): Promise<Response> {
  const caller = await callerIn(context);
  const grant = await grantOf(context);
  // An agent asks and is answered; there is no session to listen to or to end.
  if (context.request.method !== 'POST') throw notAllowed('POST');
  return serveMcp(context.env, { caller, grant, origin: context.url.origin }, context.request);
}

/** The answer to one of these addresses; undefined for any other. */
function answered(context: Context): Promise<Response> | undefined {
  const { pathname } = context.url;
  if (pathname === '/mcp') return tools(context);
  const [, app, path] = CALL.exec(pathname) ?? [];
  if (app !== undefined && path !== undefined) return call(context, app, path);
  const id = OPENAPI.exec(pathname)?.[1];
  if (id === undefined && pathname !== '/directory') return undefined;
  if (context.request.method !== 'GET') return Promise.reject(notAllowed('GET'));
  if (id !== undefined) return describe(context, id);
  return grantOf(context).then((grant) => Response.json(toWire(DirectorySchema, directory(grant))));
}

export async function programRoutes(context: Context): Promise<Routed | undefined> {
  try {
    const response = await answered(context);
    return response === undefined ? undefined : { response };
  } catch (error) {
    if (error instanceof RpcError) return context.fail(error);
    throw error;
  }
}
