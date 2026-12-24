/**
 * Keeps this device and the server the same. First what the owner did here goes there, then what other devices did
 * comes back, then the files that are missing here, the piece played last first; the pages of all are read after that,
 * because it needs no network. Nothing on the page waits for it.
 */
import { create as message } from '@ziyixi/proto/protobuf';
import { FieldMaskSchema } from '@ziyixi/proto/protobuf-wkt';
import { Piece_State, type Piece as WirePiece } from '@ziyixi/proto/piano/ui/v1/score_pb';
import { ApiError, errorMessage, loginOver, passing, type Api } from '../api.ts';
import { DiskError } from '../disk.ts';
import type { Piece } from '../piece.ts';
import type { Store } from '../store.ts';
import { fetchFiles, sendFiles } from './files.ts';
import { FIELDS, nothingPending, type Pending } from './pending.ts';
import {
  apart,
  carries,
  heardIn,
  idOf,
  maskOf,
  mergeFields,
  mergeNotes,
  nameOf,
  notesOf,
  notesOut,
  pieceIn,
  pieceOut,
  type NotesChange,
} from './wire.ts';

/** How it stands between this device and the server. */
export type Health = 'fresh' | 'busy' | 'offline' | 'signed-out' | 'refused';

/** What came of looking at a piece's pages on this device. */
export type Read = Pick<Piece, 'pages' | 'cover' | 'reading'>;

/** Hears the pages read so far after each, and fails when something else goes first. */
export type OnPage = (read: Piece['pages'], all: number) => Promise<void>;

export interface SyncTools {
  readonly api: Api;
  readonly signedOut: () => Promise<boolean>;
  /** Finds the systems and bars on a piece's pages, going on behind those that are `known`. */
  readonly read: (piece: Piece, files: readonly ArrayBuffer[], known: Piece['pages'], onPage: OnPage) => Promise<Read>;
  /** The number of the present way to read pages: what was read in an older way is read again. */
  readonly reading: number;
}

/** Another piece goes first, or this one is not wanted any more. */
class Later extends Error {}

/** What the server answers when a piece holds as many lines, passages or devices as it can. */
const FULL: ReadonlySet<string> = new Set(['NOTES_FULL', 'COUNTS_FULL']);

/** How often reading one page may be broken off by the app's end before the piece is left alone. */
const ATTEMPTS = 3;

/** After a change of the owner: soon, but not once for each line they write. */
const AFTER_CHANGE = 4000;
const EVERY = 5 * 60_000;
const RETRY = [20_000, 60_000, 180_000, 300_000];
/** While this device cannot keep what changes, a round sends it away and tries the storage again. */
const AGAIN = 30_000;
/** The page was put away in the middle of a round and is back: what failed says nothing of the network. */
const AT_ONCE = 1000;

export class Sync {
  health: Health = 'fresh';
  /** Why the server would not take something, in the owner's words. */
  trouble = '';
  /** How much of a piece's files has gone up, by piece. */
  readonly rising = new Map<string, number>();
  /** The piece whose files are coming down or whose pages are being read. */
  coming = '';
  /** How many pages of that piece were read, while they are. */
  progress: { readonly done: number; readonly all: number } | null = null;
  /** The piece the owner asked for while its files were not here. */
  wanted = '';
  onChange: () => void = () => undefined;
  private readonly store: Store;
  private readonly tools: SyncTools;
  private running: Promise<void> | null = null;
  private more = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private due = Infinity;
  private failed = 0;
  private filling = false;
  private over = false;
  private held = false;
  /** The pieces that did not come onto this device in this visit, and why. They are tried again when they are asked for. */
  readonly spoiled = new Map<string, string>();
  /** The pieces whose files did not come: not asked again before the next good round, or before the owner asks. */
  private readonly tried = new Set<string>();

  constructor(store: Store, tools: SyncTools) {
    this.store = store;
    this.tools = tools;
  }

  start(): void {
    addEventListener('online', () => void this.run());
    addEventListener('offline', () => this.say('offline'));
    document.addEventListener('visibilitychange', () => void this.run());
    void this.run();
  }

  /** Another window goes on from here: whatever comes now is no longer this one's to send. */
  stop(): void {
    this.over = true;
    clearTimeout(this.timer);
  }

  /** The owner changed something. */
  soon(): void {
    this.wake(AFTER_CHANGE);
  }

