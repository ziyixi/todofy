import { base64UrlEncode } from '@ziyixi/edge-auth';
import { Code, RpcError } from '@ziyixi/proto/rpc-status';
import type { Env } from './env.ts';
import { failure, rateLimited, readJson } from './errors.ts';
import { randomText } from './keys.ts';
import type { Connection, PendingConnection, Store } from './store.ts';
import { GroupedCommits, WriteQueue, type Lane } from './write-queue.ts';

const DROPBOX = {
  authorize: 'https://www.dropbox.com',
  api: 'https://api.dropboxapi.com',
  content: 'https://content.dropboxapi.com',
} as const;
// account_info.read is used only for users/get_space_usage; a connection authorized without it keeps every file operation.
const SCOPES = 'account_info.read files.metadata.read files.content.read files.content.write';
const PROVIDER_TIMEOUT = 30_000;
/** What a file's bytes may take on top of that: 100 KB a second is far below what Dropbox sends. */
const SLOWEST_BYTES_PER_MS = 100;
const PROVIDER_ERROR_WRITE_INTERVAL = 60_000;
const SPACE_TTL = 10 * 60_000;
const SPACE_TIMEOUT = 5_000;
/** After a read, the next waits this long even when it failed, so an outage does not hold every overview. */
const SPACE_RETRY = 60_000;
/** An object scan page; Dropbox's page limit is approximate, so it is bounded well above 1,000 entries. */
const SCAN_PAGE_BYTES = 4 * 1024 * 1024;
/** The JSON calls that wait their turn: each commits under Dropbox's lock of the whole folder. */
const COMMITS: ReadonlySet<string> = new Set(['files/move_v2', 'files/delete_v2']);
/** The files one commit of the line stores at most: well under the 1,000 Dropbox takes, so that one commit stays short. */
const MAX_GROUP_FILES = 100;
/** The longest JSON answer read: a listing page, or the metadata of a commit's files. */
const JSON_ANSWER_BYTES = 512 * 1024;

export function endpoints(env: Pick<Env, 'DEV_AUTH_BYPASS' | 'DEV_DROPBOX_ORIGIN'>): {
  readonly authorize: string;
  readonly api: string;
  readonly content: string;
} {
  const origin = env.DEV_DROPBOX_ORIGIN ?? '';
  if (env.DEV_AUTH_BYPASS === 'true' && /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):[0-9]{1,5}$/.test(origin)) {
    return { authorize: origin, api: origin, content: origin };
  }
  return DROPBOX;
}

