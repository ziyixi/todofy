/**
 * What Home does with an open item by its error's card, without any AI, and what it gives the repair run
 * (docs/design.md §11 "The rules", §14 "Repairs"). HomeState runs `repair` after each projection:
 *
 * - An operation Home started has ended: its item waits for the condition to go, or goes to the repair run.
 * - A repair that is not reported when its lock ends is taken back; the second in a row rests for RETRY_REST_MS.
 * - What was repaired and is still there after its time (cards.ts proofMs, or the operation's own verdict) is open again.
 * - Each open item gets its handler (cards.ts handlerOf). An item behind its cause has none.
 * - A card's operation runs: a T1 operation the policy offers, at most OP_TRIES times within the recurrence window,
 *   within the policy's caps of the day, and not one the owner just undid; else the item is the repair run's. The run is
 *   recorded with the agent's connection, so the agent switch stops it like one of the repair run's (op-queue.ts
 *   agentRefusal).
 *
 * The repair run (`/ops`, woken by wake.ts) gets the items it has (`tickets`), each with a lock for the policy's time,
 * as many as the day has merges left, and reports each: merged, explained, failed, or a question for the owner.
 */
import type { AuditRef } from '../items/audit.ts';
import { handlerOf, OP_TRIES, PROOF_NOW_MS, proofMs } from '../items/cards.ts';
import { decide, type ItemEvent } from '../items/machine.ts';
import { reopenJoined } from '../items/project.ts';
import {
  conditionRecovered,
  isId,
  ITEM_STATES,
  OPEN_STATES,
  parseItemId,
  RECUR_WINDOW_MS,
  recurs,
  type AskKind,
  type Item,
  type Via,
} from '../items/schema.ts';
import type { OpsPolicy } from '../ops-policy.ts';
import { HOME_SOURCES, type SignalCard } from '../signal-cards.ts';
import { DAY_MS, HOUR_MS, MINUTE_MS } from '../time.ts';
import { agentCapHit } from './caps.ts';
import { isCommitSha, issueFixGrants, verifyMergedCommitScope, type IssuedFixGrants } from './fix-grant.ts';
import {
  GuardBase,
  isObject,
  itemRef,
  refused,
  type AuditCall,
  type ItemDetail,
  type ItemRef,
  type Outcome,
} from './gate-base.ts';
import type { LedgerRow } from './ledger.ts';
import { HOME_APP, lookupOp, OWNER_QUESTION, targetOf, type Offered } from './rules.ts';
import type { RunState } from './schema.ts';
import { isSecret, newId, newSecret, sha256 } from './tokens.ts';
import { capDayStart } from './windows.ts';

/** A failed or unreported repair is not tried again before this. */
export const RETRY_REST_MS = 24 * HOUR_MS;
/** So many handouts of one item in a row without a report rest it. */
export const UNREPORTED_MAX = 2;
/** The tickets of one ops_fix_list at most. */
export const TICKETS_MAX = 8;
/** An operation's run that has not ended yet. */
const UNFINISHED: readonly RunState[] = ['queued', 'sent', 'running'];
/** What a grant lets a repair touch: the private gate holds the guarded paths and the size (private/ops/fix_gate.py). */
const GRANT_SCOPE = ['**', 'private/**'];

/** An item the repair run takes, with its lock. */
export interface Ticket extends ItemDetail, IssuedFixGrants {
  /** Why the run has it: the operation did not help, it keeps coming back, its error has no card, or the owner said so. */
  readonly why: 'claude' | 'op_failed' | 'recurs' | 'no_card' | 'owner';
  readonly lock: { readonly lock_id: string; readonly token: string; readonly expires_at: number };
}

export interface FixReportInput {
  readonly item_id: string;
  readonly lock_id: string;
  readonly token: string;
  readonly result: 'merged' | 'explained' | 'failed' | 'ask';
  /** What was wrong and what was done, for the owner's assistant to tell. */
  readonly summary: string;
  readonly pull_request?: number;
  /** `merged`: the commit on main. */
  readonly commit?: string;
  /** `explained`: why no change is needed (machine.ts EXPLAINED_REASONS), and for how many days. */
  readonly reason?: string;
  readonly days?: number;
  /** `ask`: what only the owner can give (schema.ts ASK_KINDS), and the question or the smallest step. */
  readonly ask?: AskKind;
  readonly step?: string;
}

function whyOf({ item, card, runs }: ItemDetail, now: number): Ticket['why'] {
  if (item.code === OWNER_QUESTION) return 'owner';
  if (card === null) return 'no_card';
  if (recurs(item, now)) return 'recurs';
  if (ownerWants(item)) return 'owner';
  return runs.some((run) => run.at >= item.opened_at) ? 'op_failed' : 'claude';
}