  /**
   * While a piece is open nothing else is read off pages, not even to the end of a book: turning must never wait. Files
   * still come, which costs the hands nothing: the network may be gone when the piece is closed.
   */
  hold(on: boolean): void {
    this.held = on;
    if (!on) void this.fill();
  }

  /** The owner wants to open a piece that is not ready here: it goes before all others. */
  ask(id: string): void {
    this.wanted = id;
    this.spoiled.delete(id);
    this.tried.delete(id);
    this.store.ends(this.countOf(id));
    void this.fill();
  }

  private wake(wait: number): void {
    if (this.over) return;
    const at = Date.now() + wait;
    if (at >= this.due) return;
    clearTimeout(this.timer);
    this.due = at;
    this.timer = setTimeout(() => void this.run(), wait);
  }

  private say(health: Health): void {
    this.health = health;
    this.onChange();
  }

  run(): Promise<void> {
    clearTimeout(this.timer);
    this.due = Infinity;
    if (this.over) return Promise.resolve();
    if (this.running !== null) {
      this.more = true;
      return this.running;
    }
    this.running = this.rounds().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async rounds(): Promise<void> {
    this.say('busy');
    this.trouble = '';
    this.store.retry();
    try {
      do {
        this.more = false;
        // A shelf from a backup is told so before anything is sent: what a piece answers then is no longer its age there.
        if (this.store.waiting.length > 0) await this.look();
        for (const { id } of this.store.waiting) await this.sendOne(id);
        await this.hear();
      } while (this.more);
      this.failed = 0;
      this.tried.clear();
      this.store.heardAll(Date.now());
      this.say(this.trouble === '' ? 'fresh' : 'refused');
      this.wake(this.store.failing ? AGAIN : EVERY);
    } catch (error) {
      const out = loginOver(error) || (passing(error) && navigator.onLine && (await this.tools.signedOut()));
      if (!out && (!passing(error) || (error instanceof ApiError && error.reason === 'RESTORE_RUNNING')))
        this.trouble = errorMessage(error);
      this.say(out ? 'signed-out' : passing(error) ? 'offline' : 'refused');
      this.wake(this.more ? AT_ONCE : (RETRY[Math.min(this.failed++, RETRY.length - 1)] ?? EVERY));
    }
    // Also without a network: reading the scores that are here needs none.
    void this.fill();
  }

  // ---- There ------------------------------------------------------------------------------------------------------

  /** Sends what is waiting of one piece. What the server will never take does not keep the others from going. */
  private async sendOne(id: string): Promise<void> {
    await this.unlessRefused(() => this.send(id));
    // Whatever was refused of it: a piece that was thrown away goes into the bin there too.
    if (this.store.pending(id).bin === 'in')
      await this.unlessRefused(() =>
        this.part(id, { bin: 'in' }, () => this.tools.api.deletePiece({ name: nameOf(id) })),
      );
  }

  private async unlessRefused(how: () => Promise<void>): Promise<void> {
    try {
      await how();
    } catch (error) {
      if (passing(error) || loginOver(error)) throw error;
      // It is not there: what the shelf says next settles whether it was deleted or lost.
      if (error instanceof ApiError && error.reason === 'NOT_FOUND') return;
      this.trouble = errorMessage(error);
    }
  }

  private async send(id: string): Promise<void> {
    const { store } = this;
    const { api } = this.tools;
    if (store.pending(id).create) await this.sendWhole(id);
    if (store.pending(id).bin === 'out')
      await this.part(id, { bin: 'out' }, () => api.undeletePiece({ name: nameOf(id) }));
    const { fields } = store.pending(id);
    if (fields.length > 0)
      await this.part(id, { fields }, (piece) =>
        api.updatePiece({ piece: pieceOut(piece), updateMask: message(FieldMaskSchema, { paths: maskOf(fields) }) }),
      );
    await this.sendNotes(id);
  }

  /** Sends a part of what is waiting, and crosses it off as it was when it went. */
  private async part(id: string, sent: Partial<Pending>, how: (piece: Piece) => Promise<WirePiece>): Promise<void> {
    const piece = this.store.piece(id);
    if (piece === undefined) return;
    const heard = heardIn(await how(piece));
    this.store.settle({ ...nothingPending(id), ...sent }, piece);
    this.store.take(id, (now) => ({ ...now, heard }));
  }

  private async sendWhole(id: string): Promise<void> {
    const files = await this.store.files(id);
    if (files === null) throw new ApiError(400, 'BAD_REQUEST', '有一份谱的文件不在这台设备上了。');
    const { api } = this.tools;
    // A place that was made earlier answers as it was made: the fields changed since are sent after it.
    await this.part(id, { create: true }, async (piece) => {
      let there = await api.createPiece({ pieceId: id, piece: pieceOut(piece) });
      if (there.state !== Piece_State.UPLOADING) return there;
      // It was put into the bin before all of it was there, and taken out again.
      if (there.deleteTime !== undefined) there = await api.undeletePiece({ name: there.name });
      try {
        await sendFiles(id, files, there.partSizeBytes, there.uploadedParts, (share) => {
          this.rising.set(id, share);
          this.onChange();
        });
        return await api.finishUpload({ name: there.name });
      } finally {
        this.rising.delete(id);
      }
    });
  }

  private async sendNotes(id: string): Promise<void> {
    const piece = this.store.piece(id);
    if (piece === undefined) return;
    for (const change of notesOut(piece, this.store.pending(id), this.store.device)) {
      if (!carries(change) || (await this.sendChange(piece, change))) continue;
      const parts = apart(change);
      if (parts.length > 1) for (const part of parts) await this.sendChange(piece, part);
    }
  }

  /** Whether the piece had room for it. What it has none for stays here, and is said. */
  private async sendChange(piece: Piece, { sent, ...change }: NotesChange): Promise<boolean> {
    const { id } = piece;
    try {
      const { previousRevision, revision } = await this.tools.api.changeNotes({ name: notesOf(id), ...change });
      this.store.settle({ ...nothingPending(id), ...sent }, piece);
      // Nobody else wrote in between, so this copy is the newest.
      this.store.take(id, (now) => (now.revision === previousRevision ? { ...now, revision } : now));
      return true;
    } catch (error) {
      if (!(error instanceof ApiError) || !FULL.has(error.reason)) throw error;
      this.trouble = errorMessage(error);
      return false;
    }
  }

  // ---- And back ---------------------------------------------------------------------------------------------------

  /** The pieces of the server's shelf, or null when it is another one and has to hear from this device first. */
  private async look(): Promise<ReadonlyMap<string, WirePiece> | null> {
    const { uid, pieces } = await this.tools.api.getShelf({ name: 'shelf' });
    const there = new Map(pieces.map((wire) => [idOf(wire), wire]));
    return uid !== this.store.shelf && this.giveBack(there, uid) ? null : there;
  }

  private async hear(): Promise<void> {
    const { store } = this;
    const there = await this.look();
    if (there === null) {
      this.more = true;
      return;
    }
    for (const wire of there.values()) await this.hearOne(wire);
    for (const { id, gone } of store.every) {
      if (there.has(id) || store.pending(id).create) continue;
      // It was deleted for good, 30 days after somebody put it into the bin.
      if (gone !== null || !store.hasFiles(id)) store.forget(id);
      else store.setAside(id);
    }
    // A piece that never went up is nowhere else.
    for (const { id } of store.overdue) if (!there.has(id)) store.forget(id);
  }

  /**
   * The server's shelf is another one than last time: new, or back from a backup. It hears what this device has before
   * anything is read from it, or what only this device still had would be overwritten. Whether there was something.
   */
  private giveBack(there: ReadonlyMap<string, WirePiece>, uid: string): boolean {
    const { store } = this;
    let some = false;
    for (const { id, heard } of store.every) {
      if (store.pending(id).create) continue;
      const wire = there.get(id);
      if (wire?.state === Piece_State.READY) store.again(id, heardIn(wire) < heard ? 'fields' : 'notes');
      else if (store.hasFiles(id)) store.again(id, 'piece');
      some = true;
    }
    store.meet(uid);
    return some;
  }

  private async hearOne(wire: WirePiece): Promise<void> {
    const { store } = this;
    const { api } = this.tools;
    const id = idOf(wire);
    const here = store.piece(id);
    const whole = wire.state === Piece_State.READY;
    if (here !== undefined && here.gone !== null && store.pending(id).create) {
      // Deleted here before this device heard that all of it had arrived, or before it had.
      const deleted = store.pending(id).bin === 'in';
      if (deleted && wire.deleteTime === undefined) await api.deletePiece({ name: wire.name });
      // Without that, another device brought back a piece that was gone for good.
      if (whole) store.settle({ ...nothingPending(id), create: true, bin: 'in', fields: deleted ? [] : FIELDS }, here);
      if (deleted) return;
    }
    if (!whole) return;
    const notes = here?.revision === wire.notesRevision ? null : await api.getNotes({ name: notesOf(id) });
    // Merged with the piece as it is now: the owner may have written on it while the answer was on its way.
    const now = store.piece(id);
    const pending = store.pending(id);
    const piece = now === undefined ? pieceIn(wire) : mergeFields(now, wire, pending);
    store.put(notes === null ? piece : mergeNotes(piece, notes, pending, store.device));
  }

  // ---- Files ------------------------------------------------------------------------------------------------------

  /** Whether a piece can be opened here: its files are here and its pages were read. */
  ready(piece: Piece): boolean {
    return piece.pages.length > 0 && this.store.hasFiles(piece.id);
  }

  private lacks(piece: Piece): boolean {
    return !this.store.hasFiles(piece.id) || piece.reading < this.tools.reading;
  }

  /** The next piece to bring here: the one that is asked for, else of those without files or, then, of all the first. */
  private next(): Piece | undefined {
    const lacking = this.store.all.filter(
      (piece) => !this.tried.has(piece.id) && !this.spoiled.has(piece.id) && this.lacks(piece),
    );
    const missing = lacking.filter(({ id }) => !this.store.hasFiles(id));
    const open = this.held ? missing : lacking;
    return open.find(({ id }) => id === this.wanted) ?? missing[0] ?? open[0];
  }

  /** Brings the files that are not here yet, one piece after the other, and reads the pages. */
  async fill(): Promise<void> {
    if (this.filling) return;
    this.filling = true;
    this.tried.clear();
    try {
      for (let piece = this.next(); piece !== undefined; piece = this.next()) {
        this.coming = piece.id;
        this.onChange();
        await this.fillOne(piece);
        this.progress = null;
      }
    } finally {
      this.filling = false;
      this.coming = '';
      this.progress = null;
      this.onChange();
    }
  }

  private async fillOne(piece: Piece): Promise<void> {
    const { id, begun } = piece;
    const { store } = this;
    const { reading } = this.tools;
    try {
      if (!store.hasFiles(id)) {
        await store.keepFiles(id, await fetchFiles(id, piece.sizes));
        if (this.next()?.id !== id) return;
      }
      if (store.begins(this.countOf(id)) > ATTEMPTS) {
        this.spoil(piece, '读这份谱时应用总是停掉，点它再试一次。');
        return;
      }
      const files = (await store.files(id)) ?? [];
      const known = begun?.reading === reading ? begun.pages : [];
      const read = await this.tools.read(piece, files, known, (pages, all) => this.afterPage(id, pages, all));
      store.take(id, ({ begun: _, ...now }) => ({ ...now, ...read }));
    } catch (error) {
      if (error instanceof ApiError) {
        // Just deleted elsewhere, or the shelf is being restored: the next round looks again. Without a network it does
        // so for every file that is missing, and what is here is read meanwhile.
        for (const other of store.all)
          if (other.id === id || (passing(error) && !store.hasFiles(other.id))) this.tried.add(other.id);
        return;
      }
      if (!(error instanceof Later))
        this.spoil(piece, error instanceof DiskError ? error.message : '这份谱没读出来，点它再试一次。');
    }
    store.ends(this.countOf(id));
  }

  private spoil(piece: Piece, why: string): void {
    this.spoiled.set(piece.id, why);
    // It opens as it was read before: nothing is missing, and there is nothing for the owner to do.
    if (this.ready(piece)) return;
    this.trouble = `“${piece.title}”没能放到这台设备上：${why}`;
    this.say('refused');
  }

  /** What the ends in the middle of a page are counted by: a release that reads anew also tries anew. */
  private countOf(id: string): string {
    return `${id} ${String(this.tools.reading)}`;
  }

  /** A reading that is broken off goes on from here, and only an end in the middle of a page counts against it. */
  private afterPage(id: string, pages: Piece['pages'], all: number): Promise<void> {
    this.progress = { done: pages.length, all };
    this.store.ends(this.countOf(id));
    this.store.take(id, (now) => ({ ...now, begun: { pages, reading: this.tools.reading } }));
    this.onChange();
    if (this.next()?.id !== id) return Promise.reject(new Later());
    this.store.begins(this.countOf(id));
    return Promise.resolve();
  }
}
