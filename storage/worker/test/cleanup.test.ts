/**
 * Manifest cleanup (src/cleanup.ts) on StorageState's tables in node:sqlite (test/backup-fixture.ts) and a Dropbox in
 * memory: every refusal of the manifest's schema and bounds, every check before a move (roots, entries, the reserved
 * prefixes, an entry that is a root, the same revision with other bytes), the soft move into the namespace's trash in
 * bounded steps, a write that lands between an entry's check and its move, the undo after a change,
 * the grace period and the purge at exactly the trashed revision, a purge paused while cleanup is switched off,
 * restore_trash and the entries it holds, and the run progress. Synthetic keys, revisions and hashes only.
 */
import { createHash } from 'node:crypto';
import { RpcError, Code } from '@ziyixi/proto/rpc-status';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CHECKS_PER_STEP,
  Cleanup,
  committedPlan,
  GRACE_MS,
  MANIFEST_FORMAT,
  MAX_ENTRIES,
  MAX_ENTRY_BYTES,
  MAX_ERRORS,
  MOVES_PER_STEP,
  outsideCopy,
  parseManifest,
  parseTarget,
  PURGE_RETRY_MS,
  PURGES_PER_STEP,
  RESTORES_PER_STEP,
  RETRY_MS,
  STEP_MS,
  trashKey,
  trashRestoreProgress,
  type BatchRow,
  type Manifest,
} from '../src/cleanup.ts';
import type { Dropbox } from '../src/dropbox.ts';
import { closeStores, stateStore, type StateStore } from './backup-fixture.ts';

/** Where a batch is, as a run would report it: running through its steps, succeeded once in the trash, or failed. */
function cleanupProgress(batch: BatchRow | null) {
  if (batch === null) return { state: 'failed', code: 'run_lost' };
  const counters = { entries: batch.entry_count, bytes: batch.total_bytes, moved: batch.moved };
  if (['reading', 'checking', 'moving', 'undoing'].includes(batch.phase)) return { state: 'running' };
  if (batch.phase === 'failed' || batch.code !== '') return { state: 'failed', code: batch.code || 'failed', counters };
  return { state: 'succeeded', counters };
}

const NOW = Date.parse('2026-11-28T12:00:00Z');
const ID = 'manifest-2026-11-28';
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
afterEach(closeStores);

/** What the synthetic Dropbox asks a refused caller to wait. */
const OUTAGE_MS = 120_000;

interface File {
  revision: string;
  text: string;
}

/**
 * The Dropbox methods the cleanup calls, on files in memory by provider path; `failures` makes the next calls fail. A
 * move gives the file a new revision and, only when asked to autorename, another name beside a taken one.
 */
class MemoryDropbox {
  readonly files = new Map<string, File>();
  readonly calls: string[] = [];
  private revision = 0;
  failures = 0;
  failMoveAfter = Infinity;
  /** The next moves that happen without their answer coming back. */
  lostMoves = 0;
  /** Runs before a move takes its source, as another write landing just before it. */
  beforeMove: ((from: string) => void) | null = null;

  put(path: string, text: string): File {
    const file = { revision: 'rev' + String(++this.revision), text };
    this.files.set(path, file);
    return file;
  }

  private metadata(path: string, file: File) {
    return {
      '.tag': 'file',
      path_display: path,
      rev: file.revision,
      size: file.text.length,
      content_hash: hash(file.text),
    };
  }

  /** The outage of a call while `failures` are left, with a Retry-After longer than the cleanup's own pause. */
  private outage(): RpcError | null {
    if (this.failures === 0) return null;
    this.failures--;
    return new RpcError(Code.UNAVAILABLE, 'UNAVAILABLE', 'Synthetic outage.', {
      httpStatus: 429,
      headers: { 'retry-after': String(OUTAGE_MS / 1000) },
    });
  }

  json(method: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.calls.push(method);
    const outage = this.outage();
    if (outage !== null) return Promise.reject(outage);
    const missing = () => Promise.reject(new RpcError(Code.NOT_FOUND, 'NOT_FOUND', 'Synthetic absence.'));
    if (method === 'files/get_metadata') {
      const file = this.files.get(args.path as string);
      return file === undefined ? missing() : Promise.resolve(this.metadata(args.path as string, file));
    }
    if (method === 'files/move_v2') {
      if (this.failMoveAfter-- <= 0)
        return Promise.reject(new RpcError(Code.UNAVAILABLE, 'UNAVAILABLE', 'Synthetic lost answer.'));
      this.beforeMove?.(args.from_path as string);
      const file = this.files.get(args.from_path as string);
      if (file === undefined) return missing();
      const taken = this.files.has(args.to_path as string);
      if (taken && args.autorename !== true)
        return Promise.reject(new RpcError(Code.ABORTED, 'REVISION_CONFLICT', 'Synthetic conflict.'));
      const to = (args.to_path as string) + (taken ? ' (1)' : '');
      this.files.delete(args.from_path as string);
      const moved = this.put(to, file.text);
      if (this.lostMoves > 0) {
        this.lostMoves--;
        return Promise.reject(new RpcError(Code.UNAVAILABLE, 'UNAVAILABLE', 'Synthetic lost answer.'));
      }
      return Promise.resolve({ metadata: this.metadata(to, moved) });
    }
    if (method === 'files/delete_v2') {
      const file = this.files.get(args.path as string);
      if (file === undefined) return missing();
      if (file.revision !== args.parent_rev)
        return Promise.reject(new RpcError(Code.UNAVAILABLE, 'UNAVAILABLE', 'Synthetic revision.'));
      this.files.delete(args.path as string);
      return Promise.resolve({ metadata: this.metadata(args.path as string, file) });
    }
    throw new Error('unexpected synthetic method ' + method);
  }

  download(path: string): Promise<{ response: Response; metadata: Record<string, unknown> }> {
    this.calls.push('files/download');
    const outage = this.outage();
    if (outage !== null) return Promise.reject(outage);
    const file = this.files.get(path);
    if (file === undefined) return Promise.reject(new RpcError(Code.NOT_FOUND, 'NOT_FOUND', 'Synthetic absence.'));
    return Promise.resolve({ response: new Response(file.text), metadata: this.metadata(path, file) });
  }

  get dropbox(): Dropbox {
    return this as unknown as Dropbox;
  }
}

const path = (namespace: string, key: string) => '/namespaces/' + namespace + '/' + key;

/**
 * A namespace `sample` whose cleanup the owner switched on, with a pointer there and one in `home`, `count` unreachable
 * packs and their manifest.
 */
