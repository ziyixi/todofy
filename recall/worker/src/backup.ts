/**
 * The archive's backup to the owner's Dropbox (../../docs/design.md §7.2, contracts/recall-archive-v1 §3): the
 * connection and the alarm's archive pass.
 *
 * The connection. The owner gives the App key of their own App-folder Dropbox app (ConnectDropboxBackup): RecallState
 * keeps it with the SHA-256 of a fresh `state` and a PKCE verifier for DROPBOX_CONNECT_MS, and the browser goes to
 * Dropbox. Dropbox sends it back to GET /api/dropbox/callback (behind Access, http.ts), which checks the state once,
 * exchanges the code with the verifier for a refresh token and reads the account's display name. The refresh token
 * stays in meta: no answer carries it, nothing logs it. Access tokens live in the object's memory only (AccessSession)
 * and are refreshed when they near their end. DisconnectDropboxBackup revokes the token at Dropbox and forgets it;
 * Dropbox refusing the refresh token (the owner removed the app) disconnects as well. A connection is a `target`
 * (the account and the App key): a new target writes the whole archive again, the same target goes on where it stopped.
 *
 * The pass (once per alarm, while connected): a scan step (archive.ts); then, with the subrequests of
 * ARCHIVE_SUBREQUESTS and ARCHIVE_PASS_MS of wall time: on a new target, a look at the folder's state.json (the archive
 * of the recall this one replaces is read back first, archive-restore.ts: the pass is then a step of the restore;
 * any other feed's archive stops it: `dropbox_other_feed`) and VERSION; then the dirty days, newest first, each after the
 * blobs its lines refer to (read from R2, checked against their digests, written once with `add`, recorded in
 * archive_blobs); then state.json with the scanned seq, and settings.json when the owner's settings changed
 * (archive-settings.ts). Everything is idempotent: what was written is recorded, a day
 * is written only when its bytes changed, and writing the same bytes again changes nothing at Dropbox. Nothing is ever
 * deleted at Dropbox. A failure records its code and waits (ARCHIVE_RETRY_FIRST_MS doubled up to ARCHIVE_RETRY_MAX_MS,
 * or Dropbox's Retry-After). Logs hold codes only.
 *
 * What the pass records is also the ledger the retention window trusts (retention.ts, archiveConfirmations): a blob in
 * archive_blobs for this target with Dropbox's content hash (a blob whose path held another file is recorded without
 * one), a day written since its last change, and state.json's seq. A text retention moved out of Cloudflare has no R2
 * object: a pass skips its blob (the archive that confirmed it holds it; a new target gets its line without it).
 *
 * Home's archive_sync_now (ops-catalog.ts) reads the archive's state here (syncFacts) and starts the next pass at once:
 * it skips recall's own backoff (skipBackoff), never a wait Dropbox asked for (dropboxAllows), and reads how its pass
 * ended (passFailure).
 */
import { constantTimeEqual } from '@ziyixi/edge-auth';
import { create } from '@ziyixi/proto/protobuf';
import { DropboxBackupSchema, type DropboxBackup } from '@ziyixi/proto/recall/ui/v1/status_pb';
import {
  ARCHIVE_KEEPER,
  anyDirty,
  dayPath,
  dirtyDays,
  renderDay,
  scannedSeq,
  scanStep,
  stateText,
  VERSION_TEXT,
  type DayBlob,
  type DayRow,
} from './archive.ts';
import {
  beginRestore,
  NAMED_BY_LINE,
  predecessor,
  restoreDays,
  restoreTexts,
  unfinishedRestore,
  type Reading,
  type Restore,
} from './archive-restore.ts';
import { NEW_SETTINGS, SETTINGS_FILE, settingsText, takeSettings } from './archive-settings.ts';
import { blobKey, documentIdOfPath, sha256Hex } from './blobs.ts';
import {
  accountName,
  authorizeUrl,
  contentHash,
  downloadFile,
  DropboxError,
  exchangeCode,
  refreshAccess,
  revokeToken,
  uploadFile,
  type DropboxEndpoints,
  type Fetcher,
} from './dropbox.ts';
import { ARCHIVE_VERSION, behindCount, oldestUnsynced } from './feed.ts';
import {
  ARCHIVE_PASS_MS,
  ARCHIVE_RENDER_MAX,
  ARCHIVE_RETRY_FIRST_MS,
  ARCHIVE_RETRY_MAX_MS,
  ARCHIVE_SCAN_ROWS,
  ARCHIVE_SUBREQUESTS,
  DRILL_FILE_MAX_BYTES,
  DRILL_FIRST_MS,
  DRILL_INTERVAL_MS,
  DRILL_NEWEST_DAYS,
  DRILL_PASS_MS,
  DRILL_RETRY_MS,
  DRILL_SAMPLED_BLOBS,
  DRILL_SAMPLED_DAYS,
  DRILL_STALE_MS,
  DRILL_SUBREQUESTS,
  DROPBOX_TIMEOUT_MS,
  DROPBOX_TOKEN_MARGIN_MS,
  HOUR,
  SECOND,
  SETTINGS_MAX_BYTES,
} from './limits.ts';
import { time } from './model.ts';
import type { Store } from './store.ts';

/** The path of the callback Dropbox sends the browser back to. */
export const CALLBACK_PATH = '/api/dropbox/callback';
/** A Dropbox App key: lower-case letters and digits. */
export const APP_KEY = /^[a-z0-9]{8,32}$/;

