/**
 * The code backup's rolling retention (src/code-retention.ts) in Node: which runs a plan keeps (the newest seven complete
 * ones and the one the newest drill marker proved), what it retires (files of older runs no staying manifest names, and
 * unnamed assets two days old, never a bundle a kept run still builds on), when it retires nothing, the keys it reads
 * from a manifest, and the Alarm's job over a Dropbox in memory. Synthetic keys, revisions and hashes only.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { MAX_ENTRIES, parseManifest, parseTarget } from '../src/cleanup.ts';
import { CODE_CLIENT_ID, CODE_NAMESPACE } from '../src/code-backup.ts';
import {
  CODE_FORMAT,
  codePlanner,
  codeStaying,
  namedKeys,
  planCode,
  provenRun,
  runs,
  runTime,
  type CodeInput,
} from '../src/code-retention.ts';
import {
  KEEP,
  manifestBody,
  manifestId,
  MAX_EVIDENCE_READS,
  RETENTION_KEY,
  retentionState,
  retentionStep,
  type ListedFile,
  type RetentionDeps,
} from '../src/copy-retention.ts';
import { MemoryDropbox, MemoryKv } from './retention-fakes.ts';

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-14T12:00:00Z');
const NS = CODE_NAMESPACE;
const hash = (text: string) => createHash('sha256').update(text).digest('hex');

/** The job start `days` days before NOW at 06:13 UTC, as the job stamps it. */
const stamp = (days: number) =>
  new Date(Date.parse('2026-12-14T06:13:00Z') - days * DAY).toISOString().slice(0, 19).replaceAll(':', '') + 'Z';
/** `backups/<month>/<job start>/` of the run `days` days before NOW. */
const run = (days: number) => `backups/${stamp(days).slice(0, 7)}/${stamp(days)}/`;
const marker = (days: number) => `drills/${stamp(days).slice(0, 4)}/${stamp(days)}.json`;

let revision = 0;
const file = (key: string, modified = NOW - 20 * DAY, size = 10): ListedFile => ({
  key,
  revision: 'rev' + String(++revision),
  size_bytes: size,
  content_hash: hash(key),
  modified_at: modified,
});

/** Day `days`'s bundle: a full one on the days in `fulls`, an incremental one over the newest earlier full otherwise. */
const fullOf = (days: number, fulls: readonly number[]) => fulls.filter((day) => day >= days).sort((a, b) => a - b)[0];
const bundles = (days: number, fulls: readonly number[]) => {
  const base = fullOf(days, fulls);
  const full = { kind: 'full', parts: [{ key: `${run(base ?? days)}todofy/full-0001.part`, bytes: 1, sha256: 'a' }] };
  if (base === days) return [full];
  return [full, { kind: 'incremental', parts: [{ key: `${run(days)}todofy/incremental-0001.part`, bytes: 1 }] }];
};

/** A run's manifest text: its bundles, its GitHub records and the assets it names. */
const manifestText = (days: number, fulls: readonly number[], assets: readonly string[] = []) =>
  JSON.stringify({
    format: CODE_FORMAT,
    repositories: [
      { name: 'todofy', bundles: bundles(days, fulls), metadata: { key: `${run(days)}todofy/github.json.gz` } },
    ],
    assets: assets.map((key) => ({ repository: 'todofy', tag: 'v1', name: 'a.zip', key })),
  });

/** One run's files (the parts it wrote, its records, restore.py, its manifest when complete), keyed to their text. */
const runFiles = (days: number, fulls: readonly number[], complete = true, assets: readonly string[] = []) => {
  const at = run(days);
  const own = fulls.includes(days) ? 'full-0001.part' : 'incremental-0001.part';
  const files: [ListedFile, string][] = [
    [file(`${at}todofy/${own}`), ''],
    [file(`${at}todofy/github.json.gz`), ''],
    [file(`${at}restore.py`), ''],
  ];
  if (complete) files.push([file(at + 'manifest.json'), manifestText(days, fulls, assets)]);
  return files;
};

/** Daily complete runs 0 (today) to `days - 1` days ago, full bundles on `fulls`, each with its passed drill. */
const history = (days: number, fulls: readonly number[], assets: readonly string[] = []) => ({
  backups: Array.from({ length: days }, (_, day) => runFiles(day, fulls, true, assets)).flat(),
  drills: Array.from({ length: days }, (_, day) => file(marker(day))),
});

