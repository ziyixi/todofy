/**
 * The whole rebuild: an account with every app, a day of its life, its end, and a new account that has only the code and
 * what is in Dropbox. docs/rebuild.md is the same order for a person. REBUILD_ONLY=money,links looks at these apps only;
 * REBUILD_WORKERS=storage,home,money also leaves every other Worker out of the account, for a quick look on a small
 * machine. A Worker's app needs Home there: its round every half hour is what wakes a new app for the first time.
 */
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { StorageUiService } from '@ziyixi/proto/storage/ui/v1/storage_ui_service_pb';
import { afterAll, beforeAll, expect, test } from 'vitest';
import type { WorkerLaunch } from '../../service-kit/testing/src/worker.ts';
import { chosen, newestBackup, type AppRebuild } from './account.ts';
import { Cloud } from './cloud.ts';
import { Dropbox, DROPBOX_ORIGINS } from './dropbox.ts';
import { Outside } from './outside.ts';
import { missing, objectTables, unexcused, type Lost, type Tables } from './state.ts';
import { REPORT_KEYS, storageKeys } from './vps.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** In real time. */
const TIMEOUT = 10 * MINUTE;
/** The releases come first; signing in, the VPS and connecting Dropbox take the owner this long. */
const OWNER_NEEDS = 3 * HOUR;
/** Once Dropbox is connected everything is back within this much of the account's time. */
const PATIENCE = 6 * HOUR;

const only = chosen('REBUILD_ONLY');
const workers = chosen('REBUILD_WORKERS');
/** The files defs.bzl gives the drill: the Workers' launches, and the modules with the apps. */
const pathsOf = (variable: string): string[] => (process.env[variable] ?? '').split(' ').filter((path) => path !== '');
const selectedWorkers = pathsOf('REBUILD_LAUNCHES')
  .map((path) => (JSON.parse(readFileSync(path, 'utf8')) as { worker: WorkerLaunch }).worker)
  .filter(({ name }) => workers(name));
// Storage first, whose address the VPS programs get.
const launches = [...selectedWorkers].sort((a, b) => Number(b.name === 'storage') - Number(a.name === 'storage'));
const modules = await Promise.all(
  pathsOf('REBUILD_APPS').map(async (path) =>
    Object.values((await import(resolve(path))) as Record<string, AppRebuild>),
  ),
);
const apps = modules.flat().filter(({ name }) => only(name));

/** What the report says of one app. Times are the account's. */
interface Note {
  /** The copy it came back from, and how old that was when the account ended. */
  copy?: string;
  copyAgeHours?: number;
  /** After Dropbox was connected: its copy was in the new bucket; the owner's step was taken; it served again. */
  pulledMinutes?: number;
  askedMinutes?: number;
  backMinutes?: number;
  problem?: string;
}

const dropbox = new Dropbox();
const outside = new Outside();
const common = (reportKey: string) => ({
  launches,
  hosts: outside.hosts,
  // Crossing 16:00 UTC would inject a new synthetic letter and change the restored target and counters.
  // Only the registered fixtures supply mail to either account. Production and the canary tests keep their settings.
  vars: {
    ...Object.fromEntries(apps.map(({ name, vars = {} }) => [name, vars])),
    home: { CANARY_ENABLED: 'false' },
    storage: storageKeys(reportKey),
  },
});
const before = new Map<string, Tables>();
const after = new Map<string, Tables>();
const notes = new Map<string, Note>(apps.map(({ name }) => [name, {}]));
/** By app: when the copy that comes back was begun. */
const copies = new Map<string, Date>();
const noteOf = (app: AppRebuild): Note => notes.get(app.name) ?? {};
let root = '';
let old: Cloud | undefined;
let fresh: Cloud;

const started = Date.now();
const say = (what: string): void => {
  process.stdout.write(`${((Date.now() - started) / 1000).toFixed(1)} s  ${what}\n`);
};
const round = (value: number): number => Math.round(value * 10) / 10;