const KEY = {
  appKey: 'dropbox_app_key',
  refresh: 'dropbox_refresh_token',
  name: 'dropbox_account_name',
  connected: 'dropbox_connected_ms',
  pending: 'dropbox_pending',
  target: 'archive_target',
  checked: 'archive_checked',
  version: 'archive_version',
  synced: 'archive_seq',
  /** The target settings.json was written to, and its content hash. */
  settings: 'archive_settings',
  upload: 'archive_upload_ms',
  error: 'archive_error',
  retry: 'archive_retry_ms',
  /** Present while the wait until `retry` is one Dropbox asked for (Retry-After), not recall's own backoff. */
  asked: 'archive_retry_asked',
  failures: 'archive_failures',
} as const;

/** The access token in the object's memory, and when it ends (the real clock). */
export interface AccessSession {
  token: string | null;
  expiresAt: number;
}

export interface BackupContext {
  readonly store: Store;
  readonly bucket: R2Bucket;
  readonly fetch: Fetcher;
  readonly endpoints: DropboxEndpoints;
  /** The call's time (the tests' clock under DEV_MANUAL_ALARMS); wall-time bounds read Date.now(). */
  readonly now: number;
  readonly transact: <T>(fn: () => T) => T;
  /** recall's public host: the redirect URI's and state.json's origin. */
  readonly host: string;
  readonly session: AccessSession;
}

/**
 * What one pass did: nothing to do (or not connected), everything written (with the subrequests it spent, 0 when it
 * found everything written already), work left, or a failure's wait.
 */
export type PassResult =
  | { readonly state: 'idle' | 'more' }
  | { readonly state: 'done'; readonly subrequests: number }
  | { readonly state: 'retry'; readonly at: number };

interface Connection {
  readonly appKey: string;
  readonly refreshToken: string;
  readonly target: string;
}

/** The connection, or null when recall holds no refresh token. */
function connection(store: Store): Connection | null {
  const refreshToken = store.getMeta(KEY.refresh);
  const appKey = store.getMeta(KEY.appKey);
  const target = store.getMeta(KEY.target);
  return refreshToken === null || appKey === null || target === null ? null : { appKey, refreshToken, target };
}

export function connected(store: Store): boolean {
  return store.getMeta(KEY.refresh) !== null;
}

/** Every change up to this seq is in Dropbox (0 before the target's first state.json). */
export function syncedSeq(store: Store): number {
  return Number(store.getMeta(KEY.synced) ?? '0');
}

/**
 * What retention may trust (retention.ts): the connection's target, whose archive_blobs rows confirm blobs, and the seq
 * up to which state.json vouches for every change; null while not connected or while the last attempt failed (it
 * retries by itself), when nothing leaves Cloudflare.
 */
export function archiveConfirmations(store: Store): { readonly target: string; readonly syncedSeq: number } | null {
  const conn = connection(store);
  if (conn === null || store.getMeta(KEY.failures) !== null || !stateWritten(store)) return null;
  return { target: conn.target, syncedSeq: syncedSeq(store) };
}

/** Why retention removes nothing now: the backup not connected, or failing; '' while it may. */
export function retentionPause(store: Store): '' | 'dropbox_not_connected' | 'dropbox_failing' {
  if (!connected(store)) return 'dropbox_not_connected';
  return store.getMeta(KEY.failures) !== null ? 'dropbox_failing' : '';
}

/** Whether the target holds a state.json of this store yet. */
function stateWritten(store: Store): boolean {
  return store.getMeta(KEY.synced) !== null;
}

/** The redirect URI the owner registers in their Dropbox app. */
export function redirectUri(host: string): string {
  return `https://${host}${CALLBACK_PATH}`;
}

// ---- the connection -------------------------------------------------------------------------------------------------

interface Pending {
  readonly state_sha256: string;
  readonly verifier: string;
  readonly app_key: string;
  readonly expires_ms: number;
}

function readPending(store: Store): Pending | null {
  try {
    const value = JSON.parse(store.getMeta(KEY.pending) ?? 'null') as Partial<Pending> | null;
    if (
      value === null ||
      typeof value.state_sha256 !== 'string' ||
      typeof value.verifier !== 'string' ||
      typeof value.app_key !== 'string' ||
      typeof value.expires_ms !== 'number'
    )
      return null;
    return value as Pending;
  } catch {
    return null;
  }
}

/**
 * Keeps a connection the owner starts (inside the caller's transaction) and answers the authorization URL; a new one
 * replaces one not finished.
 */
export function startConnect(
  store: Store,
  endpoints: DropboxEndpoints,
  host: string,
  input: {
    readonly appKey: string;
    readonly state: string;
    readonly stateSha256: string;
    readonly verifier: string;
    readonly challenge: string;
    readonly expiresMs: number;
  },
): string {
  const pending: Pending = {
    state_sha256: input.stateSha256,
    verifier: input.verifier,
    app_key: input.appKey,
    expires_ms: input.expiresMs,
  };
  store.setMeta(KEY.pending, JSON.stringify(pending));
  return authorizeUrl(endpoints, {
    appKey: input.appKey,
    challenge: input.challenge,
    redirectUri: redirectUri(host),
    state: input.state,
  });
}

export type ConnectOutcome = 'connected' | 'denied' | 'expired' | 'failed';

