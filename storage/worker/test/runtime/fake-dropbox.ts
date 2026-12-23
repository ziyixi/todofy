/** Dropbox as Storage calls it, in memory: files with revisions, upload sessions, listings, and the faults a test sets. */
import { createHash } from 'node:crypto';

export const HASH = (bytes: Uint8Array): string => {
  const hash = createHash('sha256');
  for (let at = 0; at < bytes.byteLength; at += 4 * 1024 * 1024)
    hash.update(
      createHash('sha256')
        .update(bytes.subarray(at, at + 4 * 1024 * 1024))
        .digest(),
    );
  return hash.digest('hex');
};

interface File {
  readonly bytes: Uint8Array;
  readonly revision: string;
  readonly modified?: string;
}
interface ProviderPage {
  readonly entries: readonly Record<string, unknown>[];
  readonly has_more: boolean;
  readonly cursor: string;
}
interface Session {
  readonly bytes: Uint8Array;
  readonly closed: boolean;
}
interface AppendEntry {
  readonly cursor: { readonly session_id: string; readonly offset: number };
  readonly length: number;
  readonly close: boolean;
}
interface FinishEntry {
  readonly cursor: { readonly session_id: string; readonly offset: number };
  readonly commit: {
    readonly path: string;
    readonly mode: { readonly '.tag': string; readonly update?: string };
    readonly autorename: boolean;
    readonly strict_conflict: boolean;
    readonly mute: boolean;
  };
}

/** A JSON-argument call's fields the fake reads: a path, a listing cursor and a page size. */
type ListArgument = { path?: string; cursor?: string; limit?: number; recursive?: boolean };

export class FakeDropbox {
  readonly files = new Map<string, File>();
  readonly folders = new Set<string>();
  readonly calls: { readonly path: string; readonly argument: unknown }[] = [];
  refreshes = 0;
  listPages: readonly ProviderPage[] | null = null;
  /** A listing that is not recursive answers a folder's own entries, its subfolders as folders, as Dropbox does. */
  childrenOnly = false;
  batchFault:
    | 'start_rate'
    | 'append_rate'
    | 'append_partial'
    | 'finish_rate'
    | 'finish_partial'
    | 'finish_failure'
    | 'finish_unknown'
    | 'finish_metadata'
    | null = null;
  uploadFault: 'insufficient_space' | null = null;
  /** Dropbox's folder lock: a commit takes `commitMs`, and one that finds `commitLimit` others running is refused. */
  commitMs = 0;
  commitLimit = Infinity;
  commitRetryAfter = 1;
  /** Every commit in the order it was answered: its namespace, how many ran beside it, and whether it was refused. */
  readonly commits: { readonly namespace: string; readonly beside: readonly string[]; readonly refused: boolean }[] =
    [];
  private readonly committing: string[] = [];
  /** The account's space, or a token without account_info.read. */
  space: { readonly used: number; readonly allocated: number } | 'missing_scope' = {
    used: 600 * 2 ** 30,
    allocated: 2 * 2 ** 40,
  };
  spaceReads = 0;
  private readonly sessions = new Map<string, Session>();
  private sessionSequence = 0;
  private fileSessionSequence = 0;
  private revision = 0;

