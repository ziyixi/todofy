/**
 * Home starts the Claude repair run itself (docs/design.md §14, "Waking a fix run"): one POST to the owner's scheduled
 * task, whose id the private policy names (`fix_run.wake_task`) and whose token is the optional secret
 * REPAIR_WAKE_TOKEN. The token can start that one task and nothing else.
 *
 * - When: a repair waits that ops_fix_list would hand out now (gate-round.ts repairsWaiting: the agent may act, so
 *   Home's agent switch stops the wakes too, the day's merges are not used up, and no other run holds an approval). A
 *   new task or token is also tried once with nothing waiting, so a broken one shows before it is needed.
 * - How often: one run at a time. A wake nobody answered within WAKE_ANSWER_MS is sent once more, then rests for
 *   WAKE_REST_MS; at most WAKES_PER_DAY in the policy's cap day. A run answers by calling ops_fix_list, which a wake
 *   allows outside the policy's window for WAKE_OPEN_MS. The run takes everything that waits, so the next wake keeps
 *   WAKE_QUIET_MS from the run's last call.
 * - What it sends: a fixed text. No item, no app, no plan leaves Home this way, and the answer's text is not read.
 * - The endpoint has no idempotency key: the state is written before the POST, so a lost answer or a restarted Home
 *   counts as a wake and never becomes a second one at once.
 *
 * HomeState sends from its Alarm only (state.ts), never inside a caller's request.
 */
import { recordAudit } from '../items/audit.ts';
import type { ItemStorage } from '../items/store.ts';
import type { PolicyState } from '../ops-policy.ts';
import { HOUR_MS, MINUTE_MS } from '../time.ts';
import type { DocStore } from './switches.ts';
import { newId, sha256 } from './tokens.ts';
import { capDayStart } from './windows.ts';

/** The wakes' `state` document; a restored store starts without it (restore.ts). */
export const WAKE_KEY = 'repair_wake';
export const WAKES_PER_DAY = 6;
/** Sends of one wake: the first, and one more when no run answered it. */
export const WAKE_SENDS = 2;
export const WAKE_ANSWER_MS = 15 * MINUTE_MS;
export const WAKE_REST_MS = 2 * HOUR_MS;
export const WAKE_OPEN_MS = 4 * HOUR_MS;
export const WAKE_QUIET_MS = 10 * MINUTE_MS;
export const WAKE_TIMEOUT_MS = 10_000;

const ORIGIN = 'https://api.anthropic.com';
const TOKEN = /^[A-Za-z0-9_-]{20,512}$/;
/** What the run reads beside its own prompt, which decides everything (private/ops/prompts/fix-run.md). */
const TEXT = 'home_wake: Home has work for the repair run, or tries a new key.';

/** The last wake, and the day's count. */
interface WakeDoc {
  /** The cap day `count` belongs to (its start), and the sends in it. */
  readonly day: number;
  readonly count: number;
  /** The last send: its instant and how many of this wake there were; `answered` once a run called. */
  readonly sent_at: number | null;
  readonly sends: number;
  readonly answered: boolean;
  /** The last send was refused: no run came of it, so none can answer it. */
  readonly refused: boolean;
  /** Until when ops_fix_list answers outside its window; null after a send that surely started nothing. */
  readonly open_until: number | null;
  /** A run's last call. */
  readonly seen_at: number | null;
  /** The task and token that were tried (their hash, cut), whether a run came or not. */
  readonly tried: string | null;
}

const NO_WAKE: WakeDoc = {
  day: 0,
  count: 0,
  sent_at: null,
  sends: 0,
  answered: false,
  refused: false,
  open_until: null,
  seen_at: null,
  tried: null,
};

export type WakeFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface WakeDeps {
  readonly storage: ItemStorage;
  readonly docs: DocStore;
  readonly policy: () => PolicyState;
  /** REPAIR_WAKE_TOKEN; unset (or not a token): Home wakes nobody and the policy's windows stand alone. */
  readonly token: string | undefined;
  /** The repairs a run could take now; null while none may start (gate-round.ts repairsWaiting). */
  readonly waiting: (now: number) => number | null;
  readonly fetcher?: WakeFetch;
}

/** What the guardrails tell and ask of the wakes (gate-round.ts fixList, fixReport). */
export interface FixWake {
  open(now: number): boolean;
  seen(now: number): void;
}

export class RepairWake implements FixWake {
  private readonly deps: WakeDeps;
  /** The configured task and token's cut hash, once prepare() computed it, and what it was computed of. */
  private key: { readonly task: string; readonly hash: string } | null = null;

  constructor(deps: WakeDeps) {
    this.deps = deps;
  }

  /** Computes what due() compares a tried key with; before every use of due() that may arm the Alarm. */
  async prepare(): Promise<void> {
    const task = this.task();
    const { token } = this.deps;
    if (task === null || token === undefined || this.key?.task === task) return;
    this.key = { task, hash: (await sha256(`${task}:${token}`)).slice(0, 16) };
  }

