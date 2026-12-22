import { mkdtemp, readFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join, dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import {
  COMPATIBILITY_DATE,
  ownerMutationHeaders,
  readAtOnce,
  workerBundler,
} from '../../../../tools/worker-test/worker-test.mts';

export { measuredReads } from '../../../../tools/worker-test/worker-test.mts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
// Bazel supplies workspace packages in this test's declared runfiles tree.
const bundle = workerBundler(build, ROOT);
const mime: Record<string, string> = {
  '.html': 'text/html',
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json',
};
async function asset(request: Request): Promise<Response> {
  const root = resolve(ROOT, '../web/dist');
  const candidate = resolve(root, `.${new URL(request.url).pathname}`);
  if (!candidate.startsWith(`${root}/`) && candidate !== root) return new Response(null, { status: 404 });
  try {
    return new Response(await readFile(candidate), {
      headers: {
        'content-type': mime[extname(candidate)] ?? 'application/octet-stream',
      },
    });
  } catch {
    try {
      return new Response(await readFile(join(root, 'index.html')), {
        headers: { 'content-type': 'text/html' },
      });
    } catch {
      return new Response('Synthetic Tasks assets', {
        headers: { 'content-type': 'text/plain' },
      });
    }
  }
}
/** TaskInbox's callers by name, with their bindings' props: three apps, and two configs that name no app. */
const INBOX_CALLERS = {
  watch: { source: 'watch' },
  'private-app': { source: 'private-app' },
  'example-app': { source: 'example-app' },
  malformed: { source: 'Not an app' },
  unnamed: {},
};
/**
 * The fake BackupObjects Worker, imported only when a test binds it: the dev server and the tools' tests run this
 * harness under plain Node, which neither links the package nor strips types under node_modules.
 */
async function fakeBackupObjects(): Promise<string> {
  return (await import('@ziyixi/backup-copy/testing')).FAKE_BACKUP_OBJECTS_SCRIPT;
}

export async function startHarness(
  options: {
    port?: number;
    bypass?: boolean;
    inspectorPort?: number;
    jwks?: unknown;
    ownerToken?: string;
    /** Todofy's Mail entry (fake-mail.ts); unbound when absent. */
    mail?: (request: Request) => Promise<Response>;
    /** Binds the daily backup's bucket (BACKUPS); unbound, so no backup runs, by default. */
    backups?: boolean;
    /** Binds BACKUP_COPIES to a fake BackupObjects (the worker `storage`); unbound, so nothing is copied, by default. */
    copies?: boolean;
    /** BUILD_SHA, which a release sets; unset, as in development, by default. */
    build?: string;
    /** BUILD_TREE, which a release sets beside BUILD_SHA; unset by default. */
    tree?: string;
    /** Answers the Worker's pushes to Apple's and Google's push services (web-push.ts); refused by default. */
    push?: (request: Request) => Response | Promise<Response>;
    /** ACCESS_SERVICE_TOKENS, the Mac app's listed client IDs; unset, so no service token is admitted, by default. */
    serviceTokens?: string;
  } = {},
) {
  const temp = await mkdtemp(join(tmpdir(), 'tasks-d1-'));
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      host: '127.0.0.1',
      port: options.port ?? 0,
      // wrangler's own layout, so `--local --persist-to <persistTo>` reads the same D1 and R2 (tools/backup-restore.ts).
      resourcePersistencePath: join(temp, 'v3'),
      ...(options.inspectorPort === undefined ? {} : { inspectorPort: options.inspectorPort }),
      workers: [
        {
          name: 'tasks',
          modules: true,
          script: await bundle(),
          compatibilityDate: COMPATIBILITY_DATE,
          d1Databases: { DB: 'tasks-test' },
          durableObjects: { JOBS: { className: 'TaskJobs', useSQLite: true } },
          ...(options.backups ? { r2Buckets: { BACKUPS: 'tasks-backups' } } : {}),
          serviceBindings: {
            ASSETS: asset,
            ...(options.mail ? { MAIL: options.mail } : {}),
            ...(options.copies
              ? {
                  BACKUP_COPIES: {
                    name: 'storage',
                    entrypoint: 'BackupObjects',
                    props: { app: 'tasks', namespace: 'tasks-copies' },
                  },
                }
              : {}),
          },
          bindings: {
            PUBLIC_HOST: 'tasks.example.test',
            TIME_ZONE: 'America/Los_Angeles',
            ACCESS_OWNER: 'owner@example.test',
            ACCESS_ISSUER: 'https://synthetic.cloudflareaccess.com',
            ACCESS_AUDIENCE: 'b'.repeat(64),
            DEV_AUTH_BYPASS: options.bypass === false ? 'false' : 'true',
            ...(options.build ? { BUILD_SHA: options.build } : {}),
            ...(options.tree ? { BUILD_TREE: options.tree } : {}),
            ...(options.serviceTokens ? { ACCESS_SERVICE_TOKENS: options.serviceTokens } : {}),
          },
          outboundService: (request: Request) => {
            if (options.jwks && request.url === 'https://synthetic.cloudflareaccess.com/cdn-cgi/access/certs')
              return Response.json(options.jwks);
            if (options.push && /^https:\/\/(?:web\.push\.apple\.com|fcm\.googleapis\.com)\//.test(request.url))
              return options.push(request);
            return new Response('No external requests allowed', { status: 599 });
          },
        },
        // Home's Ops binding: GET the status, /guard tries setGuard, POST /runOp a RunOpInput, GET /getOpRun?run_id=;
        // a rejection answers {error: <code>}.
        {
          name: 'tasks-ops',
          modules: true,
          compatibilityDate: COMPATIBILITY_DATE,
          script: `export default {async fetch(request,env){try{const url=new URL(request.url);
            if(url.pathname==='/guard')return Response.json(await env.OPS.setGuard({level:'shed'}));
            if(url.pathname==='/runOp')return Response.json(await env.OPS.runOp(await request.json()));
            if(url.pathname==='/getOpRun')return Response.json(await env.OPS.getOpRun(url.searchParams.get('run_id')));
            return Response.json(await env.OPS.status());}catch(error){return Response.json({error:error.message},{status:400});}}}`,
          serviceBindings: { OPS: { name: 'tasks', entrypoint: 'Ops' } },
        },
        ...['read-write', 'read', 'mcp', 'unknown'].map((access) => ({
          name: `tasks-${access}`,
          modules: true,
          compatibilityDate: COMPATIBILITY_DATE,
          script: `export default {fetch(request,env){return env.TASKS.fetch(request);}}`,
          serviceBindings: { TASKS: { name: 'tasks', entrypoint: 'TasksApi', props: { access } } },
        })),
        // The jobs object's status(), as Home's tick reaches it through Ops.
        {
          name: 'tasks-jobs',
          modules: true,
          compatibilityDate: COMPATIBILITY_DATE,
          script: `export default {async fetch(request,env){return Response.json(await env.JOBS.get(env.JOBS.idFromName('jobs-v1')).status());}}`,
          durableObjects: { JOBS: { className: 'TaskJobs', scriptName: 'tasks', useSQLite: true } },
        },
        // Storage's BackupObjects, faked (@ziyixi/backup-copy/testing): GET /state lists its calls and objects.
        ...(options.copies
          ? [
              {
                name: 'storage',
                modules: true,
                compatibilityDate: COMPATIBILITY_DATE,
                script: await fakeBackupObjects(),
              },
            ]
          : []),
        // TaskInbox's callers: POST a CreateInboxTaskRequest, get its answer or {error: <ErrorCode>}.
        ...Object.entries(INBOX_CALLERS).map(([caller, props]) => ({
          name: `tasks-inbox-${caller}`,
          modules: true,
          compatibilityDate: COMPATIBILITY_DATE,
          script: `export default {async fetch(request,env){try{return Response.json(await env.INBOX.createInboxTask(await request.json()));}catch(error){return Response.json({error:error.message},{status:400});}}}`,
          serviceBindings: { INBOX: { name: 'tasks', entrypoint: 'TaskInbox', props } },
        })),
      ],
    }),
  );
  const url = await mf.ready;
  // Miniflare names its D1 binding's class from @cloudflare/workers-types/experimental, a second declaration of the
  // global D1Database the Worker's store functions take. It is the same workerd binding, so it is typed as one here.
  // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment -- the same class, declared twice
  const db: D1Database = await mf.getD1Database('DB', 'tasks');
  const migrations = resolve(ROOT, '../migrations');
  // wrangler's own record of the applied migrations, which the backup plan reads.
  await db
    .prepare(
      'CREATE TABLE d1_migrations(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)',
    )
    .run();
  for (const file of (await readdir(migrations)).filter((f) => f.endsWith('.sql')).sort()) {
    const sql = (await readFile(join(migrations, file), 'utf8')).replace(/--[^\n]*/g, '');
    // A seed INSERT starts its own line; the INSERTs in trigger bodies are indented and stay in their trigger.
    for (const statement of sql.split(/;\s*(?=(?:ALTER|CREATE|DROP|PRAGMA)\b)|;\s*\n(?=INSERT\b)/i))
      if (statement.trim()) await db.prepare(statement).run();
    await db.prepare('INSERT INTO d1_migrations(name) VALUES(?)').bind(file).run();
  }
  const fetch = (path: string, init?: RequestInit) =>
    readAtOnce(
      mf.dispatchFetch(new URL(path, url).href, {
        ...init,
        headers: {
          ...(options.ownerToken ? { 'cf-access-jwt-assertion': options.ownerToken } : {}),
          ...Object.fromEntries(new Headers(init?.headers).entries()),
        },
      } as never),
    );
  async function mutate(method: string, path: string, body?: unknown) {
    return fetch(path, {
      method,
      headers: ownerMutationHeaders(url.origin),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }
  return {
    mf,
    db,
    url,
    persistTo: temp,
    fetch,
    mutate,
    async dispose() {
      await mf.dispose();
      await rm(temp, { recursive: true, force: true });
    },
  };
}
export type Harness = Awaited<ReturnType<typeof startHarness>>;

/** The receipt hash releases before the wire form stored: SHA-256 of the decoded input object's JSON. */
export async function objectReceiptHash(method: string, input: unknown): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([method, input]))),
  );
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}
