/**
 * What a request to one of the connections says about itself before the SDK serves it, and what is kept of the newest one
 * the SDK refused. A client reports a refusal only as "cannot connect", so `connection_status` has to say why; it keeps
 * no argument, no URL and nothing of who asked but the name the client gives itself.
 */
import { type Client, clientFrom, clientIn } from './assistants.ts';
import type { ConnectionRole } from './connections.ts';

/** One request's facts; each is null when the request does not state it, or states something it cannot be. */
export interface Asked {
  readonly client: Client | null;
  readonly method: string | null;
  readonly protocol: string | null;
}
export type Refusal = {
  at: number;
  connection: ConnectionRole;
  http_status: number;
  rpc_code: number | null;
  method: string | null;
  protocol_version: string | null;
  client: string | null;
};

const PROTOCOL = 'io.modelcontextprotocol/protocolVersion';
/** JSON-RPC's "method not found": a client asks what a server offers by trying, so this is an answer and no refusal. */
const METHOD_NOT_FOUND = -32601;
const NOTHING: Asked = { client: null, method: null, protocol: null };

const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
const matching = (value: unknown, pattern: RegExp): string | null =>
  typeof value === 'string' && pattern.test(value) ? value : null;

/**
 * Reads a copy of the request. The 2026-07-28 protocol names client and version in every request's `_meta`; the ones
 * before it only in `initialize`, and the version after that in a header.
 */
export async function askedOf(request: {
  readonly method: string;
  readonly headers: Pick<Headers, 'get'>;
  json(): Promise<unknown>;
}): Promise<Asked> {
  if (request.method !== 'POST') return NOTHING;
  let body: Record<string, unknown>;
  try {
    body = record(await request.json());
  } catch {
    return NOTHING;
  }
  const params = record(body.params);
  const first = body.method === 'initialize';
  return {
    client: clientIn(params._meta) ?? (first ? clientFrom(params.clientInfo) : null),
    method: matching(body.method, /^[a-z][a-z/_]{0,39}$/i),
    protocol: matching(
      record(params._meta)[PROTOCOL] ??
        (first ? params.protocolVersion : undefined) ??
        request.headers.get('mcp-protocol-version'),
      /^\d{4}-\d{2}-\d{2}$/,
    ),
  };
}

/** What `connection_status` keeps of a refusal, or null when `response` is none. The caller can still read `response`. */
export async function refusalOf(
  asked: Asked,
  connection: ConnectionRole,
  response: Response,
  now: number,
): Promise<Refusal | null> {
  if (response.status < 400) return null;
  let code: unknown;
  try {
    code = record(record(await response.clone().json()).error).code;
  } catch {
    code = null;
  }
  if (code === METHOD_NOT_FOUND) return null;
  return {
    at: now,
    connection,
    http_status: response.status,
    rpc_code: typeof code === 'number' ? code : null,
    method: asked.method,
    protocol_version: asked.protocol,
    client: asked.client?.name ?? null,
  };
}
