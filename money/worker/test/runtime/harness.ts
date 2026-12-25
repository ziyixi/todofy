/**
 * workerd harness: bundles src/index.ts with esbuild and runs it in Miniflare as the Worker "money" with a real SQLite
 * MoneyState, next to "probe", which calls the named entrypoints over service bindings as Personal MCP and Home do. The
 * owner is signed in over loopback http by the dev bypass. With `backups` the object also has its bucket, a fake of
 * Storage's BackupObjects and the calls of test-worker.ts. Every transaction is invented, and there is no network.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FAKE_BACKUP_OBJECTS_SCRIPT, type FakeState } from '@ziyixi/backup-copy/testing';
import { BackupService } from '@ziyixi/proto/common/backup/v1/backup_service_pb';
import { createHttpClient, type HttpCall, type HttpClient } from '@ziyixi/proto/http-client';
import type { ShapeOf } from '@ziyixi/proto/http-transcoder';
import type * as feed from '@ziyixi/proto/money/feed/v1/ledger_feed_wire';
import { MoneyUiService } from '@ziyixi/proto/money/ui/v1/money_ui_service_pb';
import { build } from 'esbuild';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import {
  logCapture,
  ownerMutationHeaders,
  probeCaller,
  readAtOnce,
  rejection,
  workerBundler,
} from '../../../../tools/worker-test/worker-test.mts';

export { reasonOf, rejection } from '../../../../tools/worker-test/worker-test.mts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const ORIGIN = 'http://127.0.0.1';
const workerBundle = workerBundler(build, ROOT);

export interface Harness {
  readonly logs: string[];
  readonly api: HttpClient<ShapeOf<typeof MoneyUiService>>;
  readonly backupApi: HttpClient<ShapeOf<typeof BackupService>>;
  /** The hand-over as Personal MCP makes it; `other` is a binding whose props name another source. */
  replace(input: unknown, other?: boolean): Promise<feed.ReplaceLedgerDaysResponse>;
  replaceNetWorth(input: unknown): Promise<feed.ReplaceNetWorthDaysResponse>;
  replaceAccountBalances(input: unknown): Promise<feed.ReplaceAccountBalancesResponse>;
  replaceAccountHoldings(input: unknown): Promise<feed.ReplaceAccountHoldingsResponse>;
  opsStatus(): Promise<Record<string, unknown>>;
  /** With `backups`: test-worker.ts's calls, what the second copy holds, and the bucket emptied or without one part. */
  startBackup(): Promise<void>;
  loseEverything(): Promise<void>;
  upgradeFromFirst(): Promise<void>;
  upgradeFromV3(): Promise<void>;
  upgradeFromV4(): Promise<void>;
  downgradeManifestToV3(backup: string): Promise<void>;
  downgradeManifestToV4(backup: string): Promise<void>;
  restartAsleep(): Promise<void>;
  copies(): Promise<FakeState>;
  emptyBucket(): Promise<void>;
  dropPart(backup: string): Promise<void>;
  dispose(): Promise<void>;
}

