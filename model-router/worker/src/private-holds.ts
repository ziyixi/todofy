/**
 * The limited calls the private callers have in this isolate, in the order they came: an ordinary call from its
 * admission until its cost is recorded, a batch while it is submitted, with its reservation. The stateless private
 * route (engine.ts handlePrivateInference) has no shared running record, so each isolate keeps its own.
 *
 * A call counts only the holds before its own, so two admitted at once cannot both pass on the same count, and neither
 * waits for the other. No request waits for another's promise here: workerd ends a request once its caller has gone,
 * and then its promises never settle and its `finally` never runs. Such a call does not release its hold either, so a
 * hold also lapses at `until`, when the call it stands for is over.
 */
import type { SpendProvider } from './budget.ts';

/** What a limited call holds: its provider, when it is over at the latest, and a reserved call's most cost. */
export interface Claim {
  readonly provider: SpendProvider;
  readonly until: number;
  readonly reservation?: number;
}

export interface Hold extends Claim {
  readonly app: string;
}

export class PrivateHolds {
  private readonly holds = new Set<Hold>();

  take(app: string, claim: Claim): Hold {
    const hold: Hold = { ...claim, app };
    this.holds.add(hold);
    return hold;
  }

  release(hold: Hold): void {
    this.holds.delete(hold);
  }

  /** `app`'s ordinary calls that came before `own` (every one without it) and still run. */
  running(app: string, own?: Hold): number {
    return this.before(own).filter((hold) => hold.app === app && hold.reservation === undefined).length;
  }

  /** The reservations of the batches before `own` still being submitted: to one provider, or by one caller. */
  reserved(of: { provider: SpendProvider } | { app: string }, own?: Hold): number {
    return this.before(own)
      .filter((hold) => ('app' in of ? hold.app === of.app : hold.provider === of.provider))
      .reduce((sum, hold) => sum + (hold.reservation ?? 0), 0);
  }

  private before(own: Hold | undefined): Hold[] {
    const now = Date.now();
    const earlier: Hold[] = [];
    for (const hold of this.holds) {
      if (hold === own) break;
      if (hold.until <= now) this.holds.delete(hold);
      else earlier.push(hold);
    }
    return earlier;
  }
}
