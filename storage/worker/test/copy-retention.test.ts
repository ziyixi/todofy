/**
 * The rolling retention Storage plans for the apps' second copies (src/copy-retention.ts) in Node: what a plan keeps
 * (the newest seven complete backups and the drill-proven one) and retires (only what is older than the drill-proven
 * backup and two days old, manifest first, and evidence copies no staying backup's manifest names), when it retires
 * nothing (no backup, no drill passed, the proven backup gone), its bounds, a manifest cleanup.ts accepts, and the
 * Alarm's job over a Dropbox in memory: which namespace goes first, the manifest it writes and the batch it starts, and
 * when the next plan is due. Synthetic keys, revisions and hashes only.
 */
import { createHash } from 'node:crypto';
import { Code, RpcError } from '@ziyixi/proto/rpc-status';
import { describe, expect, it } from 'vitest';
import { MAX_ENTRIES, MAX_MANIFEST_BYTES, parseManifest, parseTarget } from '../src/cleanup.ts';
import {
  EMPTIED_PER_PLAN,
  FAILED_ERRORS,
  folders,
  folderTime,
  GRACE_MS,
  INTERVAL_MS,
  KEEP,
  listFiles,
  manifestBody,
  manifestId,
  MAX_EVIDENCE_READS,
  namedEvidence,
  planRetention,
  RETENTION_KEY,
  retentionDue,
  retentionOps,
  retentionState,
  retentionStep,
  retiring,
  RETRY_MS,
  staying,
  type ListedFile,
  type RetentionDeps,
  type RetentionState,
} from '../src/copy-retention.ts';
import { MemoryDropbox, MemoryKv } from './retention-fakes.ts';

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-14T12:00:00Z');
const NS = 'tasks-copies';
const hash = (text: string) => createHash('sha256').update(text).digest('hex');

/** `backups/<job start>/` of the backup `days` days before NOW at 06:13 UTC (`hour` hours later for another that day). */
const prefix = (days: number, hour = 0) =>
  `backups/${new Date(Date.parse('2026-12-14T06:13:00Z') - days * DAY + hour * 3_600_000)
    .toISOString()
    .slice(0, 19)
    .replaceAll(':', '')}Z/`;

let revision = 0;
const file = (key: string, modified = NOW - 10 * DAY, size = 10): ListedFile => ({
  key,
  revision: 'rev' + String(++revision),
  size_bytes: size,
  content_hash: hash(key),
  modified_at: modified,
});

/** A backup folder's files: two parts, and its manifest when complete. */
const backup = (at: string, complete = true): ListedFile[] => [
  file(at + 'tables/a/00001.ndjson.gz'),
  file(at + 'tables/b/00001.ndjson.gz'),
  ...(complete ? [file(at + 'manifest.json')] : []),
];

/** Daily complete backups 0 (today) to `days - 1` days ago. */
const daily = (days: number): ListedFile[] => Array.from({ length: days }, (_, day) => backup(prefix(day))).flat();

const plan = (
  backups: ListedFile[],
  proven: string | undefined,
  extra: Partial<Parameters<typeof planRetention>[0]> = {},
) => planRetention({ namespace: NS, backups, evidence: [], referenced: new Set(), proven, now: NOW, ...extra });

const retiredFolders = (entries: readonly { key: string }[]) =>
  [...new Set(entries.map((entry) => entry.key.slice(0, entry.key.indexOf('/', 'backups/'.length) + 1)))].sort();

describe('retiring and staying', () => {
  it('retires only folders older than the proven one, not kept and two days old; every other complete one stays', () => {
    const byFolder = folders([...daily(10), file(prefix(0, 1) + 'part')]);
    const kept = [0, 1, 2, 3, 4, 5, 6, 8].map((day) => prefix(day));
    expect(retiring(byFolder, kept, prefix(8), NOW)).toEqual([prefix(9)]);
    expect(retiring(byFolder, kept, undefined, NOW)).toEqual([]);
    // The incomplete folder of an hour after day 0 stays, but has no manifest to read.
    expect(staying(byFolder, [prefix(9)])).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8].map((day) => prefix(day)));
  });
});

