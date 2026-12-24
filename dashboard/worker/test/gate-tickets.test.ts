/**
 * The repair run's tickets (src/guardrails/gate-repair.ts fixList, docs/design.md §14) on HomeState's real schema in
 * node:sqlite: which items it gets, why and in what order; one lock an item at a time, its end, its token and what
 * another's lock may not do; the day's merges, counted by handout; a run that never reports; and the signed grants.
 * What a report does to its item is gate-report.test.ts's.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { Ticket } from '../src/guardrails/gate.ts';
import { TICKETS_MAX } from '../src/guardrails/gate.ts';
import { RETRY_REST_MS } from '../src/guardrails/gate-repair.ts';
import { POLICY_MISSING } from '../src/ops-policy.ts';
import { fromBase64Url } from '../src/webauthn.ts';
import { closeStores } from './backup-fixture.ts';
import { audit, DAY, HOUR, MINUTE, newItem, NOW, setSwitches, type Harness } from './guardrails-fixture.ts';
import {
  ASK,
  asked,
  audited,
  cameBack,
  code,
  command,
  COMMIT,
  decide,
  EXPLAINED,
  FAILED,
  finish,
  fresh,
  itemOf,
  MERGED,
  merges,
  opened,
  ready,
  report,
  tick,
  ticket,
  tickets,
} from './guardrails-steps.ts';

afterEach(closeStores);

/** The fixture's lock time. */
const LOCK = 95 * MINUTE;

const codes = (handed: readonly Ticket[]): string[] => handed.map((entry) => entry.item.code);

/** `count` items of the repair run's, one an object, given to it at `now`. */
function several(h: Harness, count: number, now = NOW): void {
  for (let n = 0; n < count; n++) newItem(h, 'synthetic_slow', { object: `batch-${String(n)}` }, now - HOUR + n);
  h.guard.repair(now);
}

