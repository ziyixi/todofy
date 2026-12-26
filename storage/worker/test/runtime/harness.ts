import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import {
  COMPATIBILITY_DATE,
  op,
  ownerMutationHeaders,
  readAtOnce,
  workerBundler,
} from '../../../../tools/worker-test/worker-test.mts';
import { FakeDropbox } from './fake-dropbox.ts';

export { FakeDropbox, HASH } from './fake-dropbox.ts';

const ROOT = process.env.TEST_SRCDIR ? process.cwd() : resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const ORIGIN = 'http://127.0.0.1';
interface MachineInit {
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | Uint8Array;
}
/** What the Ops caller Worker answers: a method's value, or its rejection's message. */
export type OpsAnswer = { readonly ok: unknown } | { readonly error: string };

const workerBundle = workerBundler(build, ROOT, { preserveSymlinks: true });

/** `drills`: RESTORE_DRILLS is on (drill.ts), which every other suite leaves off so its Alarm runs only its own jobs. */
export async function harness(
  inspect = false,
  options: {
    readonly drills?: boolean;
    readonly vpsKey?: string;
    readonly kvKey?: string;
    readonly codeKey?: string;
    readonly previousCodeKey?: string;
    readonly retention?: string;
    /** BACKUP_OBJECT_CALLERS instead of home's alone. */
    readonly callers?: string;
    readonly ownCopy?: boolean;
  } = {},
): Promise<{
  readonly provider: FakeDropbox;
  readonly runtime: Miniflare;
  owner(path: string, method?: string, body?: unknown): Promise<Response>;
  machine(path: string, key: string | null, init?: MachineInit): Promise<Response>;
  /** One call of the Ops entrypoint through a real service binding, as Home makes it. */
  ops(method: string, ...args: unknown[]): Promise<OpsAnswer>;
  /**
   * One call of the BackupObjects entrypoint through a binding with props: `allowed` (home, home-copies), `other` (home
   * asking for sample), `stranger` (an app the allowlist does not name), `bare` (no props) or `retiring` (mail-hero,
   * mail-hero-copies: an app that retires its own copy, allowed when `callers` names it). A body is create's stream.
   */
  backupObjects(
    binding: 'allowed' | 'other' | 'stranger' | 'bare' | 'retiring',
    method: string,
    args: unknown[],
    body?: Uint8Array,
  ): Promise<OpsAnswer>;
  backups(): Promise<R2Bucket>;
  connect(): Promise<void>;
  client(
    namespace: string,
    access?: 'read_only' | 'read_write',
  ): Promise<{ readonly name: string; readonly api_key: string }>;
  /** Stops the runtime and starts it again on its stored state, which `edit` may change in between, to age it. */
  restart(edit?: (database: DatabaseSync) => void): Promise<void>;
  dispose(): Promise<void>;
}> {
  const temporary = await mkdtemp(join(tmpdir(), 'storage-runtime-'));
  const provider = new FakeDropbox();
  const script = await workerBundle();
  const start = (): Miniflare =>
    new Miniflare(
      convertV4MiniflareOptions({
        ...(inspect ? { inspectorPort: 0 } : {}),
        resourcePersistencePath: temporary,
        host: '127.0.0.1',
        port: 0,
        workers: [
          {
            name: 'storage',
            modules: true,
            script,
            compatibilityDate: COMPATIBILITY_DATE,
            durableObjects: { STORAGE: { className: 'StorageState', useSQLite: true } },
            r2Buckets: { STORAGE_BACKUPS: 'storage-backups' },
            bindings: {
              PUBLIC_HOST: 'storage.example.test',
              ACCESS_ISSUER: 'https://synthetic.cloudflareaccess.com',
              ACCESS_AUDIENCE: 'a'.repeat(64),
              ACCESS_OWNER: 'owner@example.test',
              DEV_AUTH_BYPASS: 'true',
              BUILD_SHA: 'test',
              DEV_USAGE_FLUSH_MS: '50',
              BACKUP_OBJECT_CALLERS: options.callers ?? '{"home":"home-copies"}',
              ...(options.ownCopy === true ? { STORAGE_COPY_NAMESPACE: 'storage-copies' } : {}),
              ...(options.drills === true ? { RESTORE_DRILLS: 'on' } : {}),
              ...(options.vpsKey === undefined ? {} : { VPS_BACKUP_KEY: options.vpsKey }),
              ...(options.kvKey === undefined ? {} : { KV_BACKUP_KEY: options.kvKey }),
              ...(options.codeKey === undefined ? {} : { CODE_BACKUP_KEY: options.codeKey }),
              ...(options.previousCodeKey === undefined ? {} : { CODE_BACKUP_KEY_PREVIOUS: options.previousCodeKey }),
              ...(options.retention === undefined ? {} : { BACKUP_ROLLING_RETENTION: options.retention }),
            },
            // The console is static files (storage/web); this runtime has none.
            serviceBindings: { ASSETS: () => new Response('', { status: 404 }) },
            outboundService: (request) => provider.fetch(request as unknown as Request),
          },
          {
            // Home, reduced to a loopback for the test: it only ever calls OPS.<method>.
            name: 'home-fixture',
            modules: true,
            compatibilityDate: COMPATIBILITY_DATE,
            script: `export default { async fetch(request, env) {
        const { method, args } = await request.json();
        try { return Response.json({ ok: await env.OPS[method](...args) }); }
        catch (error) { return Response.json({ error: error instanceof Error ? error.message : 'not_an_error' }); }
      } }`,
            serviceBindings: { OPS: { name: 'storage', entrypoint: 'Ops' } },
          },
          {
            // Apps with a second backup copy, through BackupObjects bindings whose props name them.
            name: 'backup-fixture',
            modules: true,
            compatibilityDate: COMPATIBILITY_DATE,
            script: `export default { async fetch(request, env) {
        const { binding, method, args } = JSON.parse(request.headers.get('x-call'));
        try {
          const value = await env[binding][method](...args, ...(request.body === null ? [] : [request.body]));
          // A read's content crosses as a stream: the test sees it as text.
          if (value !== null && typeof value === 'object' && value.body instanceof ReadableStream) value.body = await new Response(value.body).text();
          return Response.json({ ok: value });
        }
        catch (error) { return Response.json({ error: error instanceof Error ? error.message : 'not_an_error' }); }
      } }`,
            serviceBindings: {
              allowed: {
                name: 'storage',
                entrypoint: 'BackupObjects',
                props: { app: 'home', namespace: 'home-copies' },
              },
              other: { name: 'storage', entrypoint: 'BackupObjects', props: { app: 'home', namespace: 'sample' } },
              stranger: {
                name: 'storage',
                entrypoint: 'BackupObjects',
                props: { app: 'stranger', namespace: 'home-copies' },
              },
              bare: { name: 'storage', entrypoint: 'BackupObjects' },
              retiring: {
                name: 'storage',
                entrypoint: 'BackupObjects',
                props: { app: 'mail-hero', namespace: 'mail-hero-copies' },
              },
            },
          },
        ],
      }),
    );
  let mf = start();
  const owner = async (path: string, method = 'GET', body?: unknown): Promise<Response> =>
    readAtOnce(
      mf.dispatchFetch(ORIGIN + '/api/v1/' + path, {
        method,
        headers: ownerMutationHeaders(ORIGIN),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  return {
    provider,
    owner,
    get runtime() {
      return mf;
    },
    async ops(method, ...args) {
      const caller = (await mf.getWorker('home-fixture')) as unknown as {
        fetch(url: string, init: RequestInit): Promise<Response>;
      };
      const response = await caller.fetch('http://home-fixture/', {
        method: 'POST',
        body: JSON.stringify({ method, args }),
      });
      return await response.json<OpsAnswer>();
    },
    async backupObjects(binding, method, args, body) {
      const caller = (await mf.getWorker('backup-fixture')) as unknown as {
        fetch(url: string, init: RequestInit): Promise<Response>;
      };
      const response = await caller.fetch('http://backup-fixture/', {
        method: 'POST',
        headers: { 'x-call': JSON.stringify({ binding, method, args }) },
        ...(body === undefined ? {} : { body }),
      });
      return await response.json<OpsAnswer>();
    },
    async backups() {
      return (await mf.getR2Bucket('STORAGE_BACKUPS', 'storage')) as unknown as R2Bucket;
    },
    async machine(path, key, init = {}) {
      const headers = new Headers(init.headers);
      if (key !== null) headers.set('authorization', 'Bearer ' + key);
      const body =
        typeof init.body === 'string'
          ? init.body
          : init.body === undefined
            ? undefined
            : new Uint8Array(init.body).buffer;
      return readAtOnce(
        mf.dispatchFetch(ORIGIN + '/api/storage/v1/' + path, {
          ...(init.method === undefined ? {} : { method: init.method }),
          ...(body === undefined ? {} : { body }),
          headers: Object.fromEntries(headers.entries()),
        }),
      );
    },
    async connect() {
      const response = await owner('dropbox:connect', 'POST', { app_key: 'syntheticappkey' });
      if (!response.ok) throw new Error('synthetic owner connect failed: ' + (await response.text()));
      const value = await response.json<{ authorize_url: string }>();
      const state = new URL(value.authorize_url).searchParams.get('state') ?? '';
      const callback = await mf.dispatchFetch(
        ORIGIN + '/api/dropbox/callback?state=' + state + '&code=synthetic-code',
        { redirect: 'manual' },
      );
      if (callback.status !== 303) throw new Error('synthetic callback failed: ' + (await callback.text()));
    },
    async client(namespace, access = 'read_write') {
      const response = await owner('clients?request_id=' + op(), 'POST', {
        label: 'Synthetic ' + namespace,
        namespace,
        access,
      });
      if (!response.ok) throw new Error('synthetic key create failed: ' + (await response.text()));
      return await response.json<{ name: string; api_key: string }>();
    },
    async restart(edit) {
      await mf.dispose();
      if (edit !== undefined) {
        // StorageState's database is the one with its metadata table.
        for (const name of await readdir(temporary, { recursive: true })) {
          if (!name.endsWith('.sqlite')) continue;
          const database = new DatabaseSync(join(temporary, name));
          if (database.prepare("SELECT 1 FROM sqlite_master WHERE name = 'metadata'").get() !== undefined)
            edit(database);
          database.close();
        }
      }
      mf = start();
    },
    async dispose() {
      await mf.dispose();
      await rm(temporary, { recursive: true, force: true });
    },
  };
}