export function apiArg(value: unknown): string {
  return JSON.stringify(value).replace(
    /[\u007f-\uffff]/g,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

/** A JSON object's fields, or null for any other value. */
export function recordOf(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw failure(Code.UNAVAILABLE, 'PROVIDER_RESPONSE_INVALID');
  return value as Record<string, unknown>;
}

function retryAfter(response: Response, error: Record<string, unknown> | null): string {
  const header = response.headers.get('retry-after');
  if (header !== null && /^[0-9]{1,6}$/.test(header)) return header;
  const seconds = error?.retry_after;
  if (typeof seconds === 'number' && Number.isSafeInteger(seconds) && seconds >= 0 && seconds <= 999999)
    return String(seconds);
  return '1';
}

/** Dropbox has no space left for the write. Not retryable: the caller waits for the owner to free space. */
export function insufficientSpace(): RpcError {
  return failure(Code.RESOURCE_EXHAUSTED, 'INSUFFICIENT_SPACE', 507);
}

type Tagged = Record<string, unknown>;

/** A provider failure's error summary and its error; empty when the body is unreadable. */
async function providerError(response: Response): Promise<{ summary: string; error: Tagged | null }> {
  let summary = '';
  let body: Tagged = {};
  try {
    body = record(await readJson(response));
    summary = typeof body.error_summary === 'string' ? body.error_summary : '';
  } catch {
    /* A provider failure never exposes its response body. */
  }
  return { summary, error: recordOf(body.error) };
}

/** Dropbox's JSON; one that breaks off or cannot be read is an outage of Dropbox, never the caller's bad request. */
async function providerAnswer(response: Response, limit = JSON_ANSWER_BYTES): Promise<Record<string, unknown>> {
  let answer: unknown;
  try {
    answer = await readJson(response, limit);
  } catch {
    throw failure(Code.UNAVAILABLE, 'PROVIDER_RESPONSE_INVALID');
  }
  return record(answer);
}

/** The answer to a 409 whose meaning is known; null for any other conflict. */
function conflictFailure(
  summary: string,
  error: Tagged | null,
  reason: Tagged | null,
  upload: boolean,
): RpcError | null {
  if (reason?.['.tag'] === 'insufficient_space' || /^path\/(?:reason\/)?insufficient_space(?:\/|$)/.test(summary))
    return insufficientSpace();
  // A move's source is gone (files/move_v2), like a lookup's object.
  if (/^(?:path(?:_lookup)?|from_lookup)\/not_found(?:\/|$)/.test(summary)) return failure(Code.NOT_FOUND, 'NOT_FOUND');
  // A move's destination exists: moves are create-only (autorename off), like an upload's add.
  if (/^to\/conflict(?:\/|$)/.test(summary)) return failure(Code.ABORTED, 'REVISION_CONFLICT');
  // Only list_folder/continue answers reset: Dropbox invalidated the cursor, so only a new listing can follow.
  if (error?.['.tag'] === 'reset' || /^reset(?:\/|$)/.test(summary))
    return failure(Code.INVALID_ARGUMENT, 'CURSOR_INVALID');
  if (upload && (reason?.['.tag'] === 'conflict' || /^path\/(?:reason\/)?conflict(?:\/|$)/.test(summary)))
    return failure(Code.ABORTED, 'REVISION_CONFLICT');
  return null;
}

/** What a refused response means to the caller. */
async function providerFailure(response: Response, upload = false): Promise<RpcError> {
  const { summary, error } = await providerError(response);
  return failureOf(response.status, summary, error, upload, retryAfter(response, error));
}

/** A refusal's meaning, from its status, its summary and its error; a commit's entry has only the error. */
function failureOf(status: number, summary: string, error: Tagged | null, upload: boolean, retry: string): RpcError {
  const path = error?.['.tag'] === 'path' ? recordOf(error.path) : null;
  const reason = recordOf(path?.reason) ?? path;
  const locked =
    error?.['.tag'] === 'too_many_write_operations' ||
    reason?.['.tag'] === 'too_many_write_operations' ||
    /^path\/(?:reason\/)?too_many_write_operations(?:\/|$)/.test(summary);
  if (status === 429 || (status === 409 && locked)) return rateLimited(retry);
  const known = status === 409 ? conflictFailure(summary, error, reason, upload) : null;
  if (known !== null) return known;
  if (status === 400 || error?.['.tag'] === 'content_hash_mismatch')
    return failure(Code.INVALID_ARGUMENT, 'BAD_REQUEST');
  if (status === 401 || status === 403) return failure(Code.FAILED_PRECONDITION, 'CONNECTION_INVALID');
  return failure(Code.UNAVAILABLE, 'UNAVAILABLE');
}

/** Where one file goes and what it may replace, as `files/upload` and a commit's entry both say it. */
interface FileCommit {
  readonly path: string;
  readonly mode: { readonly '.tag': 'add' } | { readonly '.tag': 'update'; readonly update: string };
  readonly autorename: false;
  readonly strict_conflict: true;
  readonly mute: true;
}

/** One closed upload session and the file it becomes: an entry of `finish_batch_v2`. */
export interface FinishEntry {
  readonly cursor: { readonly session_id: string; readonly offset: number };
  readonly commit: FileCommit;
}

/** The whole account's space as Dropbox last answered it, or that the connection lacks account_info.read. */
export interface Space {
  readonly state: 'observed' | 'scope_missing' | 'unavailable';
  readonly used: number;
  readonly allocated: number;
  /** Milliseconds of the answer; 0 when unavailable. */
  readonly time: number;
}

const bytes = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** Maps a get_space_usage answer; null when it is neither the space nor a missing scope. */
export function spaceAnswer(status: number, body: unknown, time: number): Space | null {
  const value = recordOf(body) ?? {};
  const error = value.error as Record<string, unknown> | undefined;
  if (
    status === 401 &&
    (error?.['.tag'] === 'missing_scope' || /^missing_scope(?:\/|$)/.test(String(value.error_summary)))
  ) {
    return { state: 'scope_missing', used: 0, allocated: 0, time };
  }
  const allocation = value.allocation as Record<string, unknown> | undefined;
  // A team allocation reports the team's space; an individual one the account's.
  const used = allocation?.['.tag'] === 'team' ? allocation.used : value.used;
  const allocated = allocation?.allocated;
  if (status !== 200 || !bytes(used) || !bytes(allocated)) return null;
  return { state: 'observed', used, allocated, time };
}

/** The newest error Dropbox answered, shown to the owner; only a Storage reason, never provider content. */
export interface ProviderError {
  readonly reason: string;
  readonly time: number;
}

/** What the way back from Dropbox came to. The page has the words (web/src/app.ts), so the address carries only this. */
export type ConnectOutcome = 'connected' | 'denied' | 'expired' | 'failed';

export interface Download {
  readonly response: Response;
  readonly metadata: Record<string, unknown>;
}

/**
 * A download's bytes, which must all come within what a slow line needs for a file of its size: Dropbox may answer and
 * then let them drip. Every file Storage reads for itself, or hands an app over a binding, goes through this. The timer
 * ends with the bytes, so it does not keep the object in memory.
 */
export function inTime({ response, metadata }: Download): ReadableStream<Uint8Array> | null {
  if (response.body === null) return null;
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  const size = typeof metadata.size === 'number' ? metadata.size : 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      timer = setTimeout(
        () => {
          const late = failure(Code.UNAVAILABLE, 'UNAVAILABLE');
          controller.error(late);
          void reader.cancel(late).catch(() => undefined);
        },
        PROVIDER_TIMEOUT + size / SLOWEST_BYTES_PER_MS,
      );
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (!done) {
          controller.enqueue(value);
          return;
        }
        controller.close();
      } catch (error) {
        controller.error(error);
      }
      clearTimeout(timer);
    },
    cancel(reason) {
      clearTimeout(timer);
      return reader.cancel(reason);
    },
  });
}

