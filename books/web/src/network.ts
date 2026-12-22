/**
 * What the page knows of its service: whether it answers, and whether the login has run out. The last answers the shelf
 * is drawn from are kept on this device and stand in while nothing newer comes, so that the shelf opens anywhere.
 */
import { loginAddress } from '@ziyixi/offline-shell';
import type { HttpSend } from '@ziyixi/proto/http-client';
import { keep, kept } from './device.ts';

const CACHE = 'books-answers';
const SHELF = '/api/v1/shelf';
/** The calls whose last answer is kept, without what they ask for: the newest answer stands in for any of them. */
const LASTING: readonly string[] = [SHELF, `${SHELF}:queryReadingDays`];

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
    const answer = await fetch(path, { credentials: 'same-origin', cache: 'no-store', redirect: 'manual' });
    return answer.type === 'opaqueredirect' || answer.status === 401;
  } catch {
    return false;
  }
}

export class Network {
  state: State = 'here';
  onChange: () => void = () => undefined;
  /** Leaves the page for an address. */
  leave: (address: string) => void = (address) => location.assign(address);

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

  /** `send`, with a kept answer in place of none for the calls the shelf is drawn from; the shelf's own tells the state. */
  lasting(send: HttpSend): HttpSend {
    return async (call) => {
      const path = call.url.split('?')[0] ?? '';
      if (call.httpMethod !== 'GET' || !LASTING.includes(path)) return send(call);
      let answer: Response | undefined;
      let failure: unknown;
      try {
        answer = await send(call);
      } catch (error) {
        failure = error;
      }
      if (answer !== undefined && answer.status < 500 && answer.status !== 401) {
        if (answer.ok && 'caches' in globalThis) void store(path, answer.clone()).catch(() => undefined);
        if (path === SHELF) this.be('here');
        return answer;
      }
      if (path === SHELF) this.be(answer?.status === 401 || (await loginRanOut(path)) ? 'login' : 'away');
      const last = (await stored(path)) ?? answer;
      if (last === undefined) throw failure;
      return last;
    };
  }
}

export const network = new Network();
