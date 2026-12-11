/**
 * A fake deployment daemon for Home's signed client (src/platform-ops-client.ts) and the operation queue: the
 * operations path as platform/src/personal_cloud/deployment/ops_commands.py serves it, its checks in the daemon's order
 * (the Access service token at the edge, the operations bearer, a body the codec keeps unchanged, the Ed25519
 * signature of an installed key over the canonical bytes, the ten-minute expiry, no target, the single-use nonce whose
 * same signed fields answer the operation they started, one operation at a time), and its refusals as google.rpc.Status
 * bodies. Its operations end when the test says. Every credential is synthetic.
 */
import { RunOperationRequestSchema } from '@ziyixi/proto/platform/ops/v1/ops_command_service_pb';
import type * as platform from '@ziyixi/proto/platform/ops/v1/ops_command_service_wire';
import { fromWire, toWire } from '@ziyixi/proto/wire-json';
import type { PlatformOpsConfig } from '../src/platform-ops-client.ts';

export const ORIGIN = 'https://platform-runtime.example.test';
export const CONFIG: Required<PlatformOpsConfig> = {
  PLATFORM_OPS_ORIGIN: ORIGIN,
  PLATFORM_OPS_TOKEN: 'synthetic-operations-bearer-0123456789',
  PLATFORM_OPS_ACCESS_CLIENT_ID: 'synthetic-client.access',
  PLATFORM_OPS_ACCESS_CLIENT_SECRET: 'synthetic-client-secret',
};
const ED25519 = { name: 'Ed25519' } as const;
const MAX_AHEAD_MS = 10 * 60_000;

export interface Received {
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
}

interface Stored {
  readonly digest: string;
  operation: platform.Operation;
}

function sorted(value: unknown): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, sorted((value as Record<string, unknown>)[key])]),
  );
}

function fromBase64url(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), (char) => char.charCodeAt(0));
}

const STATUS: Readonly<Record<number, string>> = {
  400: 'INVALID_ARGUMENT',
  401: 'UNAUTHENTICATED',
  404: 'NOT_FOUND',
  409: 'ALREADY_EXISTS',
};

/** A refusal as the daemon writes it (proto/python ziyixi_proto rpc_status status_body). */
export function refusal(code: number, reason: string): Response {
  return Response.json(
    {
      error: {
        code,
        message: 'synthetic',
        status: STATUS[code] ?? 'UNKNOWN',
        details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason, domain: 'platform.ziyixi.science' }],
      },
    },
    { status: code },
  );
}

export class FakeDaemon {
  /** The installed public keys by id (PLATFORM_OPS_PUBLIC_KEYS). */
  readonly keys = new Map<string, CryptoKey>();
  readonly operations = new Map<string, Stored>();
  readonly received: Received[] = [];
  /** The daemon's clock. */
  now: () => number;
  /** Answers instead of the daemon, in order (each once), the request never reaching it: an edge page, a refusal. */
  readonly overrides: (() => Response | Promise<Response>)[] = [];
  /** The next this many requests reach the daemon, but their answers are lost on the way back (a 504). */
  lose = 0;

  constructor(now: () => number) {
    this.now = now;
  }

  /** Installs `publicKey` (unpadded base64url, raw) under `keyId`, as the owner does on the VPS. */
  async install(keyId: string, publicKey: string): Promise<void> {
    this.keys.set(keyId, await crypto.subtle.importKey('raw', fromBase64url(publicKey), ED25519, false, ['verify']));
  }

  /** Ends the operation of `nonce` as Newsletter answered it. */
  finish(
    nonce: string,
    state: 'succeeded' | 'failed',
    code: string | null = null,
    counters: Record<string, number> = {},
  ): void {
    const stored = this.operations.get(nonce);
    if (stored === undefined) throw new Error('no such operation');
    stored.operation = {
      ...stored.operation,
      state,
      ...(code === null ? {} : { code }),
      finished_at: new Date(this.now()).toISOString().replace('.000Z', 'Z'),
      counters,
    };
  }

