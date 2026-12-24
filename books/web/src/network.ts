/**
 * What the page knows of its service: whether it answers, and whether the login has run out. The last answers the shelf
 * is drawn from are kept on this device and stand in while nothing newer comes, so that the shelf opens anywhere.
 */
import { goToLogin, loginAddress } from '@ziyixi/offline-shell';
import type { HttpCall, HttpSend } from '@ziyixi/proto/http-client';
import { wait } from './again.ts';
import { keep, kept } from './device.ts';

const CACHE = 'books-answers';
export const SHELF = '/api/v1/shelf';
/** The calls whose last answer is kept, without what they ask for: the newest answer stands in for any of them. */
const LASTING: readonly string[] = [SHELF, `${SHELF}:queryReadingDays`];

/** How long the page waits for an answer before the last one stands in: some networks take a call and give nothing. */
const PATIENCE_MS = 3000;
/** How long after a login that led back here without one the page asks for the next. */
const LOGIN_AGAIN_MS = 60_000;

/** `away`: no answer came, for want of a network or of the service; `login`: only the login stands in the way. */
export type State = 'here' | 'away' | 'login';

async function store(path: string, response: Response): Promise<void> {
  // A browser without room, or one that keeps nothing for this page, goes on as before.
  await (await caches.open(CACHE)).put(path, response);
}

async function stored(path: string): Promise<Response | undefined> {
  return 'caches' in globalThis ? caches.match(path, { cacheName: CACHE }).catch(() => undefined) : undefined;
}

/** Whether the service would answer after a login: Access sends the page there, or the service refuses it itself. */
async function loginRanOut(path: string): Promise<boolean> {
  try {
    const asked = fetch(path, { credentials: 'same-origin', cache: 'no-store', redirect: 'manual' });
    const answer = await Promise.race([asked, wait(PATIENCE_MS)]);
    return answer?.type === 'opaqueredirect' || answer?.status === 401;
  } catch {
    return false;
  }
}

/** What came of a call: the service's answer, or why there is none; `good` when it can be used. */
interface Outcome {
  readonly answer?: Response;
  readonly failure?: unknown;
  readonly good: boolean;
}

export class Network {
  state: State = 'here';
  onChange: () => void = () => undefined;
  /** Told the address whose answer came after all, when the last one already stood in for it; asked again, it is there. */
  onLate: (path: string) => void = () => undefined;
  /** The answers that came late, by the whole address. */
  private readonly late = new Map<string, Response>();
  /** Counts the calls; each address with the newest one that was answered, and the last one that changed something. */
  private calls = 0;
  private readonly answered = new Map<string, number>();
  private changed = 0;
  /** Leaves the page for the login, whose way back leads to where the page is now. */
  leave: (address: string) => void = (address) => goToLogin({ address });

  /** Goes to renew the login, unless the page has just been there; `asked` by the owner, it always goes. */
  login(asked = false): void {
    if (!asked && Date.now() - (kept<number>('login') ?? 0) < LOGIN_AGAIN_MS) return;
    keep('login', Date.now());
    this.leave(loginAddress());
  }

  private be(state: State): void {
    if (state === this.state) return;
    this.state = state;
    this.onChange();
  }

  /** Asks the service; its answer is kept, and the shelf's tells the state. */
  private async ask(send: HttpSend, call: HttpCall, path: string, turn: number): Promise<Outcome> {
    let answer: Response | undefined;
    let failure: unknown;
    try {
      const came = await send(call);
      // An answer that stops in the middle is none.
      await came.clone().arrayBuffer();
      answer = came;
    } catch (error) {
      failure = error;
    }
    if (answer === undefined || answer.status >= 500 || answer.status === 401) {
      if (path === SHELF) this.be(answer?.status === 401 || (await loginRanOut(path)) ? 'login' : 'away');
      return answer === undefined ? { failure, good: false } : { answer, good: false };
    }
    if (path === SHELF) this.be('here');
    if (turn < (this.answered.get(path) ?? 0)) return { answer, good: true };
    this.answered.set(path, turn);
    if (answer.ok && 'caches' in globalThis) void store(path, answer.clone()).catch(() => undefined);
    return { answer, good: true };
  }

  /** `send`, with a kept answer in place of none for the calls the shelf is drawn from. */
  lasting(send: HttpSend): HttpSend {
    return async (call) => {
      const path = call.url.split('?')[0] ?? '';
      const turn = ++this.calls;
      if (call.httpMethod !== 'GET') this.changed = turn;
      if (call.httpMethod !== 'GET' || !LASTING.includes(path)) return send(call);
      const late = this.late.get(call.url);
      this.late.delete(call.url);
      if (late !== undefined) return late;
      const last = await stored(path);
      const asked = this.ask(send, call, path, turn);
      const soon = await (last === undefined ? asked : Promise.race([asked, wait(PATIENCE_MS)]));
      if (soon?.good === true && soon.answer !== undefined) return soon.answer;
      if (last === undefined) {
        if (soon?.answer === undefined) throw soon?.failure;
        return soon.answer;
      }
      if (soon === undefined) {
        if (path === SHELF) this.be('away');
        void asked.then(({ good, answer }) => {
          if (!good || answer === undefined || this.answered.get(path) !== turn) return;
          // Older than a change of this page, it is asked for anew.
          if (this.changed < turn) this.late.set(call.url, answer);
          this.onLate(path);
        });
      }
      return last;
    };
  }
}

export const network = new Network();
