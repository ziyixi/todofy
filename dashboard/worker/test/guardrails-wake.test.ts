/**
 * Home's wakes of the repair run (src/guardrails/wake.ts, docs/design.md §14 "Waking a repair run") with the guardrails
 * on HomeState's real schema in node:sqlite: what makes one due, the POST and nothing private in it, the second send and
 * the rest after it, the day's bound, one run at a time, the wake right after the owner's answer, what stops them, and
 * the error Home shows when nobody comes.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { REPAIR_UNANSWERED_CODE } from '../src/guardrails/conditions.ts';
import {
  RepairWake,
  WAKE_ANSWER_MS,
  WAKE_COUNTS_MS,
  WAKE_KEY,
  WAKE_QUIET_MS,
  WAKE_REST_MS,
  WAKES_PER_DAY,
} from '../src/guardrails/wake.ts';
import { closeStores } from './backup-fixture.ts';
import { audit, DAY, harness, HOUR, MINUTE, newItem, NOW, setSwitches, type Harness } from './guardrails-fixture.ts';
import {
  ASK,
  code,
  conditions,
  decide,
  EXPLAINED,
  FAILED,
  itemOf,
  MERGED,
  opened,
  policyOf,
  report,
  tick,
  ticket,
  tickets,
} from './guardrails-steps.ts';
import { at, type JsonObject } from './ops-policy-fixture.ts';

const TASK = 'trig_0Synthetic0Repair0Task';
const TOKEN = 'synthetic-wake-token_000000000000';
/** The fixture's lock time. */
const LOCK = 95 * MINUTE;

afterEach(closeStores);

interface Sent {
  readonly url: string;
  readonly init: RequestInit;
}

/** The policy names the task to start, and allows `merges` a day. */
const policy =
  (merges = 9, task: string | null = TASK) =>
  (value: JsonObject) => {
    const fixRun = at(policyOf(value), 'fix_run');
    fixRun.merges_per_day = merges;
    if (task === null) delete fixRun.wake_task;
    else fixRun.wake_task = task;
  };

const started = (): Promise<Response> => Promise.resolve(new Response('{"type":"routine_fire"}'));
const answers = (status: number) => (): Promise<Response> => Promise.resolve(new Response('no', { status }));

interface Options {
  readonly edit?: (value: JsonObject) => void;
  readonly token?: string;
  /** Whether the key had its own try already, answered long before the test. */
  readonly tried?: boolean;
}

/** A harness whose wakes `answer` answers (default: a run started). */
async function woken(
  answer: () => Promise<Response> = started,
  { edit = policy(), token = TOKEN, tried = true }: Options = {},
): Promise<{ h: Harness; sent: Sent[] }> {
  const sent: Sent[] = [];
  let next = tried ? started : answer;
  const h = await harness(edit, undefined, {
    wakeToken: token,
    wakeFetch: (url, init) => {
      // Written before the call: a Home that restarts here must not send it again at once.
      expect(h.docs.doc(WAKE_KEY)).toMatchObject({
        sent_at: expect.any(Number) as number,
        answered: false,
        refused: false,
      });
      sent.push({ url, init });
      return next();
    },
  });
  setSwitches(h, 'allow_t1', 'allow');
  if (tried) {
    const early = NOW - 5 * DAY;
    await h.wake.step(early);
    if (code(await h.guard.fixList('ops', early + MINUTE)) !== 'ok') throw new Error('synthetic wake not answered');
    sent.length = 0;
    next = answer;
  }
  return { h, sent };
}

const wakes = (h: Harness) =>
  audit(h)
    .filter((row) => row.op.startsWith('wake'))
    .map((row) => [row.op, row.result]);

/** Every instant from `from` to `to` at which Home's Alarm, looking each minute, sent a wake. */
async function sends(h: Harness, from: number, to: number): Promise<number[]> {
  const at: number[] = [];
  for (let now = from; now < to; now += MINUTE)
    if (h.wake.due(now) <= now && (await h.wake.step(now)) !== null) at.push(now);
  return at;
}

