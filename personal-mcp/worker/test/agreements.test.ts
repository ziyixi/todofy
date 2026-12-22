import { ReadAgreementsResponseSchema } from '@ziyixi/proto/assistant/records/v1/records_service_pb';
import { fromWire } from '@ziyixi/proto/wire-json';
import { expect, it } from 'vitest';
import {
  ACTIVE_MAX,
  type AgreementInput,
  AGREEMENTS_MAX,
  AgreementStore,
  REVIEWS_SHOWN,
  VERSIONS_MAX,
} from '../src/agreements.ts';
import { createTestWorkStorage } from './harness.ts';

const at = (time: string) => Date.parse(time);
const NOW = at('2030-01-10T20:00:00Z');
const rule: AgreementInput = {
  key: 'quiet-evenings',
  title: 'Synthetic evenings',
  subject: 'Synthetic subject',
  kind: 'preference',
  text: 'Synthetic: say nothing after 21:00.',
  quote: 'Synthetic words.',
  decided_on: '2030-01-05',
  source: 'owner',
};

function setup() {
  return new AgreementStore(createTestWorkStorage());
}

it('keeps each wording as a version, and hands readers the current one', () => {
  const store = setup();
  expect(store.set(rule, NOW)).toEqual({ key: 'quiet-evenings', recorded: 'new' });
  expect(store.set({ ...rule, title: 'Synthetic nights' }, NOW + 1000)).toEqual({
    key: 'quiet-evenings',
    recorded: 'unchanged_text',
  });
  const text = 'Synthetic: say nothing after 22:00.';
  expect(store.set({ ...rule, text, decided_on: undefined, source: 'review' }, NOW + 2000)).toEqual({
    key: 'quiet-evenings',
    recorded: 'new_version',
    replaced: rule.text,
  });
  expect(store.active('assistant', NOW)).toEqual([
    { key: 'quiet-evenings', kind: 'preference', text, decided_on: '2030-01-10', expires_on: null, mutes: [] },
  ]);
  const view = store.view(NOW + 3000);
  expect(() => fromWire(ReadAgreementsResponseSchema, view, { strict: true })).not.toThrow();
  expect(view.agreements[0]?.versions).toEqual([
    {
      text: rule.text,
      quote: 'Synthetic words.',
      decided_on: '2030-01-05',
      recorded_at: '2030-01-10T20:00:00.000Z',
      ended_at: '2030-01-10T20:00:02.000Z',
      source: 'owner',
    },
    {
      text,
      quote: 'Synthetic words.',
      decided_on: '2030-01-10',
      recorded_at: '2030-01-10T20:00:02.000Z',
      ended_at: null,
      source: 'review',
    },
  ]);
});

it('hands each reader only what is meant for it, in force on its day in the owner’s zone', () => {
  const store = setup();
  store.set(rule, NOW);
  store.set({ ...rule, key: 'for-both', audiences: ['newsletter', 'assistant'], mutes: ['bill.card'] }, NOW);
  store.set({ ...rule, key: 'until-friday', expires_on: '2030-01-11', audiences: ['newsletter'] }, NOW);
  const keys = (audience: 'assistant' | 'newsletter', now: number) => store.active(audience, now).map(({ key }) => key);
  expect(keys('assistant', NOW)).toEqual(['for-both', 'quiet-evenings']);
  expect(keys('newsletter', NOW)).toEqual(['for-both', 'until-friday']);
  // 01-12 in UTC is still the last day in the owner's zone.
  expect(keys('newsletter', at('2030-01-12T07:59:00Z'))).toContain('until-friday');
  expect(keys('newsletter', at('2030-01-12T08:00:00Z'))).toEqual(['for-both']);
  expect(store.active('newsletter', NOW)[0]?.mutes).toEqual(['bill.card']);
  // A later wording that names no reader, reminder or last day keeps them.
  store.set({ ...rule, key: 'for-both', text: 'Synthetic: another wording.' }, NOW);
  expect(store.active('newsletter', NOW)[0]).toMatchObject({ key: 'for-both', mutes: ['bill.card'] });
});

it('takes one back and puts it in force again, and lists the ended ones on request', () => {
  const store = setup();
  store.set(rule, NOW);
  expect(store.retire(rule.key, NOW + 1000)).toEqual({
    key: rule.key,
    retired: true,
    retired_at: '2030-01-10T20:00:01.000Z',
  });
  expect(store.retire(rule.key, NOW + 2000)).toMatchObject({ retired: false, retired_at: '2030-01-10T20:00:01.000Z' });
  expect(store.active('assistant', NOW)).toEqual([]);
  expect(store.list({ ended: false }, NOW)).toEqual({ agreements: [], last_reviewed_at: null });
  expect(store.list({ ended: true, subject: 'Synthetic subject' }, NOW)).toMatchObject({
    agreements: [{ key: rule.key, state: 'retired', text: rule.text, audiences: ['assistant'] }],
  });
  expect(store.list({ ended: true, subject: 'Another' }, NOW)).toMatchObject({ agreements: [] });
  // The same words again are a new version: it was not in force in between.
  expect(store.set(rule, NOW + 3000)).toMatchObject({ recorded: 'new_version' });
  expect(store.active('assistant', NOW)).toHaveLength(1);
  expect(() => store.retire('nothing', NOW)).toThrow('No agreement has this key.');
});

it('bounds the agreements, their versions, what a reader is handed and the comparisons shown', () => {
  const store = setup();
  for (let index = 0; index < AGREEMENTS_MAX; index++) store.set({ ...rule, key: `rule-${String(index)}` }, NOW);
  expect(() => store.set({ ...rule, key: 'one-more' }, NOW)).toThrow('The store is full.');
  expect(store.active('assistant', NOW)).toHaveLength(ACTIVE_MAX.assistant);
  for (let index = 0; index < VERSIONS_MAX + 2; index++)
    store.set({ ...rule, key: 'rule-1', text: `Synthetic wording ${String(index)}.` }, NOW + index);
  for (let index = 0; index < REVIEWS_SHOWN + 1; index++)
    store.review({ compared: index, added: 0, changed: 0 }, NOW + index);
  const view = store.view(NOW);
  expect(() => fromWire(ReadAgreementsResponseSchema, view, { strict: true })).not.toThrow();
  const versions = view.agreements.find((entry) => entry.key === 'rule-1')?.versions ?? [];
  expect(versions).toHaveLength(VERSIONS_MAX);
  expect(versions.at(-1)?.text).toBe(`Synthetic wording ${String(VERSIONS_MAX + 1)}.`);
  expect(view.reviews.map((review) => review.compared)[0]).toBe(REVIEWS_SHOWN);
  expect(view.reviews).toHaveLength(REVIEWS_SHOWN);
  expect(store.list({ ended: false }, NOW).last_reviewed_at).toBe('2030-01-10T20:00:00.012Z');
});

it('refuses a day that is not one, or a decision from tomorrow', () => {
  const store = setup();
  expect(() => store.set({ ...rule, decided_on: '2030-02-30' }, NOW)).toThrow('decided_on must be a real date');
  expect(() => store.set({ ...rule, expires_on: '2030-13-01' }, NOW)).toThrow('expires_on must be a real date');
  expect(() => store.set({ ...rule, decided_on: '2030-01-11' }, NOW)).toThrow('decided_on cannot be after today.');
  expect(store.active('assistant', NOW)).toEqual([]);
});
