/**
 * Home's wakes of the repair run (src/guardrails/wake.ts) with the guardrails on HomeState's real schema in node:sqlite
 * (guardrails-fixture.ts): what makes one due, the POST and nothing private in it, the second send and the rest after
 * it, the day's bound, a run's answer opening ops_fix_list outside the policy's window, one run at a time, and what
 * stops them (no token, no task in the policy, the agent switch).
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  RepairWake,
  WAKE_ANSWER_MS,
  WAKE_KEY,
  WAKE_OPEN_MS,
  WAKE_QUIET_MS,
  WAKE_REST_MS,
  WAKES_PER_DAY,
} from '../src/guardrails/wake.ts';
import type { Item } from '../src/items/schema.ts';
import { closeStores } from './backup-fixture.ts';
import { audit, DAY, draft, harness, HOUR, MINUTE, ROUND, setSwitches, type Harness } from './guardrails-fixture.ts';
import { at, type JsonObject } from './ops-policy-fixture.ts';
import { approve, code, fresh, handed, lockOf, policyOf, raised, report } from './guardrails-steps.ts';

const TASK = 'trig_0Synthetic0Repair0Task';
const TOKEN = 'synthetic-wake-token_000000000000';
/** Well outside the fixture's fix-run window (09:18 to 09:45 in Tokyo), after the round that raised the item. */
const T = ROUND + HOUR;

afterEach(closeStores);

interface Sent {
  readonly url: string;
  readonly init: RequestInit;
}

/** The policy approves code changes itself, twice an item, `merges` a day, and names the task to start. */
const policy =
  (merges = 3, task: string | null = TASK, auto = true) =>
  (value: JsonObject) => {
    const fixRun = at(policyOf(value), 'fix_run');
    fixRun.auto_approve = auto;
    fixRun.merges_per_day = merges;
    if (task !== null) fixRun.wake_task = task;
    at(policyOf(value), 'attempts').max_per_item_rule = 2;
    const capacity = (value.rules as JsonObject[]).find((rule) => rule.id === 'R-mail-hero-43') ?? {};
    at(capacity, 'disposition').plan = 'code_change';
  };

const started = (): Promise<Response> => Promise.resolve(new Response('{"type":"routine_fire"}'));

/** An agent-ready harness whose wakes `answer` answers (default: a session started); its key already tried. */
async function woken(
  answer: () => Promise<Response> = started,
  {
    edit = policy(),
    token = TOKEN,
    tried = true,
  }: Partial<{ edit: ReturnType<typeof policy>; token: string; tried: boolean }> = {},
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
    // The key's own try, long before the test's instants, answered by a run that found nothing.
    const early = ROUND - 5 * DAY;
    await h.wake.step(early);
    if (code(await h.guard.fixList('ops', early + MINUTE)) !== 'ok') throw new Error('synthetic wake not open');
    sent.length = 0;
    next = answer;
  }
  return { h, sent };
}

/** The item the ops round escalated, approved by the policy: a repair waits. */
const waiting = async (h: Harness): Promise<Item> => {
  const item = await raised(h, 'synthetic_capacity');
  expect(item.state).toBe('approved_pending_fix');
  return item;
};

const wakes = (h: Harness) =>
  audit(h)
    .filter((row) => row.op.startsWith('wake'))
    .map((row) => [row.op, row.result]);