/** A new target writes everything again: every day dirty, the folder checked again, VERSION and state.json again. */
function resetTarget(store: Store, target: string): void {
  store.run(`UPDATE archive_days SET dirty = 1, content_hash = NULL WHERE dirty = 0 OR content_hash IS NOT NULL`);
  store.deleteMeta(KEY.checked, KEY.version, KEY.synced);
  store.setMeta(KEY.target, target);
}

/** Forgets the connection (the App key and what was written stay, for the same target again). */
function forget(store: Store): void {
  store.deleteMeta(KEY.refresh, KEY.name, KEY.connected, KEY.pending, KEY.retry, KEY.asked, KEY.failures);
}

/**
 * GET /api/dropbox/callback?code=…&state=… (or `error=…` when the owner declined): the state checked once against the
 * connection the owner started, the code exchanged with its verifier, the refresh token kept.
 */
export async function finishConnect(ctx: BackupContext, search: string): Promise<ConnectOutcome> {
  const { store } = ctx;
  const params = new URLSearchParams(search);
  const state = params.get('state') ?? '';
  const pending = readPending(store);
  if (pending === null || pending.expires_ms <= ctx.now || state === '' || state.length > 256) return 'expired';
  if (!constantTimeEqual(await sha256Hex(new TextEncoder().encode(state)), pending.state_sha256)) return 'expired';
  ctx.transact(() => {
    store.deleteMeta(KEY.pending);
  });
  if (params.has('error')) return 'denied';
  const code = params.get('code') ?? '';
  if (code === '' || code.length > 1024) return 'failed';
  let exchanged: Awaited<ReturnType<typeof exchangeCode>>;
  try {
    exchanged = await exchangeCode(ctx.fetch, ctx.endpoints, {
      appKey: pending.app_key,
      code,
      verifier: pending.verifier,
      redirectUri: redirectUri(ctx.host),
    });
  } catch (error) {
    console.log(
      JSON.stringify({ event: 'dropbox_connect', code: error instanceof DropboxError ? error.code : 'dropbox_failed' }),
    );
    return 'failed';
  }
  let name = '';
  try {
    name = await accountName(ctx.fetch, ctx.endpoints, exchanged.access.token);
  } catch {
    // The name only labels the connection.
  }
  const target = `${exchanged.accountId} ${pending.app_key}`;
  ctx.transact(() => {
    if (store.getMeta(KEY.target) !== target) resetTarget(store, target);
    store.setMeta(KEY.appKey, pending.app_key);
    store.setMeta(KEY.refresh, exchanged.refreshToken);
    store.setMeta(KEY.name, name);
    store.setMeta(KEY.connected, String(ctx.now));
    store.deleteMeta(KEY.error, KEY.retry, KEY.asked, KEY.failures);
  });
  ctx.session.token = exchanged.access.token;
  ctx.session.expiresAt = Date.now() + exchanged.access.expiresInMs;
  return 'connected';
}

/** The subrequests and the wall time a pass (or a disconnection) may still spend. */
class Budget {
  private left: number;
  private readonly deadline: number;

  constructor(subrequests: number, ms: number) {
    this.left = subrequests;
    this.deadline = Date.now() + ms;
  }

  has(count: number): boolean {
    return this.left >= count && Date.now() < this.deadline;
  }

  spend(count = 1): void {
    this.left -= count;
  }

  /** The subrequests spent of `total`, what the budget began with. */
  spent(total: number): number {
    return total - this.left;
  }
}

/** The access token, refreshed when it is missing or near its end. */
async function accessToken(ctx: BackupContext, conn: Connection, budget: Budget): Promise<string> {
  const { session } = ctx;
  if (session.token !== null && session.expiresAt - DROPBOX_TOKEN_MARGIN_MS > Date.now()) return session.token;
  budget.spend();
  const access = await refreshAccess(ctx.fetch, ctx.endpoints, {
    appKey: conn.appKey,
    refreshToken: conn.refreshToken,
  });
  session.token = access.token;
  session.expiresAt = Date.now() + access.expiresInMs;
  return access.token;
}

/** Revokes the token at Dropbox (best effort) and forgets the connection. */
export async function disconnect(ctx: BackupContext): Promise<void> {
  const conn = connection(ctx.store);
  if (conn === null) return;
  let revoked = false;
  try {
    const token = await accessToken(ctx, conn, new Budget(2, 2 * DROPBOX_TIMEOUT_MS));
    await revokeToken(ctx.fetch, ctx.endpoints, token);
    revoked = true;
  } catch (error) {
    // A refresh token Dropbox no longer accepts is revoked already.
    revoked = error instanceof DropboxError && error.code === 'dropbox_refused';
  }
  ctx.session.token = null;
  ctx.transact(() => {
    forget(ctx.store);
    if (revoked) ctx.store.deleteMeta(KEY.error);
    else ctx.store.setMeta(KEY.error, JSON.stringify({ code: 'dropbox_revoke_failed', ms: ctx.now }));
  });
}

// ---- the pass ------------------------------------------------------------------------------------------------------

/** A failure of recall's own side during a pass (R2), with its code. */
class PassFailure extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

const utf8 = (text: string) => new TextEncoder().encode(text);

async function put(
  ctx: BackupContext,
  token: string,
  path: string,
  { bytes, mode, hash }: { readonly bytes: Uint8Array; readonly mode: 'add' | 'overwrite'; readonly hash?: string },
): Promise<string> {
  const digest = hash ?? (await contentHash(bytes));
  await uploadFile(ctx.fetch, ctx.endpoints, token, { path: `/${path}`, bytes, mode, contentHash: digest });
  return digest;
}