describe('who gets a ticket', () => {
  it('is every item of the repair run’s: what is missing now first, then the longest open, each with why', async () => {
    const h = await ready(merges(9));
    // The operation of this one failed twice.
    const late = opened(h, 'synthetic_late', NOW - 5 * HOUR);
    for (const hour of [5, 4]) {
      finish(h, late, NOW - hour * HOUR + MINUTE, { state: 'failed', code: 'busy' });
      tick(h, NOW - hour * HOUR + 30 * MINUTE, ['synthetic_late']);
    }
    const slow = newItem(h, 'synthetic_slow', {}, NOW - 2 * HOUR);
    // An app's code that Home has no card for.
    newItem(h, 'synthetic_unregistered', {}, NOW - HOUR);
    newItem(h, 'synthetic_down', {}, NOW - MINUTE);
    const question = await command(h, 1, { kind: 'owner_question', app: 'mail-hero', note: '合成：为什么慢' });
    expect(code(question)).toBe('ok');
    h.guard.repair(NOW);
    const handed = await tickets(h);
    expect(handed.map((entry) => [entry.item.code, entry.why])).toEqual([
      ['synthetic_down', 'claude'],
      ['synthetic_late', 'op_failed'],
      ['synthetic_slow', 'claude'],
      ['synthetic_unregistered', 'no_card'],
      ['owner_question', 'owner'],
    ]);
    // The ticket holds the item, its error's card, its operations and where a change for it belongs.
    expect(handed.find((entry) => entry.item.id === slow.id)).toMatchObject({
      item: { state: 'in_progress', handler: 'claude' },
      card: { code: 'synthetic_slow', loss: 'later' },
      root: 'mail-hero',
      runs: [],
    });
    expect(handed.find((entry) => entry.item.code === 'synthetic_unregistered')?.card).toBeNull();
    // The words of the owner's question go with it.
    expect(handed.at(-1)?.item.owner_note).toMatchObject({ text: '合成：为什么慢', relayed: true });
    // The owner's own word on an item that was theirs makes it the run's.
    const word = await ready();
    const login = opened(word, 'synthetic_login');
    expect(code(await decide(word, login, 1, { kind: 'note', note: '合成：登录是好的' }))).toBe('ok');
    expect(await ticket(word, NOW + HOUR)).toMatchObject({ item: { code: 'synthetic_login' }, why: 'owner' });
    const back = await ready();
    cameBack(back, 'synthetic_slow', 3);
    expect(await ticket(back)).toMatchObject({ why: 'recurs' });
  });

  it('is never one that Home’s operation or the owner has, that follows from another, ended, or rests', async () => {
    const h = await ready(merges(9));
    tick(h, NOW, ['synthetic_late', 'synthetic_login', 'synthetic_down', 'synthetic_echo', 'synthetic_slow']);
    for (const [n, decision] of [
      { kind: 'close', reason: 'synthetic' },
      { kind: 'shelve', until: NOW + 2 * DAY },
    ].entries()) {
      const item = newItem(h, 'synthetic_slow', { object: `batch-${String(n)}` });
      expect(code(await decide(h, item, n + 1, decision, { now: NOW }))).toBe('ok');
    }
    const handed = await tickets(h);
    expect(codes(handed)).toEqual(['synthetic_down', 'synthetic_slow']);
    expect(handed[0]?.joined.map((item) => item.code)).toEqual(['synthetic_echo']);
    const slow = handed[1];
    if (slow === undefined) throw new Error('no synthetic ticket');
    expect(code(await report(h, slow, FAILED))).toBe('ok');
    expect(await tickets(h, NOW + 2 * MINUTE)).toEqual([]);
    expect(await tickets(h, NOW + MINUTE + RETRY_REST_MS - 1)).toEqual([]);
    expect(codes(await tickets(h, NOW + MINUTE + RETRY_REST_MS))).toEqual(['synthetic_slow']);
  });

  it('is not one whose condition went away, unless it keeps coming back or the owner asked for it', async () => {
    const h = await ready(merges(9));
    tick(h, NOW, ['synthetic_down', 'synthetic_slow']);
    tick(h, NOW + HOUR, []);
    expect(h.guard.repairsWaiting(NOW + HOUR)).toBe(0);
    expect(await tickets(h, NOW + HOUR)).toEqual([]);
    const slow = itemOf(h, 'synthetic_slow');
    const note = { kind: 'note', note: '合成：看一下为什么' };
    expect(code(await decide(h, slow, 1, note, { now: NOW + HOUR }))).toBe('ok');
    expect(await tickets(h, NOW + HOUR)).toMatchObject([{ why: 'owner', item: { code: 'synthetic_slow' } }]);
  });

  it('never gets more than one call’s worth, and is told when more waits', async () => {
    const h = await ready(merges(30));
    several(h, TICKETS_MAX + 2);
    const first = await h.guard.fixList('ops', NOW);
    expect(first).toMatchObject({ ok: true, more: true });
    expect(first.ok && first.tickets.length).toBe(TICKETS_MAX);
    const second = await h.guard.fixList('ops', NOW + MINUTE);
    expect(second.ok && [second.tickets.length, second.more]).toEqual([2, false]);
    const ids = [first, second].flatMap((list) => (list.ok ? list.tickets.map((entry) => entry.item.id) : []));
    expect(new Set(ids).size).toBe(TICKETS_MAX + 2);
  });

  it('is only the repair run’s own connection, while the agent may act', async () => {
    const h = await ready();
    const item = opened(h, 'synthetic_slow');
    for (const via of ['ops_owner', 'home'] as const)
      expect(code(await h.guard.fixList(via, NOW)), via).toBe('connection_not_allowed');
    const answer = async (n: number) => code(await h.guard.fixList('ops', NOW + n));
    setSwitches(h, 'read_only', 'allow');
    expect(await answer(1)).toBe('agent_read_only');
    setSwitches(h, 'off', 'allow');
    expect(await answer(2)).toBe('agent_off');
    setSwitches(h, 'allow_t1', 'allow');
    const { state } = h;
    h.state = POLICY_MISSING;
    expect(await answer(3)).toBe('agent_off');
    h.state = state;
    expect(fresh(h, item)).toMatchObject({ state: 'new', etag: item.etag });
    expect(h.guard.leases.lock(item.number)).toBeNull();
    expect(audited(h)).toEqual([
      ['fix_list', 'agent_read_only'],
      ['fix_list', 'agent_off'],
      ['fix_list', 'agent_off'],
    ]);
    // A draft policy holds the agent at reading, whatever the switch says.
    const draft = await ready((value) => {
      value.status = 'draft';
    });
    opened(draft, 'synthetic_slow');
    expect(code(await draft.guard.fixList('ops', NOW))).toBe('agent_read_only');
  });
});

