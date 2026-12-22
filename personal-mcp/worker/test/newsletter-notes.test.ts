import { expect, it } from 'vitest';
import { EDITIONS_KEPT, NewsletterNotesStore, registerNewsletterTools } from '../src/newsletter-notes.ts';
import { createTestWorkStorage, createToolCaller, uuid } from './harness.ts';

const edition = (issue_date: string) => ({
  issue_date,
  title: `Synthetic edition ${issue_date}`,
  sent_at: `${issue_date}T15:20:00Z`,
  items: [{ heading: 'Synthetic headline one', line: 'Synthetic line one.' }, { heading: 'Synthetic headline two' }],
});

function setup() {
  const store = new NewsletterNotesStore(createTestWorkStorage());
  const call = createToolCaller('newsletter-notes-test', (server) => {
    registerNewsletterTools(server, store);
  });
  return { store, call };
}

it('keeps the newest editions the newsletter shares and reads the newest or a given date', async () => {
  const { store, call } = setup();
  expect((await call('newsletter_today', {})).result?.structuredContent).toEqual({ edition: null, feedback: [] });

  for (let day = 1; day <= EDITIONS_KEPT + 2; day++)
    store.putEdition(edition(`2026-11-${String(day).padStart(2, '0')}`));
  store.putEdition({ ...edition('2026-11-16'), title: 'Synthetic corrected edition' }, '2026-11-16T16:00:00Z');
  expect((await call('newsletter_today', {})).result?.structuredContent).toEqual({
    edition: {
      issue_date: '2026-11-16',
      title: 'Synthetic corrected edition',
      sent_at: '2026-11-16T15:20:00Z',
      received_at: '2026-11-16T16:00:00Z',
      items: [
        { heading: 'Synthetic headline one', line: 'Synthetic line one.' },
        { heading: 'Synthetic headline two', line: '' },
      ],
    },
    feedback: [],
  });
  expect((await call('newsletter_today', { issue_date: '2026-11-03' })).result?.structuredContent).toMatchObject({
    edition: { issue_date: '2026-11-03' },
  });
  // The two oldest fell out of the 14 kept.
  expect((await call('newsletter_today', { issue_date: '2026-11-02' })).result?.structuredContent).toMatchObject({
    edition: null,
  });

  for (const bad of [
    { ...edition('2026-11-17'), items: [] },
    { ...edition('2026-11-17'), issue_date: '17 Nov' },
    { ...edition('2026-11-17'), extra: 'synthetic' },
  ]) {
    expect(() => store.putEdition(bad)).toThrow('invalid_input');
  }
});

it('remembers which reminders the newest edition showed, and never shows the keys as headlines', async () => {
  const { store, call } = setup();
  expect(store.reminded()).toBeNull();
  const keys = ['todo.tasks.synthetic-1', 'account.todofy.synthetic_2'];
  store.putEdition({ ...edition('2026-11-16'), reminders: keys });
  store.putEdition(edition('2026-11-15'));
  expect(store.reminded()).toEqual({ issue_date: '2026-11-16', keys });
  expect((await call('newsletter_today', {})).result?.structuredContent).not.toHaveProperty('edition.reminders');
  store.putEdition(edition('2026-11-17'));
  expect(store.reminded()).toEqual({ issue_date: '2026-11-17', keys: [] });
  expect(() => store.putEdition({ ...edition('2026-11-18'), reminders: ['Synthetic words'] })).toThrow('invalid_input');
});

it("records the owner's feedback idempotently, serves the active ones, and retires one on request", async () => {
  const { store, call } = setup();
  const now = Date.parse('2026-12-08T16:00:00Z');
  const add = {
    request_id: uuid(1),
    kind: 'less',
    text: 'Synthetic: fewer routine funding rounds',
    issue_date: '2026-12-08',
    heading: 'Synthetic headline one',
  };
  const added = await call('newsletter_feedback_add', add);
  expect(added.result?.structuredContent).toMatchObject({
    replayed: false,
    feedback: {
      id: uuid(1),
      kind: 'less',
      text: add.text,
      issue_date: '2026-12-08',
      heading: 'Synthetic headline one',
    },
  });
  expect((await call('newsletter_feedback_add', add)).result?.structuredContent).toMatchObject({ replayed: true });
  const conflict = await call('newsletter_feedback_add', { ...add, text: 'Synthetic other words' });
  expect(conflict.result?.isError || conflict.error !== undefined).toBe(true);

  store.addFeedback(
    { request_id: uuid(2), kind: 'more', text: 'Synthetic: more chip supply news' },
    '2026-12-01T00:00:00Z',
  );
  store.addFeedback({ request_id: uuid(3), kind: 'note', text: 'Synthetic old note' }, '2026-08-01T00:00:00Z');
  expect(store.activeFeedback(now).map((item) => item.id)).toEqual([uuid(1), uuid(2)]);

  expect((await call('newsletter_feedback_remove', { id: uuid(2) })).result?.structuredContent).toEqual({
    id: uuid(2),
    removed: true,
  });
  expect((await call('newsletter_feedback_remove', { id: uuid(2) })).result?.structuredContent).toEqual({
    id: uuid(2),
    removed: true,
  });
  const unknown = await call('newsletter_feedback_remove', { id: uuid(9) });
  expect(unknown.result?.isError || unknown.error !== undefined).toBe(true);
  expect(store.activeFeedback(now).map((item) => item.id)).toEqual([uuid(1)]);

  const bad = await call('newsletter_feedback_add', { request_id: uuid(4), kind: 'never', text: 'Synthetic' });
  expect(bad.result?.isError || bad.error !== undefined).toBe(true);
});