/** Whether the owner said something of the item for a repair run: a note, or the answer to its question. */
const ownerWants = (item: Item): boolean => item.owner_note !== null || item.report?.answer !== undefined;

/** Whether the item keeps coming back and no run said why yet. */
const unexplained = (item: Item, now: number): boolean => recurs(item, now) && item.report === null;

const HOME_REF = (): AuditRef => ({ via: 'home', request_id: newId('h') });

export abstract class GuardRepair extends GuardBase {
  /**
   * The rules at `now`, on the items the projection just wrote, each in a transaction of its own: one that throws holds
   * up no other. Answers whether none did.
   */
  repair(now: number): boolean {
    const failed = (items: readonly Item[], rule: (item: Item) => void): number =>
      items.filter((item) => {
        try {
          this.storage.transactionSync(() => {
            rule(item);
          });
          return false;
        } catch {
          return true;
        }
      }).length;
    const settled = failed(this.items(), (item) => {
      this.settle(item, now);
    });
    const assigned = failed(this.items(ITEM_STATES), (item) => {
      this.assign(item, now);
    });
    return settled + assigned === 0;
  }

  // ---- what ended ------------------------------------------------------------------------------------------

  private settle(item: Item, now: number): void {
    const event =
      item.state === 'in_progress'
        ? this.ended(item, now)
        : item.state === 'fixed_pending_verify'
          ? this.verified(item, now)
          : null;
    if (event !== null) this.inbox.systemStep(item, event, HOME_REF(), now);
  }

  /** How the operation or the repair that holds `item` ended; null while it goes on. */
  private ended(item: Item, now: number): ItemEvent | null {
    const run = item.handler === 'home' ? this.opRun(item) : null;
    if (run !== null) {
      if (run.state === 'succeeded') return { kind: 'op_done' };
      return run.state === 'failed' || run.state === 'refused' || run.state === 'lost' ? { kind: 'op_failed' } : null;
    }
    const lock = this.leases.lock(item.number);
    if (lock !== null && lock.expires_at > now) return null;
    const rests = this.unreported(item, now) >= UNREPORTED_MAX;
    return { kind: 'lapsed', retry_at: rests ? now + RETRY_REST_MS : null };
  }

  /** The item's newest operation since it opened: the one Home started while the item is Home's. */
  private opRun(item: Item): LedgerRow | null {
    const run = this.ledger.runsOf(item.number, 1)[0];
    return run !== undefined && run.at >= item.opened_at ? run : null;
  }

  /**
   * `verify_failed` for a repaired item whose condition is still there after the time its repair had, or went away
   * without anybody having looked why it keeps coming back; `recovered` for an owner's question that was done, which has
   * no condition to wait for; null otherwise.
   */
  private verified(item: Item, now: number): ItemEvent | null {
    if (item.code === OWNER_QUESTION) return { kind: 'recovered' };
    if (!item.active) return conditionRecovered(item) && unexplained(item, now) ? { kind: 'verify_failed' } : null;
    const run = item.handler === 'home' ? this.opRun(item) : null;
    const late = now - item.state_at >= proofMs(this.cardOf(item));
    if (run !== null) {
      const verdict = this.verdict(run, item);
      return verdict === 'failed' || verdict === 'run_failed' || (late && now - item.state_at >= PROOF_NOW_MS)
        ? { kind: 'verify_failed' }
        : null;
    }
    return late ? { kind: 'verify_failed' } : null;
  }

  // ---- who has it ------------------------------------------------------------------------------------------

  /**
   * The item's handler, and its card's operation started; its cause is as the projection before this found it. Who holds
   * a repair that began keeps it to its end, also when a cause appears meanwhile.
   */
  protected assign(item: Item, now: number): void {
    const card = this.cardOf(item);
    const open = OPEN_STATES.includes(item.state);
    const cause = open ? item.cause : null;
    const op = open && item.state === 'new' ? this.readyOp(card, item, now) : null;
    const waits = cause === null ? handlerOf(card, item, op !== null, now) : null;
    const handler = !open ? null : item.state === 'new' ? waits : item.handler;
    let current = item;
    if (cause !== item.cause || handler !== item.handler) current = this.inbox.update(item, { cause, handler });
    if (handler === 'home' && op !== null && item.state === 'new') this.start(current, op, now);
  }

