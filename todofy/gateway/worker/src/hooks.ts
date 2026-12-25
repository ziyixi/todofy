/**
 * Machine endpoints on every TODOFY_HOOKS_HOSTS name: health, the Mail Hero webhook, newsletter reports, the
 * newsletter's notes for the owner's assistants, relayed to Personal MCP's NewsletterBridge (NEWSLETTER_NOTES), and the
 * newsletter's archive copies, relayed to the notes application's ArchiveDocument (NEWSLETTER_ARCHIVE).
 */
import { extract, step } from '@ziyixi/tracing';
import { within } from '@ziyixi/worker-kit/dependency';
import { answer, REPORT_MS, type ReportKind } from './coordinator.ts';
import { base64DecodeStrict, matchesAny, sha256Hex, utf8 } from './crypto.ts';
import { csv, flag, variable, type NewsletterNotes } from './env.ts';
import { errorResponse, jsonResponse, mediaType, nowSeconds, partition, type Context } from './http.ts';

const MAX_EVENT_BYTES = 1024 * 1024;
// Mail Hero backs off on 503 and honours Retry-After; one cron interval.
const MAINTENANCE_RETRY_AFTER_S = '600';
const HOUR_S = 3600;
/** An edition's headlines are a few KiB; Personal MCP bounds every field again. */
const MAX_EDITION_BYTES = 64 * 1024;
const EDITION_PATH = /^\/api\/newsletter\/editions\/(\d{4}-\d{2}-\d{2})$/;
/** An archive copy: at most 200,000 characters of Markdown and four images of 1.5 MiB, in base64. */
const MAX_ARCHIVE_BYTES = 9 * 1024 * 1024;
const DAY_S = 86_400;
/** How long the two applications behind the newsletter's routes get, as ../../app.toml declares. */
const NEWSLETTER_NOTES_MS = 10_000;
/** A write there may take almost that long; given up earlier, it is sent again while the first still runs. */
const NEWSLETTER_ARCHIVE_MS = 110_000;

/**
 * The UTC hour (YYYY-MM-DDTHH) in which the core last answered a failed Basic login with 429.
 * Later failures in that hour get 429 from here, so a guessing flood does not spend DO requests.
 */
let lockedHour: string | null = null;

export async function handleHooks(ctx: Context): Promise<Response> {
  const response = await route(ctx);
  // An answer given on the headers alone (401, 404, 413, 415, 503) leaves the upload unread: discard it rather than let
  // it arrive for nothing. A body handed to the core is locked by then.
  const { body } = ctx.request;
  if (body !== null && !body.locked) await body.cancel();
  return response;
}

async function route(ctx: Context): Promise<Response> {
  const { method } = ctx.request;
  const path = ctx.url.pathname;
  if (method === 'POST' && path === '/hooks/mail') return mail(ctx);
  if (method === 'GET' && path === '/api/summary') return report(ctx, 'summary');
  if (method === 'GET' && path === '/api/recommendation') return report(ctx, 'recommendation');
  if (method === 'GET' && path === '/api/newsletter/feedback')
    return basicGate(ctx, () => fromNotes(ctx, (notes) => notes.feedback()));
  if (method === 'GET' && path === '/api/newsletter/context')
    return basicGate(ctx, () => fromNotes(ctx, (notes) => notes.context()));
  if (method === 'POST' && path === '/api/newsletter/archive') return basicGate(ctx, () => archive(ctx));
  const edition = EDITION_PATH.exec(path);
  if (method === 'PUT' && edition?.[1]) {
    const date = edition[1];
    return basicGate(ctx, () => putEdition(ctx, date));
  }
  if (method === 'GET' && path === '/health') return health(ctx);
  return errorResponse(ctx.requestId, 404, 'not_found');
}

/**
 * service/status/timestamp are the Go service's shape: the newsletter's startup preflight refuses
 * to start unless service == "todofy" and status == "healthy". Never calls the core.
 */