/**
 * The folder's state.json, when it has one, must be of this feed: an archive holds one feed only. Answers whether that
 * holds; when the folder has the archive of the recall this one replaces, this one becomes that feed instead, takes its
 * settings, and reads its records back from the next pass on.
 */
async function checkFolder({ ctx, conn, token, budget }: Pass): Promise<boolean> {
  const { store, now } = ctx;
  budget.spend();
  const bytes = await downloadFile(ctx.fetch, ctx.endpoints, token, '/state.json');
  let feed: unknown = null;
  try {
    feed =
      bytes === null
        ? store.feedId()
        : (JSON.parse(new TextDecoder().decode(bytes)) as { feed_id?: unknown } | null)?.feed_id;
  } catch {
    // Not an archive's state.json: never written over.
  }
  if (feed === store.feedId()) {
    ctx.transact(() => {
      store.setMeta(KEY.checked, conn.target);
    });
    return true;
  }
  const lost = bytes === null ? null : predecessor(store, bytes);
  if (lost === null) throw new DropboxError('dropbox_other_feed');
  budget.spend();
  const settings = await downloadFile(ctx.fetch, ctx.endpoints, token, `/${SETTINGS_FILE}`, SETTINGS_MAX_BYTES);
  ctx.transact(() => {
    const mobile = takeSettings(store, settings, now);
    beginRestore(store, lost, { target: conn.target, mobile, now });
    store.setMeta(KEY.synced, String(lost.syncedSeq));
  });
  return false;
}

/** One archive pass's means: the context, the connection and its token, the subrequest budget and the warnings. */
interface Pass {
  readonly ctx: BackupContext;
  readonly conn: Connection;
  readonly token: string;
  readonly budget: Budget;
  readonly warn: (code: string) => void;
}

/**
 * The blobs a day's lines refer to, each written once. 'more': the budget ran out; 'again': a blob's record was
 * deleted since the day was read (render it again). A live record whose object R2 lacks or holds with other bytes is
 * a loss recall reports (blob_missing, blob_corrupt) without holding the archive back.
 */
async function writeBlobs(pass: Pass, blobs: readonly DayBlob[]): Promise<'ok' | 'more' | 'again'> {
  const { ctx, conn, token, budget, warn } = pass;
  const { store } = ctx;
  for (const blob of blobs) {
    if (
      store.one(`SELECT 1 AS x FROM archive_blobs WHERE path = ? AND target = ?`, blob.path, conn.target) !== undefined
    )
      continue;
    // The blob's read and write, and its day's file after it.
    if (!budget.has(3)) return 'more';
    budget.spend();
    let bytes: Uint8Array | null;
    try {
      const object = await ctx.bucket.get(blobKey(blob.path));
      bytes = object === null ? null : new Uint8Array(await object.arrayBuffer());
    } catch {
      throw new PassFailure('r2_unavailable');
    }
    if (bytes === null || bytes.byteLength !== blob.size || (await sha256Hex(bytes)) !== blob.sha256) {
      const live =
        store.one(
          `SELECT 1 AS x FROM documents d JOIN pages p ON p.rowid = d.page_rowid WHERE d.blob_path = ? OR d.screenshot_path = ?`,
          blob.path,
          blob.path,
        ) !== undefined;
      if (!live) return 'again';
      const code = bytes === null ? 'blob_missing' : 'blob_corrupt';
      ctx.transact(() => {
        store.pushError(code);
      });
      console.log(JSON.stringify({ event: 'archive', code }));
      continue;
    }
    budget.spend();
    let hash = await contentHash(bytes);
    try {
      await put(ctx, token, `blobs/${blob.path}`, { bytes, mode: 'add', hash });
    } catch (error) {
      // Another file holds the path: left as it is (a blob is never written over), and said. Recorded without a hash,
      // so it is not tried again, and retention never takes the text for archived.
      if (!(error instanceof DropboxError && error.code === 'dropbox_conflict')) throw error;
      warn('dropbox_conflict');
      hash = '';
    }
    ctx.transact(() => {
      store.run(
        `INSERT INTO archive_blobs (path, target, content_hash) VALUES (?, ?, ?) ON CONFLICT (path) DO UPDATE SET target = excluded.target, content_hash = excluded.content_hash`,
        blob.path,
        conn.target,
        hash,
      );
      store.setMeta(KEY.upload, String(ctx.now));
    });
  }
  return 'ok';
}

/** Records a failed pass and when to try again; `dropbox_refused` disconnects. */
function failed(ctx: BackupContext, error: unknown): PassResult {
  const { store } = ctx;
  const code = error instanceof DropboxError || error instanceof PassFailure ? error.code : 'archive_failed';
  const failures = Number(store.getMeta(KEY.failures) ?? '0') + 1;
  const backoff = Math.min(ARCHIVE_RETRY_MAX_MS, ARCHIVE_RETRY_FIRST_MS * 2 ** Math.min(failures - 1, 16));
  const asked = error instanceof DropboxError ? error.retryAfterMs : null;
  const at = ctx.now + (asked === null ? backoff : Math.min(ARCHIVE_RETRY_MAX_MS, Math.max(asked, SECOND)));
  if (code === 'dropbox_token' || code === 'dropbox_refused') ctx.session.token = null;
  ctx.transact(() => {
    store.setMeta(KEY.error, JSON.stringify({ code, ms: ctx.now }));
    store.pushError(code);
    if (code === 'dropbox_refused') forget(store);
    else {
      store.setMeta(KEY.failures, String(failures));
      store.setMeta(KEY.retry, String(at));
      if (asked === null) store.deleteMeta(KEY.asked);
      else store.setMeta(KEY.asked, '1');
    }
  });
  console.log(JSON.stringify({ event: 'archive', code }));
  return code === 'dropbox_refused' ? { state: 'idle' } : { state: 'retry', at };
}