  /**
   * The card's operation when it may still run for `item` now: offered as a T1, not undone by the owner within the
   * opposite-operation hours, within its tries and the day's caps. A card of Home's own sources, or whose `op_app` is
   * Home, names one of Home's operations.
   */
  private readyOp(card: SignalCard | undefined, item: Item, now: number): Offered | null {
    const policy = this.validPolicy();
    if (policy === null || card?.op === undefined || !item.active) return null;
    const from = card.op_app ?? card.source;
    const app = HOME_SOURCES.includes(from) ? HOME_APP : from;
    const found = lookupOp(policy, this.registry, app, card.op);
    if (!found.ok || found.op.policy.tier !== 'T1') return null;
    const target = targetOf(found.op.def, item);
    if (target === undefined) return null;
    const undone = now - policy.policy.opposite_op_block_hours * HOUR_MS;
    if (this.ledger.reversedAt(app, card.op, target, undone) !== null) return null;
    const tries = this.ledger.runsOf(item.number, OP_TRIES).filter((run) => run.at > now - RECUR_WINDOW_MS);
    if (tries.length >= OP_TRIES) return null;
    const counts = this.ledger.counts(capDayStart(policy.policy, now), found.op.policy.app, found.op.policy.op);
    return agentCapHit(policy, counts, found.op.policy) ? null : found.op;
  }

  private start(item: Item, op: Offered, now: number): void {
    if (this.switches.effective('agent_mode', this.state()) !== 'allow_t1') return;
    // One a release before the cards started for it goes first (items/move.ts started the item anew).
    if (this.ledger.runsOf(item.number, 1).some((run) => UNFINISHED.includes(run.state))) return;
    const ref: AuditRef = { via: 'ops', request_id: newId('h') };
    const moved = this.inbox.systemStep(item, { kind: 'run_op' }, ref, now);
    if (!moved.ok) return;
    const target = targetOf(op.def, item) ?? null;
    const until = op.def.until_max_hours === null ? null : now + op.def.until_max_hours * HOUR_MS;
    const run = this.ledger.record({
      run_id: newId('op'),
      at: now,
      via: 'ops',
      lease_id: null,
      request_id: ref.request_id ?? null,
      item: item.number,
      kind: 'run',
      app: op.policy.app,
      op: op.policy.op,
      tier: op.policy.tier,
      undo: op.def.undo,
      target,
      until,
      params: {},
      undo_of: null,
      baseline: item.evidence.metrics,
    });
    this.audit({ ref, item: item.number, op: op.policy.op, now }, { app: item.app }, 'queued');
    this.expect(moved.item, op, { until: until ?? now + PROOF_NOW_MS, runId: run.run_id }, now);
  }

  // ---- /ops: the repair run ---------------------------------------------------------------------------------

  /**
   * The items a repair run could take at `now`: what is missing now first, then the longest open. One whose condition
   * went away needs no repair any more, unless it keeps coming back or the owner said something of it.
   */
  private waiting(now: number): Item[] {
    const locked = this.leases.locked(now);
    const lost = (item: Item): number => (this.cardOf(item)?.loss === 'now' ? 0 : 1);
    return this.items(['new'])
      .filter(
        (item) =>
          item.handler === 'claude' &&
          item.cause === null &&
          (!conditionRecovered(item) || recurs(item, now) || ownerWants(item)) &&
          (item.retry_at === null || item.retry_at <= now) &&
          !locked.has(item.number),
      )
      .sort((a, b) => lost(a) - lost(b) || a.opened_at - b.opened_at || a.number - b.number);
  }

  /**
   * How many of them ops_fix_list would hand out now, what Home wakes a run for (wake.ts); null while no run may start:
   * the agent may not act, or another run holds an item.
   */
  repairsWaiting(now: number): number | null {
    const policy = this.validPolicy();
    if (policy === null || this.switches.effective('agent_mode', this.state()) !== 'allow_t1') return null;
    if (this.leases.locked(now).size > 0) return null;
    return Math.min(this.mergesLeft(policy, now), this.waiting(now).length);
  }