/** The owner's click in the Storage console, and Dropbox's answer. */
async function connectDropbox(account: Cloud): Promise<() => Promise<void>> {
  const startedAt = account.now;
  const storage = account.client('storage', StorageUiService);
  const { authorizeUrl } = await storage.connectDropbox({ name: 'dropbox', appKey: 'syntheticappkey' });
  const state = new URL(authorizeUrl).searchParams.get('state') ?? '';
  const back = await account.fetch('storage', `/api/dropbox/callback?state=${state}&code=synthetic-code`);
  expect(back.status).toBe(303);
  // Record the original interval now. A new account refuses settings reads while restoring its copy.
  const finishedAt = account.now;
  return async () => {
    const { connectTime } = await storage.getSettings({ name: 'settings' });
    const connectedAt = connectTime && Number(connectTime.seconds) * 1000 + connectTime.nanos / 1e6;
    expect(connectedAt).toBeGreaterThanOrEqual(startedAt);
    expect(connectedAt).toBeLessThanOrEqual(finishedAt);
  };
}

/** Reads what every app holds and stops the account. */
async function snapshot(account: Cloud, into: Map<string, Tables>): Promise<void> {
  const workers = apps.filter(({ tables }) => tables === undefined);
  for (const app of apps) into.set(app.name, await (app.tables ?? ((from) => from.tables(app.name)))(account));
  await account.stop();
  for (const { name } of workers)
    for (const [table, rows] of await objectTables(account.folder, name)) into.get(name)?.set(table, rows);
}

const copyOf = ({ namespace, newest = newestBackup }: AppRebuild) => newest([...dropbox.files(namespace).keys()]);

/** A day of the old account, then its end: only Dropbox is left. */
async function oldAccount(): Promise<number> {
  const account = new Cloud({ ...common(REPORT_KEYS.old), folder: join(root, 'old') });
  old = account;
  await account.start();
  const checkConnection = await connectDropbox(account);
  await checkConnection();
  // A copy's name has whole seconds.
  const filled = Math.floor(account.now / 1000) * 1000;
  for (const app of apps) await app.fill(account);
  say(`the old account runs with data: ${account.workers.join(', ')}`);
  await account.pass(DAY + 2 * HOUR, async () => {
    for (const app of apps) await app.beforeJump?.(account);
  });
  const copied = (app: AppRebuild): boolean => (copyOf(app)?.time ?? 0) >= filled;
  await account
    .until('every second copy', () => apps.every(copied), 2 * HOUR)
    .catch((error: unknown) => say(String(error)));
  for (const app of apps) await app.beforeSnapshot?.(account);
  const end = account.now;
  for (const app of apps) {
    const copy = copyOf(app);
    if (copy === undefined) continue;
    copies.set(app.name, new Date(copy.time));
    Object.assign(noteOf(app), { copy: copy.backup, copyAgeHours: round((end - copy.time) / HOUR) });
  }
  await snapshot(account, before);
  for (const { end: gone } of apps) await gone?.();
  await rm(account.folder, { recursive: true });
  say('the old account is gone');
  return end;
}

/** One look at an app that is not back yet: its copy, the owner's step, whether it serves. */
async function follow(app: AppRebuild, minutes: number): Promise<boolean> {
  const note = noteOf(app);
  const { name, bucket = 'BACKUPS', restore, tables } = app;
  try {
    if (restore !== undefined && note.askedMinutes === undefined && note.copy !== undefined) {
      if (tables === undefined && bucket !== null) {
        const there = await fresh.files(name, bucket);
        if (!there.some(({ key }) => key === `${note.copy ?? ''}manifest.json`)) return false;
        note.pulledMinutes = minutes;
      }
      note.askedMinutes = minutes;
      await restore(fresh, note.copy, dropbox.files(app.namespace));
    }
    if (!(await app.restored(fresh))) return false;
    note.backMinutes = minutes;
    delete note.problem;
    return true;
  } catch (error) {
    note.problem = String(error);
    return false;
  }
}