/** The keys the staying runs' manifests name, as the Alarm's job reads them. */
function referenced(input: Omit<CodeInput, 'referenced'>, texts: ReadonlyMap<string, string>): Set<string> {
  const keys = new Set<string>();
  for (const prefix of codeStaying(input).staying)
    for (const key of namedKeys(new TextEncoder().encode(texts.get(prefix + 'manifest.json') ?? '')) ?? [])
      keys.add(key);
  return keys;
}

function plan(backups: [ListedFile, string][], drills: ListedFile[], assets: ListedFile[] = [], now = NOW) {
  const input = { namespace: NS, backups: backups.map(([listed]) => listed), assets, drills, now };
  const texts = new Map(backups.map(([listed, text]) => [listed.key, text]));
  return planCode({ ...input, referenced: referenced(input, texts) });
}

const runsOf = (entries: readonly { key: string }[]) =>
  [
    ...new Set(
      entries
        .filter((entry) => entry.key.startsWith('backups/'))
        .map((entry) => entry.key.split('/').slice(0, 3).join('/') + '/'),
    ),
  ].sort();

describe('runs', () => {
  it('groups files by run folder, dates each run by its job start and finds the newest drill marker', () => {
    expect(runTime(run(3))).toBe(Date.parse('2026-12-11T06:13:00Z'));
    // A job start filed under another month, or another name, is no run.
    expect(runTime('backups/2026-11/2026-12-11T061300Z/')).toBeNaN();
    expect(runTime('backups/2026-12-11T061300Z/')).toBeNaN();
    const grouped = runs([
      file(run(1) + 'manifest.json'),
      file(run(1) + 'todofy/full-0001.part'),
      file('backups/stray.json'),
      file('backups/2026-12/notes.txt'),
    ]);
    expect([...grouped.keys()]).toEqual([run(1)]);
    expect(grouped.get(run(1))).toHaveLength(2);
    expect(provenRun([file(marker(5)), file(marker(2)), file('drills/2026/notes.txt')])).toBe(run(2));
    expect(provenRun([])).toBeUndefined();
  });
});

describe('planCode', () => {
  it('keeps the newest seven runs and every bundle they build on, and retires the rest of the older runs', () => {
    // Full bundles on days 2 and 9: days 3 to 6 are incremental over day 9's full one, which must stay.
    const { backups, drills } = history(12, [2, 9]);
    const result = plan(backups, drills);
    expect(result.hold).toBeNull();
    expect(result.kept).toEqual([0, 1, 2, 3, 4, 5, 6].map(run));
    expect(result.roots.map((root) => root.key)).toEqual(
      [0, 1, 2, 3, 4, 5, 6].map((day) => run(day) + 'manifest.json'),
    );
    expect(result.retired).toEqual([11, 10, 9, 8, 7].map(run));
    const keys = result.entries.map((entry) => entry.key);
    expect(keys).not.toContain(`${run(9)}todofy/full-0001.part`);
    expect(keys).toContain(`${run(9)}manifest.json`);
    expect(keys).toContain(`${run(7)}todofy/incremental-0001.part`);
    // Each retired run's manifest goes first, so a run cut at a bound reads as incomplete.
    expect(keys[0]).toBe(run(11) + 'manifest.json');
    expect(keys.filter((key) => key.startsWith(run(9)))[0]).toBe(run(9) + 'manifest.json');
    expect(result.entries).toHaveLength(5 * 4 - 1);
    expect(result.cut).toBe(false);
  });

  it('retires only what is older than the run the newest drill proved, and keeps that run', () => {
    // The drills of days 0 to 9 failed: day 10 is proven, so days 0 to 9 stay with it and only day 11 leaves.
    const { backups } = history(12, [0, 7]);
    const result = plan(backups, [file(marker(10)), file(marker(11))]);
    expect(result.kept).toEqual([...[0, 1, 2, 3, 4, 5, 6].map(run), run(10)]);
    expect(result.retired).toEqual([run(11)]);
    expect(result.roots).toHaveLength(KEEP + 1);
  });

  it('retires nothing without a run, before any drill passed, or when the proven run is gone', () => {
    const { backups, drills } = history(12, [0, 7]);
    expect(plan([], drills).hold).toBe('no_backup');
    expect(plan(backups, []).hold).toBe('no_proven');
    expect(plan(backups, []).entries).toEqual([]);
    expect(plan(backups, [file(marker(20))], [file('assets/' + hash('unreferenced'))])).toMatchObject({
      hold: 'proven_missing',
      entries: [],
    });
  });

  it('retires an incomplete run older than the proven one, keeps a newer one, and nothing two days old or younger', () => {
    const fulls = [0, 7];
    const backups = [
      ...runFiles(0, fulls, false),
      ...Array.from({ length: 10 }, (_, day) => runFiles(day + 1, fulls)).flat(),
      ...runFiles(11, fulls, false),
    ];
    const result = plan(backups, [file(marker(1))]);
    expect(result.retired).toContain(run(11));
    expect(result.kept).not.toContain(run(0));
    expect(runsOf(result.entries)).not.toContain(run(0));
    // Earlier, when the oldest run was not yet two days old, nothing was old enough.
    const young = plan(backups, [file(marker(1))], [], Date.parse('2026-12-04T12:00:00Z'));
    expect(young.entries).toEqual([]);
  });

  it('retires assets two days old that no staying manifest names', () => {
    const named = 'assets/' + hash('named');
    const { backups, drills } = history(9, [0, 7], [named]);
    const assets = [file(named), file('assets/' + hash('dropped')), file('assets/' + hash('new'), NOW - DAY)];
    const keys = plan(backups, drills, assets).entries.map((entry) => entry.key);
    expect(keys.filter((key) => key.startsWith('assets/'))).toEqual(['assets/' + hash('dropped')]);
  });

  it('cuts a plan at the cleanup manifest bounds, and the manifest it writes is one cleanup.ts accepts', () => {
    const { backups, drills } = history(9, [0, 7]);
    const many = Array.from({ length: MAX_ENTRIES + 5 }, (_, index) => file('assets/' + hash(String(index))));
    const result = plan(backups, drills, many);
    expect(result.entries).toHaveLength(MAX_ENTRIES);
    expect(result.cut).toBe(true);
    const id = manifestId(NOW);
    const body = manifestBody(NS, id, NOW, result);
    const parsed = parseManifest(JSON.parse(new TextDecoder().decode(body)), NS, id);
    expect(typeof parsed).not.toBe('string');
    expect(parsed).toMatchObject({ roots: result.roots, entries: result.entries });
    expect(parseTarget(NS + ':rolling-20261214t120000z')).not.toBeNull();
  });
});

