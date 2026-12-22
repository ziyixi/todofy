/**
 * The limited calls the private callers have in this isolate, in the order they came: an ordinary call from its
 * admission until its cost is recorded, a batch while it is submitted, with its reservation. The stateless private
 * route (engine.ts handlePrivateInference) has no shared running record, so each isolate keeps its own.
 *
 * A call counts only the holds before its own, so two admitted at once cannot both pass on the same count, and neither
 * waits for the other. No request waits for another's promise here: workerd ends a request some time after its caller
 * has gone, and then its promises never settle and its `finally` never runs. Such a call does not release its hold
 * either, so a hold stops counting at `until`, when the call it stands for is over, and a later request books its cost.
 */
import type { RequestRecord } from '@ziyixi/proto/modelrouter/inference/v1/console_pb';
import type { SpendProvider } from './budget.ts';

/** What a limited call holds: its provider, when it is over at the latest, the most it should cost and its record. */
export interface Claim {
  readonly provider: SpendProvider;
  readonly until: number;
  /** A batch's is its reservation, which counts against the month while the batch is submitted. */
  readonly most: number;
  /** The call's running record: its request, and whether it is a batch. */
  readonly trace: RequestRecord;
}

export interface Hold extends Claim {
  readonly app: string;
}

/** A call still running after `until` ends within this: its deadline aborts it, and then it records its own cost. */
const ABANDONED_AFTER_MS = 60_000;

export class PrivateHolds {
  private readonly holds = new Set<Hold>();
  /** The holds whose call has begun to record its own cost. */
  private readonly booked = new WeakSet<Hold>();

  take(app: string, claim: Claim): Hold {
    const hold: Hold = { ...claim, app };
    this.holds.add(hold);
    return hold;
  }

  release(hold: Hold): void {
    this.holds.delete(hold);
  }

  /** Whether the hold's own call may record its cost: false once abandoned() handed it out, so none counts twice. */
  book(hold: Hold): boolean {
    if (!this.holds.has(hold)) return false;
    this.booked.add(hold);
    return true;
  }

  /** A hold whose call was over ABANDONED_AFTER_MS ago without recording its cost: each once, for the caller to book. */
  abandoned(): Hold | undefined {
    const now = Date.now();
    for (const hold of this.holds) {
      if (hold.until + ABANDONED_AFTER_MS > now) continue;
      this.holds.delete(hold);
      if (!this.booked.has(hold)) return hold;
    }
    return undefined;
  }

  /** `app`'s ordinary calls that came before `own` (every one without it) and still run. */
  running(app: string, own?: Hold): number {
    return this.before(own).filter((hold) => hold.app === app && !hold.trace.batch).length;
  }

  /** The reservations of the batches before `own` still being submitted: to one provider, or by one caller. */
  reserved(of: { provider: SpendProvider } | { app: string }, own?: Hold): number {
    return this.before(own)
      .filter((hold) => hold.trace.batch && ('app' in of ? hold.app === of.app : hold.provider === of.provider))
      .reduce((sum, hold) => sum + hold.most, 0);
  }

  private before(own: Hold | undefined): Hold[] {
    const now = Date.now();
    const earlier: Hold[] = [];
    for (const hold of this.holds) {
      if (hold === own) break;
      if (hold.until > now) earlier.push(hold);
    }
    return earlier;
  }
}
