import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { Piece_State } from '@ziyixi/proto/piano/ui/v1/score_pb';
import { IDBFactory } from 'fake-indexeddb';
import { ApiError } from '../api.ts';
import { practiceOf, practised, type Passage, type Piece } from '../piece.ts';
import { Store } from '../store.ts';
import { fileOf, pageOf, pieceOf, strokeOf } from '../test/pieces.ts';
import { Server } from '../test/server.ts';
import { Sync, type OnPage, type SyncTools } from './sync.ts';

const pages = [pageOf([0.2, 0.6]), pageOf([0.2])];
const day = Date.parse('2026-12-20T20:00:00Z');

let server: Server;

/** One of the owner's devices: its own storage, the same server. */
async function device(storage = new IDBFactory()): Promise<{
  storage: IDBFactory;
  store: Store;
  sync: Sync;
  read: Mock<SyncTools['read']>;
}> {
  vi.stubGlobal('indexedDB', storage);
  const store = new Store();
  await store.load();
  const read = vi.fn<SyncTools['read']>(() => Promise.resolve({ pages, cover: 'data:cover', reading: 1 }));
  const sync = new Sync(store, {
    api: server.api,
    signedOut: () => Promise.resolve(server.state === 'signed out'),
    read,
    reading: 1,
  });
  return { storage, store, sync, read };
}

/** A round, and the files that come behind it. */
async function round({ sync }: { sync: Sync }): Promise<void> {
  await sync.run();
  await vi.waitFor(() => expect(sync.coming).toBe(''));
}

const passageOf = (id: string, change: Partial<Passage> = {}): Passage => ({
  id,
  from: { page: 1, x: 3000, y: 2000 },
  to: { page: 1, x: 5000, y: 2000 },
  bpm: 60,
  rounds: 0,
  at: day,
  ...change,
});

const titles = (pieces: readonly Piece[]): string[] => pieces.map(({ title }) => title);

