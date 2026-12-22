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

interface File {
  revision: string;
  text: string;
}

/** The Dropbox methods the cleanup calls, on files in memory by provider path; `fail` makes the next calls fail. */
class MemoryDropbox {
  readonly files = new Map<string, File>();
  readonly calls: string[] = [];
  private revision = 0;
  failures = 0;
  failMoveAfter = Infinity;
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

  json(method: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.calls.push(method);
    if (this.failures > 0) {
      this.failures--;
      return Promise.reject(
        new RpcError(Code.UNAVAILABLE, 'UNAVAILABLE', 'Synthetic outage.', {
          httpStatus: 429,
          headers: { 'retry-after': '1' },
        }),
      );
    }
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
      if (this.files.has(args.to_path as string))
        return Promise.reject(new RpcError(Code.ABORTED, 'REVISION_CONFLICT', 'Synthetic conflict.'));
      this.files.delete(args.from_path as string);
      this.files.set(args.to_path as string, file);
      return Promise.resolve({ metadata: this.metadata(args.to_path as string, file) });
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
    const file = this.files.get(path);
    if (file === undefined) return Promise.reject(new RpcError(Code.NOT_FOUND, 'NOT_FOUND', 'Synthetic absence.'));
    return Promise.resolve({ response: new Response(file.text), metadata: this.metadata(path, file) });
  }

  get dropbox(): Dropbox {
    return this as unknown as Dropbox;
  }
}

const path = (namespace: string, key: string) => '/namespaces/' + namespace + '/' + key;

/** A namespace `sample` whose cleanup the owner switched on, with a pointer, `count` unreachable packs and their manifest. */
function world(count = 3, change: (manifest: Manifest) => unknown = () => undefined) {
  const store = stateStore();
  const dropbox = new MemoryDropbox();
  const root = dropbox.put(path('sample', 'control/head.json'), '{"packs":["kept"]}');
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
    roots: [{ namespace: 'sample', key: 'control/head.json', revision: root.revision }],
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
    const at = (root: string, ...keys: string[]) =>
      outsideCopy({
        ...manifest,
        roots: [
          { namespace: 'sample', key: root, revision: 'rev1' },
          { namespace: 'sample', key: 'elsewhere/head', revision: 'rev1' },
        ],
        entries: keys.map((key) => ({ key, revision: 'rev1', size_bytes: 1, content_hash: hash(key) })),
      });
    expect(at('copies/a/latest', 'copies/a/old', 'copies/a/objects/old')).toBe(false);
    for (const key of ['copies/b/old', 'copies/a', 'copies/ab/old', 'originals/one', 'elsewhere/old'])
      expect(at('copies/a/latest', 'copies/a/old', key)).toBe(true);
    // A pointer in no folder would reach the whole namespace.
    expect(at('latest', 'old')).toBe(true);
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
      expect(state.dropbox.files.get(path('sample', trashKey(ID, entry.key)))?.revision).toBe(entry.revision);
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
    const state = world(2);
    state.cleanup.start('sample', ID, 'op-2026-11-28-00000013', NOW);
    await run(state, NOW);
    const purgeAt = state.cleanup.batch('sample', ID)?.purge_after ?? 0;
    const [first, second] = state.entries;
    if (!first || !second) throw new Error('no entries');
    // A revision-matched write by the namespace's key replaced the second trashed object meanwhile.
    const rewritten = path('sample', trashKey(ID, second.key));
    state.dropbox.put(rewritten, 'pack-1-rewritten');
    for (let index = 0; index < MAX_ERRORS; index++)
      await state.cleanup.step(state.dropbox.dropbox, state.store.quota, purgeAt + index * RETRY_MS);
    // The untouched entry went at its trashed revision; the rewritten one was refused every time and is kept.
    expect(state.dropbox.files.has(path('sample', trashKey(ID, first.key)))).toBe(false);
    expect(state.dropbox.files.get(rewritten)?.text).toBe('pack-1-rewritten');
    expect(state.dropbox.calls.filter((call) => call === 'files/delete_v2')).toHaveLength(1 + MAX_ERRORS);
    expect(state.cleanup.entries({ namespace: 'sample', manifest_id: ID }).map((entry) => entry.state)).toEqual([
      'purged',
      'trashed',
    ]);
    // Only the purged entry's bytes left the total, and nothing more is deleted for a day.
    expect(state.store.quota.row('sample').bytes).toBe(10_000 - first.size_bytes);
    const retryAt = purgeAt + (MAX_ERRORS - 1) * RETRY_MS + PURGE_RETRY_MS;
    expect(state.cleanup.batch('sample', ID)).toMatchObject({ phase: 'trashed', purged: 1, purge_after: retryAt });
    expect(state.cleanup.due()).toBe(retryAt);
    await state.cleanup.step(state.dropbox.dropbox, state.store.quota, retryAt - 1);
    expect(state.dropbox.calls.filter((call) => call === 'files/delete_v2')).toHaveLength(1 + MAX_ERRORS);
    expect(state.dropbox.files.get(rewritten)?.text).toBe('pack-1-rewritten');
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
    // A manifest that breaks its schema fails as invalid.
    const invalid = world(3, (manifest) => ({ ...manifest, namespace: 'home' }));
    invalid.cleanup.start('sample', ID, 'op-2026-11-28-00000003', NOW);
    await run(invalid, NOW);
    expect(invalid.cleanup.batch('sample', ID)).toMatchObject({ phase: 'failed', code: 'manifest_invalid' });

    // A drill-proven backup that still exists in Dropbox must be listed among the manifest's roots.
    const unpinned = world(2);
    unpinned.dropbox.put(path('sample', 'manifests/2026-11-01T040000Z-base.json'), '{"format":"kv-backup-v1"}');
    unpinned.cleanup.start('sample', ID, 'kv-rolling', NOW);
    await unpinned.cleanup.step(
      unpinned.dropbox.dropbox,
      unpinned.store.quota,
      NOW,
      () => 'manifests/2026-11-01T040000Z-base.json',
    );
    expect(unpinned.cleanup.batch('sample', ID)).toMatchObject({ phase: 'failed', code: 'proven_root_missing' });
    expect(unpinned.dropbox.calls).not.toContain('files/move_v2');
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

describe('restore_trash', () => {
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
      expect(state.dropbox.files.get(path('sample', entry.key))?.revision).toBe(entry.revision);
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