  metadata(path: string, file: File): Record<string, unknown> {
    return {
      name: path.split('/').pop(),
      path_display: path,
      path_lower: path.toLowerCase(),
      rev: file.revision,
      size: file.bytes.byteLength,
      content_hash: HASH(file.bytes),
      server_modified: file.modified ?? '2026-01-01T00:00:00Z',
    };
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (!/\/(?:upload|finish_batch_v2|move_v2|delete_v2)$/.test(url.pathname)) return this.answer(request, url);
    const argument = request.headers.get('dropbox-api-arg') ?? (await request.clone().text());
    const namespace = /\/namespaces\/([^/"]+)/.exec(argument)?.[1] ?? '';
    const beside = [...this.committing];
    const refused = beside.length >= this.commitLimit;
    this.commits.push({ namespace, beside, refused });
    if (refused) {
      await request.body?.cancel();
      return Response.json(
        { error_summary: 'too_many_write_operations/', error: { '.tag': 'too_many_write_operations' } },
        { status: 429, headers: { 'retry-after': String(this.commitRetryAfter) } },
      );
    }
    this.committing.push(namespace);
    try {
      if (this.commitMs > 0) await new Promise((done) => setTimeout(done, this.commitMs));
      return await this.answer(request, url);
    } finally {
      this.committing.splice(this.committing.indexOf(namespace), 1);
    }
  }

  private async answer(request: Request, url: URL): Promise<Response> {
    if (!['api.dropboxapi.com', 'content.dropboxapi.com'].includes(url.hostname))
      throw new Error('unexpected external host in synthetic test');
    if (url.pathname === '/oauth2/token') return this.token(request);
    if (request.headers.get('authorization') !== 'Bearer synthetic-private-access')
      return new Response(null, { status: 401 });
    if (url.pathname === '/2/auth/token/revoke') return new Response('null');
    if (url.pathname === '/2/users/get_space_usage') return this.spaceUsage();
    if (url.pathname === '/2/files/upload_session/start') return this.startSession(request, url);
    if (url.pathname === '/2/files/upload_session/start_batch') return this.startBatch(request, url);
    if (url.pathname === '/2/files/upload_session/append_batch') return this.appendBatch(request, url);
    if (url.pathname === '/2/files/upload_session/finish_batch_v2') return this.finishBatch(request, url);
    if (url.pathname === '/2/files/upload') return this.upload(request, url);
    if (url.pathname === '/2/files/download') return this.download(request, url);
    const argument: ListArgument = await request.json();
    this.calls.push({ path: url.pathname, argument });
    if (url.pathname === '/2/files/move_v2') return this.move(argument);
    if (url.pathname === '/2/files/delete_v2') return this.remove(argument);
    if (url.pathname === '/2/files/get_metadata') return this.getMetadata(argument);
    if (url.pathname === '/2/files/list_folder' || url.pathname === '/2/files/list_folder/continue')
      return this.list(url, argument);
    throw new Error('unexpected synthetic Dropbox method');
  }

  /** A listing: the configured pages when there are some, else the stored files under the folder. */
  private list(url: URL, argument: ListArgument): Response {
    if (this.listPages !== null) return this.listPage(this.listPages, url, argument);
    if (url.pathname === '/2/files/list_folder' || argument.cursor?.startsWith('synthetic-page:') === true)
      return this.listFolder(url, argument);
    throw new Error('unexpected synthetic Dropbox method');
  }

  /** The OAuth token endpoint: PKCE codes and refreshes, never an app secret. */
  private async token(request: Request): Promise<Response> {
    const form = new URLSearchParams(await request.text());
    if (form.has('client_secret')) throw new Error('PKCE must not use an app secret');
    if (form.get('grant_type') === 'authorization_code') {
      if (form.get('code') !== 'synthetic-code')
        return Response.json(
          { error: 'invalid_grant', error_description: 'synthetic provider detail' },
          { status: 400 },
        );
      return Response.json({
        refresh_token: 'synthetic-private-refresh',
        access_token: 'synthetic-private-access',
        expires_in: 3600,
      });
    }
    this.refreshes++;
    if (form.get('refresh_token') !== 'synthetic-private-refresh') throw new Error('wrong synthetic refresh token');
    return Response.json({ access_token: 'synthetic-private-access', expires_in: 3600 });
  }

  /** The account's space, or a token without its scope. */
  private spaceUsage(): Response {
    this.spaceReads++;
    if (this.space === 'missing_scope')
      return Response.json(
        {
          error_summary: 'missing_scope/..',
          error: { '.tag': 'missing_scope', required_scope: 'account_info.read' },
        },
        { status: 401 },
      );
    return Response.json({
      used: this.space.used,
      allocation: { '.tag': 'individual', allocated: this.space.allocated },
    });
  }

  /** One file's bytes in a session closed at once. */
  private async startSession(request: Request, url: URL): Promise<Response> {
    const argument = JSON.parse(request.headers.get('dropbox-api-arg') ?? '{}') as {
      close: boolean;
      content_hash?: string;
    };
    this.calls.push({ path: url.pathname, argument });
    if (!argument.close) throw new Error('a single file needs a closed session');
    if (this.batchFault === 'start_rate') return Response.json({}, { status: 429, headers: { 'retry-after': '3' } });
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (argument.content_hash !== undefined && HASH(bytes) !== argument.content_hash)
      return Response.json({ error: { '.tag': 'content_hash_mismatch' } }, { status: 409 });
    const session_id = 'synthetic-file-session-' + String(++this.fileSessionSequence);
    this.sessions.set(session_id, { bytes, closed: true });
    return Response.json({ session_id });
  }

  /** Opens one upload session per object. */
  private async startBatch(request: Request, url: URL): Promise<Response> {
    const argument: { num_sessions: number } = await request.json();
    this.calls.push({ path: url.pathname, argument });
    if (this.batchFault === 'start_rate') return Response.json({}, { status: 429, headers: { 'retry-after': '3' } });
    const session_ids = Array.from(
      { length: argument.num_sessions },
      () => 'synthetic-session-' + String(++this.sessionSequence),
    );
    for (const id of session_ids) this.sessions.set(id, { bytes: new Uint8Array(), closed: false });
    return Response.json({ session_ids });
  }

  /** Fills and closes each session from the body, checked against the batch's content hash. */
  private async appendBatch(request: Request, url: URL): Promise<Response> {
    const argument = JSON.parse(request.headers.get('dropbox-api-arg') ?? '{}') as {
      entries: AppendEntry[];
      content_hash: string;
    };
    this.calls.push({ path: url.pathname, argument });
    if (this.batchFault === 'append_rate') return Response.json({}, { status: 429, headers: { 'retry-after': '3' } });
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (
      HASH(bytes) !== argument.content_hash ||
      argument.entries.reduce((total, entry) => total + entry.length, 0) !== bytes.byteLength
    )
      return Response.json({}, { status: 400 });
    let offset = 0;
    const entries = argument.entries.map((entry, index) => {
      const content = bytes.slice(offset, offset + entry.length);
      offset += entry.length;
      if (entry.cursor.offset !== 0 || !entry.close || !this.sessions.has(entry.cursor.session_id))
        throw new Error('invalid synthetic session append');
      if (this.batchFault === 'append_partial' && index === 1)
        return { '.tag': 'failure', failure: { '.tag': 'incorrect_offset', correct_offset: 1 } };
      this.sessions.set(entry.cursor.session_id, { bytes: content, closed: true });
      return { '.tag': 'success' };
    });
    return Response.json({ entries });
  }

  /** Commits each closed session create-only or over the revision it names, or answers the configured fault. */
  private async finishBatch(request: Request, url: URL): Promise<Response> {
    const argument: { entries: FinishEntry[] } = await request.json();
    this.calls.push({ path: url.pathname, argument });
    if (this.batchFault === 'finish_rate') return Response.json({}, { status: 429, headers: { 'retry-after': '3' } });
    const entries = argument.entries.map((entry, index) => {
      const { mode, path } = entry.commit;
      if (entry.commit.autorename || !entry.commit.strict_conflict || !entry.commit.mute)
        throw new Error('commit lost strict CAS');
      if (this.batchFault === 'finish_partial' && index === 1)
        return { '.tag': 'failure', failure: { '.tag': 'path', path: { '.tag': 'insufficient_space' } } };
      if (this.batchFault === 'finish_failure' && index === 1)
        return { '.tag': 'failure', failure: { '.tag': 'path', path: { '.tag': 'no_write_permission' } } };
      const refused = this.writeError(path, mode);
      if (refused !== null) return { '.tag': 'failure', failure: { '.tag': 'path', path: refused } };
      const session = this.sessions.get(entry.cursor.session_id);
      if (!session?.closed || session.bytes.byteLength !== entry.cursor.offset)
        throw new Error('invalid synthetic finish cursor');
      const file = { bytes: session.bytes, revision: 'rev' + String(++this.revision) };
      this.files.set(path, file);
      return {
        ...this.metadata(path, file),
        '.tag': 'success',
        ...(this.batchFault === 'finish_metadata' && index === 1 ? { content_hash: 'f'.repeat(64) } : {}),
      };
    });
    if (this.batchFault === 'finish_unknown') throw new Error('synthetic unknown commit outcome');
    return Response.json({ entries });
  }

  /** Why a commit cannot store a file here: a full Dropbox, or a path or revision that is not what `mode` names. */
  private writeError(path: string, mode: FinishEntry['commit']['mode']): Record<string, unknown> | null {
    if (this.uploadFault === 'insufficient_space') return { '.tag': 'insufficient_space' };
    const existing = this.files.get(path);
    const free =
      mode['.tag'] === 'update'
        ? existing !== undefined && existing.revision === mode.update
        : existing === undefined && !this.folders.has(path);
    if (free) return null;
    return { '.tag': 'conflict', conflict: { '.tag': existing === undefined ? 'folder' : 'file' } };
  }

  /** A single upload, create-only or against a revision. */
  private async upload(request: Request, url: URL): Promise<Response> {
    const argument = JSON.parse(request.headers.get('dropbox-api-arg') ?? '{}') as {
      path: string;
      mode: { '.tag': string; update?: string };
      strict_conflict: boolean;
      autorename: boolean;
      content_hash?: string;
    };
    this.calls.push({ path: url.pathname, argument });
    const existing = this.files.get(argument.path);
    if (!argument.strict_conflict || argument.autorename) throw new Error('upload lost strict CAS');
    if (this.uploadFault === 'insufficient_space') {
      await request.body?.cancel();
      return Response.json({ error_summary: 'path/insufficient_space/..' }, { status: 409 });
    }
    if (
      (argument.mode['.tag'] === 'add' && existing !== undefined) ||
      (argument.mode['.tag'] === 'update' && existing?.revision !== argument.mode.update)
    ) {
      await request.body?.cancel();
      return Response.json({ error_summary: 'path/conflict/file/' }, { status: 409 });
    }
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (argument.content_hash !== undefined && HASH(bytes) !== argument.content_hash)
      return new Response(null, { status: 400 });
    const file = { bytes, revision: 'rev' + String(++this.revision) };
    this.files.set(argument.path, file);
    return Response.json(this.metadata(argument.path, file));
  }

  /** A download, whole or one byte range. */
  private download(request: Request, url: URL): Response {
    const argument = JSON.parse(request.headers.get('dropbox-api-arg') ?? '{}') as { path: string };
    this.calls.push({ path: url.pathname, argument });
    const file = this.files.get(argument.path);
    if (file === undefined) return Response.json({ error_summary: 'path/not_found/' }, { status: 409 });
    const headers = new Headers({
      'dropbox-api-result': JSON.stringify(this.metadata(argument.path, file)),
      'accept-ranges': 'bytes',
    });
    const range = request.headers.get('range');
    if (range !== null) {
      const match = /^bytes=([0-9]+)-([0-9]*)$/.exec(range);
      if (match !== null) {
        const start = Number(match[1]);
        const end = Math.min(match[2] === '' ? file.bytes.byteLength - 1 : Number(match[2]), file.bytes.byteLength - 1);
        if (start >= file.bytes.byteLength || start > end)
          return new Response(null, {
            status: 416,
            headers: { 'content-range': 'bytes */' + String(file.bytes.byteLength) },
          });
        headers.set('content-range', `bytes ${String(start)}-${String(end)}/${String(file.bytes.byteLength)}`);
        headers.set('content-length', String(end - start + 1));
        return new Response(file.bytes.slice(start, end + 1), { status: 206, headers });
      }
    }
    headers.set('content-length', String(file.bytes.byteLength));
    return new Response(file.bytes.slice(), { headers });
  }

  /** The configured listing pages, chained by their cursors. */
  private listPage(listPages: readonly ProviderPage[], url: URL, argument: ListArgument): Response {
    const index =
      url.pathname === '/2/files/list_folder' ? 0 : listPages.findIndex((page) => page.cursor === argument.cursor) + 1;
    const page = url.pathname.endsWith('/continue') && index === 0 ? undefined : listPages[index];
    return page === undefined
      ? Response.json({ error_summary: 'path/not_found/' }, { status: 409 })
      : Response.json(page);
  }

  /** A create-only move. */
  private move(argument: ListArgument): Response {
    // Create-only at the destination, never autorenamed: the cleanup's moves into and out of a namespace's trash.
    const move = argument as unknown as { from_path: string; to_path: string; autorename: boolean };
    if (move.autorename) throw new Error('move lost create-only');
    const file = this.files.get(move.from_path);
    if (file === undefined) return Response.json({ error_summary: 'from_lookup/not_found/' }, { status: 409 });
    if (this.files.has(move.to_path)) return Response.json({ error_summary: 'to/conflict/file/' }, { status: 409 });
    this.files.delete(move.from_path);
    this.files.set(move.to_path, file);
    return Response.json({ metadata: { '.tag': 'file', ...this.metadata(move.to_path, file) } });
  }

  /** A delete against the revision the caller read. */
  private remove(argument: ListArgument): Response {
    const remove = argument as unknown as { path: string; parent_rev?: string };
    const file = this.files.get(remove.path);
    if (file === undefined) return Response.json({ error_summary: 'path_lookup/not_found/' }, { status: 409 });
    if (remove.parent_rev !== file.revision)
      return Response.json({ error_summary: 'path_write/conflict/file/' }, { status: 409 });
    this.files.delete(remove.path);
    return Response.json({ metadata: { '.tag': 'file', ...this.metadata(remove.path, file) } });
  }

  /** A path's metadata: a folder, a file or not found. */
  private getMetadata(argument: ListArgument): Response {
    if (this.folders.has(argument.path ?? ''))
      return Response.json({ '.tag': 'folder', path_display: argument.path, name: 'synthetic-folder' });
    const file = this.files.get(argument.path ?? '');
    return file === undefined
      ? Response.json({ error_summary: 'path/not_found/' }, { status: 409 })
      : Response.json({ '.tag': 'file', ...this.metadata(argument.path ?? '', file) });
  }

  /** A recursive listing of the stored files, paged by offset. */
  private listFolder(url: URL, argument: ListArgument): Response {
    // A continuation carries the offset, limit and folder: synthetic-page:<offset>:<limit>:<path>.
    const continued = url.pathname.endsWith('/continue')
      ? /^synthetic-page:([0-9]+):([0-9]+):(.*)$/.exec(argument.cursor ?? '')
      : null;
    const offset = Number(continued?.[1] ?? 0),
      limit = Number(continued?.[2] ?? argument.limit ?? 100),
      root = continued?.[3] ?? argument.path ?? '';
    if (this.childrenOnly && continued === null && argument.recursive === false) return this.children(root);
    const matching = [...this.files]
      .filter(([path]) => path.startsWith(root + '/'))
      .sort(([a], [b]) => a.localeCompare(b));
    const entries = matching
      .slice(offset, offset + limit)
      .map(([path, file]) => ({ '.tag': 'file', ...this.metadata(path, file) }));
    const more = offset + limit < matching.length;
    return Response.json({
      entries,
      has_more: more,
      cursor: more ? `synthetic-page:${String(offset + limit)}:${String(limit)}:${root}` : 'synthetic-provider-cursor',
    });
  }

  /** A folder's own files and subfolders, in one page. */
  private children(root: string): Response {
    const files = [...this.files].filter(([path]) => path.startsWith(root + '/'));
    const folders = new Set<string>();
    const entries: Record<string, unknown>[] = [];
    for (const [path, file] of files) {
      const rest = path.slice(root.length + 1);
      const slash = rest.indexOf('/');
      if (slash < 0) entries.push({ '.tag': 'file', ...this.metadata(path, file) });
      else folders.add(rest.slice(0, slash));
    }
    for (const name of folders) entries.push({ '.tag': 'folder', name, path_display: root + '/' + name });
    if (entries.length === 0) return Response.json({ error_summary: 'path/not_found/' }, { status: 409 });
    return Response.json({ entries, has_more: false, cursor: 'synthetic-provider-cursor' });
  }
}