/** The native API transport and its one in-memory, generation-bound access token. */
export class Dropbox {
  private readonly store: Pick<Store, 'get' | 'set' | 'delete' | 'connection'>;
  private readonly origins: ReturnType<typeof endpoints>;
  private access: { readonly token: string; readonly expires: number; readonly generation: string } | null = null;
  private refreshing: Promise<string> | null = null;
  private recorded: ProviderError | null = null;
  /** When the space was last read; in memory, so a new instance may read once more. */
  private spaceAttempt = 0;
  /** A repeat of the recorded reason within the write interval, written with the next counter flush. */
  private repeated: ProviderError | null = null;
  private readonly writes = new WriteQueue();
  /** The files that wait in the line, committed together when its turn comes. */
  private readonly files = new GroupedCommits(this.writes, MAX_GROUP_FILES, (entries: readonly FinishEntry[]) =>
    this.finishTogether(entries),
  );

  constructor(
    store: Pick<Store, 'get' | 'set' | 'delete' | 'connection'>,
    env: Pick<Env, 'DEV_AUTH_BYPASS' | 'DEV_DROPBOX_ORIGIN'>,
  ) {
    this.store = store;
    this.origins = endpoints(env);
  }

  /** Sends a request and reads its answer within one timeout, so a body that stalls cannot hold the caller either. */
  private async exchange<T>(
    url: string,
    init: RequestInit,
    timeoutMs: number,
    read: (response: Response) => Promise<T>,
  ): Promise<T> {
    const controller = new AbortController();
    const timeout = setTimeout(() => {
      controller.abort();
    }, timeoutMs);
    try {
      let response: Response;
      try {
        response = await fetch(url, { ...init, redirect: 'manual', signal: controller.signal });
      } catch {
        throw failure(Code.UNAVAILABLE, 'UNAVAILABLE');
      }
      return await read(response);
    } finally {
      clearTimeout(timeout);
    }
  }