function health(ctx: Context): Response {
  return jsonResponse({
    build: variable(ctx.env, 'BUILD_SHA', 'unknown'),
    service: 'todofy',
    status: 'healthy',
    timestamp: `${new Date().toISOString().slice(0, 19)}Z`,
  });
}

async function bearerOk(header: string, digests: readonly string[]): Promise<boolean> {
  const [scheme, token] = partition(header, ' ');
  if (scheme !== 'Bearer' || !token || token.includes(' ')) return false;
  return matchesAny(await sha256Hex(utf8(token)), digests);
}

async function mail(ctx: Context): Promise<Response> {
  const { env, request, requestId } = ctx;
  const digests = (['MAIL_WEBHOOK_TOKEN_SHA256', 'MAIL_WEBHOOK_TOKEN_SHA256_PREVIOUS'] as const)
    .map((name) => variable(env, name).toLowerCase())
    .filter(Boolean);
  if (digests.length === 0) return errorResponse(requestId, 503, 'not_configured');
  if (!(await bearerOk(request.headers.get('authorization') ?? '', digests))) {
    return errorResponse(requestId, 401, 'unauthorized');
  }
  if (flag(env, 'MAINTENANCE_MODE')) {
    return errorResponse(requestId, 503, 'maintenance', { 'retry-after': MAINTENANCE_RETRY_AFTER_S });
  }
  if (mediaType(request.headers) !== 'application/json') {
    return errorResponse(requestId, 415, 'unsupported_media_type');
  }
  // A declared length is checked here; the core caps a chunked body while reading it.
  const length = request.headers.get('content-length') ?? '';
  if (/^\d+$/.test(length) && Number(length) > MAX_EVENT_BYTES) {
    return errorResponse(requestId, 413, 'payload_too_large');
  }
  const key = request.headers.get('idempotency-key');
  // The body is streamed unread: parsing, hashing and D1 writes run in the object (30 s of CPU).
  extract(request.headers);
  return step('mail.accept', [key ?? ''], () => answer(ctx, (core) => core.ingest(key, request.body)));
}

async function basicOk(header: string, digests: readonly string[]): Promise<boolean> {
  const [scheme, encoded] = partition(header, ' ');
  if (scheme.toLowerCase() !== 'basic') return false;
  const credentials = base64DecodeStrict(encoded.trim());
  return credentials !== null && matchesAny(await sha256Hex(credentials), digests);
}

/**
 * A correct credential goes straight to the report and never reads the failure counter, so
 * failures cannot lock the newsletter out. A failure is counted by the core (D1, per UTC hour):
 * 401 until 20, then 429 without further writes.
 */
async function report(ctx: Context, kind: ReportKind): Promise<Response> {
  return basicGate(ctx, () => answer(ctx, (core) => core.newsletter(kind, ctx.url.search.slice(1)), REPORT_MS));
}

/** The newsletter's Basic credential (REPORT_BASIC_AUTH_SHA256), its failures counted as for the reports. */
async function basicGate(ctx: Context, admitted: () => Promise<Response>): Promise<Response> {
  const digests = csv(ctx.env, 'REPORT_BASIC_AUTH_SHA256');
  if (digests.length === 0) return errorResponse(ctx.requestId, 503, 'not_configured');
  if (await basicOk(ctx.request.headers.get('authorization') ?? '', digests)) {
    extract(ctx.request.headers);
    return admitted();
  }
  const now = nowSeconds();
  const hour = new Date(now * 1000).toISOString().slice(0, 13);
  if (hour === lockedHour) {
    return errorResponse(ctx.requestId, 429, 'rate_limited', {
      'retry-after': String(HOUR_S - (now % HOUR_S)),
    });
  }
  const response = await answer(ctx, (core) => core.newsletter_auth_failure());
  if (response.status === 401) response.headers.set('www-authenticate', 'Basic realm="todofy"');
  if (response.status === 429) lockedHour = hour;
  return response;
}