describe('namedKeys', () => {
  it('reads every part, record and asset a manifest names, and refuses anything else', () => {
    const text = manifestText(3, [5], ['assets/' + hash('x')]);
    expect(namedKeys(new TextEncoder().encode(text))?.sort()).toEqual(
      [
        `${run(5)}todofy/full-0001.part`,
        `${run(3)}todofy/incremental-0001.part`,
        `${run(3)}todofy/github.json.gz`,
        'assets/' + hash('x'),
      ].sort(),
    );
    const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
    const repositories = [
      { bundles: [{ parts: [{ key: 'first' }, { key: 'second' }] }] },
      { bundles: [{ parts: [{ key: 'third' }] }] },
    ];
    expect(namedKeys(encode({ format: CODE_FORMAT, repositories }))).toEqual(['first', 'second', 'third']);
    for (const value of [
      { format: 'other', repositories: [] },
      { format: CODE_FORMAT, repositories: [] },
      { format: CODE_FORMAT, repositories: [{ name: 'a', bundles: [] }] },
      { format: CODE_FORMAT, repositories: [{ name: 'a', bundles: [{ parts: [{ bytes: 1 }] }] }] },
      { format: CODE_FORMAT, repositories: [{ name: 'a', bundles: [{ parts: [{ key: 'k' }] }] }], assets: [{}] },
    ])
      expect(namedKeys(encode(value))).toBeNull();
    expect(namedKeys(new TextEncoder().encode('not json'))).toBeNull();
  });
});

function deps(dropbox: MemoryDropbox, kv: MemoryKv) {
  const written: { key: string; text: string }[] = [];
  const started: string[] = [];
  const value: RetentionDeps = {
    kv,
    dropbox,
    namespaces: new Map([[NS, CODE_CLIENT_ID]]),
    proven: () => undefined,
    planner: codePlanner,
    write: (_namespace, key, body) => {
      written.push({ key, text: new TextDecoder().decode(body) });
      return Promise.resolve();
    },
    start: (_namespace, id) => {
      started.push(id);
    },
  };
  return { value, written, started };
}

