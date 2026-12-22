/**
 * The device's own storage. iPadOS ends the process that holds it when the app was away for long, and every later use of
 * the old connection fails: it is opened again then. A write counts once it is on the disk, not when it was asked for.
 */

/** Why the device did not keep something, in the owner's words. */
export class DiskError extends Error {}

const NAME = 'piano';
const VERSION = 1;

/** What is done to the tables, each found by its name. */
export type Work = (table: (name: string) => IDBObjectStore) => void;
type Step<T> = (all: IDBTransaction) => Promise<T>;

function done<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.addEventListener('success', () => resolve(request.result));
    request.addEventListener('error', () => reject(request.error ?? new Error('storage')));
  });
}

const failed = (error: DOMException | null): DiskError =>
  new DiskError(
    error?.name === 'QuotaExceededError'
      ? '这台设备的空间不够，腾出一些再试。'
      : '这台设备现在存不下东西，关掉应用再打开试试。',
  );

export class Disk {
  private readonly tables: readonly string[];
  private base: IDBDatabase | null = null;

  constructor(tables: readonly string[]) {
    this.tables = tables;
  }

  async open(): Promise<void> {
    const request = indexedDB.open(NAME, VERSION);
    request.addEventListener('upgradeneeded', () => {
      for (const name of this.tables) request.result.createObjectStore(name, { keyPath: 'id' });
    });
    const base = await done(request);
    const lost = (): void => {
      if (this.base === base) this.base = null;
    };
    base.addEventListener('close', lost);
    // A later release in another window changes the tables: it could not while this connection stays.
    base.addEventListener('versionchange', () => {
      base.close();
      lost();
    });
    this.base = base;
  }

  /** Starts at once when the storage is there: a page that is being put away has no later. */
  private start<T>(names: readonly string[], mode: IDBTransactionMode, work: Step<T>): Promise<T> | null {
    if (this.base === null) return null;
    let all: IDBTransaction;
    try {
      all = this.base.transaction([...names], mode);
    } catch {
      this.base = null;
      return null;
    }
    return work(all);
  }

  private async use<T>(names: readonly string[], mode: IDBTransactionMode, work: Step<T>): Promise<T> {
    const running = this.start(names, mode, work);
    if (running !== null) return running;
    try {
      await this.open();
    } catch {
      throw failed(null);
    }
    const again = this.start(names, mode, work);
    if (again === null) throw failed(null);
    return again;
  }

  read<T>(name: string, ask: (table: IDBObjectStore) => IDBRequest): Promise<T> {
    return this.use([name], 'readonly', (all) => done(ask(all.objectStore(name)) as IDBRequest<T>));
  }

  /** Everything `work` asks for in one step, or nothing of it. */
  write(names: readonly string[], work: Work): Promise<void> {
    return this.use(names, 'readwrite', (all) => {
      const kept = new Promise<void>((resolve, reject) => {
        all.addEventListener('complete', () => resolve());
        all.addEventListener('abort', () => reject(failed(all.error)));
      });
      work((name) => all.objectStore(name));
      return kept;
    });
  }
}