/**
 * A read of Personal MCP for the newsletter: the owner's active feedback before a selection, or what falls on the
 * owner's day before an edition is rendered. Never touches the core and never logs the answer.
 */
async function fromNotes(ctx: Context, read: (notes: NewsletterNotes) => Promise<unknown>): Promise<Response> {
  const notes = ctx.env.NEWSLETTER_NOTES;
  if (!notes) return errorResponse(ctx.requestId, 503, 'not_configured');
  try {
    return jsonResponse(await within('newsletter_notes', NEWSLETTER_NOTES_MS, read(notes)));
  } catch {
    return errorResponse(ctx.requestId, 503, 'unavailable');
  }
}

/**
 * A delivered edition's headlines (`title`, `items` of `heading` and `line`, `sent_at`) for the path's issue date.
 * Personal MCP validates every field and answers `invalid_input` for anything else; the gateway checks only the media
 * type and the size, and never logs the body.
 */
async function putEdition(ctx: Context, issueDate: string): Promise<Response> {
  const { env, request, requestId } = ctx;
  const notes = env.NEWSLETTER_NOTES;
  if (!notes) return errorResponse(requestId, 503, 'not_configured');
  if (mediaType(request.headers) !== 'application/json') return errorResponse(requestId, 415, 'unsupported_media_type');
  const length = request.headers.get('content-length') ?? '';
  if (/^\d+$/.test(length) && Number(length) > MAX_EDITION_BYTES)
    return errorResponse(requestId, 413, 'payload_too_large');
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > MAX_EDITION_BYTES)
    return errorResponse(requestId, 413, 'payload_too_large');
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return errorResponse(requestId, 400, 'invalid_request');
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body))
    return errorResponse(requestId, 400, 'invalid_request');
  try {
    return jsonResponse(
      await within('newsletter_notes', NEWSLETTER_NOTES_MS, notes.putEdition({ ...body, issue_date: issueDate })),
    );
  } catch (error) {
    if (error instanceof Error && error.message.includes('invalid_input'))
      return errorResponse(requestId, 400, 'invalid_request');
    return errorResponse(requestId, 503, 'unavailable');
  }
}

/**
 * One archive copy (notes.v1 ArchiveDocumentRequest) for the newsletter's own archive notebook. The notes application
 * validates every field and answers `invalid_input` (400 here) for anything else, `daily_limit` (429 until the next UTC
 * day) after 3,000 written copies; the gateway checks only the media type, the size and that the body is an object, and
 * never logs it.
 */
async function archive(ctx: Context): Promise<Response> {
  const { env, request, requestId } = ctx;
  const target = env.NEWSLETTER_ARCHIVE;
  if (!target) return errorResponse(requestId, 503, 'not_configured');
  if (mediaType(request.headers) !== 'application/json') return errorResponse(requestId, 415, 'unsupported_media_type');
  const length = request.headers.get('content-length') ?? '';
  if (/^\d+$/.test(length) && Number(length) > MAX_ARCHIVE_BYTES)
    return errorResponse(requestId, 413, 'payload_too_large');
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > MAX_ARCHIVE_BYTES)
    return errorResponse(requestId, 413, 'payload_too_large');
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return errorResponse(requestId, 400, 'invalid_request');
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body))
    return errorResponse(requestId, 400, 'invalid_request');
  try {
    return jsonResponse(await within('newsletter_archive', NEWSLETTER_ARCHIVE_MS, target.archiveDocument(body)));
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (message.includes('invalid_input')) return errorResponse(requestId, 400, 'invalid_request');
    if (message.includes('daily_limit')) {
      const now = nowSeconds();
      return errorResponse(requestId, 429, 'rate_limited', { 'retry-after': String(DAY_S - (now % DAY_S)) });
    }
    return errorResponse(requestId, 503, 'unavailable');
  }
}