describe('the lock of a ticket', () => {
  it('holds its item alone until the policy’s time, with a token Home keeps only as a hash', async () => {
    const h = await ready(merges(9));
    several(h, 2);
    const [one, two] = await tickets(h);
    if (one === undefined || two === undefined) throw new Error('no synthetic tickets');
    expect(one.lock).toEqual({
      lock_id: expect.stringMatching(/^f-/) as string,
      token: expect.stringMatching(/^[0-9a-f]{64}$/) as string,
      expires_at: NOW + LOCK,
    });
    expect(two.lock.lock_id).not.toBe(one.lock.lock_id);
    expect(two.lock.token).not.toBe(one.lock.token);
    const kept = JSON.stringify([h.readRows('SELECT * FROM ops_fix_locks'), audit(h), h.docs.doc('repair_wake')]);
    expect(kept).toContain(one.lock.lock_id);
    expect(kept).not.toContain(one.lock.token);
    // Until its end nobody gets it again, and Home does not take it back.
    expect(await tickets(h, NOW + LOCK - 1)).toEqual([]);
    h.guard.repair(NOW + LOCK - 1);
    expect(fresh(h, one.item).state).toBe('in_progress');
    expect(await tickets(h, NOW + LOCK)).toEqual([]);
    h.guard.repair(NOW + LOCK);
    expect(fresh(h, one.item)).toMatchObject({ state: 'new', handler: 'claude', retry_at: null, report: null });
    const again = await tickets(h, NOW + LOCK);
    expect(again.map((entry) => entry.item.id)).toEqual([one.item.id, two.item.id]);
    expect(again[0]?.lock.lock_id).not.toBe(one.lock.lock_id);
  });

  it('serves only its own item, with its own id and token', async () => {
    const h = await ready(merges(9));
    several(h, 2);
    const [mine, other] = await tickets(h);
    if (mine === undefined || other === undefined) throw new Error('no synthetic tickets');
    const { lock_id, token, expires_at } = mine.lock;
    const forged: readonly [string, Pick<Ticket, 'item' | 'lock'>][] = [
      ['my lock on their item', { item: other.item, lock: mine.lock }],
      ['their lock id with my token', { item: other.item, lock: { ...mine.lock, lock_id: other.lock.lock_id } }],
      ['my lock id with their token', { item: other.item, lock: { ...other.lock, lock_id } }],
      ['my item with their lock', { item: mine.item, lock: other.lock }],
      ['a token made up', { item: mine.item, lock: { lock_id, token: 'b'.repeat(64), expires_at } }],
      ['a lock made up', { item: mine.item, lock: { lock_id: 'f-made-up', token, expires_at } }],
    ];
    const before = [fresh(h, mine.item), fresh(h, other.item)];
    for (const [name, held] of forged) {
      for (const fields of [MERGED, EXPLAINED, FAILED, ASK])
        expect(code(await report(h, held, fields)), `${name}: ${fields.result}`).toBe('lock_invalid');
    }
    expect([fresh(h, mine.item), fresh(h, other.item)]).toEqual(before);
    // An item nobody handed out has no lock to name, one that does not exist neither.
    const free = newItem(h, 'synthetic_slow', { object: 'batch-9' });
    expect(code(await report(h, { ...mine, item: free }, MERGED))).toBe('lock_invalid');
    expect(code(await report(h, { ...mine, item: { ...free, id: 'M-999' } }, MERGED))).toBe('lock_invalid');
    // The refusals are audited under the lock they named, and both locks still work.
    expect(audited(h, 'fix_report')).toHaveLength(26);
    expect(code(await report(h, mine, MERGED))).toBe('ok');
    expect(code(await report(h, other, FAILED))).toBe('ok');
  });

  it('is spent by the report', async () => {
    const h = await ready();
    const item = opened(h, 'synthetic_slow');
    const held = await ticket(h);
    expect(code(await report(h, held, FAILED))).toBe('ok');
    const after = fresh(h, item);
    expect(code(await report(h, held, MERGED, NOW + 2 * MINUTE))).toBe('lock_invalid');
    expect(fresh(h, item)).toEqual(after);
  });

  it('ends for good with the next handout of the item', async () => {
    const h = await ready(merges(9));
    const item = opened(h, 'synthetic_slow');
    const old = await ticket(h);
    h.guard.repair(NOW + LOCK);
    const now = await ticket(h, NOW + LOCK);
    expect(code(await report(h, old, MERGED, NOW + LOCK + MINUTE))).toBe('lock_invalid');
    expect(fresh(h, item)).toMatchObject({ state: 'in_progress', report: null });
    expect(code(await report(h, now, MERGED, NOW + LOCK + 2 * MINUTE))).toBe('ok');
  });

  it('still reports after its end while nobody else took the item: what was merged was merged', async () => {
    const h = await ready();
    const item = opened(h, 'synthetic_slow');
    const held = await ticket(h);
    h.guard.repair(NOW + LOCK);
    expect(fresh(h, item).state).toBe('new');
    // The agent switch says who may start; it takes no finished work back.
    setSwitches(h, 'off', 'allow');
    expect(code(await report(h, held, MERGED, NOW + 3 * HOUR))).toBe('ok');
    expect(fresh(h, item)).toMatchObject({
      state: 'fixed_pending_verify',
      report: { result: 'merged', at: NOW + 3 * HOUR },
    });
  });

  it('is of one opening: a report for the last one says nothing about an item that came back', async () => {
    const h = await ready();
    const item = opened(h, 'synthetic_slow');
    const held = await ticket(h);
    // The run never reports, the condition goes, the item closes, and the error returns.
    tick(h, NOW + LOCK);
    tick(h, NOW + LOCK + 7 * HOUR);
    expect(fresh(h, item).state).toBe('closed');
    const back = opened(h, 'synthetic_slow', NOW + DAY);
    expect(back).toMatchObject({ number: item.number, state: 'new', handler: 'claude' });
    for (const fields of [EXPLAINED, MERGED])
      expect(code(await report(h, held, fields, NOW + DAY + MINUTE))).toBe('lock_invalid');
    expect(fresh(h, item)).toEqual(back);
  });
});