beforeEach(() => {
  vi.stubGlobal('navigator', { onLine: true, storage: { persist: () => Promise.resolve(true) } });
  server = new Server();
  vi.stubGlobal('fetch', server.fetch);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('a new piece', () => {
  it('goes up in parts, and comes down whole on another device, which reads its pages itself', async () => {
    const pad = await device();
    await pad.store.add(pieceOf('nocturne-1'), [fileOf(10)]);
    await round(pad);
    expect(server.calls.filter((call) => call.startsWith('part'))).toEqual(['part 0', 'part 1', 'part 2']);
    expect(pad.store.waiting).toEqual([]);
    expect(pad.sync.health).toBe('fresh');

    const mac = await device();
    await round(mac);
    expect(titles(mac.store.all)).toEqual(['Piece nocturne-1']);
    expect((await mac.store.files('nocturne-1'))?.map((file) => [...new Uint8Array(file)])).toEqual([
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    ]);
    expect(mac.read).toHaveBeenCalledOnce();
    expect(mac.store.piece('nocturne-1')).toMatchObject({ pages, cover: 'data:cover', reading: 1 });
  });

  it('keeps pictures apart that travel as one', async () => {
    const pad = await device();
    await pad.store.add(pieceOf('photos-1', { kind: 'pictures', sizes: [3, 5] }), [fileOf(3), fileOf(5)]);
    await round(pad);
    const mac = await device();
    await round(mac);
    expect((await mac.store.files('photos-1'))?.map((file) => file.byteLength)).toEqual([3, 5]);
  });

  it('goes on where a broken upload stopped', async () => {
    const pad = await device();
    await pad.store.add(pieceOf('nocturne-1'), [fileOf(10)]);
    const { fetch } = server;
    vi.stubGlobal('fetch', (address: string, init?: RequestInit) => {
      if (address.endsWith('/1')) server.state = 'offline';
      return fetch(address, init);
    });
    // Each part is tried three times, with seconds in between.
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    let over = false;
    void pad.sync.run().then(() => {
      over = true;
    });
    while (!over) await vi.advanceTimersByTimeAsync(500);
    vi.useRealTimers();
    expect(pad.sync.health).toBe('offline');
    expect(pad.store.pending('nocturne-1').create).toBe(true);

    vi.stubGlobal('fetch', fetch);
    server.state = 'there';
    await round(pad);
    expect(server.calls.filter((call) => call.startsWith('part'))).toEqual(['part 0', 'part 1', 'part 2']);
    expect(pad.store.waiting).toEqual([]);
  });
});

describe('what the owner does without a network', () => {
  it('waits, and then goes in one piece', async () => {
    const pad = await device();
    await pad.store.add(pieceOf('nocturne-1'), [fileOf()]);
    await round(pad);
    server.state = 'offline';
    pad.store.change('nocturne-1', (piece) => ({ ...piece, title: 'Nocturne', bpm: 72 }));
    pad.store.change('nocturne-1', (piece) => ({ ...piece, strokes: [strokeOf('stroke-0001')] }));
    pad.store.change('nocturne-1', (piece) => ({ ...piece, passages: [passageOf('passage-1')] }));
    pad.store.change('nocturne-1', (piece) => practised(piece, [0, 1], 60, day));
    await pad.sync.run();
    expect(pad.sync.health).toBe('offline');
    expect(titles(pad.store.all)).toEqual(['Nocturne']);

    server.state = 'there';
    server.calls.length = 0;
    await round(pad);
    expect(server.calls).toEqual(['getShelf', 'updatePiece', 'changeNotes', 'getShelf']);
    const row = server.row('pieces/nocturne-1');
    expect(row.piece).toMatchObject({ title: 'Nocturne', beatsPerMinute: 72 });
    expect([...row.strokes.keys()]).toEqual(['stroke-0001']);
    expect([...row.passages.keys()]).toEqual(['passage-1']);
    expect([...row.counts.values()][0]).toMatchObject({ days: [{ day: '2026-12-20', practiceSeconds: 60 }] });
  });

  it('says that the login is over, when that is why nothing answers', async () => {
    const pad = await device();
    server.state = 'signed out';
    await pad.sync.run();
    expect(pad.sync.health).toBe('signed-out');
  });

  it('says so too when the service itself refuses the login, whatever it was asked first', async () => {
    const pad = await device();
    await pad.sync.run();
    server.state = 'refused';
    await pad.sync.run();
    expect([pad.sync.health, pad.sync.trouble]).toEqual(['signed-out', '']);
    await pad.store.add(pieceOf('nocturne-1'), [fileOf()]);
    await pad.sync.run();
    expect([pad.sync.health, pad.sync.trouble]).toEqual(['signed-out', '']);
    server.state = 'there';
    await round(pad);
    expect([pad.sync.health, pad.store.waiting]).toEqual(['fresh', []]);
  });
});

describe('two devices', () => {
  async function both(): Promise<[Awaited<ReturnType<typeof device>>, Awaited<ReturnType<typeof device>>]> {
    const pad = await device();
    await pad.store.add(pieceOf('nocturne-1'), [fileOf()]);
    await round(pad);
    const mac = await device();
    await round(mac);
    return [pad, mac];
  }

  it('add their lines and their minutes up, and count nothing twice', async () => {
    const [pad, mac] = await both();
    pad.store.change('nocturne-1', (piece) =>
      practised({ ...piece, strokes: [strokeOf('from-the-pad')] }, [0], 40, day),
    );
    mac.store.change('nocturne-1', (piece) =>
      practised({ ...piece, strokes: [strokeOf('from-the-mac')] }, [0], 20, day),
    );
    await round(pad);
    await round(mac);
    await round(pad);
    await round(mac);
    for (const { store } of [pad, mac]) {
      const piece = store.piece('nocturne-1') ?? pieceOf('none');
      expect(piece.strokes.map(({ id }) => id).sort()).toEqual(['from-the-mac', 'from-the-pad']);
      expect(practiceOf(piece)).toEqual({ bars: [60], days: { '2026-12-20': 60 } });
      expect(piece.revision).toBe(2);
    }
  });

  it('take a line away on both', async () => {
    const [pad, mac] = await both();
    pad.store.change('nocturne-1', (piece) => ({
      ...piece,
      strokes: [strokeOf('stroke-0001'), strokeOf('stroke-0002')],
    }));
    await round(pad);
    await round(mac);
    mac.store.change('nocturne-1', (piece) => ({ ...piece, strokes: piece.strokes.slice(1) }));
    await round(mac);
    await round(pad);
    expect(pad.store.piece('nocturne-1')?.strokes.map(({ id }) => id)).toEqual(['stroke-0002']);
  });

  it('do not read the notes again after a change of their own', async () => {
    const [pad] = await both();
    server.calls.length = 0;
    pad.store.change('nocturne-1', (piece) => ({ ...piece, strokes: [strokeOf('stroke-0001')] }));
    await round(pad);
    expect(server.calls).not.toContain('getNotes');
  });

  it('open a piece where it was played last, on whichever', async () => {
    const [pad, mac] = await both();
    mac.store.change('nocturne-1', (piece) => ({ ...piece, place: { page: 2, x: 5000, y: 2000 }, opened: day }));
    await round(mac);
    await round(pad);
    expect(pad.store.piece('nocturne-1')).toMatchObject({ place: { page: 2, x: 5000, y: 2000 }, opened: day });
    // The pad is further meanwhile: an older place does not take it back.
    pad.store.change('nocturne-1', (piece) => ({ ...piece, place: { page: 1, x: 3000, y: 2000 }, opened: day + 1000 }));
    server.state = 'offline';
    await pad.sync.run();
    server.state = 'there';
    await round(pad);
    expect(server.row('pieces/nocturne-1').piece.place).toMatchObject({ page: 1, x: 3000 });
  });

  it('put a piece into the bin and take it out again, with what is on it', async () => {
    const [pad, mac] = await both();
    pad.store.change('nocturne-1', (piece) => ({ ...piece, strokes: [strokeOf('stroke-0001')] }));
    pad.store.bring('nocturne-1', 'in');
    expect(pad.store.all).toEqual([]);
    await round(pad);
    await round(mac);
    expect([mac.store.all.length, mac.store.bin.length]).toEqual([0, 1]);
    mac.store.bring('nocturne-1', 'out');
    await round(mac);
    await round(pad);
    expect(pad.store.all[0]?.strokes).toHaveLength(1);
  });

  it('keep what was written on a piece that is in the bin elsewhere', async () => {
    const [pad, mac] = await both();
    mac.store.bring('nocturne-1', 'in');
    await round(mac);
    pad.store.change('nocturne-1', (piece) => ({ ...piece, strokes: [strokeOf('stroke-0001')] }));
    await round(pad);
    expect(pad.store.bin).toHaveLength(1);
    expect(pad.store.waiting).toEqual([]);
    mac.store.bring('nocturne-1', 'out');
    await round(mac);
    expect(mac.store.all[0]?.strokes).toHaveLength(1);
  });

  it('agree on a passage: the one that practised it last says how it goes, the larger count of rounds stays', async () => {
    const [pad, mac] = await both();
    const played = (change: Partial<Passage>) => (piece: Piece) => ({
      ...piece,
      passages: [passageOf('passage-1', change)],
    });
    pad.store.change('nocturne-1', played({ bpm: 66, rounds: 5, at: day }));
    mac.store.change('nocturne-1', played({ bpm: 80, rounds: 3, at: day + 1000 }));
    await round(mac);
    // The pad comes later with what is older.
    await round(pad);
    await round(mac);
    const agreed = [passageOf('passage-1', { bpm: 80, rounds: 5, at: day + 1000 })];
    for (const { store } of [pad, mac]) expect(store.piece('nocturne-1')?.passages).toEqual(agreed);
  });

  it('know a piece that was deleted for good from one that is lost: it lies in the bin first', async () => {
    const [pad, mac] = await both();
    server.rows.clear();
    pad.store.forget('nocturne-1');
    await round(mac);
    expect([mac.store.all.length, mac.store.bin.length, server.rows.size]).toEqual([0, 1, 0]);
    mac.store.bring('nocturne-1', 'out');
    await round(mac);
    await round(pad);
    expect(titles(pad.store.all)).toEqual(['Piece nocturne-1']);
  });

  it('bring a piece back that lies in the bin of a third for that reason, and do not delete it again', async () => {
    const [pad, mac] = await both();
    const old = await device();
    await round(old);
    server.rows.clear();
    await round(mac);
    await round(old);
    mac.store.bring('nocturne-1', 'out');
    await round(mac);
    await round(old);
    expect([old.store.all.length, old.store.waiting.length]).toEqual([1, 0]);
    expect(server.row('pieces/nocturne-1').piece.deleteTime).toBeUndefined();
    void pad;
  });
});

describe('what happens on the way', () => {
  it('keeps a line that is written while the ones before it are sent', async () => {
    const pad = await device();
    await pad.store.add(pieceOf('nocturne-1'), [fileOf()]);
    await round(pad);
    pad.store.change('nocturne-1', (piece) => ({ ...piece, strokes: [strokeOf('stroke-0001')], bpm: 70 }));
    const sending = pad.sync.run();
    await Promise.resolve();
    pad.store.change('nocturne-1', (piece) => ({
      ...piece,
      strokes: [...piece.strokes, strokeOf('stroke-0002')],
      bpm: 80,
    }));
    await sending;
    await round(pad);
    const row = server.row('pieces/nocturne-1');
    expect([...row.strokes.keys()]).toEqual(['stroke-0001', 'stroke-0002']);
    expect(row.piece.beatsPerMinute).toBe(80);
  });

  it('sends a piece to the bin that was deleted while it still went up', async () => {
    const pad = await device();
    await pad.store.add(pieceOf('nocturne-1'), [fileOf(10)]);
    const { fetch } = server;
    vi.stubGlobal('fetch', (address: string, init?: RequestInit) => {
      if (address.endsWith('/1')) pad.store.bring('nocturne-1', 'in');
      return fetch(address, init);
    });
    await round(pad);
    await round(pad);
    expect(server.row('pieces/nocturne-1').piece.deleteTime).toBeDefined();
    expect([pad.store.all.length, pad.store.bin.length, pad.store.waiting.length]).toEqual([0, 1, 0]);
  });

  it('deletes and brings back a piece only the start of which had arrived', async () => {
    const pad = await device();
    await pad.store.add(pieceOf('nocturne-1'), [fileOf(10)]);
    const { fetch } = server;
    vi.stubGlobal('fetch', () => Promise.resolve(new Response(null, { status: 400 })));
    await pad.sync.run();
    expect(pad.store.pending('nocturne-1').create).toBe(true);
    vi.stubGlobal('fetch', fetch);
    pad.store.bring('nocturne-1', 'in');
    await round(pad);
    expect(server.row('pieces/nocturne-1').piece.deleteTime).toBeDefined();
    pad.store.bring('nocturne-1', 'out');
    await round(pad);
    await round(pad);
    expect(server.row('pieces/nocturne-1').piece).toMatchObject({ state: Piece_State.READY });
    expect(server.row('pieces/nocturne-1').piece.deleteTime).toBeUndefined();
    expect([pad.store.all.length, pad.store.waiting.length]).toEqual([1, 0]);
  });

  it('starts another round after a change that came during a long one', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const pad = await device();
    await pad.store.add(pieceOf('nocturne-1'), [fileOf()]);
    const { fetch } = server;
    vi.stubGlobal('fetch', async (address: string, init?: RequestInit) => {
      // The round takes ten seconds, in which the owner writes a line and the time after which it goes has passed.
      pad.store.change('nocturne-1', (piece) => ({ ...piece, strokes: [strokeOf('stroke-0001')] }));
      pad.sync.soon();
      await vi.advanceTimersByTimeAsync(10_000);
      return fetch(address, init);
    });
    await pad.sync.run();
    vi.stubGlobal('fetch', fetch);
    pad.store.change('nocturne-1', (piece) => ({ ...piece, strokes: [...piece.strokes, strokeOf('stroke-0002')] }));
    pad.sync.soon();
    await vi.advanceTimersByTimeAsync(5000);
    expect(server.row('pieces/nocturne-1').strokes.size).toBe(2);
  });

  it('keeps the minutes here where too many devices count, and sends the rest', async () => {
    const pad = await device();
    await pad.store.add(pieceOf('nocturne-1'), [fileOf()]);
    await round(pad);
    server.devices = 0;
    pad.store.change('nocturne-1', (piece) => practised({ ...piece, strokes: [strokeOf('stroke-0001')] }, [0], 9, day));
    await round(pad);
    expect(server.row('pieces/nocturne-1').strokes.size).toBe(1);
    expect(pad.store.pending('nocturne-1')).toMatchObject({ strokes: [], days: ['2026-12-20'] });
    expect(pad.sync.health).toBe('refused');
  });

  it('keeps what a full piece has no room for here, and sends everything else', async () => {
    const pad = await device();
    await pad.store.add(pieceOf('nocturne-1'), [fileOf()]);
    await round(pad);
    server.lines = 0;
    pad.store.change('nocturne-1', (piece) =>
      practised({ ...piece, strokes: [strokeOf('stroke-0001')], passages: [passageOf('passage-1')] }, [0], 9, day),
    );
    await round(pad);
    const { passages, strokes, counts } = server.row('pieces/nocturne-1');
    expect([passages.size, strokes.size, counts.size]).toEqual([1, 0, 1]);
    expect(pad.store.pending('nocturne-1')).toMatchObject({ passages: [], strokes: ['stroke-0001'], days: [] });
    expect(pad.store.piece('nocturne-1')?.strokes).toHaveLength(1);
    expect(pad.sync.health).toBe('refused');
  });

  it('puts a full piece into the bin for every device', async () => {
    const pad = await device();
    await pad.store.add(pieceOf('nocturne-1'), [fileOf()]);
    await round(pad);
    server.passages = 0;
    pad.store.change('nocturne-1', (piece) => ({ ...piece, passages: [passageOf('passage-1')] }));
    pad.store.bring('nocturne-1', 'in');
    await round(pad);
    expect(server.row('pieces/nocturne-1').piece.deleteTime).toBeDefined();
    expect(pad.store.pending('nocturne-1').bin).toBeNull();
  });

  it('lets a piece go that the server purged from the bin', async () => {
    const pad = await device();
    await pad.store.add(pieceOf('nocturne-1'), [fileOf()]);
    await round(pad);
    pad.store.bring('nocturne-1', 'in');
    await round(pad);
    server.rows.clear();
    await round(pad);
    expect(pad.store.every).toEqual([]);
  });

  it('hears of a deletion that waited longer than the bin keeps a piece', async () => {
    const pad = await device();
    await pad.store.add(pieceOf('nocturne-1'), [fileOf()]);
    await round(pad);
    // This one never went up.
    await pad.store.add(pieceOf('waltz-001'), [fileOf()]);
    for (const id of ['nocturne-1', 'waltz-001']) pad.store.bring(id, 'in');
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 31 * 86_400_000 });
    const later = await device(pad.storage);
    expect(later.store.bin).toHaveLength(2);
    await round(later);
    expect(server.row('pieces/nocturne-1').piece.deleteTime).toBeDefined();
    expect(later.store.all).toEqual([]);
    expect(later.store.bin.map(({ id }) => id)).toEqual(['nocturne-1']);
  });

  it('never sends a piece that was thrown away before it went up', async () => {
    const pad = await device();
    await pad.store.add(pieceOf('nocturne-1'), [fileOf()]);
    pad.store.bring('nocturne-1', 'in');
    await round(pad);
    expect(server.rows.size).toBe(0);
    expect(pad.store.bin).toHaveLength(1);
    pad.store.bring('nocturne-1', 'out');
    await round(pad);
    expect(server.rows.size).toBe(1);
  });

  it('goes on with the other pieces when the server refuses one', async () => {
    const pad = await device();
    await pad.store.add(pieceOf('nocturne-1'), [fileOf()]);
    await pad.store.add(pieceOf('waltz-001'), [fileOf()]);
    await round(pad);
    const { api } = server;
    const refusing = {
      ...api,
      updatePiece: (request: Parameters<typeof api.updatePiece>[0]) =>
        request.piece?.name === 'pieces/nocturne-1'
          ? Promise.reject(new ApiError(400, 'BAD_REQUEST', '有一处改动云端读不懂。'))
          : api.updatePiece(request),
    };
    const picky = new Sync(pad.store, {
      api: refusing,
      signedOut: () => Promise.resolve(false),
      read: () => Promise.reject(new Error('not asked')),
      reading: 1,
    });
    for (const id of ['nocturne-1', 'waltz-001']) pad.store.change(id, (piece) => ({ ...piece, bpm: 90 }));
    await picky.run();
    expect(picky.health).toBe('refused');
    expect(picky.trouble).toContain('读不懂');
    expect(server.row('pieces/waltz-001').piece.beatsPerMinute).toBe(90);
    expect(pad.store.waiting).toHaveLength(1);
  });
});