function world(count = 3, change: (manifest: Manifest) => unknown = () => undefined) {
  const store = stateStore();
  const dropbox = new MemoryDropbox();
  const root = dropbox.put(path('sample', 'control/head.json'), '{"packs":["kept"]}');
  const other = dropbox.put(path('home', 'control/other.json'), '{"packs":["elsewhere"]}');
  dropbox.put(path('sample', 'packs/kept.bin'), 'kept');
  const entries = Array.from({ length: count }, (_, index) => {
    const text = 'pack-' + String(index);
    const file = dropbox.put(path('sample', 'packs/old-' + String(index) + '.bin'), text);
    return {
      key: 'packs/old-' + String(index) + '.bin',
      revision: file.revision,
      size_bytes: text.length,
      content_hash: hash(text),
    };
  });
  const manifest = {
    format: MANIFEST_FORMAT,
    manifest_id: ID,
    namespace: 'sample',
    created_at: '2026-11-28T11:00:00Z',
    roots: [
      { namespace: 'sample', key: 'control/head.json', revision: root.revision },
      { namespace: 'home', key: 'control/other.json', revision: other.revision },
    ],
    entries,
  } as Manifest;
  const changed = change(manifest);
  dropbox.put(path('sample', '.storage-cleanup/' + ID + '.json'), JSON.stringify(changed ?? manifest));
  store.quota.add('sample', 10_000);
  store.quota.setCleanup('sample', true);
  const cleanup = new Cleanup(store.storage);
  return { store, dropbox, cleanup, manifest, entries };
}

/** Runs the cleanup's steps from `now`, each when due, until nothing is due before `until`; answers the times. */
async function run(
  state: { cleanup: Cleanup; dropbox: MemoryDropbox; store: StateStore },
  now: number,
  until = now + 10 * 60_000,
): Promise<number[]> {
  const times: number[] = [];
  for (let at = now; times.length < 500;) {
    const due = state.cleanup.due();
    if (!Number.isFinite(due) || due > until) return times;
    at = Math.max(at, due);
    times.push(at);
    await state.cleanup.step(state.dropbox.dropbox, state.store.quota, at);
  }
  throw new Error('the cleanup did not settle');
}

describe('the manifest', () => {
  const { manifest } = world();
  const check = (change: (value: Record<string, unknown>) => void, namespace = 'sample', id = ID) => {
    const value = structuredClone(manifest) as unknown as Record<string, unknown>;
    change(value);
    return parseManifest(value, namespace, id);
  };

  it('is read strictly against its closed schema for the namespace and manifest id the run names', () => {
    expect(check(() => undefined)).toEqual(manifest);
    expect(check(() => undefined, 'home')).toBe('manifest_invalid');
    expect(check(() => undefined, 'sample', 'manifest-other-0001')).toBe('manifest_invalid');
    for (const change of [
      (value: Record<string, unknown>) => {
        value.format = 'storage-cleanup-v0';
      },
      (value: Record<string, unknown>) => {
        value.extra = true;
      },
      (value: Record<string, unknown>) => {
        delete value.created_at;
      },
      (value: Record<string, unknown>) => {
        value.created_at = 'yesterday';
      },
      (value: Record<string, unknown>) => {
        value.roots = [];
      },
      (value: Record<string, unknown>) => {
        value.entries = [];
      },
      (value: Record<string, unknown>) => {
        (value.roots as Record<string, unknown>[])[0] = { namespace: 'sample', key: '../escape', revision: 'rev1' };
      },
      (value: Record<string, unknown>) => {
        (value.roots as Record<string, unknown>[])[0] = { namespace: 'Sample', key: 'a', revision: 'rev1' };
      },
      (value: Record<string, unknown>) => {
        (value.entries as Record<string, unknown>[])[0] = { key: 'a', revision: 'rev1', size_bytes: 1 };
      },
      (value: Record<string, unknown>) => {
        ((value.entries as Record<string, unknown>[])[0] as Record<string, unknown>).content_hash = 'not-a-hash';
      },
      (value: Record<string, unknown>) => {
        ((value.entries as Record<string, unknown>[])[0] as Record<string, unknown>).size_bytes = -1;
      },
      (value: Record<string, unknown>) => {
        ((value.entries as Record<string, unknown>[])[0] as Record<string, unknown>).key = '/absolute';
      },
      // The reserved prefixes and a duplicate, case-insensitively.
      (value: Record<string, unknown>) => {
        ((value.entries as Record<string, unknown>[])[0] as Record<string, unknown>).key = '.storage-trash/x/a.bin';
      },
      (value: Record<string, unknown>) => {
        ((value.entries as Record<string, unknown>[])[0] as Record<string, unknown>).key =
          '.Storage-Cleanup/' + ID + '.json';
      },
      (value: Record<string, unknown>) => {
        ((value.entries as Record<string, unknown>[])[1] as Record<string, unknown>).key = 'PACKS/OLD-0.BIN';
      },
    ])
      expect(check(change)).toBe('manifest_invalid');
  });

  it("reaches only the folder of its first root when an application's own key creates it", () => {
    const within = (namespace: string, root: string, ...keys: string[]) =>
      outsideCopy({
        ...manifest,
        roots: [
          { namespace, key: root, revision: 'rev1' },
          { namespace: 'sample', key: 'elsewhere/head', revision: 'rev1' },
        ],
        entries: keys.map((key) => ({ key, revision: 'rev1', size_bytes: 1, content_hash: hash(key) })),
      });
    const at = (root: string, ...keys: string[]) => within('sample', root, ...keys);
    expect(at('copies/a/latest', 'copies/a/old', 'copies/a/objects/old')).toBe(false);
    for (const folder of ['backups/', 'local-backups/a/']) expect(at(folder + 'latest', folder + 'old')).toBe(false);
    for (const key of ['copies/b/old', 'copies/a', 'copies/ab/old', 'originals/one', 'elsewhere/old'])
      expect(at('copies/a/latest', 'copies/a/old', key)).toBe(true);
    // A pointer in no folder would reach the whole namespace.
    expect(at('latest', 'old')).toBe(true);
    // Only the backup folders of its own namespace have pointers.
    for (const folder of ['originals/', 'copies-of-mail/', 'x/copies/', 'Copies/'])
      expect(at(folder + 'latest', folder + 'old')).toBe(true);
    expect(within('home', 'copies/a/latest', 'copies/a/old')).toBe(true);
    const url = 'https://storage.example.test/api/storage/v1/content?key=';
    expect(committedPlan(url + encodeURIComponent(`.storage-cleanup/${ID}.json`))).toBe(ID);
    for (const key of ['copies/a/latest', `.storage-cleanup/${ID}.json.gz`, `x/.storage-cleanup/${ID}.json`])
      expect(committedPlan(url + encodeURIComponent(key))).toBeNull();
    expect(committedPlan('https://storage.example.test/api/storage/v1/content')).toBeNull();
  });

  it('is bounded in roots, entries and bytes, and refuses an entry that is itself a considered root', () => {
    expect(
      check((value) => {
        value.roots = Array.from({ length: 9 }, (_, index) => ({
          namespace: 'sample',
          key: 'head-' + String(index),
          revision: 'rev1',
        }));
      }),
    ).toBe('manifest_too_large');
    expect(
      check((value) => {
        value.entries = Array.from({ length: MAX_ENTRIES + 1 }, (_, index) => ({
          key: 'k' + String(index),
          revision: 'rev1',
          size_bytes: 1,
          content_hash: hash('x'),
        }));
      }),
    ).toBe('manifest_too_large');
    expect(
      check((value) => {
        ((value.entries as Record<string, unknown>[])[0] as Record<string, unknown>).size_bytes = MAX_ENTRY_BYTES + 1;
      }),
    ).toBe('manifest_too_large');
    expect(
      check((value) => {
        ((value.entries as Record<string, unknown>[])[0] as Record<string, unknown>).key = 'Control/Head.json';
      }),
    ).toBe('entry_is_root');
    expect(
      check((value) => {
        ((value.roots as Record<string, unknown>[])[0] as Record<string, unknown>).key =
          'backups/2026-11-28T061300Z/manifest.json';
        ((value.entries as Record<string, unknown>[])[0] as Record<string, unknown>).key =
          'backups/2026-11-28T061300Z/manifest.json';
      }),
    ).toBe('entry_is_root');
    // A root in another namespace with the same key is no entry of this one.
    expect(
      check((value) => {
        (value.roots as Record<string, unknown>[]).push({
          namespace: 'home',
          key: 'packs/old-0.bin',
          revision: 'rev9',
        });
      }),
    ).not.toBeTypeOf('string');
  });

  it('names its namespace and manifest id in the target', () => {
    expect(parseTarget('sample:' + ID)).toEqual({ namespace: 'sample', manifestId: ID });
    for (const target of [
      undefined,
      '',
      'sample',
      ':' + ID,
      'sample:short',
      'Sample:' + ID,
      'sample:' + ID + ':x',
      'sample:' + ID.toUpperCase(),
    ])
      expect(parseTarget(target)).toBeNull();
  });
});

