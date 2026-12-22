/**
 * How a summary ended, on its way into the ledger. The model is paid by now, so the core keeps the answer in its own
 * storage until D1 has it: an error of D1, its silence or a crash costs neither the answer nor one of the mail's
 * attempts. Only one mail is in work at a time, and the next one waits: what keeps D1 from storing this summary may cost
 * that one its answer as well.
 */
import { DependencyTimeout } from '@ziyixi/worker-kit/dependency';
import { retryDelay } from '../core/backoff.ts';
import type { EventState } from '../core/vocab.ts';
import { stopAtMail, transition, type EventRow, type TransitionOptions } from './ledger.ts';

const KEY = 'summary_ending';
/** What D1 says of a statement it will never take. Every other error may pass. */
const REJECTED = /D1_TYPE_ERROR|SQLITE_(?:AUTH|CONSTRAINT|ERROR|MISMATCH|RANGE|TOOBIG)/u;
const REJECTED_TRIES = 3;
/** About an hour of tries, at most eight minutes apart. */
const TRIES = 10;
const LONGEST_WAIT = 3;

export interface Ending {
  /** The mail as it was while the model worked. */
  readonly row: EventRow;
  readonly to: EventState;
  readonly options: Omit<TransitionOptions, 'now' | 'action'>;
}

interface Kept extends Ending {
  readonly tries: number;
  /** Unix seconds. */
  readonly nextAt: number;
}

/** `dropped`: the ledger has moved on, often through an earlier try that D1 did not confirm, or it refuses the summary. */
export type Written = 'stored' | 'dropped' | 'waits';

/** Why D1 failed, for the log: never its words, which may quote the statement. */
function reasonOf(error: unknown): string {
  if (error instanceof DependencyTimeout) return 'timeout';
  return /SQLITE_[A-Z]+|D1_TYPE_ERROR/u.exec(String(error))?.[0] ?? 'failed';
}

export class SummaryEnding {
  readonly #kv: DurableObjectStorage['kv'];
  /** The first wait between two tries, in seconds. */
  readonly #waitS: number;

  constructor(storage: DurableObjectStorage, waitS: number) {
    this.#kv = storage.kv;
    this.#waitS = waitS;
  }

  /** The ending D1 does not have yet. */
  get kept(): Kept | null {
    return this.#kv.get<Kept>(KEY) ?? null;
  }

  /** From here on the answer is safe: this is on disk before the first request to D1 leaves. */
  keep(ending: Ending): void {
    this.#kv.put(KEY, { ...ending, row: { ...ending.row, payload: null }, tries: 0, nextAt: 0 } satisfies Kept);
  }

  /** Tries once to write it, when its time has come. The version of the mail keeps a second write from doing anything. */
  async store(db: D1Database, now: number): Promise<Written> {
    const { kept } = this;
    if (kept === null) return 'dropped';
    if (kept.nextAt > now) return 'waits';
    const tries = kept.tries + 1;
    // Counted before it is tried: a crash is a try too.
    this.#kv.put(KEY, { ...kept, tries, nextAt: now + retryDelay(Math.min(kept.tries, LONGEST_WAIT), this.#waitS) });
    const written = await this.#write(db, now, { ...kept, tries });
    if (written !== 'waits') this.#kv.delete(KEY);
    return written;
  }

  async #write(db: D1Database, now: number, { row, to, options, tries }: Kept): Promise<Written> {
    try {
      return (await transition(db, row, to, { ...options, now })) === null ? 'dropped' : 'stored';
    } catch (error) {
      console.log(JSON.stringify({ summary: 'unstored', event_id: row.eventId, tries, error: reasonOf(error) }));
      if (tries < (REJECTED.test(String(error)) ? REJECTED_TRIES : TRIES)) return 'waits';
    }
    try {
      await stopAtMail(db, row, now, row.crashes);
      return 'dropped';
    } catch {
      return 'waits'; // D1 takes nothing at all, so it is not this summary's fault.
    }
  }
}