describe('a shelf that came back from a backup', () => {
  const write = (piece: Piece, id: string): Piece => ({ ...piece, strokes: [...piece.strokes, strokeOf(id)] });

  /** Two devices with everything of Monday, and a backup of it. On Tuesday the pad writes, practises and renames. */
  async function tuesday(): Promise<{
    pad: Awaited<ReturnType<typeof device>>;
    mac: Awaited<ReturnType<typeof device>>;
    restore: () => void;
  }> {
    const pad = await device();
    await pad.store.add(pieceOf('nocturne-1'), [fileOf()]);
    await round(pad);
    pad.store.change('nocturne-1', (piece) => write(piece, 'on-monday-1'));
    await round(pad);
    const mac = await device();
    await round(mac);
    const restore = server.backup();
    pad.store.change('nocturne-1', (piece) =>
      practised({ ...write(piece, 'on-tuesday'), title: 'Nocturne', bpm: 72 }, [0], 40, day),
    );
    await pad.store.add(pieceOf('waltz-001'), [fileOf()]);
    await round(pad);
    return { pad, mac, restore };
  }

  it.each([1, 2])('gets back what only the first device had, after the other one wrote %i times', async (times) => {
    const { pad, mac, restore } = await tuesday();
    restore();
    for (let k = 1; k <= times; k++) {
      mac.store.change('nocturne-1', (piece) => write(piece, `from-mac-${String(k)}`));
      await round(mac);
    }
    await round(pad);
    await round(mac);
    const all = ['from-mac-1', 'from-mac-2', 'on-monday-1', 'on-tuesday'].filter(
      (id) => times === 2 || id !== 'from-mac-2',
    );
    for (const { store } of [pad, mac]) {
      const piece = store.piece('nocturne-1') ?? pieceOf('none');
      expect(piece.strokes.map(({ id }) => id).sort()).toEqual(all);
      expect(practiceOf(piece).days).toEqual({ '2026-12-20': 40 });
      expect(piece).toMatchObject({ title: 'Nocturne', bpm: 72 });
      expect(titles(store.all).sort()).toEqual(['Nocturne', 'Piece waltz-001']);
      expect(store.waiting).toEqual([]);
    }
  });

  it('takes no title from the backup when a page is turned before the next round', async () => {
    const { pad, restore } = await tuesday();
    restore();
    pad.store.change('nocturne-1', (piece) => ({ ...piece, place: { page: 2, x: 3000, y: 6000 } }));
    await round(pad);
    await round(pad);
    expect(pad.store.piece('nocturne-1')).toMatchObject({ title: 'Nocturne', bpm: 72, place: { page: 2 } });
    expect(server.row('pieces/nocturne-1').piece).toMatchObject({ title: 'Nocturne', beatsPerMinute: 72 });
  });

  it('takes no title from the backup when another device turned a page first', async () => {
    const { pad, mac, restore } = await tuesday();
    await round(mac);
    restore();
    const place = { page: 2, x: 3000, y: 6000 };
    // This one never heard of the new title, or it would give it back itself.
    const late = await device();
    await round(late);
    late.store.change('nocturne-1', (piece) => ({ ...piece, place, opened: Date.now() + 1000 }));
    await round(late);
    for (const each of [pad, mac, late]) await round(each);
    for (const { store } of [pad, mac, late])
      expect(store.piece('nocturne-1')).toMatchObject({ title: 'Nocturne', bpm: 72, place });
  });

  it('is not told an old title by a device that was away', async () => {
    const { pad, mac } = await tuesday();
    // The mac last heard of Monday; the backup is Tuesday's.
    server.backup()();
    await round(mac);
    await round(pad);
    expect(titles(pad.store.all).sort()).toEqual(['Nocturne', 'Piece waltz-001']);
    expect(mac.store.piece('nocturne-1')?.title).toBe('Nocturne');
  });

  it('puts a piece into the bin again that was deleted after the backup, and takes one out that came out', async () => {
    const { pad, mac, restore } = await tuesday();
    pad.store.bring('nocturne-1', 'in');
    await round(pad);
    const deleted = server.backup();
    restore();
    await round(pad);
    await round(mac);
    expect([pad.store.bin.length, mac.store.bin.length]).toEqual([1, 1]);

    pad.store.bring('nocturne-1', 'out');
    await round(pad);
    deleted();
    await round(pad);
    await round(mac);
    expect([pad.store.bin.length, mac.store.bin.length]).toEqual([0, 0]);
  });

  it('is heard from a device that was closed before it had sent everything back', async () => {
    const { pad, restore } = await tuesday();
    restore();
    const { api } = server;
    const failing = { ...api, changeNotes: () => Promise.reject(new ApiError(0, 'NETWORK_ERROR', 'gone')) };
    await new Sync(pad.store, {
      api: failing,
      signedOut: () => Promise.resolve(false),
      read: () => Promise.reject(new Error('not asked')),
      reading: 1,
    }).run();
    const again = await device(pad.storage);
    await round(again);
    expect([...server.row('pieces/nocturne-1').strokes.keys()]).toContain('on-tuesday');
  });
});