async function newAccount(startsAt: number): Promise<void> {
  fresh = new Cloud({ ...common(REPORT_KEYS.fresh), folder: join(root, 'new'), startsAt });
  await fresh.start();
  await fresh.pass(OWNER_NEEDS - HOUR);
  for (const app of apps) await app.early?.(fresh);
  await fresh.pass(HOUR);
  for (const app of apps) await app.arrive?.(fresh);
  const checkConnection = await connectDropbox(fresh);
  const connected = fresh.now;
  say('the new account runs, with Dropbox');
  const waiting = new Set(apps);
  for (let turn = 1; waiting.size > 0 && fresh.now < connected + PATIENCE; turn++) {
    await fresh.advance(turn % 10 === 0 ? 5 * MINUTE : 1000);
    for (const app of waiting) if (await follow(app, round((fresh.now - connected) / MINUTE))) waiting.delete(app);
  }
  await checkConnection();
  // The apps' own work goes on for a while on what came back.
  await fresh.pass(2 * HOUR);
  const names = apps.filter((app) => !waiting.has(app)).map(({ name }) => name);
  say(`back: ${names.join(', ')}; not back: ${[...waiting].map(({ name }) => name).join(', ') || 'none'}`);
}

/** Every origin is served on loopback. The Storage fake handles the remaining Dropbox calls. */
async function openOutside(): Promise<void> {
  const theirs = apps.flatMap(({ outside: services = {} }) => Object.entries(services));
  for (const origin of new Set([...DROPBOX_ORIGINS, ...theirs.map(([name]) => name)])) {
    const services = theirs.filter(([name]) => name === origin).map(([, service]) => service);
    await outside.serve(origin, DROPBOX_ORIGINS.includes(origin) ? [...services, dropbox.service] : services);
  }
}

beforeAll(async () => {
  await openOutside();
  root = await mkdtemp(join(tmpdir(), 'rebuild-'));
  const end = await oldAccount();
  await newAccount(end + HOUR);
}, TIMEOUT);

afterAll(async () => {
  const folder = process.env['TEST_UNDECLARED_OUTPUTS_DIR'];
  for (const [name, account] of Object.entries({ old, new: fresh as Cloud | undefined }))
    if (folder !== undefined && account !== undefined)
      await writeFile(join(folder, `${name}-account.log`), account.logs.join('\n'));
  await old?.stop();
  await fresh?.stop();
  for (const { end } of apps) await end?.();
  await outside.close();
  await rm(root, { recursive: true, force: true });
});

test.for(apps)('$name works on what came back', async (app) => {
  expect(noteOf(app)).toMatchObject({ copy: expect.any(String) as string, backMinutes: expect.any(Number) as number });
  await app.works(fresh);
});

test('every row is back, or the drill says why not', async () => {
  await snapshot(fresh, after);
  const report = apps.map(({ name, lost: expected = {}, omitSamples }) => {
    const had = before.get(name) ?? new Map<string, string[]>();
    const lost = typeof expected === 'function' ? expected(had, copies.get(name) ?? new Date(0)) : expected;
    const has = after.get(name) ?? new Map<string, string[]>();
    const gone: Lost = missing(had, has);
    const rows = Object.fromEntries([...had].map(([table, all]) => [table, all.length]));
    // Of a table with an excuse, only the rows that it does not cover.
    const unexplained: Lost = new Map([
      ...[...gone].filter(([table]) => lost[table] === undefined),
      ...Object.entries(lost).flatMap(([table, excuse]) => [...unexcused(table, excuse, had, has)]),
    ]);
    if (omitSamples)
      for (const found of [gone, unexplained])
        for (const [table, entry] of found) found.set(table, { ...entry, sample: '' });
    // For the reader: whether an hourly count or a receipt kept for a day is back depends on when the drill started.
    const cameBack = Object.keys(lost).filter((table) => !gone.has(table));
    return {
      name,
      ...notes.get(name),
      rows,
      gone: Object.fromEntries(gone),
      unexplained: Object.fromEntries(unexplained),
      cameBack,
    };
  });
  const text = `${JSON.stringify(report, null, 1)}\n`;
  const folder = process.env['TEST_UNDECLARED_OUTPUTS_DIR'];
  if (folder !== undefined) await writeFile(join(folder, 'report.json'), text);
  process.stdout.write(text);
  expect(
    report.flatMap(({ name, unexplained }) => Object.keys(unexplained).map((table) => `${name}: ${table}`)),
  ).toEqual([]);
});

if (apps.some((app) => app.afterSnapshot))
  test(
    'restored accounts can resume their pending work',
    async () => {
      await fresh.start();
      for (const app of apps) await app.afterSnapshot?.(fresh);
    },
    TIMEOUT,
  );