describe('a cleanup run', () => {
  it('stops at the check step if a root changed after reading the manifest', async () => {
    const state = world();
    state.cleanup.start('sample', ID, 'retention', NOW);
    await state.cleanup.step(state.dropbox.dropbox, state.store.quota, NOW);
    expect(state.cleanup.active()?.phase).toBe('checking');
    state.dropbox.put(path('sample', 'control/head.json'), '{"packs":["kept","old-0"]}');
    await state.cleanup.step(state.dropbox.dropbox, state.store.quota, NOW + STEP_MS);
    expect(state.cleanup.batch('sample', ID)).toMatchObject({ phase: 'failed', code: 'root_changed', moved: 0 });
  });

  it('keeps an overdue purge waiting while another batch is between steps', async () => {
    const state = world();
    state.cleanup.start('sample', ID, 'retention', NOW);
    await run(state, NOW);
    const purgeAt = state.cleanup.due();
    state.cleanup.start('sample', 'manifest-2026-11-29', 'later', purgeAt - 1);
    state.dropbox.failures = 1;
    await state.cleanup.step(state.dropbox.dropbox, state.store.quota, purgeAt - 1);
    expect(state.cleanup.due()).toBeGreaterThan(purgeAt);
    await state.cleanup.step(state.dropbox.dropbox, state.store.quota, purgeAt);
    expect(state.cleanup.batch('sample', ID)).toMatchObject({ phase: 'trashed', purged: 0 });
    expect(state.dropbox.calls).not.toContain('files/delete_v2');
  });

  it('purges only entries still marked as trashed, leaving a held revision and its quota intact', async () => {
    const state = world(2);
    state.cleanup.start('sample', ID, 'retention', NOW);
    await run(state, NOW);
    // Model a persisted hold on one entry, independently of the batch-level check.
    state.store.storage.sql.exec("UPDATE cleanup_entries SET state = 'held' WHERE position = 0");
    await run(state, state.cleanup.due());
    expect(state.cleanup.batch('sample', ID)?.purged).toBe(1);
    expect(state.dropbox.files.has(path('sample', trashKey(ID, 'packs/old-0.bin')))).toBe(true);
    expect(state.store.quota.row('sample').bytes).toBe(10_000 - 'pack-1'.length);
  });

  it('checks, moves every entry into the trash in bounded steps, waits the grace period, then deletes them', async () => {
    const state = world(MOVES_PER_STEP + 5);
    state.cleanup.start('sample', ID, 'op-2026-11-28-00000001', NOW);
    expect(cleanupProgress(state.cleanup.batch('sample', ID))).toEqual({ state: 'running' });
    const times = await run(state, NOW);
    // Reading, one check step and two move steps.
    expect(times).toEqual([NOW, NOW + STEP_MS, NOW + 2 * STEP_MS, NOW + 3 * STEP_MS]);
    const batch = state.cleanup.batch('sample', ID);
    expect(batch).toMatchObject({
      phase: 'trashed',
      moved: MOVES_PER_STEP + 5,
      entry_count: MOVES_PER_STEP + 5,
      trashed_at: NOW + 3 * STEP_MS,
      purge_after: NOW + 3 * STEP_MS + GRACE_MS,
    });
    expect(cleanupProgress(batch)).toEqual({
      state: 'succeeded',
      counters: { entries: MOVES_PER_STEP + 5, bytes: batch?.total_bytes, moved: MOVES_PER_STEP + 5 },
    });
    for (const entry of state.entries) {
      expect(state.dropbox.files.has(path('sample', entry.key))).toBe(false);
      expect(hash(state.dropbox.files.get(path('sample', trashKey(ID, entry.key)))?.text ?? '')).toBe(
        entry.content_hash,
      );
    }
    // The pointer, the reachable pack and the manifest stay; the trash still counts in the quota.
    for (const key of ['control/head.json', 'packs/kept.bin', '.storage-cleanup/' + ID + '.json'])
      expect(state.dropbox.files.has(path('sample', key))).toBe(true);
    expect(state.store.quota.row('sample').bytes).toBe(10_000);
    // Nothing is deleted before the grace period ends.
    expect(state.cleanup.due()).toBe(NOW + 3 * STEP_MS + GRACE_MS);
    await state.cleanup.step(state.dropbox.dropbox, state.store.quota, NOW + 3 * STEP_MS + GRACE_MS - 1);
    expect(state.dropbox.calls.filter((call) => call === 'files/delete_v2')).toEqual([]);
    await run(state, NOW + 3 * STEP_MS + GRACE_MS, NOW + 3 * STEP_MS + GRACE_MS + 60_000);
    expect(state.cleanup.batch('sample', ID)).toMatchObject({ phase: 'purged', purged: MOVES_PER_STEP + 5 });
    for (const entry of state.entries)
      expect(state.dropbox.files.has(path('sample', trashKey(ID, entry.key)))).toBe(false);
    expect(state.store.quota.row('sample').bytes).toBe(
      10_000 - state.entries.reduce((sum, entry) => sum + entry.size_bytes, 0),
    );
    expect(state.cleanup.due()).toBe(Infinity);
  });

  it('waits in the trash while cleanup is switched off, even past the grace period, and purges once it is on again', async () => {
    const state = world(PURGES_PER_STEP + 2);
    state.cleanup.start('sample', ID, 'op-2026-11-28-00000010', NOW);
    await run(state, NOW);
    const purgeAt = state.cleanup.batch('sample', ID)?.purge_after ?? 0;
    const deletes = () => state.dropbox.calls.filter((call) => call === 'files/delete_v2').length;
    expect(state.cleanup.due()).toBe(purgeAt);
    // Switched off: the purge is not due (the Alarm has nothing to wake for), and a step past the grace period deletes nothing.
    state.store.quota.setCleanup('sample', false);
    expect(state.cleanup.due()).toBe(Infinity);
    await state.cleanup.step(state.dropbox.dropbox, state.store.quota, purgeAt + 1);
    expect(state.cleanup.batch('sample', ID)).toMatchObject({ phase: 'trashed', purged: 0 });
    expect(deletes()).toBe(0);
    // Switched on, the purge starts; switched off after its first step, the rest goes back to waiting in the trash.
    state.store.quota.setCleanup('sample', true);
    expect(state.cleanup.due()).toBe(purgeAt);
    await state.cleanup.step(state.dropbox.dropbox, state.store.quota, purgeAt + 1);
    expect(state.cleanup.batch('sample', ID)).toMatchObject({ phase: 'purging', purged: PURGES_PER_STEP });
    state.store.quota.setCleanup('sample', false);
    await state.cleanup.step(state.dropbox.dropbox, state.store.quota, purgeAt + 1 + STEP_MS);
    expect(state.cleanup.batch('sample', ID)).toMatchObject({ phase: 'trashed', purged: PURGES_PER_STEP });
    expect(state.cleanup.due()).toBe(Infinity);
    expect(deletes()).toBe(PURGES_PER_STEP);
    state.store.quota.setCleanup('sample', true);
    await run(state, purgeAt + 10 * STEP_MS);
    expect(state.cleanup.batch('sample', ID)).toMatchObject({ phase: 'purged', purged: PURGES_PER_STEP + 2 });
    expect(deletes()).toBe(PURGES_PER_STEP + 2);
  });

  it('purges only the trashed revision: an object written again in the trash stays, and the batch waits a day', async () => {
    const state = world(3);
    state.cleanup.start('sample', ID, 'op-2026-11-28-00000013', NOW);
    await run(state, NOW);
    const purgeAt = state.cleanup.batch('sample', ID)?.purge_after ?? 0;
    const [gone, first, second] = state.entries;
    if (!gone || !first || !second) throw new Error('no entries');
    // One entry already left the trash, as after a delete whose answer was lost: it counts as deleted.
    state.dropbox.files.delete(path('sample', trashKey(ID, gone.key)));
    // A revision-matched write by the namespace's key replaced the second trashed object meanwhile.
    const rewritten = path('sample', trashKey(ID, second.key));
    state.dropbox.put(rewritten, 'pack-2-rewritten');
    for (let index = 0; index < MAX_ERRORS; index++)
      await state.cleanup.step(state.dropbox.dropbox, state.store.quota, purgeAt + index * RETRY_MS);
    // The untouched entry went at its trashed revision; the rewritten one was refused every time and is kept.
    expect(state.dropbox.files.has(path('sample', trashKey(ID, first.key)))).toBe(false);
    expect(state.dropbox.files.get(rewritten)?.text).toBe('pack-2-rewritten');
    expect(state.dropbox.calls.filter((call) => call === 'files/delete_v2')).toHaveLength(2 + MAX_ERRORS);
    expect(state.cleanup.entries({ namespace: 'sample', manifest_id: ID }).map((entry) => entry.state)).toEqual([
      'purged',
      'purged',
      'trashed',
    ]);
    // Only the purged entries' bytes left the total, and nothing more is deleted for a day.
    expect(state.store.quota.row('sample').bytes).toBe(10_000 - gone.size_bytes - first.size_bytes);
    const retryAt = purgeAt + (MAX_ERRORS - 1) * RETRY_MS + PURGE_RETRY_MS;
    expect(state.cleanup.batch('sample', ID)).toMatchObject({ phase: 'trashed', purged: 2, purge_after: retryAt });
    expect(state.cleanup.due()).toBe(retryAt);
    await state.cleanup.step(state.dropbox.dropbox, state.store.quota, retryAt - 1);
    expect(state.dropbox.calls.filter((call) => call === 'files/delete_v2')).toHaveLength(2 + MAX_ERRORS);
    expect(state.dropbox.files.get(rewritten)?.text).toBe('pack-2-rewritten');
  });

  it('fails with nothing moved when the manifest is missing, a root moved on or an entry changed', async () => {
    for (const [code, prepare] of [
      [
        'manifest_not_found',
        (state: ReturnType<typeof world>) => {
          state.dropbox.files.delete(path('sample', '.storage-cleanup/' + ID + '.json'));
        },
      ],
      [
        'root_changed',
        (state: ReturnType<typeof world>) => {
          state.dropbox.put(path('sample', 'control/head.json'), '{"packs":["kept","old-0"]}');
        },
      ],
      [
        'root_changed',
        (state: ReturnType<typeof world>) => {
          state.dropbox.files.delete(path('sample', 'control/head.json'));
        },
      ],
      [
        'root_changed',
        (state: ReturnType<typeof world>) => {
          state.dropbox.put(path('home', 'control/other.json'), '{"packs":["elsewhere","old-0"]}');
        },
      ],
      [
        'entry_changed',
        (state: ReturnType<typeof world>) => {
          state.dropbox.put(path('sample', 'packs/old-1.bin'), 'pack-1');
        },
      ],
      [
        'entry_changed',
        (state: ReturnType<typeof world>) => {
          state.dropbox.files.delete(path('sample', 'packs/old-2.bin'));
        },
      ],
      // The stated revision with other bytes of the same size: only the content hash differs.
      [
        'entry_changed',
        (state: ReturnType<typeof world>) => {
          const file = state.dropbox.files.get(path('sample', 'packs/old-1.bin'));
          if (file)
            state.dropbox.files.set(path('sample', 'packs/old-1.bin'), { revision: file.revision, text: 'pack-9' });
        },
      ],
    ] as const) {
      const state = world();
      prepare(state);
      state.cleanup.start('sample', ID, 'op-2026-11-28-00000002', NOW);
      await run(state, NOW);
      const batch = state.cleanup.batch('sample', ID);
      expect(batch, code).toMatchObject({ phase: 'failed', code, moved: 0 });
      expect(cleanupProgress(batch)).toMatchObject({ state: 'failed', code });
      expect(state.dropbox.calls).not.toContain('files/move_v2');
    }
    // An entry past the first step's checks counts as much: nothing moves before the last one passed.
    const many = world(CHECKS_PER_STEP + 2);
    many.dropbox.put(path('sample', many.entries.at(-1)?.key ?? ''), 'written again');
    many.cleanup.start('sample', ID, 'op-2026-11-28-00000002', NOW);
    await run(many, NOW);
    expect(many.cleanup.batch('sample', ID)).toMatchObject({ phase: 'failed', code: 'entry_changed', moved: 0 });
    // A manifest that breaks its schema fails as invalid.
    const invalid = world(3, (manifest) => ({ ...manifest, namespace: 'home' }));
    invalid.cleanup.start('sample', ID, 'op-2026-11-28-00000003', NOW);
    await run(invalid, NOW);
    expect(invalid.cleanup.batch('sample', ID)).toMatchObject({ phase: 'failed', code: 'manifest_invalid' });
  });

  it('refuses a plan that does not root the drill-proven backup, while that backup exists', async () => {
    const proven = 'manifests/2026-11-01T040000Z-base.json';
    const text = '{"format":"kv-backup-v1"}';
    const step = (state: ReturnType<typeof world>, at: number) =>
      state.cleanup.step(state.dropbox.dropbox, state.store.quota, at, () => proven);
    // The same key as a root in another namespace is another object.
    const unpinned = world(2, (manifest) => ({
      ...manifest,
      roots: [...manifest.roots, { namespace: 'home', key: proven, revision: 'rev1' }],
    }));
    unpinned.dropbox.put(path('sample', proven), text);
    unpinned.cleanup.start('sample', ID, 'kv-rolling', NOW);
    // An outage does not say that the manifest is gone, nor, while the backup is looked up, that the backup is.
    unpinned.dropbox.failures = 1;
    await step(unpinned, NOW);
    expect(unpinned.cleanup.batch('sample', ID)).toMatchObject({ phase: 'reading', errors: 1 });
    const download = unpinned.dropbox.download.bind(unpinned.dropbox);
    unpinned.dropbox.download = async (from) => {
      const answer = await download(from);
      unpinned.dropbox.failures = 1;
      return answer;
    };
    await step(unpinned, NOW + OUTAGE_MS);
    expect(unpinned.cleanup.batch('sample', ID)).toMatchObject({ phase: 'reading', errors: 2 });
    unpinned.dropbox.download = download;
    await step(unpinned, NOW + 2 * OUTAGE_MS);
    expect(unpinned.cleanup.batch('sample', ID)).toMatchObject({ phase: 'failed', code: 'proven_root_missing' });

    // Rooted, or gone from the copy, it lets the plan go on.
    const pinned = world(2);
    const revision = pinned.dropbox.put(path('sample', proven), text).revision;
    const roots = [...pinned.manifest.roots, { namespace: 'sample', key: proven, revision }];
    pinned.dropbox.put(
      path('sample', '.storage-cleanup/' + ID + '.json'),
      JSON.stringify({ ...pinned.manifest, roots }),
    );
    for (const state of [pinned, world(2)]) {
      state.cleanup.start('sample', ID, 'kv-rolling', NOW);
      await step(state, NOW);
      expect(state.cleanup.batch('sample', ID)).toMatchObject({ phase: 'checking' });
    }
  });

  it('undoes the moves made so far when a root moves on in the middle, and fails', async () => {
    const state = world(MOVES_PER_STEP + 3);
    state.cleanup.start('sample', ID, 'op-2026-11-28-00000004', NOW);
    for (let index = 0; index < 3; index++)
      await state.cleanup.step(state.dropbox.dropbox, state.store.quota, NOW + index * STEP_MS);
    expect(state.cleanup.batch('sample', ID)).toMatchObject({ phase: 'moving', moved: MOVES_PER_STEP });
    state.dropbox.put(path('sample', 'control/head.json'), '{"packs":["kept","old-0"]}');
    await run(state, NOW + 3 * STEP_MS);
    const batch = state.cleanup.batch('sample', ID);
    expect(batch).toMatchObject({
      phase: 'failed',
      code: 'root_changed',
      moved: MOVES_PER_STEP,
      restored: MOVES_PER_STEP,
      conflicts: 0,
    });
    for (const entry of state.entries) expect(state.dropbox.files.has(path('sample', entry.key))).toBe(true);
    expect(state.cleanup.due()).toBe(Infinity);
  });

  it('moves back what a write put at an entry between its check and its move, and fails', async () => {
    const state = world(3);
    state.cleanup.start('sample', ID, 'op-2026-11-28-00000011', NOW);
    await state.cleanup.step(state.dropbox.dropbox, state.store.quota, NOW);
    await state.cleanup.step(state.dropbox.dropbox, state.store.quota, NOW + STEP_MS);
    // The second entry's checks pass, then the app replaces it just before Storage's move, which has no revision check.
    const key = path('sample', 'packs/old-1.bin');
    state.dropbox.beforeMove = (from) => {
      if (from === key) {
        state.dropbox.put(key, 'pack-1-replaced');
        state.dropbox.beforeMove = null;
      }
    };
    await run(state, NOW + 2 * STEP_MS);
    const batch = state.cleanup.batch('sample', ID);
    expect(batch).toMatchObject({ phase: 'failed', code: 'entry_changed', moved: 2, restored: 2, conflicts: 0 });
    expect(state.dropbox.files.get(key)?.text).toBe('pack-1-replaced');
    for (const entry of state.entries) {
      expect(state.dropbox.files.has(path('sample', entry.key))).toBe(true);
      expect(state.dropbox.files.has(path('sample', trashKey(ID, entry.key)))).toBe(false);
    }
    expect(state.dropbox.calls).not.toContain('files/delete_v2');
    expect(state.cleanup.due()).toBe(Infinity);
  });

  it('holds an entry its lost move answer left in the trash when its key was written again, and undoes the rest', async () => {
    const state = world(3);
    state.cleanup.start('sample', ID, 'op-2026-11-28-00000012', NOW);
    await state.cleanup.step(state.dropbox.dropbox, state.store.quota, NOW);
    await state.cleanup.step(state.dropbox.dropbox, state.store.quota, NOW + STEP_MS);
    // The first entry moves, then the second's move happens but its answer is lost, and the app writes that key again.
    state.dropbox.failMoveAfter = 1;
    await state.cleanup.step(state.dropbox.dropbox, state.store.quota, NOW + 2 * STEP_MS);
    expect(state.cleanup.batch('sample', ID)).toMatchObject({ phase: 'moving', moved: 1, errors: 1 });
    state.dropbox.failMoveAfter = Infinity;
    const key = path('sample', 'packs/old-1.bin'),
      trash = path('sample', trashKey(ID, 'packs/old-1.bin'));
    state.dropbox.files.set(trash, state.dropbox.files.get(key) as File);
    state.dropbox.put(key, 'pack-1-again');
    await run(state, NOW + 2 * STEP_MS + RETRY_MS);
    const batch = state.cleanup.batch('sample', ID);
    expect(batch).toMatchObject({ phase: 'held', code: 'entry_changed', moved: 1, restored: 1, conflicts: 1 });
    expect(cleanupProgress(batch)).toMatchObject({ state: 'failed', code: 'entry_changed' });
    expect(state.cleanup.entries({ namespace: 'sample', manifest_id: ID }).map((entry) => entry.state)).toEqual([
      'restored',
      'held',
      'listed',
    ]);
    // The original stays in the trash, never purged, beside the new object at its key.
    expect(state.dropbox.files.get(trash)?.text).toBe('pack-1');
    expect(state.dropbox.files.get(key)?.text).toBe('pack-1-again');
    expect(state.cleanup.due()).toBe(Infinity);
    expect(state.dropbox.calls).not.toContain('files/delete_v2');
  });

  it('takes back an object whose move answer was lost before the run failed', async () => {
    for (const [code, fail] of [
      // A root moves on before the step repeats.
      [
        'root_changed',
        (state: ReturnType<typeof world>) => {
          state.dropbox.put(path('sample', 'control/head.json'), '{"packs":["kept","old-0"]}');
        },
      ],
      // Every repeat meets an outage, until the run gives up.
      [
        'unavailable',
        (state: ReturnType<typeof world>) => {
          state.dropbox.failures = MAX_ERRORS - 1;
        },
      ],
    ] as const) {
      const state = world(2);
      state.cleanup.start('sample', ID, 'retention', NOW);
      await state.cleanup.step(state.dropbox.dropbox, state.store.quota, NOW);
      await state.cleanup.step(state.dropbox.dropbox, state.store.quota, NOW + STEP_MS);
      state.dropbox.lostMoves = 1;
      await state.cleanup.step(state.dropbox.dropbox, state.store.quota, NOW + 2 * STEP_MS);
      expect(state.dropbox.files.has(path('sample', 'packs/old-0.bin')), code).toBe(false);
      fail(state);
      await run(state, NOW + 2 * STEP_MS + RETRY_MS, NOW + 60 * 60_000);
      expect(state.cleanup.batch('sample', ID)).toMatchObject({ phase: 'failed', code, moved: 1, restored: 1 });
      for (const entry of state.entries) expect(state.dropbox.files.has(path('sample', entry.key)), code).toBe(true);
    }
  });

  it('takes an entry already in the trash after a lost answer as moved, retries an outage and undoes after too many', async () => {
    const state = world(2);
    state.cleanup.start('sample', ID, 'op-2026-11-28-00000005', NOW);
    await state.cleanup.step(state.dropbox.dropbox, state.store.quota, NOW);
    await state.cleanup.step(state.dropbox.dropbox, state.store.quota, NOW + STEP_MS);
    // The first move happens but its answer is lost; the step repeats and finds the entry in the trash.
    const first = state.entries[0];
    if (!first) throw new Error('no entry');
    state.dropbox.files.set(
      path('sample', trashKey(ID, first.key)),
      state.dropbox.files.get(path('sample', first.key)) as File,
    );
    state.dropbox.files.delete(path('sample', first.key));
    await run(state, NOW + 2 * STEP_MS);
    expect(state.cleanup.batch('sample', ID)).toMatchObject({ phase: 'trashed', moved: 2 });

    const flaky = world(2);
    flaky.cleanup.start('sample', ID, 'op-2026-11-28-00000006', NOW);
    await flaky.cleanup.step(flaky.dropbox.dropbox, flaky.store.quota, NOW);
    await flaky.cleanup.step(flaky.dropbox.dropbox, flaky.store.quota, NOW + STEP_MS);
    flaky.dropbox.failMoveAfter = 1;
    await flaky.cleanup.step(flaky.dropbox.dropbox, flaky.store.quota, NOW + 2 * STEP_MS);
    expect(flaky.cleanup.batch('sample', ID)).toMatchObject({
      phase: 'moving',
      moved: 1,
      errors: 1,
      next_at: NOW + 2 * STEP_MS + RETRY_MS,
    });
    flaky.dropbox.failMoveAfter = 0;
    for (let index = 1; index < MAX_ERRORS; index++)
      await flaky.cleanup.step(flaky.dropbox.dropbox, flaky.store.quota, NOW + 2 * STEP_MS + index * RETRY_MS);
    expect(flaky.cleanup.batch('sample', ID)).toMatchObject({ phase: 'undoing', code: 'unavailable' });
    flaky.dropbox.failMoveAfter = Infinity;
    await run(flaky, NOW + 10 * RETRY_MS);
    expect(flaky.cleanup.batch('sample', ID)).toMatchObject({ phase: 'failed', code: 'unavailable', restored: 1 });
    for (const entry of flaky.entries) expect(flaky.dropbox.files.has(path('sample', entry.key))).toBe(true);
  });
});