describe('the merges of a day', () => {
  it('are counted by handout, before a run may merge: the next item waits for the next day', async () => {
    // The fixture allows one a day.
    const h = await ready();
    several(h, 3);
    const first = await h.guard.fixList('ops', NOW);
    expect(first.ok && [first.tickets.length, first.more]).toEqual([1, true]);
    const held = first.ok ? first.tickets[0] : undefined;
    if (held === undefined) throw new Error('no synthetic ticket');
    expect(await tickets(h, NOW + MINUTE)).toEqual([]);
    expect(code(await report(h, held, MERGED, NOW + HOUR))).toBe('ok');
    expect(await tickets(h, NOW + 2 * HOUR)).toEqual([]);
    expect(h.guard.repairsWaiting(NOW + 2 * HOUR)).toBe(0);
    // The fixture's cap day is UTC's.
    const midnight = Math.ceil(NOW / DAY) * DAY;
    expect(await tickets(h, midnight - 1)).toEqual([]);
    expect(h.guard.repairsWaiting(midnight)).toBe(1);
    expect(await tickets(h, midnight)).toHaveLength(1);
  });

  it('come back when the run ended without one, however it said so', async () => {
    for (const fields of [EXPLAINED, FAILED, ASK]) {
      const h = await ready();
      several(h, 2);
      expect(code(await report(h, await ticket(h), fields)), fields.result).toBe('ok');
      expect(h.guard.repairsWaiting(NOW + 2 * MINUTE), fields.result).toBe(1);
      expect(await tickets(h, NOW + 2 * MINUTE), fields.result).toHaveLength(1);
    }
  });

  it('stay used by a run that never reported: it may have merged', async () => {
    const h = await ready();
    several(h, 2);
    await ticket(h);
    h.guard.repair(NOW + LOCK);
    expect(h.guard.repairsWaiting(NOW + LOCK)).toBe(0);
    expect(await tickets(h, NOW + LOCK)).toEqual([]);
  });

  it('count a repair handed out the day before that still runs, or merged today', async () => {
    const midnight = Math.ceil(NOW / DAY) * DAY;
    const late = midnight - 30 * MINUTE;
    const h = await ready();
    several(h, 2, late);
    const held = await ticket(h, late);
    expect(await tickets(h, midnight + MINUTE)).toEqual([]);
    expect(code(await report(h, held, MERGED, midnight + 2 * MINUTE))).toBe('ok');
    expect(await tickets(h, midnight + 3 * MINUTE)).toEqual([]);
    // One that ended without a merge after midnight takes nothing of the new day.
    const other = await ready();
    several(other, 2, late);
    expect(code(await report(other, await ticket(other, late), FAILED, midnight + 2 * MINUTE))).toBe('ok');
    expect(await tickets(other, midnight + 3 * MINUTE)).toHaveLength(1);
  });

  it('may not be stretched by reporting one handout twice, or for another item', async () => {
    const h = await ready();
    several(h, 3);
    const held = await ticket(h);
    expect(code(await report(h, held, MERGED))).toBe('ok');
    const [, second] = h.items.open();
    if (second === undefined) throw new Error('no synthetic item');
    for (const item of [held.item, second])
      expect(code(await report(h, { ...held, item }, FAILED, NOW + 2 * MINUTE))).toBe('lock_invalid');
    expect(await tickets(h, NOW + 3 * MINUTE)).toEqual([]);
  });

  it('are none when the policy gives none', async () => {
    const h = await ready(merges(0));
    several(h, 1);
    const listed = await h.guard.fixList('ops', NOW);
    expect(listed.ok && [listed.tickets, listed.more]).toEqual([[], true]);
    expect(h.guard.repairsWaiting(NOW)).toBe(0);
  });
});