describe('what wakes a run', () => {
  it('is an item of the repair run’s, at once, with one POST that names nothing of it', async () => {
    const { h, sent } = await woken();
    expect(h.wake.due(NOW)).toBe(Infinity);
    expect(await h.wake.step(NOW)).toBeNull();
    // Neither Home's own operation nor the owner's step is the run's.
    tick(h, NOW, ['synthetic_late', 'synthetic_login']);
    expect(h.wake.due(NOW)).toBe(Infinity);
    opened(h, 'synthetic_slow');
    expect(h.wake.due(NOW)).toBe(NOW);
    expect(await h.wake.step(NOW)).toEqual({ code: 'ok' });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe(`https://api.anthropic.com/v1/claude_code/routines/${TASK}/fire`);
    expect(sent[0]?.init).toMatchObject({
      method: 'POST',
      redirect: 'manual',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    });
    expect(JSON.stringify(sent[0]?.init.body)).not.toMatch(/M-\d|mail-hero|synthetic/u);
    expect(JSON.stringify([h.docs.doc(WAKE_KEY), audit(h)])).not.toContain(TOKEN);
  });

  it('is a new task or token, with nothing waiting, until a run came of it', async () => {
    const { h, sent } = await woken(undefined, { tried: false });
    await h.wake.prepare();
    expect(await sends(h, NOW, NOW + 30 * MINUTE)).toEqual([NOW, NOW + WAKE_ANSWER_MS]);
    expect(sent).toHaveLength(2);
    expect(h.wake.due(NOW + 30 * MINUTE)).toBe(NOW + WAKE_ANSWER_MS + WAKE_REST_MS);
    // A run that answers settles it with the first one.
    const answered = await woken(undefined, { tried: false });
    await answered.h.wake.step(NOW);
    expect(code(await answered.h.guard.fixList('ops', NOW + MINUTE))).toBe('ok');
    expect(answered.h.wake.due(NOW + DAY)).toBe(Infinity);
    expect(wakes(answered.h)).toEqual([
      ['wake', 'ok'],
      ['wake_answered', 'ok'],
    ]);
  });

  it('is nothing without a token or a task, while the agent may not act, or once the day’s merges are used', async () => {
    for (const options of [{ token: '' }, { token: 'too short' }, { token: `${TOKEN}\n` }, { edit: policy(9, null) }]) {
      const { h, sent } = await woken(undefined, { ...options, tried: false });
      opened(h, 'synthetic_slow');
      expect(h.wake.due(NOW)).toBe(Infinity);
      expect(await h.wake.step(NOW)).toBeNull();
      expect(sent).toEqual([]);
      // The task's own schedule still finds the item.
      expect(await tickets(h)).toHaveLength(1);
      expect(h.docs.doc(WAKE_KEY)).toBeNull();
    }
    const { h, sent } = await woken();
    opened(h, 'synthetic_slow');
    for (const mode of ['read_only', 'off']) {
      setSwitches(h, mode, 'allow', NOW);
      expect(await h.wake.step(NOW)).toBeNull();
    }
    expect(sent).toEqual([]);
    const spent = await woken(undefined, { edit: policy(1) });
    tick(spent.h, NOW, ['synthetic_down', 'synthetic_slow']);
    await report(spent.h, await ticket(spent.h), MERGED);
    expect(spent.h.wake.due(NOW + HOUR)).toBe(Infinity);
    const midnight = Math.ceil(NOW / DAY) * DAY;
    expect(spent.h.wake.due(midnight)).toBe(midnight);
  });
});

describe('a wake nobody answers', () => {
  it('is sent once more after 15 minutes, then rests two hours, and six times a day at most', async () => {
    const { h, sent } = await woken();
    const midnight = Math.ceil(NOW / DAY) * DAY;
    opened(h, 'synthetic_slow', midnight);
    const round = WAKE_ANSWER_MS + WAKE_REST_MS;
    expect(await sends(h, midnight, midnight + DAY)).toEqual(
      [0, WAKE_ANSWER_MS, round, round + WAKE_ANSWER_MS, 2 * round, 2 * round + WAKE_ANSWER_MS].map(
        (after) => midnight + after,
      ),
    );
    expect(sent).toHaveLength(WAKES_PER_DAY);
    expect(h.wake.due(midnight + DAY)).toBe(midnight + DAY);
  });

  it('counts when the answer is lost or a server fails, for a run may have started, but not when it is refused', async () => {
    for (const [answer, said, count] of [
      [() => Promise.reject(new Error('synthetic: no answer')), 'uncertain', 1],
      [answers(503), 'uncertain', 1],
      [answers(307), 'uncertain', 1],
      [answers(202), 'ok', 1],
      [answers(429), 'wake_http_429', 0],
      [answers(401), 'wake_http_401', 0],
    ] as const) {
      const { h } = await woken(answer);
      opened(h, 'synthetic_slow');
      expect(await h.wake.step(NOW), said).toEqual({ code: said });
      expect(h.docs.doc(WAKE_KEY), said).toMatchObject({ count, sent_at: NOW, refused: count === 0 });
      // Refused or not, the next one keeps its distance.
      expect(h.wake.due(NOW + MINUTE)).toBe(NOW + WAKE_ANSWER_MS);
      expect(wakes(h).at(-1)).toEqual(['wake', said]);
    }
  });

  it('is an error of Home’s own after both sends had their time, until a run comes', async () => {
    const { h } = await woken();
    const shown = (now: number) => conditions(h, now).includes(REPAIR_UNANSWERED_CODE);
    opened(h, 'synthetic_slow');
    await h.wake.step(NOW);
    const second = NOW + WAKE_ANSWER_MS;
    expect(shown(second)).toBe(false);
    await h.wake.step(second);
    expect(shown(second + WAKE_ANSWER_MS - 1)).toBe(false);
    expect(shown(second + WAKE_ANSWER_MS)).toBe(true);
    // It stands while Home tries again, and with nothing left to repair: waking is what is broken.
    const third = second + WAKE_REST_MS;
    await h.wake.step(third);
    expect(shown(third)).toBe(true);
    tick(h, third + MINUTE);
    tick(h, third + 7 * HOUR);
    expect(itemOf(h, 'synthetic_slow').state).toBe('closed');
    expect(h.wake.due(third + 7 * HOUR)).toBe(third + 7 * HOUR);
    // Switched off, nobody is missed.
    setSwitches(h, 'read_only', 'allow');
    expect(shown(third + 7 * HOUR)).toBe(false);
    setSwitches(h, 'allow_t1', 'allow');
    await h.wake.step(third + 7 * HOUR);
    expect(code(await h.guard.fixList('ops', third + 7 * HOUR + MINUTE))).toBe('ok');
    expect(shown(third + 8 * HOUR)).toBe(false);
    expect(h.wake.due(third + 8 * HOUR)).toBe(Infinity);
  });

  it('has no answer in a call that comes hours later, or after a refused send', async () => {
    const late = await woken();
    opened(late.h, 'synthetic_slow');
    await late.h.wake.step(NOW);
    expect(code(await late.h.guard.fixList('ops', NOW + WAKE_COUNTS_MS))).toBe('ok');
    expect(wakes(late.h).at(-1)).toEqual(['wake', 'ok']);
    const refused = await woken(answers(403));
    opened(refused.h, 'synthetic_slow');
    await refused.h.wake.step(NOW);
    expect(code(await refused.h.guard.fixList('ops', NOW + MINUTE))).toBe('ok');
    expect(wakes(refused.h).at(-1)).toEqual(['wake', 'wake_http_403']);
  });
});