/** Every dirty day's blobs and file, in batches; false when the budget or the render cap ran out first. */
async function writeDays(pass: Pass): Promise<boolean> {
  const { ctx, token, budget } = pass;
  const { store } = ctx;
  let rendered = 0;
  for (let days = dirtyDays(store, 8); days.length > 0; days = dirtyDays(store, 8)) {
    for (const day of days) {
      if (!budget.has(1) || rendered >= ARCHIVE_RENDER_MAX) return false;
      const file = renderDay(store, day);
      rendered += file.count;
      const blobs = await writeBlobs(pass, file.blobs);
      if (blobs !== 'ok') return false;
      const bytes = utf8(file.text);
      const hash = await contentHash(bytes);
      // A day written before with these bytes, or never written and empty, needs no call.
      const upload = hash !== day.content_hash && !(file.count === 0 && day.content_hash === null);
      if (upload) {
        if (!budget.has(1)) return false;
        budget.spend();
        await put(ctx, token, dayPath(day.day), { bytes, mode: 'overwrite', hash });
      }
      ctx.transact(() => {
        store.run(
          `UPDATE archive_days SET dirty = 0, content_hash = ? WHERE day = ?`,
          upload ? hash : day.content_hash,
          day.day,
        );
        if (upload) store.setMeta(KEY.upload, String(ctx.now));
      });
    }
  }
  return true;
}

/** settings.json, when the owner's settings are not in the target yet. */
async function dueSettings(
  store: Store,
  target: string,
): Promise<{ readonly bytes: Uint8Array; readonly hash: string; readonly record: string } | null> {
  const text = settingsText(store);
  const written = store.getMeta(KEY.settings);
  if (written === null && text === NEW_SETTINGS) return null;
  const bytes = utf8(text);
  const hash = await contentHash(bytes);
  const record = `${target} ${hash}`;
  return written === record ? null : { bytes, hash, record };
}

/** Writes what the folder lacks of the changes up to `scanned` and of the settings; false when work is left. */
async function writeArchive(pass: Pass, scanned: number): Promise<boolean> {
  const { ctx, conn, token, budget } = pass;
  const { store } = ctx;
  if (store.getMeta(KEY.checked) !== conn.target && !(await checkFolder(pass))) return false;
  if (store.getMeta(KEY.version) !== conn.target) {
    budget.spend();
    await put(ctx, token, 'VERSION', { bytes: utf8(VERSION_TEXT), mode: 'overwrite' });
    ctx.transact(() => {
      store.setMeta(KEY.version, conn.target);
      store.setMeta(KEY.upload, String(ctx.now));
    });
  }
  if (!(await writeDays(pass))) return false;
  if (!stateWritten(store) || syncedSeq(store) < scanned) {
    if (!budget.has(1)) return false;
    budget.spend();
    await put(ctx, token, 'state.json', {
      bytes: utf8(stateText(store.feedId(), `https://${ctx.host}`, scanned, ctx.now)),
      mode: 'overwrite',
    });
    ctx.transact(() => {
      store.setMeta(KEY.synced, String(scanned));
      store.setMeta(KEY.upload, String(ctx.now));
    });
  }
  const settings = await dueSettings(store, conn.target);
  if (settings === null) return true;
  if (!budget.has(1)) return false;
  budget.spend();
  await put(ctx, token, SETTINGS_FILE, { ...settings, mode: 'overwrite' });
  ctx.transact(() => {
    store.setMeta(KEY.settings, settings.record);
  });
  return true;
}

/** Whether the target holds every change up to `scanned` and the settings. */
async function written(store: Store, target: string, scanned: number): Promise<boolean> {
  return (
    store.getMeta(KEY.checked) === target &&
    store.getMeta(KEY.version) === target &&
    !anyDirty(store) &&
    stateWritten(store) &&
    syncedSeq(store) >= scanned &&
    (await dueSettings(store, target)) === null
  );
}

/** What the pass does: a step of the day files a restore reads, or what the folder lacks and then a step of the texts. */
async function runPass(pass: Pass, restore: Restore | null, scanned: number): Promise<boolean> {
  const { ctx, token } = pass;
  const reading: Reading = {
    ...ctx,
    read: (path, maxBytes) => downloadFile(ctx.fetch, ctx.endpoints, token, `/${path}`, maxBytes),
  };
  if (restore?.phase === 'days') {
    await restoreDays(reading, restore);
    return false;
  }
  if (!(await writeArchive(pass, scanned))) return false;
  return restore === null || !(await restoreTexts(reading, restore));
}