  /** The JSON Dropbox answers a call with, or its refusal. */
  private asked(url: string, init: RequestInit, upload = false): Promise<Record<string, unknown>> {
    return this.exchange(url, init, PROVIDER_TIMEOUT, (response) =>
      response.ok ? providerAnswer(response) : this.refused(response, upload),
    );
  }

  /** Maps a refused provider response; expected absent objects and create conflicts are not provider errors. */
  private async refused(response: Response, upload = false): Promise<never> {
    throw this.noted(await providerFailure(response, upload));
  }

  private noted(error: RpcError): RpcError {
    return error.reason === 'NOT_FOUND' || error.reason === 'REVISION_CONFLICT' ? error : this.recordFailure(error);
  }

  /** Keeps the newest error Dropbox answered for the owner console; a network failure may be the caller's own stream. */
  recordFailure(error: RpcError): RpcError {
    // A new reason is written at once; a burst of one reason writes one row a minute, and its newest time goes out with
    // the counters, so a repeat stays newer than the successes between.
    const now = Date.now();
    if (this.recorded?.reason !== error.reason || now - this.recorded.time >= PROVIDER_ERROR_WRITE_INTERVAL) {
      this.recorded = { reason: error.reason, time: now };
      this.repeated = null;
      this.store.set('provider_error', this.recorded);
    } else {
      this.repeated = { reason: error.reason, time: now };
    }
    return error;
  }

  /** Writes the newest repeat of the recorded reason; the counter flush calls it. */
  flushRepeatedFailure(): void {
    if (this.repeated === null) return;
    this.store.set('provider_error', this.repeated);
    this.repeated = null;
  }