describe('the run it woke', () => {
  it('works alone: no other is woken while it holds an item, nor right after its last call', async () => {
    const { h, sent } = await woken();
    opened(h, 'synthetic_slow');
    await h.wake.step(NOW);
    const held = await ticket(h, NOW + 2 * MINUTE);
    expect(wakes(h).at(-1)).toEqual(['wake_answered', 'ok']);
    // Another item comes up meanwhile: this run may still take it, and nobody else is called for it.
    newItem(h, 'synthetic_down', {}, NOW + 3 * MINUTE);
    h.guard.repair(NOW + 3 * MINUTE);
    expect(await sends(h, NOW + 3 * MINUTE, NOW + HOUR)).toEqual([]);
    const done = NOW + HOUR;
    expect(code(await report(h, held, MERGED, done))).toBe('ok');
    expect(await sends(h, done, done + HOUR)).toEqual([done + WAKE_QUIET_MS, done + WAKE_QUIET_MS + WAKE_ANSWER_MS]);
    expect(sent).toHaveLength(3);
  });

  it('is missed when its lock ends without a report: the item is the next one’s', async () => {
    const { h } = await woken();
    opened(h, 'synthetic_slow');
    await h.wake.step(NOW);
    await ticket(h, NOW + MINUTE);
    const ends = NOW + MINUTE + LOCK;
    expect(h.wake.due(ends - 1)).toBe(Infinity);
    tick(h, ends, ['synthetic_slow']);
    expect(h.wake.due(ends)).toBe(ends);
  });

  it('is followed by one only for what a run can take now', async () => {
    for (const fields of [EXPLAINED, FAILED, ASK]) {
      const { h } = await woken();
      opened(h, 'synthetic_slow');
      await report(h, await ticket(h), fields);
      expect(h.wake.due(NOW + HOUR), fields.result).toBe(Infinity);
    }
  });

  it('is followed by one as soon as the owner answered what it asked', async () => {
    for (const yes of [true, false]) {
      const { h, sent } = await woken();
      const item = opened(h, 'synthetic_slow');
      await report(h, await ticket(h), { ...ASK, ask: 'money' });
      const said = NOW + 3 * HOUR;
      expect(code(await decide(h, item, 1, { kind: 'answer', yes }, { now: said }))).toBe('ok');
      expect(h.wake.due(said)).toBe(said);
      expect(await h.wake.step(said)).toEqual({ code: 'ok' });
      expect(sent).toHaveLength(1);
    }
  });

  it('does not answer for a new key, which waits until it is done', async () => {
    const { h } = await woken();
    opened(h, 'synthetic_slow');
    await h.wake.step(NOW);
    const held = await ticket(h, NOW + MINUTE);
    const key = new RepairWake({
      storage: h.store.storage,
      docs: h.docs,
      policy: () => h.state,
      token: 'synthetic-new-token_0000000000000',
      waiting: (now) => h.guard.repairsWaiting(now),
      fetcher: answers(401),
    });
    await key.prepare();
    expect(key.due(NOW + 30 * MINUTE)).toBe(Infinity);
    await report(h, held, MERGED, NOW + HOUR);
    const next = NOW + HOUR + WAKE_QUIET_MS;
    expect(await key.step(next)).toEqual({ code: 'wake_http_401' });
    key.seen(next + MINUTE);
    expect(wakes(h).at(-1)).toEqual(['wake', 'wake_http_401']);
    expect(key.due(next + 2 * MINUTE)).toBeGreaterThan(next);
  });
});
