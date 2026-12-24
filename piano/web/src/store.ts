/**
 * Everything the owner keeps, on this device: the pieces, their files, and what the server has not heard yet. The page
 * only ever reads and writes here, so it is as quick without a network as with one; sync.ts carries it on.
 */
import { Disk } from './disk.ts';
import { newId, type Piece } from './piece.ts';
import { changed, isPending, nothingPending, owed, settled, type Lost, type Pending } from './sync/pending.ts';

interface Kept {
  readonly id: string;
  /** One PDF, or the pictures of its pages in order. */
  readonly files: readonly ArrayBuffer[];
}

/**
 * `device`: this device's name. `synced`: when it last heard everything. `shelf`: Shelf.uid. `told`: see `tellOnce`.
 * `reading`: see `begins`. `pencil`: see `wrote`.
 */
interface Fact {
  readonly id: 'device' | 'synced' | 'shelf' | 'told' | 'reading' | 'pencil';
  readonly value: string | number;
}

const PIECES = 'pieces';
const FILES = 'files';
const PENDING = 'pending';
const FACTS = 'facts';

/** How long the bin keeps a piece, here as on the server. */
const BIN_MS = 30 * 86_400_000;

/** Whose change it was: the owner's own, or one that came from another device or from reading the pages. */
export type By = 'owner' | 'others';

export class Store {
  /** Names this device among the owner's, for what it counts. */
  device = newId();
  /** When this device last heard everything the server had, in milliseconds; 0 for never. */
  synced = 0;
  /** The store on the server this copy belongs to (Shelf.uid); empty before the first one. */
  shelf = '';
  onChange: (piece: Piece, by: By) => void = () => undefined;
  /** `failing` is another now. */
  onFailing: () => void = () => undefined;
  /** Whether a pencil ever touched a score on this device. */
  pencil = false;
  /** Whether the owner was told how the score is turned. */
  private told = false;
  private readonly pieces = new Map<string, Piece>();
  private readonly waits = new Map<string, Pending>();
  /** The pieces whose files are here. */
  private readonly held = new Set<string>();
  /** Files of this visit, for a browser that keeps nothing (a private window). */
  private readonly loose = new Map<string, readonly ArrayBuffer[]>();
  /** The pieces whose last change is only in this page's memory, with the number of the write that failed. */
  private readonly unkept = new Map<string, number>();
  private readonly lastKept = new Map<string, number>();
  private writes = 0;
  /** The pieces of which a page was begun and not read to its end, and how often. */
  private readonly reading = new Map<string, number>();
  private disk: Disk | null = null;

  async load(): Promise<void> {
    const disk = new Disk([PIECES, FILES, PENDING, FACTS]);
    try {
      await disk.open();
      const [pieces, waits, facts, held] = await Promise.all([
        disk.read<Piece[]>(PIECES, (table) => table.getAll()),
        disk.read<Pending[]>(PENDING, (table) => table.getAll()),
        disk.read<Fact[]>(FACTS, (table) => table.getAll()),
        disk.read<IDBValidKey[]>(FILES, (table) => table.getAllKeys()),
      ]);
      this.disk = disk;
      for (const piece of pieces) this.pieces.set(piece.id, piece);
      for (const pending of waits) this.waits.set(pending.id, pending);
      for (const id of held) if (typeof id === 'string') this.held.add(id);
      this.recall(facts);
      // One whose deletion still waits to be sent stays: the server would only bring it back (sync.ts hear).
      for (const { id } of this.overdue) if (this.pending(id).bin !== 'in') this.forget(id);
      // Without this the browser may throw everything away when the device runs out of room.
      void navigator.storage.persist();
    } catch {
      this.disk = null;
    }
  }

  private recall(facts: readonly Fact[]): void {
    const known = new Map(facts.map(({ id, value }) => [id, value]));
    const device = known.get('device');
    if (typeof device === 'string') this.device = device;
    else this.fact('device', this.device);
    this.synced = Number(known.get('synced') ?? 0);
    this.shelf = String(known.get('shelf') ?? '');
    this.told = known.has('told');
    this.pencil = known.has('pencil');
    const reading = JSON.parse(String(known.get('reading') ?? '[]')) as [string, number][];
    for (const [id, times] of reading) this.reading.set(id, times);
  }

