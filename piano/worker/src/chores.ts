/**
 * What the Alarm does besides the backup, a step at a time (../../docs/design.md "Chores"): it takes pieces away for good
 * 30 days after they were deleted, or after the last part came of files nobody finished sending, and their files from the
 * bucket BACKUPS once no backup there names them any more.
 */
import { deleteUnder } from '@ziyixi/worker-kit/file-parts';
import { filesPrefix } from './files.ts';
import { FILES_KEPT_MS, PURGE_MS } from './limits.ts';
import type { Store } from './store.ts';

export class Chores {
  private readonly store: Store;
  private readonly bucket: Pick<R2Bucket, 'delete' | 'list'>;
  private readonly transact: (fn: () => void) => void;

  constructor(store: Store, bucket: Chores['bucket'], transact: Chores['transact']) {
    this.store = store;
    this.bucket = bucket;
    this.transact = transact;
  }

  private purgeAt(): number {
    const first = this.store.firstToGo();
    return first === undefined ? Infinity : first.since + PURGE_MS;
  }

  /** When the next step is due (ms); Infinity when none is. */
  due(): number {
    return Math.min(this.purgeAt(), this.store.firstLeftover()?.due_at ?? Infinity);
  }

  async step(now: number): Promise<void> {
    const first = this.store.firstToGo();
    if (first !== undefined && this.purgeAt() <= now) {
      this.transact(() => {
        this.store.purge(first.id);
        this.store.leave({ prefix: filesPrefix(first.id), due_at: now + FILES_KEPT_MS });
      });
      return;
    }
    const leftover = this.store.firstLeftover();
    if (leftover === undefined || leftover.due_at > now) return;
    if (await deleteUnder(this.bucket, leftover.prefix)) this.store.dropLeftover(leftover.prefix);
  }
}