  private oauth(fields: Record<string, string>): Promise<Record<string, unknown>> {
    const init = {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields).toString(),
    };
    return this.exchange(this.origins.api + '/oauth2/token', init, PROVIDER_TIMEOUT, async (response) => {
      if (response.ok) return providerAnswer(response);
      if (response.status === 429) return this.refused(response);
      await response.body?.cancel();
      throw this.recordFailure(
        failure(
          response.status >= 500 ? Code.UNAVAILABLE : Code.FAILED_PRECONDITION,
          response.status >= 500 ? 'UNAVAILABLE' : 'CONNECTION_INVALID',
        ),
      );
    });
  }

  async connect(appKey: string, redirectUri: string): Promise<string> {
    if (!/^[a-z0-9]{8,32}$/.test(appKey)) throw failure(Code.INVALID_ARGUMENT, 'BAD_REQUEST');
    const existing = this.store.connection();
    if (existing !== null) {
      if ((await this.usableToken()) !== null) throw failure(Code.ALREADY_EXISTS, 'CONNECTION_INVALID');
      this.forget(existing);
    }
    const pending: PendingConnection = {
      appKey,
      redirectUri,
      state: randomText(),
      verifier: randomText(48),
      expires: Date.now() + 15 * 60_000,
    };
    const challenge = base64UrlEncode(
      new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(pending.verifier))),
    );
    this.store.set('pending', pending);
    this.store.set('app_key', appKey);
    return (
      this.origins.authorize +
      '/oauth2/authorize?' +
      new URLSearchParams({
        client_id: appKey,
        response_type: 'code',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        token_access_type: 'offline',
        redirect_uri: redirectUri,
        state: pending.state,
        scope: SCOPES,
      }).toString()
    );
  }

  /** The connection the owner started and an address back from Dropbox answers; null for any other address. */
  private awaited(search: URLSearchParams): PendingConnection | null {
    const pending = this.store.get('pending') as PendingConnection | null;
    if (pending === null || pending.exchanging === true || pending.expires <= Date.now()) return null;
    return search.get('state') === pending.state ? pending : null;
  }

  /** Takes the browser's way back from Dropbox and says what became of it; a refusal is an answer, not an error. */
  async finishConnect(search: URLSearchParams): Promise<ConnectOutcome> {
    // An address opened a second time changes nothing: what it once connected is still connected.
    if (this.awaited(search) === null) return this.store.connection() === null ? 'expired' : 'connected';
    if (search.has('error')) {
      this.store.delete('pending');
      return search.get('error') === 'access_denied' ? 'denied' : 'failed';
    }
    try {
      await this.callback(search);
      return 'connected';
    } catch (error) {
      if (error instanceof RpcError) return 'failed';
      throw error;
    }
  }

  async callback(search: URLSearchParams): Promise<void> {
    const pending = this.awaited(search);
    const code = search.get('code');
    if (pending === null || code === null || code.length > 2048) throw failure(Code.INVALID_ARGUMENT, 'BAD_REQUEST');
    // Consume before the exchange: a callback cannot replay or race a second connection.
    this.store.set('pending', { ...pending, exchanging: true });
    const response = await this.oauth({
      grant_type: 'authorization_code',
      client_id: pending.appKey,
      code,
      code_verifier: pending.verifier,
      redirect_uri: pending.redirectUri,
    });
    if (
      typeof response.refresh_token !== 'string' ||
      response.refresh_token.length < 8 ||
      response.refresh_token.length > 4096
    ) {
      throw failure(Code.UNAVAILABLE, 'PROVIDER_RESPONSE_INVALID');
    }
    const current = this.store.get('pending') as PendingConnection | null;
    if (current?.state !== pending.state || current.exchanging !== true)
      throw failure(Code.ABORTED, 'REVISION_CONFLICT');
    this.store.delete('pending');
    const connection: Connection = {
      appKey: pending.appKey,
      refreshToken: response.refresh_token,
      generation: crypto.randomUUID(),
      connectTime: Date.now(),
    };
    this.store.set('connection', connection);
    this.store.delete('provider_error');
    this.store.delete('last_success');
    this.store.delete('last_write_success');
    this.store.delete('space');
    this.store.delete('object_scan');
    this.recorded = null;
    this.repeated = null;
    this.spaceAttempt = 0;
    this.access = null;
  }

  async token(): Promise<string> {
    const connection = this.store.connection();
    if (connection === null) throw failure(Code.FAILED_PRECONDITION, 'NOT_CONFIGURED');
    if (this.access?.generation === connection.generation && this.access.expires > Date.now() + 30_000)
      return this.access.token;
    if (this.refreshing !== null) return this.refreshing;
    const refresh = async (): Promise<string> => {
      const response = await this.oauth({
        grant_type: 'refresh_token',
        client_id: connection.appKey,
        refresh_token: connection.refreshToken,
      });
      if (
        typeof response.access_token !== 'string' ||
        response.access_token.length < 8 ||
        response.access_token.length > 16384 ||
        typeof response.expires_in !== 'number' ||
        !Number.isFinite(response.expires_in) ||
        response.expires_in <= 0
      ) {
        throw failure(Code.UNAVAILABLE, 'PROVIDER_RESPONSE_INVALID');
      }
      if (this.store.connection()?.generation !== connection.generation)
        throw failure(Code.FAILED_PRECONDITION, 'NOT_CONFIGURED');
      if (
        typeof response.refresh_token === 'string' &&
        response.refresh_token.length >= 8 &&
        response.refresh_token.length <= 4096
      ) {
        this.store.set('connection', { ...connection, refreshToken: response.refresh_token });
      }
      this.access = {
        token: response.access_token,
        expires: Date.now() + response.expires_in * 1000,
        generation: connection.generation,
      };
      return response.access_token;
    };
    this.refreshing = refresh();
    try {
      return await this.refreshing;
    } finally {
      this.refreshing = null;
    }
  }

  /** The access token, or null when Dropbox refused this connection's refresh token. */
  private async usableToken(): Promise<string | null> {
    try {
      return await this.token();
    } catch (error) {
      if (error instanceof RpcError && error.reason === 'CONNECTION_INVALID') return null;
      throw error;
    }
  }

  private forget(connection: Connection): void {
    if (this.store.connection()?.generation === connection.generation) {
      this.store.delete('connection');
      this.store.delete('provider_error');
      this.store.delete('last_success');
      this.store.delete('last_write_success');
      this.store.delete('space');
      // The newest object scan described this connection's App folder; deleting it also ends a running scan.
      this.store.delete('object_scan');
      this.recorded = null;
      this.repeated = null;
      this.spaceAttempt = 0;
    }
    this.access = null;
  }

  async disconnect(): Promise<void> {
    const connection = this.store.connection();
    this.store.delete('pending');
    if (connection === null) return;
    // A refused refresh token or a 400/401/403 revoke means Dropbox already revoked it; only the local copy remains.
    const token = await this.usableToken();
    if (token !== null) {
      const init = {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: 'null',
      };
      await this.exchange(this.origins.api + '/2/auth/token/revoke', init, PROVIDER_TIMEOUT, async (response) => {
        if (!response.ok && ![400, 401, 403].includes(response.status)) await this.refused(response);
        await response.body?.cancel();
      });
    }
    this.forget(connection);
  }

  /**
   * The account's space for the owner console, read at most once in ten minutes, and at most once a minute while
   * reads fail. Never a provider error: a connection without account_info.read still reads and writes files. A
   * failed read keeps the earlier answer.
   */
  async space(): Promise<Space> {
    const cached = this.store.get('space') as Space | null;
    const now = Date.now();
    if (cached !== null && now - cached.time < SPACE_TTL) return cached;
    const unavailable: Space = cached ?? { state: 'unavailable', used: 0, allocated: 0, time: 0 };
    if (now - this.spaceAttempt < SPACE_RETRY) return unavailable;
    this.spaceAttempt = now;
    const generation = this.store.connection()?.generation;
    try {
      const answer = await this.exchange(
        this.origins.api + '/2/users/get_space_usage',
        {
          method: 'POST',
          headers: { authorization: 'Bearer ' + (await this.token()), 'content-type': 'application/json' },
          body: 'null',
        },
        SPACE_TIMEOUT,
        async (response) => spaceAnswer(response.status, await readJson(response, 16 * 1024).catch(() => null), now),
      );
      if (answer !== null) {
        if (this.store.connection()?.generation === generation) this.store.set('space', answer);
        return answer;
      }
    } catch {
      /* A refused refresh token records its own reason; the space keeps its earlier answer. */
    }
    return unavailable;
  }

  /**
   * One listing page of the owner's object scan. Its refusals are the scan's own, not provider errors.
   */
  async scanPage(
    method: 'files/list_folder' | 'files/list_folder/continue',
    args: unknown,
  ): Promise<Record<string, unknown>> {
    return this.exchange(
      this.origins.api + '/2/' + method,
      {
        method: 'POST',
        headers: { authorization: 'Bearer ' + (await this.token()), 'content-type': 'application/json' },
        body: JSON.stringify(args),
      },
      PROVIDER_TIMEOUT,
      async (response) => {
        if (!response.ok) throw await providerFailure(response);
        return providerAnswer(response, SCAN_PAGE_BYTES);
      },
    );
  }

  /** One JSON call; a move or a delete waits its turn in the line (write-queue.ts). */
  json(
    method:
      | 'files/get_metadata'
      | 'files/list_folder'
      | 'files/list_folder/continue'
      | 'files/upload_session/start_batch'
      | 'files/move_v2'
      | 'files/delete_v2',
    args: unknown,
  ): Promise<Record<string, unknown>> {
    const call = () => this.call(method, args);
    return COMMITS.has(method) ? this.writes.run(call) : call();
  }

  private async call(method: string, args: unknown): Promise<Record<string, unknown>> {
    return this.asked(this.origins.api + '/2/' + method, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + (await this.token()), 'content-type': 'application/json' },
      body: JSON.stringify(args),
    });
  }

  /** Sends bytes to Dropbox's content host; its answer, or its refusal. */
  private async send(
    method: string,
    args: unknown,
    body: ReadableStream,
    upload = false,
  ): Promise<Record<string, unknown>> {
    const init = {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + (await this.token()),
        'content-type': 'application/octet-stream',
        'dropbox-api-arg': apiArg(args),
      },
      body,
    };
    return this.asked(this.origins.content + '/2/' + method, init, upload);
  }

  appendBatch(args: unknown, body: ReadableStream): Promise<Record<string, unknown>> {
    return this.send('files/upload_session/append_batch', args, body);
  }

  /**
   * Commits closed upload sessions and answers Dropbox's entries in their order: an application key's own call at once,
   * every other's in the line, in one commit with the files that wait there.
   */
  async finish(entries: readonly FinishEntry[], lane: Lane): Promise<unknown> {
    if (lane === 'queue') return this.files.add(entries);
    return (await this.writes.observe(() => this.call('files/upload_session/finish_batch_v2', { entries }))).entries;
  }

  private async finishTogether(entries: readonly FinishEntry[]): Promise<Record<string, unknown>[]> {
    const { entries: answers } = await this.call('files/upload_session/finish_batch_v2', { entries });
    if (!Array.isArray(answers) || answers.length !== entries.length)
      throw failure(Code.UNAVAILABLE, 'PROVIDER_RESPONSE_INVALID');
    return answers.map(record);
  }

  /** A file, whose bytes the caller hands on to its client or reads through `inTime`. */
  async download(path: string, range: string | null): Promise<Download> {
    const headers = new Headers({
      authorization: 'Bearer ' + (await this.token()),
      'dropbox-api-arg': apiArg({ path }),
    });
    if (range !== null) headers.set('range', range);
    const url = this.origins.content + '/2/files/download';
    const init = { method: 'GET', headers };
    const response = await this.exchange(url, init, PROVIDER_TIMEOUT, async (answer) =>
      answer.ok || answer.status === 416 ? answer : this.refused(answer),
    );
    if (response.status === 416) return { response, metadata: {} };
    let metadata: Record<string, unknown>;
    try {
      const value = response.headers.get('dropbox-api-result');
      if (value === null || value.length > 8192) throw new Error();
      metadata = record(JSON.parse(value));
    } catch {
      await response.body?.cancel();
      throw failure(Code.UNAVAILABLE, 'PROVIDER_RESPONSE_INVALID');
    }
    return { response, metadata };
  }

  /**
   * Stores one file of `length` bytes. An application key's is one `files/upload`, at once. Every other sends its bytes in
   * an upload session, which takes no lock, and then waits in the line for the commit only.
   */
  async upload(
    file: FileCommit & { readonly content_hash?: string },
    length: number,
    body: ReadableStream,
    lane: Lane = 'queue',
  ): Promise<Record<string, unknown>> {
    if (lane === 'direct') return this.writes.observe(() => this.send('files/upload', file, body, true));
    this.writes.admit();
    const { content_hash, ...commit } = file;
    const session_id = await this.writes.observe(() => this.session(content_hash, body));
    const [entry] = await this.files.add([{ cursor: { session_id, offset: length }, commit }]);
    if (entry?.['.tag'] === 'success') return { ...entry, '.tag': 'file' };
    const refused = this.noted(failureOf(409, '', recordOf(entry?.failure), true, '1'));
    return this.writes.observe(() => Promise.reject(refused));
  }

  /** One file's bytes in a closed upload session, which becomes a file only with its commit; its ID. */
  private async session(content_hash: string | undefined, body: ReadableStream): Promise<string> {
    const args = { close: true, ...(content_hash === undefined ? {} : { content_hash }) };
    const { session_id } = await this.send('files/upload_session/start', args, body);
    if (typeof session_id !== 'string' || session_id.length === 0 || session_id.length > 1024)
      throw failure(Code.UNAVAILABLE, 'PROVIDER_RESPONSE_INVALID');
    return session_id;
  }
}