/** One archive pass (the alarm's, one at a time with uploads); see the file's comment. */
export async function archivePass(ctx: BackupContext): Promise<PassResult> {
  const { store } = ctx;
  const conn = connection(store);
  if (conn === null) return { state: 'idle' };
  const retryAt = Number(store.getMeta(KEY.retry) ?? '0');
  if (retryAt > ctx.now) return { state: 'retry', at: retryAt };
  const restore = unfinishedRestore(store);
  // The days of this store's own changes are found once every older line is back: a day's file is written whole.
  if (restore?.phase !== 'days' && !ctx.transact(() => scanStep(store, ARCHIVE_SCAN_ROWS))) return { state: 'more' };
  const scanned = scannedSeq(store);
  if (restore === null && (await written(store, conn.target, scanned))) return { state: 'done', subrequests: 0 };
  const budget = new Budget(ARCHIVE_SUBREQUESTS, ARCHIVE_PASS_MS);
  const warnings: string[] = [];
  const warn = (code: string) => {
    warnings.push(code);
    ctx.transact(() => {
      store.pushError(code);
    });
  };
  try {
    if (restore !== null && restore.target !== conn.target) throw new PassFailure('restore_other_folder');
    const token = await accessToken(ctx, conn, budget);
    const done = await runPass({ ctx, conn, token, budget, warn }, restore, scanned);
    if (!done && restore === null) return { state: 'more' };
    const left = warnings[warnings.length - 1] ?? null;
    ctx.transact(() => {
      store.deleteMeta(KEY.retry, KEY.asked, KEY.failures);
      if (left === null) store.deleteMeta(KEY.error);
      else store.setMeta(KEY.error, JSON.stringify({ code: left, ms: ctx.now }));
    });
    return done ? { state: 'done', subrequests: budget.spent(ARCHIVE_SUBREQUESTS) } : { state: 'more' };
  } catch (error) {
    return failed(ctx, error);
  }
}

// ---- the monthly read-back (restore drill) -------------------------------------------------------------------------------

/**
 * The read-back's outcome: `ok`, a finding (the archive is not what recall wrote or holds), or `provider_error` (it
 * could not read: Dropbox failed, or its budget ran out), which is no finding.
 */
export type DrillOutcome =
  | 'ok'
  | 'version_mismatch'
  | 'state_mismatch'
  | 'file_missing'
  | 'day_mismatch'
  | 'record_missing'
  | 'blob_mismatch'
  | 'provider_error';

/** The read-back's facts in meta: when the archive first completed a pass, how the last one ended, the last pass. */
interface DrillRecord {
  readonly first_ms: number;
  readonly last_ms: number | null;
  readonly outcome: DrillOutcome | null;
  readonly passed_ms: number | null;
}

const DRILL_KEY = 'archive_drill';

function readDrill(store: Store): DrillRecord | null {
  try {
    const value = JSON.parse(store.getMeta(DRILL_KEY) ?? 'null') as Partial<DrillRecord> | null;
    return value !== null && typeof value.first_ms === 'number' ? (value as DrillRecord) : null;
  } catch {
    return null;
  }
}

function drillDue(record: DrillRecord, now: number): boolean {
  if (record.last_ms === null) return now - record.first_ms >= DRILL_FIRST_MS;
  return now - record.last_ms >= (record.outcome === 'ok' ? DRILL_INTERVAL_MS : DRILL_RETRY_MS);
}

/** ops-v1's part of the read-back: its last finding (not `provider_error`), no pass for DRILL_STALE_MS, and its age. */
export function drillReport(
  store: Store,
  now: number,
): { readonly failed: boolean; readonly stale: boolean; readonly passedAgeHours: number | null } {
  const record = readDrill(store);
  if (record === null) return { failed: false, stale: false, passedAgeHours: null };
  return {
    failed: record.outcome !== null && record.outcome !== 'ok' && record.outcome !== 'provider_error',
    stale: now - (record.passed_ms ?? record.first_ms) > DRILL_STALE_MS,
    passedAgeHours: record.passed_ms === null ? null : Math.floor((now - record.passed_ms) / HOUR),
  };
}

class DrillFinding extends Error {
  readonly outcome: DrillOutcome;

  constructor(outcome: DrillOutcome) {
    super(outcome);
    this.outcome = outcome;
  }
}

function randomBelow(n: number): number {
  return n <= 0 ? 0 : (crypto.getRandomValues(new Uint32Array(1))[0] ?? 0) % n;
}

/** state.json must be this version's, of this feed, kept by `dropbox`, at the seq recall last wrote. */
function checkState(text: string, feedId: string, synced: number): void {
  type ArchiveState = { version?: unknown; feed_id?: unknown; consumer?: unknown; synced_seq?: unknown } | null;
  let state: ArchiveState;
  try {
    state = JSON.parse(text) as ArchiveState;
  } catch {
    state = null;
  }
  if (
    state?.version !== ARCHIVE_VERSION ||
    state.feed_id !== feedId ||
    state.consumer !== ARCHIVE_KEEPER ||
    state.synced_seq !== synced
  )
    throw new DrillFinding('state_mismatch');
}

/** The newest DRILL_NEWEST_DAYS written days and DRILL_SAMPLED_DAYS older ones at random. */
function sampledDays(store: Store): DayRow[] {
  const written = `FROM archive_days WHERE dirty = 0 AND content_hash IS NOT NULL`;
  const days = store.all<DayRow>(`SELECT * ${written} ORDER BY day DESC LIMIT ?`, DRILL_NEWEST_DAYS);
  const older = store.count(`SELECT count(*) AS n ${written}`) - days.length;
  for (let i = 0; i < DRILL_SAMPLED_DAYS && older > 0; i++) {
    const day = store.one<DayRow>(
      `SELECT * ${written} ORDER BY day DESC LIMIT 1 OFFSET ?`,
      DRILL_NEWEST_DAYS + randomBelow(older),
    );
    if (day !== undefined && !days.some((row) => row.day === day.day)) days.push(day);
  }
  return days;
}