export async function startHarness({ backups = false } = {}): Promise<Harness> {
  const temp = await mkdtemp(join(tmpdir(), 'money-runtime-'));
  const { logs, handleStructuredLogs } = logCapture();
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      handleStructuredLogs,
      host: '127.0.0.1',
      port: 0,
      resourcePersistencePath: temp,
      workers: [
        {
          name: 'money',
          modules: true,
          script: await workerBundle(backups ? 'test/runtime/test-worker.ts' : 'src/index.ts'),
          compatibilityDate: '2026-12-16',
          durableObjects: { MONEY: { className: 'MoneyState', useSQLite: true } },
          ...(backups
            ? {
                r2Buckets: { BACKUPS: 'money-backups' },
                serviceBindings: {
                  BACKUP_COPIES: {
                    name: 'storage',
                    entrypoint: 'BackupObjects',
                    props: { app: 'money', namespace: 'money-copies' },
                  },
                },
              }
            : {}),
          bindings: {
            PUBLIC_HOST: 'money.example.com',
            ACCESS_ISSUER: 'https://synthetic.cloudflareaccess.com',
            ACCESS_AUDIENCE: 'b'.repeat(64),
            ACCESS_OWNER: 'owner@example.com',
            BUILD_SHA: 'test',
            DEV_AUTH_BYPASS: 'true',
          },
          outboundService: () => new Response('no network in tests', { status: 599 }),
        },
        {
          name: 'probe',
          modules: true,
          compatibilityDate: '2026-12-16',
          serviceBindings: {
            OPS: { name: 'money', entrypoint: 'Ops' },
            FEED: { name: 'money', entrypoint: 'LedgerFeed', props: { source: 'personal-mcp' } },
            OTHER: { name: 'money', entrypoint: 'LedgerFeed', props: { source: 'another-app' } },
          },
          durableObjects: { MONEY: { className: 'MoneyState', scriptName: 'money', useSQLite: true } },
          script: `export default { async fetch(request, env) {
            const { op, args } = await request.json()
            try {
              if (op === 'replace') return Response.json({ ok: await env.FEED.replaceLedgerDays(args[0]) })
              if (op === 'other') return Response.json({ ok: await env.OTHER.replaceLedgerDays(args[0]) })
              if (op === 'worth') return Response.json({ ok: await env.FEED.replaceNetWorthDays(args[0]) })
              if (op === 'balances') return Response.json({ ok: await env.FEED.replaceAccountBalances(args[0]) })
              if (op === 'holdings') return Response.json({ ok: await env.FEED.replaceAccountHoldings(args[0]) })
              if (op === 'object') return Response.json({ ok: (await env.MONEY.get(env.MONEY.idFromName('money-v1'))[args[0]]()) ?? null })
              if (op === 'ops') return Response.json({ ok: await env.OPS.status() })
              return Response.json({ error: 'unknown op' })
            } catch (error) { return Response.json({ error: error instanceof Error ? error.message : 'not_an_error' }) }
          } }`,
        },
        ...(backups
          ? [
              {
                name: 'storage',
                modules: true,
                compatibilityDate: '2026-12-16',
                script: FAKE_BACKUP_OBJECTS_SCRIPT,
              },
            ]
          : []),
      ],
    }),
  );
  await mf.ready;
  const probe = probeCaller(mf, 'probe');
  const send = (call: HttpCall) =>
    readAtOnce(
      mf.dispatchFetch(`${ORIGIN}${call.url}`, {
        method: call.httpMethod,
        headers: {
          ...(call.httpMethod === 'GET' ? {} : ownerMutationHeaders(ORIGIN)),
          ...(call.body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(call.body === undefined ? {} : { body: call.body }),
      }),
    );
  const api = createHttpClient(MoneyUiService, send);
  // With a bucket a new ledger first looks for a backup of itself.
  for (let tries = 0; backups && tries < 100; tries++) {
    if (
      await api.getLedger({ name: 'ledger' }).then(
        () => true,
        () => false,
      )
    )
      break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return {
    logs,
    api,
    backupApi: createHttpClient(BackupService, send),
    replace: async (input, other = false) =>
      (await probe(other ? 'other' : 'replace', [input])) as feed.ReplaceLedgerDaysResponse,
    replaceNetWorth: async (input) => (await probe('worth', [input])) as feed.ReplaceNetWorthDaysResponse,
    replaceAccountBalances: async (input) => (await probe('balances', [input])) as feed.ReplaceAccountBalancesResponse,
    replaceAccountHoldings: async (input) => (await probe('holdings', [input])) as feed.ReplaceAccountHoldingsResponse,
    opsStatus: async () => (await probe('ops', [])) as Record<string, unknown>,
    startBackup: async () => {
      await probe('object', ['startBackup']);
    },
    loseEverything: async () => {
      await probe('object', ['loseEverything']);
    },
    upgradeFromFirst: async () => {
      await probe('object', ['upgradeFromFirst']);
    },
    upgradeFromV3: async () => {
      await probe('object', ['upgradeFromV3']);
    },
    upgradeFromV4: async () => {
      await probe('object', ['upgradeFromV4']);
    },
    downgradeManifestToV3: async (backup) => {
      const bucket = await mf.getR2Bucket('BACKUPS', 'money');
      const manifestKey = `${backup}manifest.json`;
      const object = await bucket.get(manifestKey);
      if (object === null) throw new Error('manifest missing');
      const manifest = (await object.json()) as {
        schema_version: number;
        tables: { name: string; key?: string[] }[];
      };
      manifest.schema_version = 3;
      manifest.tables = manifest.tables
        .filter((table) => table.name !== 'account_holdings')
        .map((table) =>
          table.name === 'account_balances' ? { ...table, key: ['day', 'account', 'account_ending'] } : table,
        );
      await bucket.put(manifestKey, JSON.stringify(manifest));
    },
    downgradeManifestToV4: async (backup) => {
      const bucket = await mf.getR2Bucket('BACKUPS', 'money');
      const manifestKey = `${backup}manifest.json`;
      const object = await bucket.get(manifestKey);
      if (object === null) throw new Error('manifest missing');
      const manifest = (await object.json()) as {
        schema_version: number;
        tables: { name: string; key?: string[] }[];
      };
      manifest.schema_version = 4;
      manifest.tables = manifest.tables.filter((table) => table.name !== 'account_holdings');
      await bucket.put(manifestKey, JSON.stringify(manifest));
    },
    restartAsleep: async () => {
      await rejection(probe('object', ['restartAsleep'])); // the call ends with the object
    },
    copies: async () =>
      (await (await (await mf.getWorker('storage')).fetch('http://storage/state')).json()) as FakeState,
    emptyBucket: async () => {
      const bucket = await mf.getR2Bucket('BACKUPS', 'money');
      await bucket.delete((await bucket.list()).objects.map(({ key }) => key));
    },
    dropPart: async (backup) => {
      const bucket = await mf.getR2Bucket('BACKUPS', 'money');
      const part = (await bucket.list({ prefix: `${backup}tables/` })).objects[0];
      if (part !== undefined) await bucket.delete(part.key);
    },
    async dispose() {
      await mf.dispose();
      await rm(temp, { recursive: true, force: true });
    },
  };
}