describe('retentionStep with the code planner', () => {
  it('reads every staying manifest, writes the plan and starts its batch, and is due again a day later', async () => {
    const dropbox = new MemoryDropbox();
    const { backups, drills } = history(10, [2, 9], ['assets/' + hash('kept')]);
    for (const [listed, text] of backups) dropbox.add(NS, listed, text);
    for (const listed of drills) dropbox.add(NS, listed);
    dropbox.add(NS, file('assets/' + hash('kept')));
    dropbox.add(NS, file('assets/' + hash('gone')));
    const kv = new MemoryKv();
    const { value, written, started } = deps(dropbox, kv);
    await retentionStep(value, NOW);
    expect(started).toEqual(['rolling-20261214t120000z']);
    const manifest = JSON.parse(written[0]?.text ?? '') as { entries: { key: string }[] };
    expect(runsOf(manifest.entries)).toEqual([run(9), run(8), run(7)].sort());
    expect(manifest.entries.map((entry) => entry.key)).not.toContain(`${run(9)}todofy/full-0001.part`);
    expect(manifest.entries.map((entry) => entry.key)).toContain('assets/' + hash('gone'));
    // The seven kept runs' manifests, and no other: days 7 to 9 leave.
    expect(dropbox.calls.filter((call) => call === 'download')).toHaveLength(KEEP);
    expect(retentionState(kv).namespaces[NS]).toMatchObject({ due: NOW + DAY, code: '', retired: 3, errors: 0 });
  });

  it('retires nothing and fails the plan when a staying manifest cannot be read', async () => {
    const dropbox = new MemoryDropbox();
    const { backups, drills } = history(10, [2, 9]);
    for (const [listed, text] of backups)
      dropbox.add(NS, listed, listed.key === run(3) + 'manifest.json' ? '{"format":"other"}' : text);
    for (const listed of drills) dropbox.add(NS, listed);
    const kv = new MemoryKv();
    const { value, written } = deps(dropbox, kv);
    await retentionStep(value, NOW);
    expect(written).toEqual([]);
    expect(kv.values.get(RETENTION_KEY)).toMatchObject({
      namespaces: { [NS]: { code: 'manifest_unreadable', errors: 1 } },
    });
  });

  it('keeps what only a run that stays beside the kept ones names, and fails when it cannot read them all', async () => {
    // Day 9 is proven. Day 8 is newer, so it stays without being one of the kept runs; an asset is only in its manifest.
    const only = 'assets/' + hash('only day 8');
    const planned = async (days: number, proven: number, gone?: number) => {
      const dropbox = new MemoryDropbox();
      for (const [listed, text] of Array.from({ length: days }, (_, day) =>
        runFiles(day, [0, days - 1], true, day === 8 ? [only] : []),
      ).flat())
        dropbox.add(NS, listed, text);
      for (const key of [only, 'assets/' + hash('gone')]) dropbox.add(NS, file(key));
      dropbox.add(NS, file(marker(proven)));
      if (gone !== undefined) dropbox.gone.add(`/namespaces/${NS}/${run(gone)}manifest.json`);
      const kv = new MemoryKv();
      const { value, written, started } = deps(dropbox, kv);
      await retentionStep(value, NOW);
      expect(started).toHaveLength(written.length);
      const manifest = JSON.parse(written[0]?.text ?? '{"entries":[]}') as { entries: { key: string }[] };
      const assets = manifest.entries.map((entry) => entry.key).filter((key) => key.startsWith('assets/'));
      return { assets, code: retentionState(kv).namespaces[NS]?.code };
    };
    expect(await planned(12, 9)).toEqual({ assets: ['assets/' + hash('gone')], code: '' });
    expect(await planned(12, 9, 8)).toEqual({ assets: [], code: 'manifest_unreadable' });
    expect(await planned(MAX_EVIDENCE_READS + 3, MAX_EVIDENCE_READS)).toEqual({ assets: [], code: 'too_many_backups' });
  });

  it('starts no cleanup when the provider refuses a manifest read', async () => {
    const dropbox = new MemoryDropbox();
    const { backups, drills } = history(10, [2, 9]);
    for (const [listed, text] of backups) dropbox.add(NS, listed, text);
    for (const listed of drills) dropbox.add(NS, listed);
    const kv = new MemoryKv();
    const { value, written, started } = deps(dropbox, kv);
    const download = () => Promise.resolve({ response: new Response(null, { status: 403 }), metadata: {} });
    await retentionStep({ ...value, dropbox: { json: dropbox.json, download } }, NOW);
    expect(retentionState(kv).namespaces[NS]?.code).toBe('manifest_unreadable');
    expect(written).toEqual([]);
    expect(started).toEqual([]);
  });

  it('holds without a drill marker, reading no manifest', async () => {
    const dropbox = new MemoryDropbox();
    for (const [listed, text] of history(10, [2, 9]).backups) dropbox.add(NS, listed, text);
    const kv = new MemoryKv();
    const { value, written } = deps(dropbox, kv);
    await retentionStep(value, NOW);
    expect(written).toEqual([]);
    expect(dropbox.calls).not.toContain('download');
    expect(retentionState(kv).namespaces[NS]).toMatchObject({ code: 'no_proven', errors: 0 });
  });
});
