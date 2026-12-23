/**
 * The VPS beside the account: each service's production program on a data directory of its own, reaching the account's
 * Storage at its HTTP address. The programs take this machine's clock, not the account's.
 */
import { hkdfSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProcessService, type ProcessLaunch } from '../../service-kit/testing/src/process.ts';

/** FLEET_REPORT_HMAC_KEY, which every machine key comes from: a new account gets a new one. */
export const REPORT_KEYS = { old: 'a5'.repeat(32), fresh: '5a'.repeat(32) } as const;

export const derivedKey = (reportKey: string, info: string): Buffer =>
  Buffer.from(hkdfSync('sha256', Buffer.from(reportKey, 'hex'), Buffer.alloc(0), info, 32));

/** The keys Storage is released with, as storage/deploy/deploy-vars.mjs derives them. */
export function storageKeys(reportKey: string): Record<string, string> {
  const keys = { VPS_BACKUP_KEY: 'vps-backup', KV_BACKUP_KEY: 'kv-backup', CODE_BACKUP_KEY: 'code-backup' };
  return Object.fromEntries(
    Object.entries(keys).map(([variable, job]) => [
      variable,
      `sto_${derivedKey(reportKey, `todofy storage ${job} v1`).toString('base64url')}`,
    ]),
  );
}

/** A service's program on an empty disk; `restart` starts it, `run` is one command in its pod. */
export async function program(app: string, env: Readonly<Record<string, string>>): Promise<ProcessService> {
  const launch = (process.env['REBUILD_PROGRAMS'] ?? '')
    .split(' ')
    .map((path) => JSON.parse(readFileSync(path, 'utf8')) as { app: string; process: ProcessLaunch })
    .find((service) => service.app === app);
  if (launch === undefined) throw new Error(`no program of ${app} in this drill`);
  const service = new ProcessService(launch.process, env);
  service.dataDir = await mkdtemp(join(tmpdir(), `${app}-`));
  return service;
}