describe('the batches the console is told of', () => {
  it('are every one that waits or needs the owner, however many are newer, and the newest finished ones', () => {
    const { cleanup, store } = world(0);
    const HOUR = 3_600_000;
    const start = (id: string, at: number, phase: string, namespace = 'sample') => {
      cleanup.start(namespace, id, 'retention', at);
      store.storage.sql.exec('UPDATE cleanup_batches SET phase = ? WHERE manifest_id = ?', phase, id);
    };
    const number = (index: number) => String(index).padStart(2, '0');
    for (let index = 0; index < 40; index += 1) {
      start('waiting-' + number(index), NOW + index * HOUR, 'trashed');
      start('purged-' + number(index), NOW + (100 + index) * HOUR, 'purged');
    }
    start('held-long-ago', NOW - 50 * HOUR, 'held');
    // Moved back, and the owner has not switched the cleanup of its namespace on again.
    start('restored-resting', NOW - 60 * HOUR, 'restored', 'home');
    store.storage.sql.exec("UPDATE cleanup_batches SET restore_run = 'op-1' WHERE manifest_id = 'restored-resting'");
    const told = cleanup.batches(320).map((batch) => batch.manifest_id);
    expect(told).toHaveLength(32 + 40 + 2);
    expect(told.slice(0, 1)).toEqual(['purged-39']);
    expect(told.slice(31, 33)).toEqual(['purged-08', 'waiting-39']);
    expect(told.slice(-3)).toEqual(['waiting-00', 'held-long-ago', 'restored-resting']);
    // Too many to tell: what leaves the trash first stays in the list.
    expect(cleanup.batches(42).map((batch) => batch.manifest_id)).toEqual([...told.slice(0, 32), ...told.slice(-10)]);
  });
});