  /** The requests a test sees: RunOperation bodies only. */
  runs(): platform.RunOperationRequest[] {
    return this.received
      .filter((request) => request.method === 'POST')
      .map((request) => request.body as platform.RunOperationRequest);
  }

  readonly fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((value, key) => {
      headers[key] = value;
    });
    const parsed = new URL(url);
    const body: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    this.received.push({ method: init.method ?? 'GET', path: parsed.pathname, headers, body });
    const override = this.overrides.shift();
    if (override !== undefined) return override();
    if (parsed.origin !== ORIGIN) return new Response('wrong host', { status: 502 });
    // The edge: the path's Access application admits Home's service token only, with a page otherwise.
    if (
      headers['cf-access-client-id'] !== CONFIG.PLATFORM_OPS_ACCESS_CLIENT_ID ||
      headers['cf-access-client-secret'] !== CONFIG.PLATFORM_OPS_ACCESS_CLIENT_SECRET
    ) {
      return new Response('<html>Forbidden</html>', { status: 403, headers: { 'content-type': 'text/html' } });
    }
    if (headers.authorization !== `Bearer ${CONFIG.PLATFORM_OPS_TOKEN}`) return refusal(401, 'UNAUTHORIZED');
    const answer = await this.answer(init.method ?? 'GET', parsed.pathname, body);
    if (this.lose === 0) return answer;
    this.lose--;
    return new Response('', { status: 504 });
  };

  private answer(method: string, path: string, body: unknown): Promise<Response> | Response {
    if (method === 'POST' && path === '/api/ops/v1/operations:run') return this.run(body);
    const name = /^\/api\/ops\/v1\/(operations\/[0-9a-f-]{36})$/.exec(path)?.[1];
    if (method === 'GET' && name !== undefined) {
      const stored = this.operations.get(name.slice('operations/'.length));
      return stored === undefined ? refusal(404, 'OPERATION_NOT_FOUND') : Response.json(stored.operation);
    }
    return refusal(404, 'NOT_FOUND');
  }

  private async run(body: unknown): Promise<Response> {
    let request: platform.RunOperationRequest;
    try {
      request = toWire(RunOperationRequestSchema, fromWire(RunOperationRequestSchema, body, { strict: true }).message);
    } catch {
      return refusal(400, 'BAD_REQUEST');
    }
    if (JSON.stringify(sorted(request)) !== JSON.stringify(sorted(body))) return refusal(400, 'BAD_REQUEST');
    const { signature, ...fields } = request;
    const payload = new TextEncoder().encode(JSON.stringify(sorted(fields)));
    const key = this.keys.get(request.key_id);
    if (key === undefined || !(await crypto.subtle.verify(ED25519, key, fromBase64url(signature), payload)))
      return refusal(401, 'SIGNATURE_INVALID');
    const now = this.now();
    const expires = Date.parse(request.expires_at);
    if (!(now < expires && expires <= now + MAX_AHEAD_MS)) return refusal(401, 'REQUEST_EXPIRED');
    if (request.params.target !== undefined) return refusal(400, 'BAD_REQUEST');
    const digest = JSON.stringify(sorted(fields));
    const spent = this.operations.get(request.nonce);
    if (spent !== undefined)
      return spent.digest === digest ? Response.json(spent.operation) : refusal(409, 'NONCE_REUSED');
    const busy = [...this.operations.values()].some(
      (stored) => stored.operation.state === 'queued' || stored.operation.state === 'running',
    );
    const at = new Date(now).toISOString().replace('.000Z', 'Z');
    const operation: platform.Operation = {
      name: `operations/${request.nonce}`,
      operation_id: request.nonce,
      op_id: request.op_id,
      state: busy ? 'refused' : 'queued',
      ...(busy ? { code: 'busy', finished_at: at } : {}),
      started_at: at,
      counters: {},
    };
    this.operations.set(request.nonce, { digest, operation });
    return Response.json(operation);
  }
}