describe('planRetention', () => {
  it('keeps the newest seven and the drill-proven backup, and retires only what is older than the proven one', () => {
    const result = plan(daily(20), prefix(10));
    expect(result.hold).toBeNull();
    expect(result.kept).toEqual([...Array.from({ length: KEEP }, (_, day) => prefix(day)), prefix(10)]);
    // Days 7 to 9 are newer than the proven backup: no drill has shown that anything newer restores, so they stay.
    expect(result.retired).toEqual(Array.from({ length: 9 }, (_, index) => prefix(19 - index)));
    expect(retiredFolders(result.entries)).toEqual([...result.retired].sort());
    expect(result.entries).toHaveLength(9 * 3);
    // Each folder's manifest goes first: a batch cut or undone part way leaves the folder incomplete, never half a backup.
    for (const at of result.retired)
      expect(result.entries.find((entry) => entry.key.startsWith(at))?.key).toBe(at + 'manifest.json');
    expect(result.roots.map((root) => root.key)).toEqual(result.kept.map((at) => at + 'manifest.json'));
    expect(result.roots.every((root) => root.namespace === NS && /^rev\d+$/.test(root.revision))).toBe(true);
    expect(result.cut).toBe(false);
  });

  it('retires nothing without a backup, before any drill passed, or when the proven backup is gone', () => {
    expect(plan([], prefix(3))).toMatchObject({ hold: 'no_backup', entries: [] });
    expect(plan(daily(30), undefined)).toMatchObject({ hold: 'no_proven', entries: [], retired: [] });
    const gone = daily(30).filter((listed) => !listed.key.startsWith(prefix(12)));
    expect(plan(gone, prefix(12))).toMatchObject({ hold: 'proven_missing', entries: [] });
    // An incomplete proven folder is not a backup to keep either.
    const half = daily(30).filter((listed) => listed.key !== prefix(12) + 'manifest.json');
    expect(plan(half, prefix(12))).toMatchObject({ hold: 'proven_missing', entries: [] });
    // Without a hold, the kept manifests are still the roots a later plan reads.
    expect(plan(daily(30), undefined).roots).toHaveLength(KEEP);
  });

  it('retires incomplete folders older than the proven backup and keeps a newer one, which may be a copy under way', () => {
    const backups = [...daily(12), ...backup(prefix(11, 2), false), ...backup(prefix(1, 3), false)];
    const result = plan(backups, prefix(9));
    expect(result.retired).toEqual([prefix(11), prefix(11, 2), prefix(10)]);
    expect(result.entries.some((entry) => entry.key.startsWith(prefix(1, 3)))).toBe(false);
  });

  it('never retires a folder younger than two days, however many backups came after it', () => {
    // Hourly backups today: the proven one is the oldest of the newest seven, the rest are all younger than the grace.
    const hourly = Array.from({ length: 12 }, (_, hour) => backup(prefix(0, -hour))).flat();
    const result = plan(hourly, prefix(0, -6));
    expect(result.hold).toBeNull();
    expect(result.entries).toEqual([]);
    expect(folderTime(prefix(0, -11))).toBeGreaterThan(NOW - GRACE_MS);
  });

  it('retires evidence copies no kept manifest names once they are two days old, and none when a manifest was unreadable', () => {
    const evidence = [
      file('evidence/kept-one'),
      file('evidence/gone-one'),
      file('evidence/gone-two'),
      file('evidence/new-one', NOW - DAY),
    ];
    const referenced = new Set(['evidence/kept-one']);
    const result = plan(daily(10), prefix(8), { evidence, referenced });
    expect(result.entries.filter((entry) => entry.key.startsWith('evidence/')).map((entry) => entry.key)).toEqual([
      'evidence/gone-one',
      'evidence/gone-two',
    ]);
    expect(plan(daily(10), prefix(8), { evidence, referenced: null }).entries).toHaveLength(3);
    // A namespace on hold retires no evidence either, whether no drill passed or the proven backup is gone.
    expect(plan(daily(10), undefined, { evidence, referenced }).entries).toEqual([]);
    expect(plan(daily(10), prefix(12), { evidence, referenced })).toMatchObject({
      hold: 'proven_missing',
      entries: [],
    });
  });

  it('cuts a plan at the cleanup manifest bounds, and the manifest it writes is one cleanup.ts accepts', () => {
    const many = Array.from({ length: 400 }, (_, day) => backup(prefix(day))).flat();
    const result = plan(many, prefix(5));
    expect(result.cut).toBe(true);
    expect(result.entries.length).toBeLessThanOrEqual(MAX_ENTRIES);
    const id = manifestId(NOW);
    expect(id).toBe('rolling-20261214t120000z');
    expect(parseTarget(NS + ':' + id)).toEqual({ namespace: NS, manifestId: id });
    const body = manifestBody(NS, id, NOW, result);
    expect(body.byteLength).toBeLessThanOrEqual(MAX_MANIFEST_BYTES);
    const parsed = parseManifest(JSON.parse(new TextDecoder().decode(body)), NS, id);
    expect(typeof parsed).not.toBe('string');
    expect(parsed).toMatchObject({ roots: result.roots, entries: result.entries });
    // The oldest folders go first.
    expect(result.retired[0]).toBe(prefix(399));
    // Large files and long keys meet the bounds of the bytes and of the manifest's own size before that many entries.
    const wide = daily(8).concat(...Array.from({ length: 900 }, (_, n) => file(`${prefix(9)}${'x'.repeat(400)}${n}`)));
    const large = daily(8).concat(...Array.from({ length: 9 }, (_, n) => file(`${prefix(9)}${n}`, NOW, 30 * 10 ** 9)));
    for (const backups of [wide, large]) {
      const bounded = plan(backups, prefix(5));
      expect(bounded).toMatchObject({ cut: true, retired: [prefix(9)] });
      const text = manifestBody(NS, id, NOW, bounded);
      expect(text.byteLength).toBeLessThanOrEqual(MAX_MANIFEST_BYTES);
      expect(parseManifest(JSON.parse(new TextDecoder().decode(text)), NS, id)).not.toBeTypeOf('string');
    }
  });

  it('groups only backup folders it can date, and reads their job start', () => {
    const byFolder = folders([
      file('backups/2026-12-01T061300Z/manifest.json'),
      file('backups/2026-12/2026-12-01T061300Z/manifest.json'),
      file('backups/stray.json'),
      file('manual/2026-12-01T061300Z/manifest.json'),
    ]);
    expect([...byFolder.keys()]).toEqual(['backups/2026-12-01T061300Z/']);
    expect(folderTime('backups/2026-12-01T061300Z/')).toBe(Date.parse('2026-12-01T06:13:00Z'));
    expect(folderTime('backups/2026-12/')).toBeNaN();
  });
});