describe('restore_trash', () => {
  it('does not release a hold on a different batch in the same namespace', async () => {
    const state = world(1);
    state.cleanup.start('sample', ID, 'retention', NOW);
    await run(state, NOW);
    const batch = state.cleanup.batch('sample', ID);
    if (batch === null) throw new Error('no batch');
    const other = 'manifest-2026-11-29';
    state.cleanup.start('sample', other, 'later', NOW + 30_000);
    state.store.storage.sql.exec("UPDATE cleanup_batches SET phase = 'held' WHERE manifest_id = ?", other);
    state.store.storage.sql.exec(
      "INSERT INTO cleanup_entries (namespace, manifest_id, position, key, revision, size_bytes, content_hash, state) VALUES ('sample', ?, 0, 'other.bin', 'rev0', 5, ?, 'held')",
      other,
      hash('other'),
    );
    state.cleanup.startRestore(batch, 'restore', NOW + 60_000);
    await run(state, NOW + 60_000);
    expect(state.cleanup.batch('sample', ID)?.phase).toBe('restored');
    expect(state.cleanup.entries({ namespace: 'sample', manifest_id: other })).toMatchObject([{ state: 'held' }]);
  });

  it('holds a missing trash entry when the original key has different bytes of the same size', async () => {
    const state = world(1);
    state.cleanup.start('sample', ID, 'retention', NOW);
    await run(state, NOW);
    const batch = state.cleanup.batch('sample', ID);
    if (batch === null) throw new Error('no batch');
    const key = 'packs/old-0.bin';
    state.dropbox.files.delete(path('sample', trashKey(ID, key)));
    state.dropbox.put(path('sample', key), 'pack-x');
    state.cleanup.startRestore(batch, 'restore', NOW + 60_000);
    await run(state, NOW + 60_000);
    expect(state.cleanup.batch('sample', ID)).toMatchObject({ phase: 'held', restored: 0, conflicts: 1 });
    expect(state.dropbox.files.get(path('sample', key))?.text).toBe('pack-x');
  });

  it('moves a trashed batch back before its grace period ends, and holds an entry whose key is taken again', async () => {
    const state = world(3);
    state.cleanup.start('sample', ID, 'op-2026-11-28-00000007', NOW);
    await run(state, NOW);
    const batch = state.cleanup.batch('sample', ID);
    if (batch === null) throw new Error('no batch');
    // The app wrote one key again meanwhile: that entry cannot go back and stays in the trash, held.
    state.dropbox.put(path('sample', 'packs/old-1.bin'), 'pack-1-new');
    state.cleanup.startRestore(batch, 'op-2026-11-29-00000008', NOW + 60_000);
    expect(trashRestoreProgress(state.cleanup.batch('sample', ID), 'op-2026-11-29-00000008')).toEqual({
      state: 'running',
    });
    await run(state, NOW + 60_000);
    const held = state.cleanup.batch('sample', ID);
    expect(held).toMatchObject({ phase: 'held', restored: 2, conflicts: 1, restore_code: 'restore_conflict' });
    expect(trashRestoreProgress(held, 'op-2026-11-29-00000008')).toEqual({
      state: 'failed',
      code: 'restore_conflict',
      counters: { restored: 2, held: 1 },
    });
    expect(trashRestoreProgress(held, 'op-2026-11-29-99999999')).toEqual({ state: 'failed', code: 'run_lost' });
    // The cleanup run itself succeeded; a held entry is never purged.
    expect(cleanupProgress(held)).toMatchObject({ state: 'succeeded' });
    expect(state.cleanup.due()).toBe(Infinity);
    expect(state.dropbox.files.has(path('sample', trashKey(ID, 'packs/old-1.bin')))).toBe(true);
    // Once the key is free, the same restore runs again and finishes.
    state.dropbox.files.delete(path('sample', 'packs/old-1.bin'));
    state.cleanup.startRestore(held ?? batch, 'op-2026-11-29-00000009', NOW + 120_000);
    await run(state, NOW + 120_000);
    const restored = state.cleanup.batch('sample', ID);
    expect(restored).toMatchObject({ phase: 'restored', restored: 3, conflicts: 0 });
    expect(trashRestoreProgress(restored, 'op-2026-11-29-00000009')).toMatchObject({ state: 'succeeded' });
    for (const entry of state.entries)
      expect(hash(state.dropbox.files.get(path('sample', entry.key))?.text ?? '')).toBe(entry.content_hash);
  });

  it('knows an object whose move back happened without its answer, from one that stays in the trash', async () => {
    const state = world(3);
    state.cleanup.start('sample', ID, 'retention', NOW);
    await run(state, NOW);
    const batch = state.cleanup.batch('sample', ID);
    if (batch === null) throw new Error('no batch');
    // The first answer is lost. The app wrote the same bytes at the second key: its object cannot leave the trash.
    state.dropbox.lostMoves = 1;
    state.dropbox.put(path('sample', 'packs/old-1.bin'), 'pack-1');
    state.cleanup.startRestore(batch, 'op-2026-11-29-00000017', NOW + 60_000);
    await run(state, NOW + 60_000);
    expect(state.cleanup.batch('sample', ID)).toMatchObject({ phase: 'held', restored: 2, conflicts: 1 });
    expect(state.cleanup.entries(batch).map((entry) => entry.state)).toEqual(['restored', 'held', 'restored']);
  });

  it('says so when an object is gone from the trash, and moves back more than one step takes', async () => {
    const state = world(RESTORES_PER_STEP + 2);
    state.cleanup.start('sample', ID, 'retention', NOW);
    await run(state, NOW);
    state.dropbox.files.delete(path('sample', trashKey(ID, 'packs/old-1.bin')));
    const batch = state.cleanup.batch('sample', ID);
    if (batch === null) throw new Error('no batch');
    state.cleanup.startRestore(batch, 'op-2026-11-29-00000014', NOW + 60_000);
    await run(state, NOW + 60_000);
    expect(state.cleanup.batch('sample', ID)).toMatchObject({
      phase: 'held',
      restored: RESTORES_PER_STEP + 1,
      conflicts: 1,
      restore_code: 'restore_conflict',
    });
    const last = state.entries.at(-1)?.key ?? '';
    expect(state.dropbox.files.has(path('sample', last))).toBe(true);
  });

  it('holds a batch whose undo or restore meets an outage that lasts, and never purges what it left in the trash', async () => {
    const outage = async (state: ReturnType<typeof world>, now: number) => {
      state.dropbox.failures = MAX_ERRORS;
      for (let index = 0; index < MAX_ERRORS; index++) {
        const due = now + index * OUTAGE_MS;
        expect(state.cleanup.due()).toBe(due);
        await state.cleanup.step(state.dropbox.dropbox, state.store.quota, due);
      }
      expect(state.dropbox.failures).toBe(0);
      expect(state.cleanup.due()).toBe(Infinity);
      await state.cleanup.step(state.dropbox.dropbox, state.store.quota, now + 400 * 86_400_000);
      expect(state.dropbox.calls).not.toContain('files/delete_v2');
    };
    const restore = (state: ReturnType<typeof world>, now: number) => {
      const batch = state.cleanup.batch('sample', ID);
      if (batch === null) throw new Error('no batch');
      state.cleanup.startRestore(batch, 'op-2026-11-29-00000015', now);
    };
    const state = world(MOVES_PER_STEP + 1);
    state.cleanup.start('sample', ID, 'retention', NOW);
    for (let index = 0; index < 3; index++)
      await state.cleanup.step(state.dropbox.dropbox, state.store.quota, NOW + index * STEP_MS);
    state.dropbox.put(path('sample', 'control/head.json'), '{"packs":["kept","old-0"]}');
    await state.cleanup.step(state.dropbox.dropbox, state.store.quota, NOW + 3 * STEP_MS);
    expect(state.cleanup.batch('sample', ID)).toMatchObject({ phase: 'undoing', moved: MOVES_PER_STEP });
    await outage(state, NOW + 4 * STEP_MS);
    expect(state.cleanup.batch('sample', ID)).toMatchObject({ phase: 'held', code: 'undo_incomplete' });
    // The owner's restore_trash meets one too, and the next one finishes.
    restore(state, NOW + 86_400_000);
    await outage(state, NOW + 86_400_000);
    expect(state.cleanup.batch('sample', ID)).toMatchObject({ phase: 'held', restore_code: 'restore_incomplete' });
    restore(state, NOW + 2 * 86_400_000);
    await run(state, NOW + 2 * 86_400_000);
    expect(state.cleanup.batch('sample', ID)).toMatchObject({ phase: 'restored', restored: MOVES_PER_STEP });
    for (const entry of state.entries) expect(state.dropbox.files.has(path('sample', entry.key))).toBe(true);
  });

  it('keeps the record of what is still in the trash, however old, so it can always move back', async () => {
    const state = world(2);
    state.cleanup.start('sample', ID, 'retention', NOW);
    await run(state, NOW);
    // The owner switched the cleanup off: the batch waits in the trash. Another batch starts more than a year later.
    state.store.quota.setCleanup('sample', false);
    state.cleanup.start('home', 'manifest-2027-12-31', 'retention', NOW + 400 * 86_400_000);
    await run(state, NOW + 400 * 86_400_000);
    const batch = state.cleanup.batch('sample', ID);
    if (batch === null) throw new Error('no batch');
    // One key was written again: its entry stays held, still on record a year after that.
    state.dropbox.put(path('sample', 'packs/old-1.bin'), 'pack-1-new');
    state.cleanup.startRestore(batch, 'op-2026-11-29-00000016', NOW + 401 * 86_400_000);
    await run(state, NOW + 401 * 86_400_000);
    state.store.quota.setCleanup('sample', true);
    state.cleanup.start('home', 'manifest-2029-01-01', 'retention', NOW + 800 * 86_400_000);
    expect(state.cleanup.batch('sample', ID)).toMatchObject({ phase: 'held', restored: 1, conflicts: 1 });
    expect(state.cleanup.entries(batch).map((entry) => entry.state)).toEqual(['restored', 'held']);
  });

  it('rests its namespace until the owner switches the cleanup on again, however old the batch is', async () => {
    const state = world(1);
    state.cleanup.start('sample', ID, 'retention', NOW);
    await run(state, NOW);
    const batch = state.cleanup.batch('sample', ID);
    if (batch === null) throw new Error('no batch');
    // Switched off alone, a plan may still start (and switches it on again).
    state.store.quota.setCleanup('sample', false);
    expect(state.cleanup.paused('sample')).toBe(false);
    state.cleanup.startRestore(batch, 'op-2026-11-29-00000008', NOW + 60_000);
    expect(state.cleanup.paused('sample')).toBe(true);
    await run(state, NOW + 60_000);
    expect(state.cleanup.batch('sample', ID)).toMatchObject({ phase: 'restored' });
    expect(state.cleanup.paused('home')).toBe(false);
    // Another namespace's batch a year later clears old finished batches, not the one that keeps this one at rest.
    state.cleanup.start('home', ID, 'retention', NOW + 365 * 86_400_000);
    expect(state.cleanup.paused('sample')).toBe(true);
    state.store.quota.setCleanup('sample', true);
    expect(state.cleanup.paused('sample')).toBe(false);
    state.cleanup.start('sample', 'manifest-2026-11-30', 'retention', NOW + 366 * 86_400_000);
    expect(state.cleanup.batch('sample', ID)).toBeNull();
  });
});
