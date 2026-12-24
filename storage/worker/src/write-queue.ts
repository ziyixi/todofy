/**
 * The line Storage's writes into Dropbox wait in (README "Write queue"). Dropbox locks the whole App folder for every
 * commit and refuses commits made at the same time, so the copies that start together each morning refused each other.
 * One commit runs at a time, in the order they came. When Dropbox answers 429 the whole line waits its Retry-After; a
 * write that cannot start within WRITE_WAIT_MS is refused with the same retryable 429, before anything is committed.
 *
 * Files that wait at the same time are one commit (`GroupedCommits`): their bytes are in upload sessions already, so
 * thousands of small files do not each wait for a commit of their own.
 *
 * An application key's writes do not wait here (`observe`): they go to Dropbox at once, as before the queue, and only
 * their rate limits are read, so the line makes room for them.
 */
import { RpcError } from '@ziyixi/proto/rpc-status';
import { WriteRefused } from './errors.ts';

/**
 * The longest a write waits for its turn. With the 30 seconds Dropbox has for each request one create stays inside a
 * client's 120; a batch opens its uploads and sends its files before it waits, so it can take 135.
 */
export const WRITE_WAIT_MS = 45_000;
/** The longest one Retry-After holds the line; Dropbox asks for up to 300 seconds. */
export const MAX_PAUSE_MS = 5 * 60_000;
/** The Retry-After of a write refused because the line was long, not because Dropbox asked to wait. */
const BUSY_RETRY_SECONDS = 15;

/** Where a write goes: in the line, or straight to Dropbox (an application key's). */
export type Lane = 'queue' | 'direct';

interface Waiter {
  readonly deadline: number;
  readonly start: () => void;
  readonly refuse: (error: RpcError) => void;
}

export class WriteQueue {
  private readonly waiting: Waiter[] = [];
  private committing = false;
  private resumeAt = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;

  /** Runs `write` when its turn comes; rejects with WriteRefused, without running it, when none comes in time. */
  async run<T>(write: () => Promise<T>): Promise<T> {
    await new Promise<void>((start, refuse) => {
      this.waiting.push({ deadline: Date.now() + WRITE_WAIT_MS, start, refuse });
      this.advance();
    });
    try {
      return await this.observe(write);
    } finally {
      this.committing = false;
      this.advance();
    }
  }

  /** Refuses at once a write that could not commit in time because Dropbox asked to wait longer. */
  admit(): void {
    const now = Date.now();
    if (this.resumeAt >= now + WRITE_WAIT_MS) throw this.refusal(now);
  }

  /** Runs `write` at once; the line waits when Dropbox rate-limits it. */
  async observe<T>(write: () => Promise<T>): Promise<T> {
    try {
      return await write();
    } catch (error) {
      if (error instanceof RpcError && error.httpStatus === 429) this.pause(Number(error.headers['retry-after'] ?? 1));
      throw error;
    }
  }

  private pause(seconds: number): void {
    const until = Date.now() + Math.min(seconds * 1000, MAX_PAUSE_MS);
    if (until <= this.resumeAt) return;
    this.resumeAt = until;
    console.log(JSON.stringify({ event: 'storage_writes_paused', seconds, waiting: this.waiting.length }));
    this.advance();
  }

  /** Refuses the writes whose turn cannot come in time, starts the next one, and comes back when that may change. */
  private advance(): void {
    clearTimeout(this.timer);
    const now = Date.now();
    // Every write waits equally long, so the first in line is always the first to run out of time.
    for (let first = this.waiting[0]; first !== undefined; first = this.waiting[0]) {
      if (now < first.deadline && this.resumeAt < first.deadline) break;
      this.waiting.shift();
      first.refuse(this.refusal(now));
    }
    if (!this.committing && now >= this.resumeAt) {
      const next = this.waiting.shift();
      if (next !== undefined) {
        this.committing = true;
        next.start();
      }
    }
    const first = this.waiting[0];
    if (first === undefined) return;
    const wake = this.committing ? first.deadline : this.resumeAt;
    this.timer = setTimeout(() => {
      this.advance();
    }, wake - now);
  }

  private refusal(now: number): WriteRefused {
    const paused = Math.ceil((this.resumeAt - now) / 1000);
    const seconds = paused > 0 ? paused : BUSY_RETRY_SECONDS;
    console.log(JSON.stringify({ event: 'storage_write_refused', seconds, waiting: this.waiting.length }));
    return new WriteRefused(seconds);
  }
}

interface Group<Entry, Answer> {
  readonly entries: Entry[];
  readonly answers: Promise<readonly Answer[]>;
}

/** Commits of the line that take many entries: the entries that wait at the same time share one turn and one commit. */
export class GroupedCommits<Entry, Answer> {
  private readonly queue: WriteQueue;
  private readonly most: number;
  private readonly commit: (entries: readonly Entry[]) => Promise<readonly Answer[]>;
  /** The group whose turn has not come, which later entries join. */
  private open: Group<Entry, Answer> | null = null;

  /** `commit` stores up to `most` entries at once and answers each in its place. */
  constructor(queue: WriteQueue, most: number, commit: (entries: readonly Entry[]) => Promise<readonly Answer[]>) {
    this.queue = queue;
    this.most = most;
    this.commit = commit;
  }

  /** The answers of these entries, in their order; a commit that fails as a whole fails every entry in it. */
  async add(entries: readonly Entry[]): Promise<Answer[]> {
    let group = this.open;
    if (group === null || group.entries.length + entries.length > this.most) group = this.start();
    const first = group.entries.length;
    group.entries.push(...entries);
    return (await group.answers).slice(first, first + entries.length);
  }

  /** A new group at the end of the line. Its turn starts after this call returns, so its first entries are in it. */
  private start(): Group<Entry, Answer> {
    const entries: Entry[] = [];
    const close = (): void => {
      if (this.open?.entries === entries) this.open = null;
    };
    const answers = this.queue
      .run(() => {
        close();
        return this.commit(entries);
      })
      .finally(close);
    this.open = { entries, answers };
    return this.open;
  }
}