  /** ops_fix_list: the waiting items, each `in_progress` and locked; `more` when others wait for this run's next call. */
  async fixList(via: Via, now: number): Promise<Outcome<{ tickets: Ticket[]; more: boolean }>> {
    if (via !== 'ops') return refused('connection_not_allowed');
    const secrets = await Promise.all(
      Array.from({ length: TICKETS_MAX }, async () => {
        const token = newSecret();
        return { token, hash: await sha256(token), lock_id: newId('f') };
      }),
    );
    const outcome = this.storage.transactionSync((): Outcome<{ tickets: Ticket[]; more: boolean }> => {
      const call: AuditCall = {
        ref: { via, lease_id: secrets[0]?.lock_id ?? newId('f') },
        item: null,
        op: 'fix_list',
        now,
      };
      const policy = this.validPolicy();
      if (policy === null) return this.refuse(call, 'agent_off');
      const mode = this.switches.effective('agent_mode', this.state());
      if (mode !== 'allow_t1') return this.refuse(call, mode === 'off' ? 'agent_off' : 'agent_read_only');
      this.wake.seen(now);
      const waiting = this.waiting(now);
      const take = waiting.slice(0, Math.min(TICKETS_MAX, this.mergesLeft(policy, now)));
      const tickets = take.flatMap((item, index) => {
        const secret = secrets[index];
        return secret === undefined ? [] : this.handOut(policy, item, secret, now);
      });
      return { ok: true, tickets, more: waiting.length > tickets.length };
    });
    if (!outcome.ok || this.fixGrantKey === undefined) return outcome;
    const tickets = await Promise.all(
      outcome.tickets.map(async (ticket) => ({ ...ticket, ...(await this.grants(ticket, now)) })),
    );
    return { ...outcome, tickets };
  }

  private grants({ item, lock }: Ticket, now: number): Promise<IssuedFixGrants> {
    return issueFixGrants(this.fixGrantKey, {
      itemId: item.id,
      planId: lock.lock_id,
      fingerprint: lock.lock_id,
      scope: GRANT_SCOPE,
      now,
      lockExpiresAt: lock.expires_at,
    });
  }

  private handOut(
    policy: OpsPolicy,
    item: Item,
    secret: { readonly token: string; readonly hash: string; readonly lock_id: string },
    now: number,
  ): Ticket[] {
    const ref: AuditRef = { via: 'ops', lease_id: secret.lock_id };
    const moved = this.inbox.step(item, { kind: 'take' }, ref, now);
    if (!moved.ok) return [];
    const until = now + policy.policy.fix_run.item_lock_max_minutes * MINUTE_MS;
    this.leases.takeLock(item.number, secret, now, until);
    this.audit({ ref, item: item.number, op: 'fix_lock', now }, { until }, 'ok');
    const detail = this.itemDetail(item.id);
    if (!detail.ok) return [];
    const lock = { lock_id: secret.lock_id, token: secret.token, expires_at: until };
    return [{ ...detail, why: whyOf(detail, now), lock }];
  }

  /**
   * The day's merges left: every handout of the cap day takes one, reported or not (a merge may have landed without
   * its report), but one that ended without a merge; so do an earlier handout that still holds or merged today.
   */
  private mergesLeft(policy: OpsPolicy, now: number): number {
    const day = capDayStart(policy.policy, now);
    const used =
      this.readRows<{ n: number }>(
        `SELECT
        (SELECT count(*) FROM ops_audit l WHERE l.op = 'fix_lock' AND l.result = 'ok' AND l.at >= ? AND NOT EXISTS (SELECT 1 FROM ops_audit f
          WHERE f.item = l.item AND f.lease_id = l.lease_id AND f.op IN ('fix_failed','fix_explained','ask') AND f.result = 'ok'))
      + (SELECT count(*) FROM ops_audit m WHERE m.op = 'fix_merged' AND m.result = 'ok' AND m.at >= ? AND NOT EXISTS (SELECT 1 FROM ops_audit l
          WHERE l.item = m.item AND l.lease_id = m.lease_id AND l.op = 'fix_lock' AND l.result = 'ok' AND l.at >= ?))
      + (SELECT count(*) FROM ops_fix_locks WHERE expires_at > ? AND taken_at < ?) AS n`,
        day,
        day,
        day,
        now,
        day,
      )[0]?.n ?? 0;
    return Math.max(0, policy.policy.fix_run.merges_per_day - used);
  }

  /** The handouts of `item` that ended without a report: since it opened, last rested, and last was reported on. */
  private unreported(item: Item, now: number): number {
    return (
      this.readRows<{ n: number }>(
        `SELECT count(*) AS n FROM ops_audit l WHERE l.item = ?1 AND l.op = 'fix_lock' AND l.result = 'ok' AND l.at >= max(?2,
          coalesce((SELECT max(r.at) FROM ops_audit r WHERE r.item = ?1 AND r.result = 'ok' AND r.op IN ('fix_merged','fix_failed','fix_explained','ask')), 0))
        AND NOT EXISTS (SELECT 1 FROM ops_fix_locks k WHERE k.item = l.item AND k.lock_id = l.lease_id AND k.expires_at > ?3)`,
        item.number,
        Math.max(item.opened_at, (item.retry_at ?? 0) - RETRY_REST_MS),
        now,
      )[0]?.n ?? 0
    );
  }