describe('the files that come behind', () => {
  /** So many pages of a book. */
  const first = (count: number): Piece['pages'] => Array.from({ length: count }, () => pageOf([0.2]));

  async function two(): Promise<Awaited<ReturnType<typeof device>>> {
    const pad = await device();
    await pad.store.add(pieceOf('nocturne-1', { opened: 2 }), [fileOf()]);
    await pad.store.add(pieceOf('waltz-001', { opened: 1 }), [fileOf()]);
    await round(pad);
    return device();
  }

  const missing = ({ store }: { store: Store }): string[] =>
    store.all.filter(({ id }) => !store.hasFiles(id)).map(({ id }) => id);

  it('are all here before any page is read, but for those of the piece that is asked for', async () => {
    const mac = await two();
    const missed: string[][] = [];
    mac.read.mockImplementation(() => {
      missed.push(missing(mac));
      return Promise.resolve({ pages, cover: 'data:cover', reading: 1 });
    });
    await round(mac);
    expect(missed).toEqual([[], []]);
    const other = await device();
    other.sync.wanted = 'waltz-001';
    other.read.mockImplementation(({ id }) => {
      missed.push([id, ...missing(other)]);
      return Promise.resolve({ pages, cover: 'data:cover', reading: 1 });
    });
    await round(other);
    expect(missed.slice(2)).toEqual([['waltz-001', 'nocturne-1'], ['nocturne-1']]);
  });

  it('come while a piece is open, but no page is read then, not even to the end of a book', async () => {
    const mac = await two();
    let read = 0;
    mac.sync.wanted = 'nocturne-1';
    mac.read.mockImplementation(async (_piece, _files, known, onPage: OnPage) => {
      for (let page = known.length + 1; page <= 3; page++) {
        read++;
        if (read === 1) mac.sync.hold(true);
        await onPage(first(page), 3);
      }
      return { pages, cover: 'data:cover', reading: 1 };
    });
    await round(mac);
    expect([read, missing(mac)]).toEqual([1, []]);
    await round(mac);
    expect(read).toBe(1);
    mac.sync.hold(false);
    await vi.waitFor(() => expect(mac.sync.ready(mac.store.piece('waltz-001') ?? pieceOf('none'))).toBe(true));
    // The book went on behind its first page.
    expect(read).toBe(6);
  });

  it('come first for the piece that is asked for, also in the middle of a book', async () => {
    const mac = await two();
    const order: string[] = [];
    mac.read.mockImplementation(async (piece: Piece, _files, known, onPage: OnPage) => {
      order.push(`${piece.id} from ${String(known.length)}`);
      if (order.length === 1) mac.sync.ask('waltz-001');
      await onPage(first(known.length + 1), 2);
      return { pages, cover: 'data:cover', reading: 1 };
    });
    await round(mac);
    expect(order).toEqual(['nocturne-1 from 0', 'waltz-001 from 0', 'nocturne-1 from 1']);
    expect(mac.store.piece('nocturne-1')).toMatchObject({ pages, reading: 1 });
    expect(mac.store.piece('nocturne-1')).not.toHaveProperty('begun');
  });

  it('go on from the page they reached, and are not given up for having waited', async () => {
    const mac = await two();
    const from: number[] = [];
    for (let start = 1; start <= 5; start++) {
      const again = await device(mac.storage);
      again.read.mockImplementation(async (_piece, _files, known, onPage: OnPage) => {
        from.push(known.length);
        // The owner opens another piece meanwhile, and closes the app from there.
        again.sync.hold(true);
        await onPage(first(known.length + 1), 9);
        return { pages, cover: '', reading: 1 };
      });
      await round(again);
      expect(again.store.piece('nocturne-1')?.begun?.pages).toHaveLength(start);
      expect(again.sync.spoiled.size).toBe(0);
    }
    expect(from).toEqual([0, 1, 2, 3, 4]);
    // What an older way of reading found is not mixed with what the present one finds.
    const newer = await device(mac.storage);
    newer.store.take('nocturne-1', (now) => ({ ...now, begun: { pages, reading: 0 } }));
    newer.read.mockImplementation((_piece, _files, known) => {
      from.push(known.length);
      return new Promise(() => undefined);
    });
    await newer.sync.run();
    await vi.waitFor(() => expect(from.at(-1)).toBe(0));
  });

  it('are read without a network when they are here, and one try is enough to know that the others do not come', async () => {
    const mac = await two();
    const fetching = vi.fn(() => Promise.reject(new TypeError('Failed to fetch')));
    vi.stubGlobal('fetch', fetching);
    await round(mac);
    server.state = 'offline';
    await mac.store.add(pieceOf('sonata-01', { pages: [], reading: 0, opened: 0 }), [fileOf()]);
    fetching.mockClear();
    await round(mac);
    expect(mac.sync.health).toBe('offline');
    expect(mac.store.piece('sonata-01')).toMatchObject({ pages, reading: 1 });
    expect(fetching).toHaveBeenCalledOnce();
  });

  it('do not hold up a book when they cannot come, and come as soon as the network is back', async () => {
    const mac = await two();
    const { fetch } = server;
    vi.stubGlobal('fetch', () => Promise.reject(new TypeError('Failed to fetch')));
    await round(mac);
    server.state = 'offline';
    await mac.store.add(pieceOf('sonata-01', { pages: [], reading: 0, opened: 0 }), [fileOf()]);
    const from: string[] = [];
    mac.read.mockImplementation(async (piece: Piece, _files, known, onPage: OnPage) => {
      from.push(`${piece.id} from ${String(known.length)}`);
      for (let page = known.length + 1; piece.id === 'sonata-01' && page <= 6; page++) {
        if (page === 2) mac.sync.ask('waltz-001');
        if (page === 5) {
          vi.stubGlobal('fetch', fetch);
          server.state = 'there';
          await mac.sync.run();
        }
        await onPage(first(page), 6);
      }
      return { pages, cover: 'data:cover', reading: 1 };
    });
    await round(mac);
    // Asked for in vain, it is tried once; then the book goes on until the other one can come.
    const book = [0, 2, 5].map((page) => `sonata-01 from ${String(page)}`);
    expect(from).toEqual([...book.slice(0, 2), 'waltz-001 from 0', ...book.slice(2), 'nocturne-1 from 0']);
  });

  it('are left alone when reading them ended the app three times, until they are asked for', async () => {
    const mac = await two();
    mac.read.mockImplementation(() => new Promise(() => undefined));
    for (let start = 1; start <= 3; start++) {
      const again = await device(mac.storage);
      again.read.mockImplementation(() => new Promise(() => undefined));
      await again.sync.run();
      await vi.waitFor(() => expect(again.read).toHaveBeenCalledOnce());
      expect(again.sync.coming).toBe('nocturne-1');
    }
    for (let start = 4; start <= 5; start++) {
      const last = await device(mac.storage);
      await round(last);
      expect([...last.sync.spoiled.keys()]).toEqual(['nocturne-1']);
      expect(last.store.piece('waltz-001')?.reading).toBe(1);
    }
    const asked = await device(mac.storage);
    asked.sync.ask('nocturne-1');
    await vi.waitFor(() => expect(asked.store.piece('nocturne-1')?.reading).toBe(1));
  });

  it('stay as an older release read them, without a word, when reading them anew ended the app three times', async () => {
    const mac = await two();
    await round(mac);
    const later = async (reading: number): Promise<Awaited<ReturnType<typeof device>>> => {
      const again = await device(mac.storage);
      const read = vi.fn<SyncTools['read']>(() => new Promise(() => undefined));
      const sync = new Sync(again.store, { api: server.api, signedOut: () => Promise.resolve(false), read, reading });
      return { ...again, sync, read };
    };
    for (let start = 1; start <= 3; start++) {
      const again = await later(2);
      await again.sync.run();
      await vi.waitFor(() => expect(again.read).toHaveBeenCalledOnce());
      expect(again.read.mock.calls[0]?.[0].id).toBe('nocturne-1');
    }
    const last = await later(2);
    await last.sync.run();
    await vi.waitFor(() => expect(last.read).toHaveBeenCalledOnce());
    expect(last.read.mock.calls[0]?.[0].id).toBe('waltz-001');
    expect(last.sync.health).toBe('fresh');
    // A release that reads better still tries it again.
    const newer = await later(3);
    await newer.sync.run();
    await vi.waitFor(() => expect(newer.read.mock.calls[0]?.[0].id).toBe('nocturne-1'));
  });

  it('are tried again in the next round when they were not there, and when they are asked for after a failure', async () => {
    const mac = await two();
    const { fetch } = server;
    vi.stubGlobal('fetch', () => Promise.resolve(new Response(null, { status: 404 })));
    await round(mac);
    expect(mac.sync.health).toBe('fresh');
    vi.stubGlobal('fetch', fetch);
    mac.read.mockRejectedValueOnce(new Error('broken'));
    await round(mac);
    expect([...mac.sync.spoiled.keys()]).toEqual(['nocturne-1']);
    mac.sync.ask('nocturne-1');
    await vi.waitFor(() => expect(mac.store.piece('nocturne-1')?.reading).toBe(1));
  });
});