  /** What is not kept is only asked or heard again: nothing of the owner's is among it. */
  private fact(id: Fact['id'], value: Fact['value']): void {
    this.disk?.write([FACTS], (table) => table(FACTS).put({ id, value } satisfies Fact)).catch(() => undefined);
  }

  /** True the first time it is asked on this device: what is said once is said then. */
  tellOnce(): boolean {
    if (this.told) return false;
    this.told = true;
    this.fact('told', 1);
    return true;
  }

  /** A pencil touched a score: whoever holds this device knows what it is for. */
  wrote(): void {
    if (this.pencil) return;
    this.pencil = true;
    this.fact('pencil', 1);
  }

  /** The next page of a piece is read from now on. Answers how often it was begun and the app was gone before its end. */
  begins(id: string): number {
    const times = (this.reading.get(id) ?? 0) + 1;
    this.reading.set(id, times);
    this.fact('reading', JSON.stringify([...this.reading]));
    return times;
  }

  ends(id: string): void {
    if (this.reading.delete(id)) this.fact('reading', JSON.stringify([...this.reading]));
  }

  /** Whether what is added here will still be there next time. */
  get lasting(): boolean {
    return this.disk !== null;
  }

  /** This device cannot keep what changes now: no room left, or its storage does not answer. */
  get failing(): boolean {
    return this.unkept.size > 0;
  }

  /** Every piece, those in the bin too. */
  get every(): readonly Piece[] {
    return [...this.pieces.values()];
  }

  /** The pieces on the shelf, the one played last first. */
  get all(): readonly Piece[] {
    return this.every.filter(({ gone }) => gone === null).sort((a, b) => b.opened - a.opened);
  }

  /** The pieces in the bin, the one that goes first first. */
  get bin(): readonly Piece[] {
    return this.every.filter(({ gone }) => gone !== null).sort((a, b) => (a.gone ?? 0) - (b.gone ?? 0));
  }

  /** The pieces whose time in the bin is over. */
  get overdue(): readonly Piece[] {
    return this.every.filter(({ gone }) => gone !== null && gone < Date.now());
  }

  piece(id: string): Piece | undefined {
    return this.pieces.get(id);
  }

  pending(id: string): Pending {
    return this.waits.get(id) ?? nothingPending(id);
  }

  /** What the server has not heard yet, piece by piece. */
  get waiting(): readonly Pending[] {
    return [...this.waits.values()].filter(({ id, create }) => !create || this.pieces.get(id)?.gone === null);
  }

  hasFiles(id: string): boolean {
    return this.held.has(id) || this.loose.has(id);
  }

  async files(id: string): Promise<readonly ArrayBuffer[] | null> {
    const loose = this.loose.get(id);
    if (loose !== undefined || this.disk === null) return loose ?? null;
    const kept = await this.disk.read<Kept | undefined>(FILES, (table) => table.get(id));
    return kept?.files ?? null;
  }

  /** Fails with a DiskError when the device has no room for them. */
  async keepFiles(id: string, files: readonly ArrayBuffer[]): Promise<void> {
    if (this.disk === null) this.loose.set(id, files);
    else {
      await this.disk.write([FILES], (table) => table(FILES).put({ id, files } satisfies Kept));
      this.held.add(id);
    }
  }

  /** A piece the owner brought. */
  async add(piece: Piece, files: readonly ArrayBuffer[]): Promise<void> {
    await this.keepFiles(piece.id, files);
    this.write(piece, { ...nothingPending(piece.id), create: true }, 'owner');
  }

  /** The owner's change of a piece, made on what is known of it now. */
  change(id: string, how: (piece: Piece) => Piece): Piece | undefined {
    const before = this.pieces.get(id);
    if (before === undefined) return undefined;
    const after = how(before);
    if (after !== before) this.write(after, changed(this.pending(id), before, after), 'owner');
    return after;
  }

  /** Puts a piece into the bin, or takes it out; what was written on it stays with it. */
  bring(id: string, bin: 'in' | 'out'): void {
    const piece = this.pieces.get(id);
    if (piece === undefined) return;
    // Also for a piece that is still going up: the server hears of it once it has the piece.
    this.write({ ...piece, gone: bin === 'in' ? Date.now() + BIN_MS : null }, { ...this.pending(id), bin }, 'owner');
  }

