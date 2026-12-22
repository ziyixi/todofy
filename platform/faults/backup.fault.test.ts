/** The daily backup and the restore of a new disk while they are killed, Storage misbehaves or the disk is full. */
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import {
  blackhole,
  crash,
  cutAfter,
  expect,
  expectCall,
  garbage,
  reply,
  replyError,
  replyHttp,
  serviceTest,
  succeeded,
  type RawReply,
  type RawRequest,
  type RunningService,
  type ServiceTestContext,
  type StartOptions,
} from '@ziyixi/service-test';
import { fakeStorage } from '@ziyixi/service-test/storage';
import { fakeTraces, workOf } from '@ziyixi/service-test/traces';

const BACKUP = ['job', 'platform-backup', '--now'];
/** What the CronJob starts: it goes on with the run that is still open, where `--now` in another minute is one more. */
const AGAIN = ['job', 'platform-backup'];
const ROWS = 3000;

/** Where a backup goes, and where its spans do. */
const stores = (mockRoute: ServiceTestContext['mockRoute']) => ({
  storage: fakeStorage(mockRoute),
  traces: fakeTraces(mockRoute),
});

/** A server with a Newsletter database, whose restore brings that one back. */
async function server(start: (options?: StartOptions) => Promise<RunningService>, options: StartOptions = {}) {
  const service = await start();
  const folder = join(service.dataDir, 'newsletter');
  const file = join(folder, 'newsletter.sqlite3');
  await mkdir(folder);
  const database = new DatabaseSync(file);
  database.exec('PRAGMA journal_mode = WAL; CREATE TABLE editions (id INTEGER PRIMARY KEY, body TEXT NOT NULL)');
  database.exec('CREATE UNIQUE INDEX bodies ON editions (body)');
  database.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${String(ROWS)})
    INSERT INTO editions SELECT i, 'edition ' || i || hex(randomblob(40)) FROM n`);
  const written = read(database);
  database.close();
  const env = {
    BACKUP_DATABASES: `newsletter=${file},platform=${join(service.dataDir, 'releases.sqlite3')}`,
    RESTORE_DATABASES: 'newsletter',
    TMPDIR: service.dataDir,
  };
  await service.restart({ ...options, env });
  return {
    service,
    env,
    /** The disk is new: the database is gone. */
    lose: async () => {
      await rm(folder, { recursive: true });
      await mkdir(folder);
    },
    files: () => readdir(folder),
    expectWhole: () => {
      const restored = new DatabaseSync(file, { readOnly: true });
      expect(read(restored)).toEqual(written);
      expect(restored.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
      restored.close();
    },
  };
}

const read = (database: DatabaseSync): unknown[] => database.prepare('SELECT * FROM editions ORDER BY id').all();
/** The line a command writes for its result; a restore that failed says why once more after it. */
const outcome = (output: string): unknown =>
  JSON.parse(output.split('\n').findLast((line) => line.startsWith('{')) ?? 'null');
const isManifest = ({ headers }: RawRequest): boolean => (headers['x-storage-batch'] ?? '').includes('/manifest.json');
const isPart = ({ query }: RawRequest): boolean => (query['key'] ?? '').endsWith('.gz');

serviceTest('a backup killed after Storage took it goes on and sends the same bytes', async ({ mockRoute, start }) => {
  const { storage } = stores(mockRoute);
  const { service, lose, expectWhole } = await server(start);
  // The power goes once the manifest is stored and before the program can note that it is.
  expectCall(storage.upload, isManifest).willOnce(crash({ after: storage.accept }));
  expect((await service.run(BACKUP)).signal).toBe('SIGKILL');
  const stored = new Map(storage.objects);
  // The next try is in another second.
  await delay(1100);
  succeeded(await service.run(AGAIN));
  expect(storage.objects).toEqual(stored);
  await lose();
  expect(outcome(succeeded(await service.run(['restore'])).output)).toMatchObject({ outcome: 'restored', ok: true });
  expectWhole();
});

serviceTest('a backup Storage refuses or answers with nonsense writes no manifest', async ({ mockRoute, start }) => {
  const { storage } = stores(mockRoute);
  const { service, lose, expectWhole } = await server(start);
  expectCall(storage.upload).willOnce(replyError('PERMISSION_DENIED')).willOnce(replyHttp(400, 'private words'));
  // One try that failed is not yet a job that is late, so only the run by hand ends with it.
  for (const [command, ended] of [
    [BACKUP, 1],
    [AGAIN, 0],
  ] as const) {
    const { code, output } = await service.run(command);
    expect([code, outcome(output)]).toEqual([ended, expect.objectContaining({ code: 'upload_refused' })]);
    expect(output).not.toContain('private words');
  }
  expect([...storage.objects.keys()].filter((key) => key.endsWith('manifest.json'))).toEqual([]);
  succeeded(await service.run(AGAIN));
  expect([...storage.objects.keys()].filter((key) => key.endsWith('manifest.json'))).toHaveLength(1);
  await lose();
  succeeded(await service.run(['restore']));
  expectWhole();
});

serviceTest('the daemon answers while a backup waits for Storage', async ({ mockRoute, start }) => {
  const { storage } = stores(mockRoute);
  expectCall(storage.upload).willRepeatedly(blackhole());
  const { service } = await server(start);
  const backup = service.run(BACKUP);
  await storage.upload.called();
  expect((await service.fetch('/healthz')).status).toBe(200);
  await service.kill();
  expect((await backup).signal).toBe('SIGKILL');
});

serviceTest('a full disk fails the backup and leaves the databases alone', async ({ mockRoute, start }) => {
  const { storage } = stores(mockRoute);
  const { service, env, expectWhole } = await server(start);
  await service.restart({ env, maxFileBytes: 64 * 1024 });
  expect((await service.run(BACKUP)).code).toBe(1);
  expect(storage.objects.size).toBe(0);
  expectWhole();
  await service.restart({ env });
  succeeded(await service.run(BACKUP));
});

serviceTest('a restore killed half way leaves no database, and the next one is whole', async ({ mockRoute, start }) => {
  const { storage } = stores(mockRoute);
  const { service, lose, files, expectWhole } = await server(start);
  succeeded(await service.run(BACKUP));
  await lose();
  expectCall(storage.read, isPart).willOnce(crash());
  expect((await service.run(['restore'])).signal).toBe('SIGKILL');
  expect(await files()).not.toContain('newsletter.sqlite3');
  succeeded(await service.run(['restore']));
  expectWhole();
  // With the database in place a restore asks Storage nothing.
  const asked = storage.list.calls.length;
  expect(outcome(succeeded(await service.run(['restore'])).output)).toMatchObject({ outcome: 'current' });
  expect(storage.list.calls).toHaveLength(asked);
});

serviceTest('a restore from a damaged backup puts nothing in place', async ({ mockRoute, start }) => {
  const { storage } = stores(mockRoute);
  const { service, env, lose, files, expectWhole } = await server(start);
  succeeded(await service.run(BACKUP));
  await lose();
  await service.restart({ env, timeScale: 0.005 });
  const [part] = [...storage.objects].filter(([key]) => key.includes('/newsletter/') && key.endsWith('.gz'));
  const whole = reply<RawRequest, RawReply>({ body: part?.[1] ?? '' });
  for (const [action, code] of [
    [garbage(), 'part_mismatch'],
    [cutAfter(100, whole), 'storage_unreachable'],
    [replyHttp(404), 'read_refused'],
  ] as const) {
    expectCall(storage.read, isPart).willRepeatedly(action);
    const { code: ended, output } = await service.run(['restore']);
    expect([ended, outcome(output)]).toEqual([1, expect.objectContaining({ ok: false, code })]);
    expect(await files()).toEqual([]);
  }
  expectCall(storage.read, isPart).willRepeatedly(
    reply(({ query }: RawRequest) => ({ body: storage.objects.get(query['key'] ?? '') ?? '' })),
  );
  succeeded(await service.run(['restore']));
  expectWhole();
});

serviceTest('an empty Storage is a first install; one that is silent is not', async ({ mockRoute, start }) => {
  const { storage } = stores(mockRoute);
  const { service, lose, files, env } = await server(start);
  await lose();
  expect(outcome(succeeded(await service.run(['restore'])).output)).toMatchObject({ outcome: 'nothing_recorded' });
  expect(await files()).toEqual([]);
  expectCall(storage.list).willRepeatedly(blackhole());
  await service.restart({ env, timeScale: 0.005 });
  const { code, output } = await service.run(['restore']);
  expect([code, outcome(output)]).toEqual([1, expect.objectContaining({ code: 'storage_unreachable' })]);
  // A log without its database is a disk this cannot judge.
  await writeFile(join(service.dataDir, 'newsletter', 'newsletter.sqlite3-wal'), 'left over');
  expect(outcome((await service.run(['restore'])).output)).toMatchObject({ ok: false, code: 'workspace_diverged' });
});

serviceTest('a backup is one step with its calls to Storage', async ({ mockRoute, start }) => {
  const { traces } = stores(mockRoute);
  const { service } = await server(start);
  succeeded(await service.run(BACKUP));
  const step = traces.spans.find(({ name }) => name === 'job.platform-backup');
  expect(workOf(step)).toEqual([expect.stringMatching(/^platform-backup:\d{8}T\d{4}$/)]);
  const calls = traces.spans.filter(({ parentSpanId }) => parentSpanId === step?.spanId);
  expect(new Set(calls.map(({ name }) => name))).toEqual(new Set(['call.storage']));
  expect(traces.bodies.join('')).not.toMatch(/editions|sqlite|backups/);
});
