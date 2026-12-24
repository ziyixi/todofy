import { expect, it } from 'vitest';
import rows from '../src/definitions.json' with { type: 'json' };
import { compile } from '../src/definitions.ts';
import { DAY } from '../src/store.ts';
import { emptyStore } from './memory-store.ts';

const plan = compile(
  rows.find((row) => row.id === 'page_changed') ??
    (() => {
      throw new Error('setup');
    })(),
);
const now = Date.parse('2026-12-12T09:00:00Z');
const start = {
  id: 'one',
  now,
  origin: 'assistant' as const,
  title: 'Example',
  inputs: { link: 'https://example.org/p' },
  item: {},
};

it('returns the original run before daily and pause checks, including aliases after the ten-minute window', () => {
  const db = emptyStore();
  expect(db.start(plan, start)).toMatchObject({ id: 'one' });
  expect(db.start(plan, { ...start, id: 'alias' })).toMatchObject({ id: 'one' });
  db.run("UPDATE runs SET state='done',ended=?,due=NULL", now + 1000);
  db.paused(plan.id, true, now);
  expect(db.start(plan, { ...start, id: 'alias', now: now + DAY })).toMatchObject({ id: 'one' });
  expect(db.start(plan, { ...start, inputs: { link: 'https://example.org/b' } })).toBe('INVALID_INPUT');
  expect(db.start(plan, { ...start, id: 'another', now: now + DAY })).toBe('FLOW_PAUSED');
  db.paused(plan.id, false, now);
  expect(db.start(plan, { ...start, id: 'another', now: now + 600000 })).toMatchObject({ id: 'another' });
});

it('keeps independent subjects separate, including page failures with different start times', () => {
  const db = emptyStore();
  const first = { ...start, origin: 'flow' as const, inputs: {}, subject: 'watches/page@1000' };
  expect(db.start(plan, first)).toMatchObject({ id: 'one' });
  expect(db.start(plan, { ...first, id: 'other', now: now + DAY })).toMatchObject({ id: 'one' });
  expect(db.start(plan, { ...first, id: 'two', subject: 'watches/page@2000' })).toMatchObject({ id: 'two' });
  db.clean(now + 401 * DAY);
  expect(db.find('one')?.state).toBe('running');
});