describe('namedEvidence', () => {
  const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
  it('reads the evidence keys a manifest names under evidence/', () => {
    expect(namedEvidence(bytes({ format: 'x-v1', tables: [] }))).toEqual([]);
    expect(namedEvidence(bytes({ evidence: { root: 'evidence/', objects: [{ key: 'a', bytes: 1 }] } }))).toEqual([
      'evidence/a',
    ]);
    expect(namedEvidence(bytes({ evidence: { root: 'other/', objects: [] } }))).toBeNull();
    expect(namedEvidence(bytes({ evidence: { root: 'evidence/', objects: [{ bytes: 1 }] } }))).toBeNull();
    expect(namedEvidence(new TextEncoder().encode('{'))).toBeNull();
    expect(namedEvidence(bytes([1]))).toBeNull();
  });
});

function deps(dropbox: MemoryDropbox, kv: MemoryKv, proven: Record<string, string>) {
  const written: { namespace: string; key: string; text: string }[] = [];
  const started: { namespace: string; id: string }[] = [];
  const value: RetentionDeps = {
    kv,
    dropbox,
    namespaces: new Map([
      ['tasks-copies', 'tasks'],
      ['watch-copies', 'watch'],
    ]),
    proven: (app) => proven[app],
    write: (namespace, key, body) => {
      written.push({ namespace, key, text: new TextDecoder().decode(body) });
      return Promise.resolve();
    },
    start: (namespace, id) => {
      started.push({ namespace, id });
    },
  };
  return { value, written, started };
}