describe('what wakes a run', () => {
  it('an approved repair, at once, with one POST that names no item', async () => {
    const { h, sent } = await woken();
    expect(h.wake.due(T)).toBe(Infinity);
    expect(await h.wake.step(T)).toBeNull();
    await waiting(h);
    expect(h.wake.due(T)).toBe(T);
    expect(await h.wake.step(T)).toEqual({ code: 'ok' });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe(`https://api.anthropic.com/v1/claude_code/routines/${TASK}/fire`);
    expect(sent[0]?.init).toMatchObject({
      method: 'POST',
      redirect: 'manual',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    });
    expect(JSON.stringify(sent[0]?.init.body)).not.toMatch(/M-\d|mail-hero|synthetic/u);
    expect(JSON.stringify([h.docs.doc(WAKE_KEY), audit(h)])).not.toContain(TOKEN);
    // It is out: nothing more is due until nobody answered it.
    expect(h.wake.due(T + MINUTE)).toBe(T + WAKE_ANSWER_MS);
  });

  it('a new task or token once, with nothing waiting, and once more when no run came', async () => {
    const { h, sent } = await woken(undefined, { tried: false });
    await h.wake.prepare();
    expect(h.wake.due(T)).toBe(T);
    await h.wake.step(T);
    expect(h.wake.due(T)).toBe(T + WAKE_ANSWER_MS);
    await h.wake.step(T + WAKE_ANSWER_MS);
    expect(h.wake.due(T + DAY)).toBe(Infinity);
    expect(sent).toHaveLength(2);
    // A run that answers settles it with the first send.
    const answered = await woken(undefined, { tried: false });
    await answered.h.wake.step(T);
    expect(code(await answered.h.guard.fixList('ops', T + MINUTE))).toBe('ok');
    expect(answered.h.wake.due(T + DAY)).toBe(Infinity);
    expect(wakes(answered.h)).toEqual([
      ['wake', 'ok'],
      ['wake_answered', 'ok'],
    ]);
  });

  it('nothing without a token, without a task in the policy, or while the agent may not act', async () => {
    for (const options of [{ token: '' }, { token: 'too short' }, { edit: policy(3, null) }]) {
      const { h, sent } = await woken(undefined, { ...options, tried: false });
      await waiting(h);
      expect(h.wake.due(T)).toBe(Infinity);
      expect(await h.wake.step(T)).toBeNull();
      expect(sent).toEqual([]);
      expect(code(await h.guard.fixList('ops', T))).toBe('out_of_window');
      expect(h.docs.doc(WAKE_KEY)).toBeNull();
    }
    const { h, sent } = await woken(undefined, { tried: false });
    await waiting(h);
    for (const mode of ['read_only', 'off']) {
      setSwitches(h, mode, 'allow', T);
      expect(await h.wake.step(T)).toBeNull();
    }
    expect(sent).toEqual([]);
  });
});

describe('a wake nobody answers', () => {
  it('is sent once more, then rests, and never passes the day’s bound', async () => {
    const { h, sent } = await woken();
    await waiting(h);
    const at: number[] = [];
    // From one midnight UTC (the fixture's cap day) to the next.
    const day = Math.ceil(T / DAY) * DAY;
    for (let now = day; now < day + DAY; now += MINUTE)
      if (h.wake.due(now) <= now && (await h.wake.step(now)) !== null) at.push(now - day);
    expect(at).toHaveLength(WAKES_PER_DAY);
    expect(at.slice(0, 4)).toEqual([
      0,
      WAKE_ANSWER_MS,
      WAKE_ANSWER_MS + WAKE_REST_MS,
      2 * WAKE_ANSWER_MS + WAKE_REST_MS,
    ]);
    expect(sent).toHaveLength(WAKES_PER_DAY);
    expect(h.wake.due(day + DAY)).toBe(day + DAY);
  });

  it('counts a lost answer as sent, and a refusal as nothing started', async () => {
    const lost = await woken(() => Promise.reject(new Error('synthetic: no answer')));
    await waiting(lost.h);
    expect(await lost.h.wake.step(T)).toEqual({ code: 'uncertain' });
    expect(lost.h.wake.open(T + MINUTE)).toBe(true);
    const failing = await woken(() => Promise.resolve(new Response('busy', { status: 503 })));
    await waiting(failing.h);
    expect(await failing.h.wake.step(T)).toEqual({ code: 'uncertain' });
    const accepted = await woken(() => Promise.resolve(new Response('{}', { status: 202 })));
    await waiting(accepted.h);
    expect(await accepted.h.wake.step(T)).toEqual({ code: 'ok' });
    expect(accepted.h.docs.doc(WAKE_KEY)).toMatchObject({ count: 1 });
    const refused = await woken(() => Promise.resolve(new Response('no', { status: 429 })));
    await waiting(refused.h);
    expect(await refused.h.wake.step(T)).toEqual({ code: 'wake_http_429' });
    expect(refused.h.wake.open(T + MINUTE)).toBe(false);
    expect(refused.h.docs.doc(WAKE_KEY)).toMatchObject({ count: 0, sent_at: T });
    expect(refused.h.wake.due(T + MINUTE)).toBe(T + WAKE_ANSWER_MS);
    expect(wakes(refused.h).at(-1)).toEqual(['wake', 'wake_http_429']);
  });
});

