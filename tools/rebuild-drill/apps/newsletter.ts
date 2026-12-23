/** Newsletter and the platform's jobs on the VPS: its database's daily copy, and the installer's restore of a new disk. */
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { expect } from 'vitest';
import { succeeded, type ProcessService } from '../../service-kit/testing/src/process.ts';
import { AHEAD_MS } from '../../service-kit/testing/src/time-of-day.ts';
import { newestBackup, type AppRebuild } from '../src/account.ts';
import type { Cloud } from '../src/cloud.ts';
import { readDatabase, type Tables } from '../src/state.ts';
import { program, REPORT_KEYS } from '../src/vps.ts';

const BACKUP = ['job', 'platform-backup', '--now'];
/** The world of newsletter/tests/support/console_world.py, which newsletter/faults/filled.py adds to. */
const DELIVERED = { day: '2026-10-29', edition: '00000000-0000-4000-8000-000000000029' };
/** That day's run by hand, whose edition is ready and was not sent. */
const BY_HAND = 'manual-2026-10-29';

/** Everything the engine reaches; it is out of order, and the drill reads what it was asked for. */
class Elsewhere {
  readonly asked: string[] = [];
  readonly #server: Server = createServer((request, response) => {
    this.asked.push(`${request.method ?? ''} ${request.url ?? ''}`);
    response.writeHead(503).end();
  });

  async open(): Promise<string> {
    this.#server.listen(0, '127.0.0.1');
    await once(this.#server, 'listening');
    return `http://127.0.0.1:${String((this.#server.address() as AddressInfo).port)}`;
  }

  get mails(): number {
    return this.asked.filter((request) => request === 'POST /emails').length;
  }

  close(): void {
    this.#server.closeAllConnections();
    this.#server.close();
  }
}

interface Machine {
  readonly engine: ProcessService;
  readonly platform: ProcessService;
  restoredRows?: Tables;
  readonly elsewhere: Elsewhere;
}
let machine: Machine | undefined;
const running = (): Machine => {
  if (machine === undefined) throw new Error('there is no VPS');
  return machine;
};

/** The pods' environment, as newsletter/deploy and platform/k3s/platform/backup.yaml set it. */
async function newMachine(account: Cloud, reportKey: string): Promise<Machine> {
  const elsewhere = new Elsewhere();
  const address = await elsewhere.open();
  const engine = await program('newsletter', {
    NEWSLETTER_MODEL_ROUTER_URL: address,
    SERVICE_HOSTS: JSON.stringify({
      'https://api.resend.com': address,
      'https://synthetic.cloudflareaccess.com': address,
    }),
    TODO_API_BASE: address,
  });
  const platform = await program('platform', {
    BACKUP_DATABASES: `newsletter=${join(engine.dataDir, 'newsletter.sqlite3')}`,
    FLEET_REPORT_HMAC_KEY: reportKey,
    RESTORE_DATABASES: 'newsletter',
    STORAGE_ORIGIN: account.origin,
  });
  return { engine, platform, elsewhere };
}

/** The installer's restore job (tools/vps-bootstrap/cluster.py): before any workload, and again until Storage answers. */
async function restore(): Promise<Record<string, unknown>> {
  const { output } = succeeded(await running().platform.run(['restore']));
  const line = output.split('\n').find((text) => text.includes('"vps_restore"'));
  return JSON.parse(line ?? 'null') as Record<string, unknown>;
}

const get = async (path: string, token = 'synthetic-editor-token-0001'): Promise<unknown> =>
  (await (
    await fetch(running().engine.url(path), { headers: { authorization: `Bearer ${token}` } })
  ).json()) as unknown;
const monitored = () => get('/internal/monitoring/status', 'synthetic-monitor-token-001');
/** One look of the daily job for the delivered day. */
const look = (requestKey = '') =>
  running().engine.run(['daily', '--send', '--timeout', '20', '--poll-interval', '1'], {
    env: { NEWSLETTER_ISSUE_DATE: DELIVERED.day, NEWSLETTER_REQUEST_KEY: requestKey },
  });

function rows(): Tables {
  const tables: Tables = new Map();
  readDatabase(join(running().engine.dataDir, 'newsletter.sqlite3'), (table) => table, tables);
  return tables;
}

export const newsletter: AppRebuild = {
  name: 'newsletter',
  namespace: 'vps-copies',
  async fill(account) {
    machine = await newMachine(account, REPORT_KEYS.old);
    const { engine, platform } = machine;
    succeeded(await engine.run(['fill']));
    await engine.start();
    // Keep the backup and the old disk at the same point even if an archive retry is due during the drill.
    await engine.stop();
    succeeded(await platform.run(BACKUP));
  },
  newest(keys) {
    // Only the account clock moves with SERVICE_TEST_TIME. The Go backup job uses the machine clock.
    const copy = newestBackup(keys);
    return copy === undefined ? undefined : { ...copy, time: copy.time + AHEAD_MS };
  },
  tables() {
    return Promise.resolve(running().restoredRows ?? rows());
  },
  async early(account) {
    machine = await newMachine(account, REPORT_KEYS.fresh);
    // The code the installer waits on.
    await expect(restore()).rejects.toThrow('"code":"list_refused"');
  },
  async restored() {
    expect(await restore()).toMatchObject({ ok: true, outcome: 'restored' });
    // A live engine can update the retry ledger immediately. Compare every restored row before that first write.
    running().restoredRows = rows();
    await running().engine.start();
    return ((await monitored()) as { worker_healthy?: boolean }).worker_healthy === true;
  },
  async works() {
    const { elsewhere, engine, platform } = running();
    expect(await get(`/v1/editions/${DELIVERED.edition}`)).toMatchObject({ issue_date: DELIVERED.day });
    // The delivery ledger came back: a day that was mailed is not mailed again, not even another edition of it.
    succeeded(await look());
    expect((await look(BY_HAND)).output).toContain('Send not confirmed (HTTP 409)');
    expect(elsewhere.mails).toBe(0);
    // The next copy goes on from the restored database, and the installer's second run leaves it alone.
    succeeded(await platform.run(BACKUP));
    expect(await restore()).toMatchObject({ ok: true, outcome: 'current' });
    // Today's run is taken in, and is still there after a restart.
    const { id } = JSON.parse(succeeded(await engine.run(['daily'])).output) as { id: string };
    await engine.restart();
    expect(await get(`/v1/runs/${id}`)).toMatchObject({ id });
  },
  async end() {
    machine?.elsewhere.close();
    await machine?.engine.dispose();
    await machine?.platform.dispose();
    machine = undefined;
  },
};
