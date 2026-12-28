/**
 * The fakes the rolling-retention tests share (copy-retention.test.ts, code-retention.test.ts): a Dropbox in memory that
 * answers a plan's listings and downloads, and the KV a plan keeps its state in. Synthetic files only.
 */
import { Code, RpcError } from '@ziyixi/proto/rpc-status';
import type { ListedFile, RetentionDeps } from '../src/copy-retention.ts';

/** The Dropbox calls a plan makes, over files in memory by provider path (`/namespaces/<ns>/<key>`). */
export class MemoryDropbox {
  readonly files = new Map<string, { file: ListedFile; text: string }>();
  readonly calls: string[] = [];
  /** Folders by provider path: Dropbox keeps one whose files moved, and lists it among the entries. */
  readonly folders = new Set<string>();
  /** Files by provider path that a listing still names and a download no longer finds. */
  readonly gone = new Set<string>();
  page = 500;
  fail: RpcError | null = null;

  add(namespace: string, listed: ListedFile, text = '{}'): void {
    this.files.set(`/namespaces/${namespace}/${listed.key}`, { file: listed, text });
  }

  /** What lies under `path`; only directly in it unless the caller asks for a recursive listing. */
  private entries(path: string, recursive: boolean): Record<string, unknown>[] {
    const inside = (at: string) => at.startsWith(path + '/') && (recursive || !at.slice(path.length + 1).includes('/'));
    const folders = [...this.folders]
      .filter(inside)
      .map((at) => ({ '.tag': 'folder', path_display: at, name: at.slice(at.lastIndexOf('/') + 1) }));
    const files = [...this.files]
      .filter(([at]) => inside(at))
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([at, { file: listed }]) => ({
        '.tag': 'file',
        path_display: at,
        rev: listed.revision,
        size: listed.size_bytes,
        content_hash: listed.content_hash,
        ...(Number.isNaN(listed.modified_at)
          ? {}
          : { server_modified: new Date(listed.modified_at).toISOString().replace(/\.\d{3}Z$/, 'Z') }),
      }));
    return [...folders, ...files];
  }

  /** delete_v2 of a folder: it leaves with everything under it. */
  private remove(path: string): void {
    for (const at of [...this.folders]) if (at === path || at.startsWith(path + '/')) this.folders.delete(at);
    for (const at of [...this.files.keys()]) if (at.startsWith(path + '/')) this.files.delete(at);
  }

  readonly json = (method: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    this.calls.push(method);
    if (this.fail !== null) return Promise.reject(this.fail);
    if (method === 'files/delete_v2') {
      this.remove(String(args.path));
      return Promise.resolve({ metadata: { '.tag': 'folder' } });
    }
    const [path = '', from = '0', depth = ''] =
      method === 'files/list_folder'
        ? [String(args.path), '0', args.recursive === true ? 'all' : 'one']
        : String(args.cursor).split('#');
    const all = this.entries(path, depth === 'all');
    if (method === 'files/list_folder' && all.length === 0)
      return Promise.reject(new RpcError(Code.NOT_FOUND, 'NOT_FOUND', 'absent'));
    const start = Number(from);
    const entries = all.slice(start, start + this.page);
    const more = start + this.page < all.length;
    return Promise.resolve({ entries, has_more: more, cursor: `${path}#${String(start + this.page)}#${depth}` });
  };

  readonly download = (path: string): Promise<{ response: Response; metadata: Record<string, unknown> }> => {
    this.calls.push('download');
    const found = this.files.get(path);
    if (found === undefined || this.gone.has(path))
      return Promise.reject(new RpcError(Code.NOT_FOUND, 'NOT_FOUND', 'absent'));
    return Promise.resolve({ response: new Response(found.text), metadata: {} });
  };
}

export class MemoryKv {
  readonly values = new Map<string, unknown>();
  readonly get = ((key: string) => this.values.get(key)) as RetentionDeps['kv']['get'];
  put(key: string, value: unknown): void {
    this.values.set(key, structuredClone(value));
  }
  delete(key: string): boolean {
    return this.values.delete(key);
  }
}