/** The SHA-256 the record of a blob gives it; undefined when the owner deleted the record since. */
function digestOf(store: Store, path: string): string | undefined {
  const row = store.one<{ blob_path: string; sha256: string; screenshot_sha256: string }>(
    `SELECT blob_path, sha256, screenshot_sha256 FROM documents WHERE id = ?`,
    documentIdOfPath(path),
  );
  return row?.blob_path === path ? row.sha256 : row?.screenshot_sha256;
}

/**
 * Reads the archive back from Dropbox and checks it against what recall wrote and holds: VERSION; state.json (this
 * feed, kept by `dropbox`, the seq recall last wrote); the newest DRILL_NEWEST_DAYS written days and DRILL_SAMPLED_DAYS
 * older ones at random, each file with the content hash recall recorded and every change recall holds for that day one
 * of its lines, byte for byte (the day rendered again from the same rows, by its recorded seq range); and
 * DRILL_SAMPLED_BLOBS blobs written to this connection at random, each with the content hash recorded. Throws a
 * DrillFinding, or anything else when it could not read.
 */
async function readBack(ctx: BackupContext, conn: Connection, synced: number): Promise<void> {
  const { store } = ctx;
  const budget = new Budget(DRILL_SUBREQUESTS, DRILL_PASS_MS);
  const token = await accessToken(ctx, conn, budget);
  const read = async (path: string): Promise<Uint8Array> => {
    if (!budget.has(1)) throw new DropboxError('archive_budget');
    budget.spend();
    const bytes = await downloadFile(ctx.fetch, ctx.endpoints, token, `/${path}`, DRILL_FILE_MAX_BYTES);
    if (bytes === null) throw new DrillFinding('file_missing');
    return bytes;
  };
  const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
  if (decode(await read('VERSION')) !== VERSION_TEXT) throw new DrillFinding('version_mismatch');
  checkState(decode(await read('state.json')), store.feedId(), synced);

  const days = sampledDays(store);
  let rendered = 0;
  for (const day of days) {
    if (rendered >= ARCHIVE_RENDER_MAX) break;
    const bytes = await read(dayPath(day.day));
    if ((await contentHash(bytes)) !== day.content_hash) throw new DrillFinding('day_mismatch');
    const lines = new Set(decode(bytes).split('\n'));
    const file = renderDay(store, day);
    rendered += file.count;
    if (file.text.split('\n').some((line) => line !== '' && !lines.has(line))) throw new DrillFinding('record_missing');
  }

  const last = store.one<{ n: number | null }>(`SELECT max(rowid) AS n FROM archive_blobs`)?.n ?? 0;
  const seen = new Set<string>();
  for (let i = 0; i < DRILL_SAMPLED_BLOBS && last > 0; i++) {
    const blob = store.one<{ path: string; content_hash: string }>(
      `SELECT path, content_hash FROM archive_blobs WHERE rowid >= ? AND target = ? AND content_hash != '' ORDER BY rowid LIMIT 1`,
      1 + randomBelow(last),
      conn.target,
    );
    if (blob === undefined || seen.has(blob.path)) continue;
    seen.add(blob.path);
    // A restored record's blob was never written from here: its line's own digest says what it must be.
    const restored = blob.content_hash === NAMED_BY_LINE;
    const expected = restored ? digestOf(store, blob.path) : blob.content_hash;
    if (expected === undefined) continue;
    const bytes = await read(`blobs/${blob.path}`);
    if ((await (restored ? sha256Hex(bytes) : contentHash(bytes))) !== expected)
      throw new DrillFinding('blob_mismatch');
  }
}

/**
 * The monthly read-back (../../docs/design.md §7.2), after an archive pass that wrote everything and left room for its
 * DRILL_SUBREQUESTS in the pass's own ARCHIVE_SUBREQUESTS: 'idle' unless one is due while the archive is connected and
 * not failing. It reads only; a finding is ops-v1's restore_drill_failed until one passes. Codes only in logs.
 */
export async function drillPass(ctx: BackupContext): Promise<'idle' | DrillOutcome> {
  const { store } = ctx;
  const conn = connection(store);
  const confirmed = archiveConfirmations(store);
  if (conn === null || confirmed === null) return 'idle';
  const record = readDrill(store);
  if (record === null) {
    // The archive's first complete pass arms it; the first read-back comes DRILL_FIRST_MS later.
    ctx.transact(() => {
      store.setMeta(
        DRILL_KEY,
        JSON.stringify({ first_ms: ctx.now, last_ms: null, outcome: null, passed_ms: null } satisfies DrillRecord),
      );
    });
    return 'idle';
  }
  if (!drillDue(record, ctx.now)) return 'idle';
  let outcome: DrillOutcome = 'ok';
  try {
    await readBack(ctx, conn, confirmed.syncedSeq);
  } catch (error) {
    outcome = error instanceof DrillFinding ? error.outcome : 'provider_error';
    if (error instanceof DropboxError && (error.code === 'dropbox_token' || error.code === 'dropbox_refused'))
      ctx.session.token = null;
  }
  const next: DrillRecord = {
    first_ms: record.first_ms,
    last_ms: ctx.now,
    outcome,
    passed_ms: outcome === 'ok' ? ctx.now : record.passed_ms,
  };
  ctx.transact(() => {
    store.setMeta(DRILL_KEY, JSON.stringify(next));
  });
  console.log(JSON.stringify({ event: 'archive_drill', outcome }));
  return outcome;
}