describe('retentionStep', () => {
  it('lists only live files when deciding what a folder holds', async () => {
    const json: MemoryDropbox['json'] = (method, args) => {
      expect(method).toBe('files/list_folder');
      expect(args).toMatchObject({ recursive: true, include_deleted: false });
      return Promise.resolve({ entries: [], has_more: false });
    };
    expect(await listFiles({ json }, 'tasks-copies', 'backups')).toEqual([]);
  });

  it('plans the namespace due first, writes its manifest, starts its batch and is due again a day later', async () => {
    const dropbox = new MemoryDropbox();
    for (const listed of daily(12)) dropbox.add('tasks-copies', listed);
    for (const listed of daily(3)) dropbox.add('watch-copies', listed);
    const kv = new MemoryKv();
    kv.put(RETENTION_KEY, {
      namespaces: {
        'watch-copies': { due: NOW + 1, at: null, proven: null, code: '', retired: 0, entries: 0, errors: 0 },
      },
    } satisfies RetentionState);
    const { value, written, started } = deps(dropbox, kv, { tasks: prefix(8) });
    // A namespace never planned is due at once; the other one waits for its time.
    expect(retentionDue(retentionState(kv), value.namespaces, value.proven, NOW)).toBe(NOW);
    await retentionStep(value, NOW);
    expect(started).toEqual([{ namespace: 'tasks-copies', id: 'rolling-20261214t120000z' }]);
    expect(written).toHaveLength(1);
    expect(written[0]?.key).toBe('.storage-cleanup/rolling-20261214t120000z.json');
    const manifest = JSON.parse(written[0]?.text ?? '') as { entries: { key: string }[]; roots: unknown[] };
    expect(retiredFolders(manifest.entries)).toEqual([prefix(11), prefix(10), prefix(9)].sort());
    expect(manifest.roots).toHaveLength(KEEP + 1);
    // No evidence/ in the namespace: no manifest was read.
    expect(dropbox.calls).not.toContain('download');
    expect(retentionState(kv).namespaces['tasks-copies']).toMatchObject({
      due: NOW + INTERVAL_MS,
      at: NOW,
      proven: prefix(8),
      code: '',
      retired: 3,
      entries: 9,
    });
    // Nothing else is due until the other namespace's time.
    await retentionStep(value, NOW);
    expect(started).toHaveLength(1);
    expect(retentionDue(retentionState(kv), value.namespaces, value.proven, NOW)).toBe(NOW + 1);
    // A drill that proves a newer backup makes the plan due at once, without waiting for its day.
    const tasks = new Map([['tasks-copies', 'tasks']]);
    expect(retentionDue(retentionState(kv), tasks, value.proven, NOW + 5)).toBe(NOW + INTERVAL_MS);
    const proven: Record<string, string> = { tasks: prefix(1) };
    expect(retentionDue(retentionState(kv), tasks, (app) => proven[app], NOW + 5)).toBe(NOW + 5);
  });

  it('reads the manifest of every backup that stays for its evidence, and keeps every evidence copy one names', async () => {
    const dropbox = new MemoryDropbox();
    // Proven: day 8. Kept: days 0 to 6 and 8; day 7 stays too (newer than the proven one); day 9 leaves.
    const names: Record<string, string> = { [prefix(7)]: 'staying', [prefix(9)]: 'leaving' };
    for (const listed of daily(10)) {
      const name = listed.key.endsWith('manifest.json')
        ? names[listed.key.slice(0, -'manifest.json'.length)]
        : undefined;
      const named = name === undefined ? [] : [{ key: name, bytes: 1 }];
      dropbox.add('watch-copies', listed, JSON.stringify({ evidence: { root: 'evidence/', objects: named } }));
    }
    for (const name of ['staying', 'leaving', 'gone']) dropbox.add('watch-copies', file('evidence/' + name));
    dropbox.add('watch-copies', file('evidence/new', NOW - DAY));
    const kv = new MemoryKv();
    kv.put(RETENTION_KEY, {
      namespaces: {
        'tasks-copies': { due: NOW + DAY, at: null, proven: null, code: '', retired: 0, entries: 0, errors: 0 },
      },
    } satisfies RetentionState);
    const { value, written } = deps(dropbox, kv, { watch: prefix(8) });
    await retentionStep(value, NOW);
    const manifest = JSON.parse(written[0]?.text ?? '') as { entries: { key: string }[] };
    expect(retiredFolders(manifest.entries.filter((entry) => entry.key.startsWith('backups/')))).toEqual([prefix(9)]);
    expect(manifest.entries.map((entry) => entry.key).filter((key) => key.startsWith('evidence/'))).toEqual([
      'evidence/gone',
      'evidence/leaving',
    ]);
    expect(dropbox.calls.filter((call) => call === 'download')).toHaveLength(KEEP + 2);
  });

  it('retires no evidence while it cannot tell what every staying manifest names, and none of unknown age', async () => {
    // Daily backups, the second oldest one proven: only the oldest leaves. Of the evidence, the backup `namer` days ago
    // names one copy and every other backup another one.
    const evidence = async (days: number, namer: number, change?: (dropbox: MemoryDropbox, at: string) => void) => {
      const dropbox = new MemoryDropbox();
      const names = (name: string) =>
        JSON.stringify({ evidence: { root: 'evidence/', objects: [{ key: name, bytes: 1 }] } });
      for (const listed of daily(days))
        dropbox.add('watch-copies', listed, names(listed.key.startsWith(prefix(namer)) ? 'once' : 'often'));
      for (const name of ['once', 'often', 'unnamed']) dropbox.add('watch-copies', file('evidence/' + name));
      dropbox.add('watch-copies', file('evidence/undated', Number.NaN));
      change?.(dropbox, `/namespaces/watch-copies/${prefix(namer)}manifest.json`);
      const { value, written } = deps(dropbox, new MemoryKv(), { watch: prefix(days - 2) });
      await retentionStep({ ...value, namespaces: new Map([['watch-copies', 'watch']]) }, NOW);
      const manifest = JSON.parse(written[0]?.text ?? '') as { entries: { key: string }[] };
      expect(manifest.entries.filter((entry) => entry.key.startsWith(prefix(days - 1)))).toHaveLength(3);
      return manifest.entries.map((entry) => entry.key).filter((key) => key.startsWith('evidence/'));
    };
    expect(await evidence(10, 3)).toEqual(['evidence/unnamed']);
    const rewrite = (text: string) => (dropbox: MemoryDropbox, at: string) => {
      const manifest = dropbox.files.get(at);
      if (manifest === undefined) throw new Error('no manifest');
      manifest.text = text;
    };
    // One staying manifest is malformed, larger than a manifest may be, or gone since the listing.
    expect(await evidence(10, 3, rewrite('{"evidence":'))).toEqual([]);
    expect(await evidence(10, 3, rewrite('{}' + ' '.repeat(8 << 20)))).toEqual([]);
    expect(await evidence(10, 3, (dropbox, at) => dropbox.gone.add(at))).toEqual([]);
    // More backups stay than a plan reads the manifests of.
    expect(await evidence(MAX_EVIDENCE_READS + 3, MAX_EVIDENCE_READS)).toEqual([]);
  });

  it('plans nothing from a listing that was cut short', async () => {
    const dropbox = new MemoryDropbox();
    for (const listed of daily(20)) dropbox.add('tasks-copies', listed);
    const planned = async (page: number, json: MemoryDropbox['json']) => {
      dropbox.page = page;
      const kv = new MemoryKv();
      const { value, written, started } = deps(dropbox, kv, { tasks: prefix(8) });
      const namespaces = new Map([['tasks-copies', 'tasks']]);
      await retentionStep({ ...value, namespaces, dropbox: { json, download: dropbox.download } }, NOW);
      expect(started).toHaveLength(written.length);
      return { written: written.length, code: retentionState(kv).namespaces['tasks-copies']?.code };
    };
    // 60 files: 30 pages are read, 60 pages are more than a plan reads.
    expect(await planned(2, dropbox.json)).toEqual({ written: 1, code: '' });
    expect(await planned(1, dropbox.json)).toEqual({ written: 0, code: 'too_many_objects' });
    // A later page that names no entries at all.
    const malformed: MemoryDropbox['json'] = async (method, args) => {
      const answer = await dropbox.json(method, args);
      return method === 'files/list_folder/continue' ? { ...answer, entries: undefined } : answer;
    };
    expect(await planned(30, malformed)).toEqual({ written: 0, code: 'provider_response_invalid' });
  });

  it('deletes the backup folders a cleanup emptied, only where it may retire them, and never one with a file', async () => {
    const dropbox = new MemoryDropbox();
    const root = '/namespaces/tasks-copies/';
    const name = (at: string) => root + at.slice(0, -1);
    for (const listed of daily(12)) dropbox.add('tasks-copies', listed);
    for (let day = 0; day < 12; day += 1) dropbox.folders.add(name(prefix(day)));
    // Emptied by earlier cleanups: 25 old folders with their table folders. Not to be touched: an empty folder newer
    // than the proven backup, one of another name, and an old one listed in another spelling than its files.
    const emptied = Array.from({ length: 25 }, (_, index) => prefix(40 - index));
    for (const at of emptied) for (const dir of [name(at), root + at + 'tables']) dropbox.folders.add(dir);
    dropbox.folders.add(name(prefix(1, 3)));
    dropbox.folders.add(root + 'backups/keep');
    dropbox.folders.add(name(prefix(60)));
    dropbox.add('tasks-copies', file(prefix(60).toLowerCase() + 'part'));
    const kv = new MemoryKv();
    const { value } = deps(dropbox, kv, { tasks: prefix(8) });
    const tasks = { ...value, namespaces: new Map([['tasks-copies', 'tasks']]) };
    const files = [...dropbox.files.keys()];
    const left = () => emptied.filter((at) => dropbox.folders.has(name(at)));
    await retentionStep(tasks, NOW);
    expect(left()).toEqual(emptied.slice(EMPTIED_PER_PLAN));
    await retentionStep(tasks, NOW + INTERVAL_MS);
    expect(left()).toEqual([]);
    expect([...dropbox.folders].sort()).toEqual(
      [...Array.from({ length: 12 }, (_, day) => prefix(day)), prefix(1, 3), 'backups/keep/', prefix(60)]
        .map(name)
        .sort(),
    );
    expect([...dropbox.files.keys()]).toEqual(files);
    // A folder that cannot be deleted is left to the next plan; the plan itself stands.
    dropbox.folders.add(name(prefix(30)));
    const json: MemoryDropbox['json'] = (method, args) =>
      method === 'files/delete_v2'
        ? Promise.reject(new RpcError(Code.UNAVAILABLE, 'UNAVAILABLE', 'busy'))
        : dropbox.json(method, args);
    await retentionStep({ ...tasks, dropbox: { json, download: dropbox.download } }, NOW + 2 * INTERVAL_MS);
    expect(retentionState(kv).namespaces['tasks-copies']).toMatchObject({ code: '', errors: 0, retired: 3 });
    // On hold (no drill passed) nothing is deleted.
    await retentionStep({ ...tasks, proven: () => undefined }, NOW + 3 * INTERVAL_MS);
    expect(dropbox.folders.has(name(prefix(30)))).toBe(true);
    // The drill record exists, but the backup it names is missing.
    await retentionStep({ ...tasks, proven: () => prefix(15) }, NOW + 4 * INTERVAL_MS);
    expect(retentionState(kv).namespaces['tasks-copies']?.code).toBe('proven_missing');
    expect(dropbox.folders.has(name(prefix(30)))).toBe(true);
  });

  it('starts no cleanup whose manifest was not written, and follows a cut plan an hour later', async () => {
    const dropbox = new MemoryDropbox();
    for (const listed of Array.from({ length: 400 }, (_, day) => backup(prefix(day))).flat())
      dropbox.add('tasks-copies', listed);
    const kv = new MemoryKv();
    const { value, written, started } = deps(dropbox, kv, { tasks: prefix(5) });
    const tasks = { ...value, namespaces: new Map([['tasks-copies', 'tasks']]) };
    const state = () => retentionState(kv).namespaces['tasks-copies'];
    const write = () => Promise.reject(new RpcError(Code.RESOURCE_EXHAUSTED, 'QUOTA_EXCEEDED', 'full'));
    await retentionStep({ ...tasks, write }, NOW);
    expect(started).toEqual([]);
    expect(state()).toMatchObject({ due: NOW + RETRY_MS, code: 'quota_exceeded', errors: 1 });
    await retentionStep(tasks, NOW + RETRY_MS);
    expect(started).toHaveLength(1);
    expect(written).toHaveLength(1);
    expect(state()).toMatchObject({ due: NOW + 2 * RETRY_MS, code: 'cut', errors: 0 });
  });

  it('counts nothing as retired and deletes no folder when its batch may not start any more', async () => {
    const dropbox = new MemoryDropbox();
    for (const listed of daily(12)) dropbox.add('tasks-copies', listed);
    const emptied = '/namespaces/tasks-copies/' + prefix(40).slice(0, -1);
    dropbox.folders.add(emptied);
    const kv = new MemoryKv();
    const { value, started } = deps(dropbox, kv, { tasks: prefix(8) });
    const tasks = { ...value, namespaces: new Map([['tasks-copies', 'tasks']]) };
    const state = () => retentionState(kv).namespaces['tasks-copies'];
    // The owner moved a batch back while the plan was being written.
    const start = () => {
      throw new Error('CLEANUP_PAUSED');
    };
    await retentionStep({ ...tasks, start }, NOW);
    expect(state()).toMatchObject({ due: NOW + RETRY_MS, at: null, code: 'cleanup_paused', retired: 0, errors: 1 });
    expect(dropbox.folders.has(emptied)).toBe(true);
    await retentionStep(tasks, NOW + RETRY_MS);
    expect(started).toHaveLength(1);
    expect(state()).toMatchObject({ code: '', retired: 3, errors: 0 });
    expect(dropbox.folders.has(emptied)).toBe(false);
  });

  it('writes nothing on hold, retries a failure an hour later and forgets old names', async () => {
    const dropbox = new MemoryDropbox();
    dropbox.page = 7;
    for (const listed of daily(12)) dropbox.add('tasks-copies', listed);
    const kv = new MemoryKv();
    kv.put(RETENTION_KEY, {
      namespaces: {
        'watch-copies': { due: NOW + DAY, at: null, proven: null, code: '', retired: 0, entries: 0, errors: 0 },
        'retired-copies': { due: NOW - DAY, at: null, proven: null, code: '', retired: 0, entries: 0, errors: 0 },
      },
    } satisfies RetentionState);
    const held = deps(dropbox, kv, {});
    await retentionStep(held.value, NOW);
    expect(held.written).toEqual([]);
    expect(held.started).toEqual([]);
    expect(retentionState(kv).namespaces['tasks-copies']).toMatchObject({
      due: NOW + INTERVAL_MS,
      proven: null,
      code: 'no_proven',
    });
    // A namespace no longer planned leaves the state.
    expect(Object.keys(retentionState(kv).namespaces).sort()).toEqual(['tasks-copies', 'watch-copies']);
    // Listed over several pages, the plan sees every folder.
    expect(dropbox.calls.filter((call) => call === 'files/list_folder/continue').length).toBeGreaterThan(1);

    dropbox.fail = new RpcError(Code.UNAVAILABLE, 'UNAVAILABLE', 'busy');
    const later = NOW + INTERVAL_MS;
    await retentionStep(held.value, later);
    expect(retentionState(kv).namespaces['tasks-copies']).toMatchObject({
      due: later + RETRY_MS,
      at: NOW,
      code: 'unavailable',
      errors: 1,
    });
    // Both are due now, but the other namespace has been waiting longer.
    await retentionStep(held.value, later + RETRY_MS);
    const state = retentionState(kv).namespaces;
    expect(state['watch-copies']?.errors).toBe(1);
    expect(state['tasks-copies']?.errors).toBe(1);
  });
});

describe('retentionOps', () => {
  const namespace = (retired: number, errors: number) => ({
    due: NOW,
    at: NOW,
    proven: null,
    code: errors > 0 ? 'unavailable' : '',
    retired,
    entries: 0,
    errors,
  });

  it('counts the retired copies and warns only while a plan keeps failing', () => {
    expect(retentionOps(null)).toEqual({ counters: {}, signals: [] });
    expect(retentionOps({ namespaces: { a: namespace(3, 0), b: namespace(2, FAILED_ERRORS - 1) } })).toEqual({
      counters: { copy_retention_retired: 5 },
      signals: [],
    });
    expect(retentionOps({ namespaces: { a: namespace(0, FAILED_ERRORS), b: namespace(1, 0) } }).signals).toEqual([
      { code: 'copy_retention_failed', metrics: { namespaces: 1, cause_unavailable: 1 } },
    ]);
  });
});