describe('the run it woke', () => {
  it('takes the repair outside the window, and no other is woken while it works or just after', async () => {
    const { h, sent } = await woken();
    const item = await waiting(h);
    expect(code(await h.guard.fixList('ops', T))).toBe('out_of_window');
    await h.wake.step(T);
    const lock = await lockOf(h, T + 2 * MINUTE);
    expect(wakes(h).at(-1)).toEqual(['wake_answered', 'ok']);
    // Another repair joins while the first is under way: the run takes it before it ends.
    h.store.storage.sql.exec(
      "INSERT INTO ops_items SELECT 9001, app, code, 'b', severity, 'approved_pending_fix', etag, signature, active, first_seen, opened_at, critical_at, last_seen, state_at, attempts, harmless_until, shelved_until, reason, evidence, plan, approved, owner_note, expects, linked_to, linked_until FROM ops_items WHERE number = ?",
      item.number,
    );
    expect(h.wake.due(T + HOUR)).toBe(Infinity);
    const done = T + HOUR;
    const merged = { result: 'merged', commit: 'a'.repeat(40), pull_request: 7 };
    expect(await report(h, lock, item, merged, done)).toMatchObject({ ok: true });
    expect(fresh(h, item.number).state).toBe('fixed_pending_verify');
    // It has its chance to ask again; a run that ended without asking is followed by the next wake.
    expect(h.wake.due(done + MINUTE)).toBe(done + WAKE_QUIET_MS);
    expect(await h.wake.step(done + WAKE_QUIET_MS)).toEqual({ code: 'ok' });
    expect(sent).toHaveLength(2);
  });

  it('is not called for an item another run still looks at to explain, only once that lock ends', async () => {
    const { h, sent } = await woken(undefined, { edit: policy(3, TASK, false) });
    const item = await raised(h, 'synthetic_capacity');
    // A run (a wake for something else) takes it to explain, finds a real fault and reports nothing.
    h.docs.putDoc(WAKE_KEY, { ...(h.docs.doc(WAKE_KEY) as object), open_until: T + WAKE_OPEN_MS }, T);
    const explained = await lockOf(h, T, 'explain');
    await approve(h, item, 1, { now: T + 20 * MINUTE });
    expect(fresh(h, item.number).state).toBe('approved_pending_fix');
    const ends = explained.expires_at;
    expect(ends).toBeGreaterThan(T + HOUR);
    for (let now = T + 20 * MINUTE; now < ends; now += MINUTE) expect(h.wake.due(now)).toBe(Infinity);
    expect(await h.wake.step(ends)).toEqual({ code: 'ok' });
    expect(sent).toHaveLength(1);
    expect(await handed(h, ends + MINUTE)).toEqual([[item.id], []]);
  });

  it('is followed by another when it gives the repair back with a new plan', async () => {
    const { h, sent } = await woken();
    const item = await waiting(h);
    await h.wake.step(T);
    const lock = await lockOf(h, T + MINUTE);
    expect(await report(h, lock, item, { result: 'failed', plan: draft() }, T + HOUR)).toMatchObject({
      ok: true,
      item: { state: 'approved_pending_fix' },
    });
    expect(h.wake.due(T + HOUR)).toBe(T + HOUR + WAKE_QUIET_MS);
    await h.wake.step(T + HOUR + WAKE_QUIET_MS);
    // The policy approves an item twice: what fails again stays with the owner and wakes nobody.
    const again = await lockOf(h, T + 2 * HOUR);
    expect(await report(h, again, item, { result: 'failed', plan: draft() }, T + 3 * HOUR)).toMatchObject({
      item: { state: 'needs_owner' },
    });
    expect(h.wake.due(T + 4 * HOUR)).toBe(Infinity);
    expect(sent).toHaveLength(2);
  });

  it('never answers for a new key: none is tried while it works, and a refused send has no answer', async () => {
    const { h } = await woken();
    const item = await waiting(h);
    await h.wake.step(T);
    const lock = await lockOf(h, T + MINUTE);
    const key = new RepairWake({
      storage: h.store.storage,
      docs: h.docs,
      policy: () => h.state,
      token: 'synthetic-new-token_0000000000000',
      waiting: (now) => h.guard.repairsWaiting(now),
      fetcher: () => Promise.resolve(new Response('no', { status: 401 })),
    });
    await key.prepare();
    expect(key.due(T + 30 * MINUTE)).toBe(Infinity);
    await report(h, lock, item, { result: 'merged', commit: 'a'.repeat(40), pull_request: 7 }, T + HOUR);
    const next = T + HOUR + WAKE_QUIET_MS;
    expect(await key.step(next)).toEqual({ code: 'wake_http_401' });
    key.seen(next + MINUTE);
    expect(wakes(h).at(-1)).toEqual(['wake', 'wake_http_401']);
    expect(key.due(next + 2 * MINUTE)).toBeGreaterThan(next);
  });

  it('may ask only for a while, and never for more than the day’s merges', async () => {
    const { h } = await woken(undefined, { edit: policy(1) });
    await waiting(h);
    await h.wake.step(T);
    expect(code(await h.guard.fixList('ops', T + WAKE_OPEN_MS))).toBe('out_of_window');
    expect(code(await h.guard.fixList('ops', T + WAKE_OPEN_MS - 1))).toBe('ok');
    // The one merge of the day is handed out: when its lock ends without a report, nothing is left to wake a run for.
    const later = T + WAKE_OPEN_MS + 2 * HOUR;
    expect(h.guard.repairsWaiting(later)).toBe(0);
    expect(h.wake.due(later)).toBe(Infinity);
  });
});