describe('a run that never reports', () => {
  it('is followed by one more, and then the item rests a day', async () => {
    const h = await ready(merges(9));
    const item = opened(h, 'synthetic_slow');
    let now = NOW;
    const lapse = async () => {
      await ticket(h, now);
      now += LOCK;
      tick(h, now, ['synthetic_slow']);
      expect(fresh(h, item)).toMatchObject({ state: 'new', handler: 'claude' });
      return fresh(h, item).retry_at;
    };
    expect(await lapse()).toBeNull();
    expect(await lapse()).toBe(now + RETRY_REST_MS);
    const rested = now + RETRY_REST_MS;
    expect(await tickets(h, rested - 1)).toEqual([]);
    now = rested;
    // After the rest it counts anew.
    expect(await lapse()).toBeNull();
    // One that was reported in between does not add up with an older one.
    expect(code(await report(h, await ticket(h, now), FAILED, now + MINUTE))).toBe('ok');
    now += MINUTE + RETRY_REST_MS;
    expect(await lapse()).toBeNull();
    // Nor one that ended in a question, once the owner answered it.
    expect(code(await report(h, await ticket(h, now), ASK, now + MINUTE))).toBe('ok');
    now += HOUR;
    expect(code(await decide(h, item, 1, { kind: 'answer', yes: true }, { now }))).toBe('ok');
    expect(await lapse()).toBeNull();
  });
});

// ---- grants --------------------------------------------------------------------------------------------------------

/** A new signing key: its seed as Home's secret holds it, and what the private gate verifies with. */
async function signingKey(): Promise<{ readonly seed: string; readonly publicKey: CryptoKey }> {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const pkcs8 = new Uint8Array((await crypto.subtle.exportKey('pkcs8', pair.privateKey)) as ArrayBuffer);
  const seed = Array.from(pkcs8.slice(-32), (byte) => byte.toString(16).padStart(2, '0')).join('');
  return { seed, publicKey: pair.publicKey };
}

/** What a grant says, read as the private gate reads it: null when its signature does not hold. */
async function granted(publicKey: CryptoKey, grant: string | undefined): Promise<unknown> {
  const [payload = '', signature = ''] = (grant ?? '').split('.');
  const bytes = fromBase64Url(payload, 4096);
  const signed = fromBase64Url(signature, 64);
  if (bytes === null || signed === null) return null;
  const domain = new TextEncoder().encode('todofy.ops.fix.grant.v1\u0000');
  const input = new Uint8Array([...domain, ...bytes]);
  const valid = await crypto.subtle.verify({ name: 'Ed25519' }, publicKey, new Uint8Array(signed), input);
  return valid ? (JSON.parse(new TextDecoder().decode(bytes)) as unknown) : null;
}