  /** What another device changed, or what this one read off the pages; nothing for a piece that is gone meanwhile. */
  take(id: string, how: (piece: Piece) => Piece): void {
    const before = this.pieces.get(id);
    if (before !== undefined) this.put(how(before));
  }

  /** A piece as the server has it, also one that is new here. */
  put(piece: Piece): void {
    if (piece !== this.pieces.get(piece.id)) this.write(piece, this.pending(piece.id), 'others');
  }

  /** `sent` has arrived, as the piece was `then`. */
  settle(sent: Pending, then: Piece): void {
    const now = this.pieces.get(sent.id);
    if (now !== undefined) this.write(now, settled(this.pending(sent.id), now, sent, then), 'others');
  }

  /** The server lost something of a piece that this device still has: it gets it again. */
  again(id: string, lost: Lost): void {
    const piece = this.pieces.get(id);
    if (piece === undefined) return;
    // Its notes are read again whatever number they have there.
    this.write({ ...piece, revision: -1 }, owed(this.pending(id), piece, lost), 'others');
  }

  /**
   * The server has nothing left of a piece this device still shows: it was deleted elsewhere more than 30 days ago. Here
   * it lies in the bin first, and goes up again when the owner takes it out.
   */
  setAside(id: string): void {
    const piece = this.pieces.get(id);
    if (piece === undefined) return;
    this.write({ ...piece, gone: Date.now() + BIN_MS }, owed(this.pending(id), piece, 'piece'), 'others');
  }

  heardAll(at: number): void {
    this.synced = at;
    this.fact('synced', at);
  }

  /** This copy belongs to another store on the server from now on. */
  meet(shelf: string): void {
    this.shelf = shelf;
    this.fact('shelf', shelf);
  }

  /** Lets go of a piece and its files, on this device. */
  forget(id: string): void {
    this.pieces.delete(id);
    this.waits.delete(id);
    this.held.delete(id);
    this.loose.delete(id);
    this.unkept.delete(id);
    this.lastKept.delete(id);
    // What stays because the device does not answer goes at a later start.
    this.disk
      ?.write([PIECES, FILES, PENDING], (table) => {
        for (const name of [PIECES, FILES, PENDING]) table(name).delete(id);
      })
      .catch(() => undefined);
  }

  /** Keeps nothing from now on: another window has the shelf. */
  close(): void {
    this.disk = null;
  }

  /** Tries again to keep what the device did not take. */
  retry(): void {
    for (const id of [...this.unkept.keys()]) this.keep(id);
  }

  /** The page goes on with the change at once, whether or not the device can keep it. */
  private write(piece: Piece, pending: Pending, by: By): void {
    this.pieces.set(piece.id, piece);
    if (isPending(pending)) this.waits.set(piece.id, pending);
    else this.waits.delete(piece.id);
    this.retry();
    if (!this.unkept.has(piece.id)) this.keep(piece.id);
    this.onChange(piece, by);
  }

  /**
   * Keeps a piece as it is now, with what is still to be sent of it in the same step: a page that is closed in the middle
   * never keeps a change it forgot to send.
   */
  private keep(id: string): void {
    const { disk } = this;
    if (disk === null) return;
    const step = disk.write([PIECES, PENDING], (table) => {
      const piece = this.pieces.get(id);
      const pending = this.waits.get(id);
      if (piece === undefined) return;
      table(PIECES).put(piece);
      if (pending === undefined) table(PENDING).delete(id);
      else table(PENDING).put(pending);
    });
    const at = ++this.writes;
    step.then(
      () => this.kept(id, at),
      () => this.lost(id, at),
    );
  }

  // A write holds the whole piece, and one that began earlier may end later: the last one counts.

  private kept(id: string, at: number): void {
    this.lastKept.set(id, at);
    if ((this.unkept.get(id) ?? Infinity) > at) return;
    this.unkept.delete(id);
    if (!this.failing) this.onFailing();
  }

  private lost(id: string, at: number): void {
    if (!this.pieces.has(id) || this.disk === null || (this.lastKept.get(id) ?? 0) > at) return;
    const before = this.failing;
    this.unkept.set(id, at);
    if (!before) this.onFailing();
  }
}
