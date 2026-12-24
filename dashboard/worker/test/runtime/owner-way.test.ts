/**
 * What reaches the owner and how their word comes back, through the real Worker in workerd (docs/design.md §11 and §14;
 * repairs.ts): a repair run's question in the assistant's brief, answered there, which wakes the next run with the
 * answer; one for wider access, which only Home takes, with a passkey proof for exactly that yes; and a step only the
 * owner can take, which Home looks at again once they said it is done. What closing or setting aside an error takes is
 * in runtime/ops-home.test.ts. Synthetic values only.
 */
import type * as W from '@ziyixi/proto/dashboard/ops/v1/ops_agent_wire';
import { afterEach, expect, it } from 'vitest';
import { HOUR, MIN, Repairs, signal, T } from './repairs.ts';

let r: Repairs;
afterEach(async () => {
  await r.flows.dispose();
});

const SUMMARY = 'Synthetic: the parser runs out of its share.';
const STEP = '合成：可以这样做吗？';

/** A parser error a repair run took at T + 35 min and asked the owner about, as `ask`: what the brief has for them. */
async function asked(ask: 'money' | 'access'): Promise<W.AskEntry> {
  await r.reports('mail-hero', signal('parse_failed'));
  await r.tick(T, T + 30 * MIN);
  expect(await r.wakes(T + 31 * MIN)).toBe(1);
  const ticket = await r.ticket(T + 35 * MIN);
  const report = { result: 'ask', summary: SUMMARY, ask, step: STEP } as const;
  expect(await r.report(ticket, report, T + 40 * MIN)).toMatchObject({ ok: true, item: { state: 'new' } });
  expect(await r.held('parse_failed')).toBe('owner new');
  const { asks, broken } = await r.brief(T + 45 * MIN);
  const [entry, ...more] = asks.items;
  if (entry === undefined || more.length > 0) throw new Error('not one synthetic question');
  expect(entry).toMatchObject({ kind: ask, step: STEP, summary: { text: SUMMARY, agent_authored: true } });
  // It is still broken, and in the owner's hands: nobody works on it and no run is woken.
  expect(broken.items).toMatchObject([{ id: entry.id, handler: 'owner' }]);
  await r.tick(T + HOUR);
  expect(await r.wakes(T + HOUR + MIN)).toBe(0);
  return entry;
}

it("takes the answer to a run's question through the assistant, and wakes the next run with it", async () => {
  r = await Repairs.start();
  const question = await asked('money');
  // The assistant can answer it: no page of Home is named.
  expect(question.home_path).toBeNull();
  const answered = T + 2 * HOUR;
  expect(await r.decide(question, { kind: 'answer', yes: true }, answered)).toMatchObject({
    ok: true,
    item: { id: question.id, state: 'new' },
  });
  // The answer leaves the wake to the Alarm at once, not to the next tick.
  expect(await r.held('parse_failed')).toBe('claude new');
  expect(await r.wakes(answered + MIN)).toBe(1);
  expect((await r.brief(answered + 2 * MIN)).asks.items).toEqual([]);
  expect(await r.ticket(answered + 5 * MIN)).toMatchObject({
    why: 'owner',
    view: { item: { id: question.id, report: { result: 'ask', ask: 'money', answer: true } } },
  });
  // The question is answered: a second answer has nothing to answer.
  expect(await r.decide(question, { kind: 'answer', yes: false }, answered + 6 * MIN)).toMatchObject({
    ok: false,
    code: 'item_changed',
  });
});

it('takes a yes to wider access only on Home, with a passkey proof for exactly that yes', async () => {
  r = await Repairs.start();
  const question = await asked('access');
  expect(question.home_path).toBe(`/#/items/${question.id}`);
  const answered = T + 2 * HOUR;
  expect(await r.decide(question, { kind: 'answer', yes: true }, answered)).toEqual({
    ok: false,
    code: 'home_only',
    home_path: '/#/items',
    item: null,
  });

  await r.openHome(answered);
  const page = await r.page(question.id);
  expect(page).toMatchObject({ handler: 'owner', report: { ask: 'access', step: STEP, answer: null } });
  expect(page.decisions).toContain('answer');
  expect(page.passkey_decisions).toContain('yes');
  const yes = { kind: 'answer', yes: true };
  const refused = (code: string) => ({ status: 403, reason: 'PASSKEY_REQUIRED', code });
  expect(await r.decideOnHome(page, yes)).toEqual(refused('passkey_required'));
  const close = await r.flows.prove({ kind: 'decide', item: question.id, decision: 'close' });
  expect(await r.decideOnHome(page, yes, close)).toEqual(refused('purpose_mismatch'));
  expect(await r.held('parse_failed')).toBe('owner new');
  const proof = await r.flows.prove({ kind: 'decide', item: question.id, decision: 'yes' });
  expect(await r.decideOnHome(page, yes, proof)).toBe('new');

  expect(await r.held('parse_failed')).toBe('claude new');
  expect(await r.wakes(answered + MIN)).toBe(1);
  expect(await r.ticket(answered + 5 * MIN)).toMatchObject({
    why: 'owner',
    view: { item: { id: question.id, report: { ask: 'access', answer: true } } },
  });
  // The item's record tells who said yes, and that a passkey signed it.
  const { history, report } = await r.page(question.id);
  expect(report).toMatchObject({ ask: 'access', answer: true });
  expect(history.map((row) => [row.via, row.op, row.result])).toEqual(
    expect.arrayContaining([
      ['ops_owner', 'answer', 'home_only'],
      ['home', 'passkey_proof', 'ok'],
      ['home', 'answer', 'ok'],
    ]),
  );
});

it('asks the owner for a step only they can take, looks again when they say it is done, and leaves what follows from it', async () => {
  r = await Repairs.start();
  const at = (code: string) => ({ ...signal(code), severity: 'critical' }) as const;
  await r.reports('mailsort', at('gmail_auth_failed'), signal('sync_stale'));
  await r.tick(T, T + 30 * MIN);
  expect(await r.held('gmail_auth_failed')).toBe('owner new');
  const first = await r.brief(T + 35 * MIN);
  expect(first.asks.items).toMatchObject([{ app: 'mailsort', kind: 'step', summary: null, home_path: null }]);
  const [step] = first.asks.items;
  if (step === undefined) throw new Error('no synthetic step');
  expect(await r.wakes(T + 36 * MIN)).toBe(0);

  expect(await r.decide(step, { kind: 'owner_done' }, T + HOUR)).toMatchObject({
    ok: true,
    item: { state: 'fixed_pending_verify' },
  });
  expect((await r.brief(T + HOUR + MIN)).asks.items).toEqual([]);
  // Three hours later the error is still there: Home asks again.
  await r.tick(T + 2 * HOUR, T + 4 * HOUR);
  const [again] = (await r.brief(T + 4 * HOUR + MIN)).asks.items;
  expect(again).toMatchObject({ id: step.id, kind: 'step', step: step.step });
  if (again === undefined) throw new Error('no synthetic step');
  expect(await r.decide(again, { kind: 'owner_done' }, T + 5 * HOUR)).toMatchObject({ ok: true });
  // It helped: the error and the one that followed from it are gone, and nobody was woken for either.
  await r.reports('mailsort');
  await r.tick(T + 6 * HOUR, T + 12 * HOUR);
  expect(await r.item('gmail_auth_failed')).toMatchObject({ state: 'closed', reason: 'recovered' });
  expect(await r.home.probeSelect("SELECT code FROM ops_items WHERE state <> 'closed'")).toEqual([]);
  expect(await r.wakes(T + 12 * HOUR + MIN)).toBe(0);
});