  /** When the next wake is due: now, later, or never (Infinity) while nothing asks for one. */
  due(now: number): number {
    const policy = this.deps.policy().policy;
    const task = this.task();
    if (policy === null || task === null) return Infinity;
    const doc = this.stored();
    if (this.sentToday(doc, capDayStart(policy.policy, now)) >= WAKES_PER_DAY) return Infinity;
    const untried = this.key?.task === task && doc.tried !== this.key.hash;
    const waiting = this.deps.waiting(now);
    if (waiting === null || (waiting === 0 && !untried)) return Infinity;
    const after = doc.sent_at === null || doc.answered ? 0 : doc.sent_at + this.pause(doc);
    return Math.max(now, after, doc.seen_at === null ? 0 : doc.seen_at + WAKE_QUIET_MS);
  }

  /**
   * Sends the wake that is due; null when none is. The outcome's code: `ok`, `uncertain` (no clear answer, so a run may
   * have started) or a refusal's `wake_http_<status>`, which started nothing and is not one of the day's wakes.
   */
  async step(now: number): Promise<{ readonly code: string } | null> {
    await this.prepare();
    const policy = this.deps.policy().policy;
    const task = this.task();
    if (policy === null || task === null || this.due(now) > now) return null;
    const day = capDayStart(policy.policy, now);
    const before = this.stored();
    const again = before.sent_at !== null && !before.answered && before.sends < WAKE_SENDS;
    const sends = again ? before.sends + 1 : 1;
    const sent: WakeDoc = {
      day,
      count: this.sentToday(before, day) + 1,
      sent_at: now,
      sends,
      answered: false,
      refused: false,
      open_until: now + WAKE_OPEN_MS,
      seen_at: before.seen_at,
      // Tried after the second send without an answer: a wrong key is not tried again by itself.
      tried: sends >= WAKE_SENDS ? (this.key?.hash ?? before.tried) : before.tried,
    };
    this.deps.docs.putDoc(WAKE_KEY, sent, now);
    const code = await this.send(task);
    this.deps.storage.transactionSync(() => {
      if (code !== 'ok' && code !== 'uncertain')
        this.deps.docs.putDoc(
          WAKE_KEY,
          { ...sent, count: sent.count - 1, refused: true, open_until: before.open_until },
          now,
        );
      this.audit('wake', { sends }, code, now);
    });
    return { code };
  }

  /** Whether a wake lets ops_fix_list answer outside the policy's window at `now`. */
  open(now: number): boolean {
    const until = this.stored().open_until;
    return until !== null && now < until;
  }

  /** A run called (ops_fix_list or ops_fix_report); in the caller's transaction. Answers the wake that was out. */
  seen(now: number): void {
    if (this.task() === null) return;
    const doc = this.stored();
    const answers = !doc.answered && !doc.refused && this.open(now);
    const answer = answers ? { answered: true, tried: this.key?.hash ?? doc.tried } : {};
    this.deps.docs.putDoc(WAKE_KEY, { ...doc, seen_at: now, ...answer }, now);
    if (answers) this.audit('wake_answered', {}, 'ok', now);
  }

  /** The task to start, or null while waking is not set up: no valid policy, no task in it, or no token. */
  private task(): string | null {
    const { token } = this.deps;
    if (token === undefined || !TOKEN.test(token)) return null;
    return this.deps.policy().policy?.policy.fix_run.wake_task ?? null;
  }

  private stored(): WakeDoc {
    return (this.deps.docs.doc(WAKE_KEY) as WakeDoc | null) ?? NO_WAKE;
  }

  private sentToday(doc: WakeDoc, day: number): number {
    return doc.day === day ? doc.count : 0;
  }

  private pause(doc: WakeDoc): number {
    return doc.sends < WAKE_SENDS ? WAKE_ANSWER_MS : WAKE_REST_MS;
  }

  private async send(task: string): Promise<string> {
    const fetcher = this.deps.fetcher ?? ((url, init) => globalThis.fetch(url, init));
    let response: Response;
    try {
      response = await fetcher(`${ORIGIN}/v1/claude_code/routines/${task}/fire`, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          authorization: `Bearer ${this.deps.token ?? ''}`,
          'anthropic-version': '2023-06-01',
          'anthropic-beta': 'experimental-cc-routine-2026-04-01',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ text: TEXT }),
        signal: AbortSignal.timeout(WAKE_TIMEOUT_MS),
      });
    } catch {
      return 'uncertain';
    }
    // Never read: the session's link and an error's text stay out of Home.
    await response.body?.cancel();
    if (response.ok) return 'ok';
    // Only a 4xx says for sure that nothing started.
    return response.status >= 400 && response.status < 500 ? `wake_http_${String(response.status)}` : 'uncertain';
  }

  private audit(op: string, params: Readonly<Record<string, number>>, result: string, now: number): void {
    recordAudit(this.deps.storage.sql, {
      at: now,
      ref: { via: 'home', request_id: newId('w') },
      item: null,
      op,
      params,
      result,
      verify: null,
    });
  }
}