// ---- the status ------------------------------------------------------------------------------------------------------

function readError(store: Store): { readonly code: string; readonly ms: number } | null {
  try {
    const value = JSON.parse(store.getMeta(KEY.error) ?? 'null') as { code?: unknown; ms?: unknown } | null;
    return value !== null && typeof value.code === 'string' && typeof value.ms === 'number'
      ? { code: value.code, ms: value.ms }
      : null;
  } catch {
    return null;
  }
}

const number = (value: string | null): number | null => (value === null ? null : Number(value));

/**
 * The lag ops-v1 watches: since when a change has waited for Dropbox, counted from the connection at the earliest (a
 * first upload of an old store is no lag); null when connected and nothing waits, or when not connected.
 */
export function waitingSince(store: Store): number | null {
  if (!connected(store)) return null;
  const oldest = oldestUnsynced(store, syncedSeq(store));
  return oldest === null ? null : Math.max(oldest, number(store.getMeta(KEY.connected)) ?? oldest);
}

/** DropboxBackup: a few meta rows, and while connected the changes not in Dropbox (counted up to BEHIND_COUNT_MAX). */
export function backupMessage(store: Store): DropboxBackup {
  const isConnected = connected(store);
  const synced = syncedSeq(store);
  const oldest = isConnected ? oldestUnsynced(store, synced) : null;
  const error = readError(store);
  return create(DropboxBackupSchema, {
    name: 'dropboxBackup',
    appKey: store.getMeta(KEY.appKey) ?? '',
    connected: isConnected,
    accountDisplayName: isConnected ? (store.getMeta(KEY.name) ?? '') : '',
    connectTime: time(isConnected ? number(store.getMeta(KEY.connected)) : null),
    lastUploadTime: time(number(store.getMeta(KEY.upload))),
    syncedSeq: synced,
    pendingCount: oldest === null ? 0 : behindCount(store, synced),
    oldestPendingTime: time(oldest),
    errorCode: error?.code ?? (unfinishedRestore(store) === null ? '' : 'archive_restoring'),
    errorTime: time(error?.ms ?? null),
  });
}

/** Owner-requested cold read; credentials stay here and downloaded content never returns to R2. */
export async function readArchive(ctx: BackupContext, blob: DayBlob): Promise<Uint8Array> {
  const conn = connection(ctx.store);
  if (conn === null) throw new DropboxError('archive_not_connected');
  const receipt = ctx.store.one<{ target: string; content_hash: string }>(
    `SELECT target, content_hash FROM archive_blobs WHERE path = ?`,
    blob.path,
  );
  if (receipt === undefined || receipt.content_hash === '') throw new DropboxError('archive_missing');
  if (receipt.target !== conn.target) throw new DropboxError('archive_other_target');
  const token = await accessToken(ctx, conn, new Budget(2, 2 * DROPBOX_TIMEOUT_MS));
  const bytes = await downloadFile(ctx.fetch, ctx.endpoints, token, `/${blobKey(blob.path)}`, blob.size);
  if (bytes === null) throw new DropboxError('archive_missing');
  if (bytes.length !== blob.size || (await sha256Hex(bytes)) !== blob.sha256) throw new DropboxError('archive_corrupt');
  return bytes;
}

// ---- Home's archive_sync_now (ops-catalog.ts) ---------------------------------------------------------------------------

/** What archive_sync_now decides by, from a few meta rows (no scan of the changes). */
export interface SyncFacts {
  /** Dropbox is connected: the switch of every pass, automatic or not. */
  readonly connected: boolean;
  /**
   * The archive is writing a backlog: a pass that did not fail scanned changes it has not finished writing (a pass is
   * running now, or the last one left work and the next comes within a minute, or a new target is written again).
   */
  readonly backlog: boolean;
  /** A change waits for Dropbox, or the target has no state.json of this store yet. */
  readonly pending: boolean;
}

export function syncFacts(store: Store): SyncFacts {
  const isConnected = connected(store);
  const synced = syncedSeq(store);
  return {
    connected: isConnected,
    backlog: isConnected && store.getMeta(KEY.failures) === null && synced < scannedSeq(store),
    pending: isConnected && (!stateWritten(store) || synced < store.headSeq()),
  };
}

/** Whether a pass at `now` may call Dropbox: false while a wait Dropbox asked for (Retry-After) is ahead. */
export function dropboxAllows(store: Store, now: number): boolean {
  return store.getMeta(KEY.asked) === null || Number(store.getMeta(KEY.retry) ?? '0') <= now;
}

/** Ends recall's own backoff after failures (inside the caller's transaction), so that the next pass tries at once. */
export function skipBackoff(store: Store): void {
  if (store.getMeta(KEY.asked) === null) store.deleteMeta(KEY.retry);
}

/** The code a pass at `now` that did not finish recorded (its failure, `dropbox_refused` included), or null. */
export function passFailure(store: Store, now: number): string | null {
  const error = readError(store);
  return error !== null && error.ms === now ? error.code : null;
}
