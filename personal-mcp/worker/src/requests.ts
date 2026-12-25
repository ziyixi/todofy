/**
 * What a request to one of the connections says about itself before it is served, how a client older than MCP 2026-07-28
 * is served, and what is kept of the newest request that was refused. A client reports a refusal only as "cannot connect",
 * so `connection_status` has to say why; it keeps no argument, no URL and nothing of who asked but the name the client
 * gives itself and the host of the page it runs in.
 */
import {
  isLegacyRequest,
  type McpServer,
  WebStandardStreamableHTTPServerTransport,
} from '@modelcontextprotocol/server';
import { type Client, clientFrom, clientIn } from './assistants.ts';
import type { ConnectionRole } from './connections.ts';

/** One request's facts; each is null when the request does not state it, or states something it cannot be. */
export interface Asked {
  readonly client: Client | null;
  readonly method: string | null;
  readonly protocol: string | null;
  /** The host of the page that asks; `opaque` for a page without an address. */
  readonly origin: string | null;
  /** It is one request that wants an answer: no notification, answer or batch. */
  readonly single: boolean;
}
export type Refusal = {
  at: number;
  connection: ConnectionRole;
  http_status: number;
  rpc_code: number | null;
  method: string | null;
  protocol_version: string | null;
  client: string | null;
  origin_host: string | null;
};

const PROTOCOL = 'io.modelcontextprotocol/protocolVersion';
/** JSON-RPC's "method not found": a client asks what a server offers by trying, so this is an answer and no refusal. */
const METHOD_NOT_FOUND = -32601;

const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
const matching = (value: unknown, pattern: RegExp): string | null =>
  typeof value === 'string' && pattern.test(value) ? value : null;

/** The host of an Origin header. */
function hostOf(origin: string | null): string | null {
  if (origin === null) return null;
  const host = URL.canParse(origin) ? new URL(origin).hostname : '';
  return host === '' ? 'opaque' : host.slice(0, 80);
}

/** What is kept of a request from a page of another host: its host, and none of the words such a page may choose. */
export function askedByPage(request: { readonly headers: Pick<Headers, 'get'> }): Asked {
  return { client: null, method: null, protocol: null, origin: hostOf(request.headers.get('origin')), single: false };
}

/**
 * Reads a copy of the request. The 2026-07-28 protocol names client and version in every request's `_meta`; the ones
 * before it only in `initialize`, and the version after that in a header. Such a client's own version is followed by the
 * protocol's, so that the list of clients (assistants.ts) tells when a product went from one protocol to the other.
 */
export async function askedOf(request: {
  readonly method: string;
  readonly headers: Pick<Headers, 'get'>;
  json(): Promise<unknown>;
}): Promise<Asked> {
  const nothing = askedByPage(request);
  if (request.method !== 'POST') return nothing;
  let body: Record<string, unknown>;
  try {
    body = record(await request.json());
  } catch {
    return nothing;
  }
  const params = record(body.params);
  const first = body.method === 'initialize';
  const protocol = matching(
    record(params._meta)[PROTOCOL] ??
      (first ? params.protocolVersion : undefined) ??
      request.headers.get('mcp-protocol-version'),
    /^\d{4}-\d{2}-\d{2}$/,
  );
  const older = first ? clientFrom(params.clientInfo) : null;
  return {
    client:
      clientIn(params._meta) ??
      (older && { ...older, version: `${older.version} (MCP ${protocol ?? 'unknown'})`.trimStart() }),
    method: matching(body.method, /^[a-z][a-z/_]{0,39}$/i),
    protocol,
    origin: nothing.origin,
    single: typeof body.method === 'string' && body.id !== undefined,
  };
}

/** Whether this is a request of a client older than 2026-07-28 that can be served without a session. */
export async function isOlder(asked: Asked, request: Request): Promise<boolean> {
  return asked.single && (await isLegacyRequest(request));
}

/**
 * Serves one request of an older client with a server of its own. The answer is JSON and comes when the work is done, as
 * the newer protocol's does: an event stream would be under way before a tool has written, and the store could not hold
 * the answer back until the write is kept. A client that takes any answer at all can read it, whatever it lists.
 */
export async function serveOlder(request: Request, server: McpServer): Promise<Response> {
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  const headers = new Headers(request.headers);
  headers.set('accept', 'application/json, text/event-stream');
  await server.connect(transport);
  try {
    return await transport.handleRequest(new Request(request, { headers }));
  } finally {
    await server.close();
  }
}

/** What `connection_status` keeps of a refusal, or null when `response` is none. The caller can still read `response`. */
export async function refusalOf(
  asked: Asked,
  connection: ConnectionRole,
  response: Response,
  now: number,
): Promise<Refusal | null> {
  const connecting = asked.method === 'initialize';
  if (response.status < 400 && !connecting) return null;
  let code: unknown;
  try {
    code = record(record(await response.clone().json()).error).code;
  } catch {
    code = null;
  }
  // An older client learns with HTTP 200 that it cannot connect.
  if (response.status < 400 ? typeof code !== 'number' : code === METHOD_NOT_FOUND && !connecting) return null;
  return {
    at: now,
    connection,
    http_status: response.status,
    rpc_code: typeof code === 'number' ? code : null,
    method: asked.method,
    protocol_version: asked.protocol,
    client: asked.client?.name ?? null,
    origin_host: asked.origin,
  };
}
