/**
 * The one public route: `POST /v1/traces`, OTLP over HTTP in JSON, plain or gzip, with the exporters' bearer token.
 * The answers are OTLP's: an empty object for a stored export, 503 for one worth sending again, any other status for
 * one that would be refused again. No service waits for them: the platform sends the Workers' spans after their runs,
 * and an exporter on the VPS drops what it cannot deliver.
 */
import { sha256Hex } from '@ziyixi/backup-kit';
import { constantTimeEqual } from '@ziyixi/edge-auth';
import { traces, type Env } from './env.ts';
import { readExport } from './otlp.ts';
import { chunksOf } from './rows.ts';

const MAX_BODY_BYTES = 8 << 20;
const DIGEST = /^[0-9a-f]{64}$/;

const refused = (status: number) => new Response(null, { status });

const digest = (text: string): Promise<string> => sha256Hex(new TextEncoder().encode(text));

/** The deployment names a token at all. */
export const ingestConfigured = (env: Pick<Env, 'INGEST_TOKEN_SHA256'>): boolean =>
  DIGEST.test(env.INGEST_TOKEN_SHA256 ?? '');

async function allowed(request: Request, env: Env): Promise<boolean> {
  const [, token] = /^Bearer (\S{16,512})$/.exec(request.headers.get('authorization') ?? '') ?? [];
  if (token === undefined) return false;
  const sent = await digest(token);
  return [env.INGEST_TOKEN_SHA256, env.INGEST_TOKEN_SHA256_PREVIOUS]
    .map((accepted) => DIGEST.test(accepted ?? '') && constantTimeEqual(sent, accepted ?? ''))
    .includes(true);
}

class TooLarge extends Error {}

/** The body's text, decompressed, or TooLarge as soon as it is longer than an export may be. */
function bodyText(request: Request): Promise<string> {
  if (request.body === null) return Promise.resolve('');
  let left = MAX_BODY_BYTES;
  const limit = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      left -= chunk.byteLength;
      if (left < 0) controller.error(new TooLarge());
      else controller.enqueue(chunk);
    },
  });
  const gzip = request.headers.get('content-encoding') === 'gzip';
  const plain = gzip ? request.body.pipeThrough(new DecompressionStream('gzip')) : request.body;
  return new Response(plain.pipeThrough(limit)).text();
}

export async function receive(request: Request, env: Env): Promise<Response> {
  if (!(await allowed(request, env))) return refused(401);
  if (!(request.headers.get('content-type') ?? '').startsWith('application/json')) return refused(415);
  let text: string;
  let parsed: unknown;
  try {
    text = await bodyText(request);
    parsed = JSON.parse(text);
  } catch (error) {
    return refused(error instanceof TooLarge ? 413 : 400);
  }
  // The export's own digest is its ID, so a delivery that is repeated changes nothing.
  const chunks = chunksOf(readExport(parsed), (await digest(text)).slice(0, 16));
  try {
    await traces(env).receive(chunks);
  } catch (error) {
    console.log(JSON.stringify({ ingest: { error: error instanceof Error ? error.name : 'unknown' } }));
    return refused(503);
  }
  return Response.json({});
}