  /**
   * ops_fix_report: how the repair of the item ended, with the lock of its last handout, whatever the agent switch says
   * now. A lock that ran out still reports while no newer handout was taken: what was merged was merged. One from
   * before the item opened again does not: its repair was for the last time. A refused report changes nothing.
   */
  async fixReport(via: Via, input: FixReportInput, now: number): Promise<Outcome<{ item: ItemRef }>> {
    if (via !== 'ops') return refused('connection_not_allowed');
    if (!isObject(input)) return refused('invalid_input');
    const number = parseItemId(input.item_id);
    if (number === null || !isId(input.lock_id) || !isSecret(input.token)) return refused('invalid_input');
    const hash = await sha256(input.token);
    const outcome = this.storage.transactionSync((): Outcome<{ item: ItemRef }> => {
      const ref: AuditRef = { via, lease_id: input.lock_id };
      const call: AuditCall = { ref, item: number, op: 'fix_report', now };
      const lock = this.leases.lastHandout(number, input.lock_id, hash);
      let item = this.inbox.get(number);
      if (lock === null || (item !== null && lock.taken_at < item.opened_at)) return this.refuse(call, 'lock_invalid');
      this.wake.seen(now);
      if (item === null) return this.refuse(call, 'item_not_found');
      const event = this.reported(input, now);
      if (event === null) return this.refuse(call, 'invalid_input');
      if (item.state === 'new' && (item.handler === 'claude' || item.cause !== null)) {
        // Its lock ran out before the report came, and Home took it back (or put it behind its cause meanwhile): the run
        // takes it again, for a report it accepts.
        const dry = decide({ ...item, state: 'in_progress' }, event, 'agent', now, this.inbox.policy());
        if (!dry.ok) return this.refuse(call, dry.code);
        const again = this.inbox.step(item, { kind: 'take' }, ref, now);
        if (!again.ok) return refused(again.code);
        item = again.item;
      }
      const moved = this.inbox.step(item, event, ref, now);
      if (!moved.ok) return refused(moved.code);
      this.leases.release(number);
      // An explanation covers what the run was handed: a job that failed since opens the item again.
      const left = input.result === 'explained' ? reopenJoined(this.inbox, moved.item, lock.taken_at, now) : moved.item;
      this.assign(left, now);
      return { ok: true, item: itemRef(left) };
    });
    if (outcome.ok && input.result === 'merged' && input.commit !== undefined)
      await this.auditMerged({ via, lease_id: input.lock_id }, number, input.commit, now);
    return outcome;
  }

  private reported(input: FixReportInput, now: number): ItemEvent | null {
    const told = {
      summary: input.summary,
      ...(input.pull_request === undefined ? {} : { pull_request: input.pull_request }),
    };
    switch (input.result) {
      case 'merged':
        return !isCommitSha(input.commit) || input.pull_request === undefined
          ? null
          : { kind: 'fix_merged', commit: input.commit, summary: input.summary, pull_request: input.pull_request };
      case 'explained':
        return { kind: 'fix_explained', reason: input.reason ?? '', until: now + (input.days ?? 0) * DAY_MS, ...told };
      case 'failed':
        return { kind: 'fix_failed', retry_at: now + RETRY_REST_MS, ...told };
      case 'ask':
        return input.ask === undefined || input.step === undefined
          ? null
          : { kind: 'ask', ask: input.ask, step: input.step, ...told };
      default:
        return null;
    }
  }

  /** Whether the merged commit kept off the guarded paths, as GitHub shows it: recorded when it did not. */
  private async auditMerged(ref: AuditRef, item: number, commit: string, now: number): Promise<void> {
    const policy = this.validPolicy();
    if (this.mergedScopeEnv === undefined || policy === null) return;
    const guarded = policy.policy.home_only.guarded_paths;
    const result = await verifyMergedCommitScope(this.mergedScopeEnv, commit, GRANT_SCOPE, guarded, this.scopeFetch);
    if (result.status !== 'violation') return;
    this.audit({ ref, item, op: 'fix_scope_violation', now }, { guarded: result.guarded }, 'violation');
  }

  /** `/ops`'s ops_item_get. */
  agentItem(via: Via, itemId: string): Outcome<ItemDetail> {
    return via === 'ops' ? this.itemDetail(itemId) : refused('connection_not_allowed');
  }

  /**
   * Whether Home may close `item` once its condition stayed away: not while a repair holds it, nor an error that keeps
   * coming back before a run looked for its root cause.
   */
  closable(item: Item, now: number): boolean {
    if (!conditionRecovered(item) || item.state === 'in_progress') return false;
    return !unexplained(item, now);
  }
}