describe('the grants of a ticket', () => {
  it('are signed for its item and its lock alone, one for each repository, for a day', async () => {
    const { seed, publicKey } = await signingKey();
    const h = await ready(merges(9), { fixGrantKey: seed });
    several(h, 2);
    const handed = await tickets(h);
    expect(handed).toHaveLength(2);
    for (const { item, lock, public_grant, private_grant } of handed) {
      const bound = { v: 1, item: item.id, plan: lock.lock_id, fp: lock.lock_id, exp: (NOW + DAY) / 1000 };
      expect(await granted(publicKey, public_grant)).toEqual({ ...bound, repo: 'public', pin: true, scopes: ['**'] });
      expect(await granted(publicKey, private_grant)).toEqual({ ...bound, repo: 'private', scopes: ['private/**'] });
    }
    // Another item's payload does not hold under this one's signature.
    const [one, two] = handed.map((entry) => (entry.public_grant ?? '').split('.'));
    expect(await granted(publicKey, `${two?.[0] ?? ''}.${one?.[1] ?? ''}`)).toBeNull();
    expect(await granted((await signingKey()).publicKey, handed[0]?.public_grant)).toBeNull();
    // Home keeps none of them.
    expect(JSON.stringify([audit(h), h.readRows('SELECT * FROM ops_fix_locks')])).not.toContain(one?.[1] ?? '');
  });

  it('are none without a valid key, and the ticket stands', async () => {
    for (const fixGrantKey of [undefined, '', 'not-a-key', 'A'.repeat(64)]) {
      const h = await ready(undefined, { fixGrantKey });
      opened(h, 'synthetic_slow');
      const held = await ticket(h);
      expect('public_grant' in held || 'private_grant' in held, fixGrantKey).toBe(false);
      expect(code(await report(h, held, MERGED))).toBe('ok');
    }
  });

  it('are none for a refused call, or an item that is not handed out', async () => {
    const { seed } = await signingKey();
    const h = await ready(undefined, { fixGrantKey: seed });
    setSwitches(h, 'read_only', 'allow');
    several(h, 1);
    expect(await h.guard.fixList('ops', NOW)).toEqual({ ok: false, code: 'agent_read_only' });
    setSwitches(h, 'allow_t1', 'allow');
    const [item] = h.items.open();
    expect(JSON.stringify(h.guard.agentItem('ops', item?.id ?? ''))).not.toContain('grant');
  });
});

describe('what a merge touched', () => {
  const ENV = { GITHUB_REPOSITORY: 'synthetic/repository', GITHUB_ACTIONS_TOKEN: 'synthetic' };
  const merged = async (files: readonly string[] | null, commit = MERGED.commit) => {
    const asked: string[] = [];
    const h = await ready(undefined, {
      mergedScopeEnv: ENV,
      scopeFetch: (url) => {
        asked.push(url);
        return files === null
          ? Promise.reject(new Error('synthetic: no answer'))
          : Promise.resolve(Response.json({ files: files.map((filename) => ({ filename })) }));
      },
    });
    opened(h, 'synthetic_slow');
    const outcome = code(await report(h, await ticket(h), { ...MERGED, commit }));
    return { h, asked, outcome };
  };

  it('is read from GitHub, and a guarded path in it is recorded, by its count alone', async () => {
    const { h, asked, outcome } = await merged(['synthetic/app/a.ts', 'synthetic/guarded/b.ts', 'handoff/x.md']);
    expect(outcome).toBe('ok');
    expect(asked).toEqual([`https://api.github.com/repos/${ENV.GITHUB_REPOSITORY}/commits/${MERGED.commit}`]);
    const row = audit(h).find((entry) => entry.op === 'fix_scope_violation');
    expect(row).toMatchObject({ via: 'ops', params: '{"guarded":1}', result: 'violation' });
    expect(itemOf(h, 'synthetic_slow').state).toBe('fixed_pending_verify');
  });

  it('takes nothing back when it kept off them, or GitHub does not say', async () => {
    for (const files of [['synthetic/app/a.ts', 'private'], null]) {
      const { h, asked, outcome } = await merged(files);
      expect(outcome).toBe('ok');
      expect(asked).toHaveLength(1);
      expect(audited(h, 'fix_scope_violation')).toEqual([]);
    }
  });

  it('may not be hidden behind a commit GitHub cannot be asked for', async () => {
    for (const commit of [COMMIT.slice(0, 12), COMMIT.toUpperCase(), 'main', '../../../user']) {
      const { h, asked, outcome } = await merged(['synthetic/guarded/b.ts'], commit);
      expect([asked, outcome], commit).toEqual([[], 'invalid_input']);
      expect(itemOf(h, 'synthetic_slow')).toMatchObject({ state: 'in_progress', report: null });
    }
  });
});

describe('what the owner was asked', () => {
  it('leaves the run’s list until they answer, whatever the answer', async () => {
    for (const yes of [true, false]) {
      const h = await ready(merges(9));
      const item = await asked(h, 'money');
      expect(await tickets(h, NOW + 2 * MINUTE)).toEqual([]);
      expect(code(await decide(h, item, 1, { kind: 'answer', yes }))).toBe('ok');
      const again = await ticket(h, NOW + HOUR);
      expect(again).toMatchObject({ why: 'owner', item: { report: { result: 'ask', answer: { yes } } } });
    }
  });
});
