/**
 * The named WorkerEntrypoint "MailTiers" (proto/mailsort/tiers/v1): which tier a letter got, for Mail Hero's inbox,
 * reached only through its service binding (no public route). Mail Hero names letters it already holds by sender and
 * time; MailsortState finds the decision on the same sender's mail that Gmail received just before. Nothing is stored,
 * and no letter's text leaves: a key the caller sent, a tier and whether the mail was archived.
 */
import { WorkerEntrypoint } from 'cloudflare:workers';
import type * as wire from '@ziyixi/proto/mailsort/tiers/v1/tiers_wire';
import { MAILSORT_OBJECT, type Env } from './env.ts';
import { arrivalsAfter, letterQueries } from './tier-match.ts';

export class MailTiers extends WorkerEntrypoint<Env> implements wire.MailTiersService {
  async matchTiers(input: wire.MatchTiersRequest): Promise<wire.MatchTiersResponse> {
    const letters = await letterQueries(input);
    if (letters === null) throw new Error('invalid_input' satisfies wire.ErrorCode);
    try {
      const sorter = this.env.MAILSORT.get(this.env.MAILSORT.idFromName(MAILSORT_OBJECT));
      return { matches: await sorter.matchTiers(letters) };
    } catch {
      throw new Error('unavailable' satisfies wire.ErrorCode);
    }
  }

  async countArrivals(input: wire.CountArrivalsRequest): Promise<wire.CountArrivalsResponse> {
    const after = arrivalsAfter(input);
    if (after === null) throw new Error('invalid_input' satisfies wire.ErrorCode);
    try {
      const sorter = this.env.MAILSORT.get(this.env.MAILSORT.idFromName(MAILSORT_OBJECT));
      return await sorter.countArrivals(after);
    } catch {
      throw new Error('unavailable' satisfies wire.ErrorCode);
    }
  }
}
