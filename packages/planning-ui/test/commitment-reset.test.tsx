import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { resetsTonight } from '../src/weekly-review';
import { createPrototype, describeError } from './fixture';
import type { Language, PlusActions } from '../src/model';

// The fixture's today is Tuesday 2026-10-13 and its reset the Sunday after it.
beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-10-13T12:00:00Z'), toFake: ['Date'] });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

async function openPlan(actions: PlusActions, language: Language = 'en') {
  render(
    <App
      view="plan"
      language={language}
      actions={actions}
      describeError={describeError}
      onOpenTask={() => undefined}
    />,
  );
  return within(await screen.findByRole('region', { name: language === 'zh' ? '本周承诺' : 'Committed' }));
}
const panel = () => within(screen.getByRole('dialog', { name: 'Next weekly reset' }));

it("moves the next reset from Committed's title row, and back to its Sunday", async () => {
  const actions = createPrototype();
  const move = vi.spyOn(actions, 'moveReset');
  const committed = await openPlan(actions);
  const trigger = committed.getByRole('button', { name: 'Resets Sun, Oct 18' });
  expect(trigger.classList.contains('is-moved')).toBe(false);
  fireEvent.click(trigger);
  // The reset's day has the focus, so the arrows work at once.
  expect(document.activeElement?.getAttribute('data-day')).toBe('2026-10-18');
  expect(
    panel().getByText(/As Sun, Oct 18 begins, .* Those chosen on Sat, Oct 17 stay\. Later resets are on Sundays\./u),
  ).toBeTruthy();
  // Nothing to go back to, and neither today nor a day past four weeks can be chosen.
  expect(panel().queryByRole('button', { name: /^Back to/u })).toBeNull();
  expect(
    panel()
      .getByRole('gridcell', { name: /Oct 13/u })
      .getAttribute('aria-disabled'),
  ).toBe('true');
  fireEvent.click(panel().getByRole('gridcell', { name: /Oct 13/u }));
  expect(move).not.toHaveBeenCalled();

  fireEvent.click(panel().getByRole('gridcell', { name: /Oct 25/u }));
  expect(screen.queryByRole('dialog', { name: 'Next weekly reset' })).toBeNull();
  const moved = await committed.findByRole('button', { name: 'Resets Sun, Oct 25' });
  expect(move.mock.calls).toEqual([['2026-10-25', '']]);
  expect(moved.classList.contains('is-moved')).toBe(true);

  await waitFor(() => expect(moved.getAttribute('aria-disabled')).toBeNull());
  fireEvent.click(moved);
  fireEvent.click(panel().getByRole('button', { name: 'Back to Sun, Oct 18' }));
  await committed.findByRole('button', { name: 'Resets Sun, Oct 18' });
  expect(move.mock.lastCall).toEqual(['2026-10-18', '1']);
});

it("shows the reset in Week's Committed too, in the page's language", async () => {
  await openPlan(createPrototype());
  fireEvent.click(screen.getByRole('tab', { name: 'Week' }));
  expect(screen.getByRole('button', { name: 'Resets Sun, Oct 18' })).toBeTruthy();
  cleanup();
  const committed = await openPlan(createPrototype(), 'zh');
  fireEvent.click(committed.getByRole('button', { name: '10月18日周日 0 点重置' }));
  expect(screen.getByRole('dialog', { name: '下一次重置' }).textContent).toContain('10月17日周六当天选的承诺留下');
});

it('says on the last day before it that the marked commitments stay', async () => {
  const committed = await openPlan(createPrototype());
  fireEvent.click(committed.getByRole('button', { name: 'Resets Sun, Oct 18' }));
  fireEvent.click(panel().getByRole('gridcell', { name: /Oct 14/u }));
  const moved = await committed.findByRole('button', { name: 'Resets Wed, Oct 14' });
  await waitFor(() => expect(moved.getAttribute('aria-disabled')).toBeNull());
  fireEvent.click(moved);
  expect(panel().getByText(/Those marked “Kept for next week” in the weekly review stay\./u)).toBeTruthy();
});

it('names the commitments already kept beside those of the last day', async () => {
  const actions = createPrototype();
  const load = actions.load.bind(actions);
  actions.load = async (...args) => {
    const data = await load(...args);
    return { ...data, plan: { ...data.plan, nextWeekTaskIds: ['task-1'] } };
  };
  const committed = await openPlan(actions);
  fireEvent.click(committed.getByRole('button', { name: 'Resets Sun, Oct 18' }));
  expect(panel().getByText(/Those already kept for next week and those chosen on Sat, Oct 17 stay\./u)).toBeTruthy();
});

it('says nothing about the reset while the Worker does not answer one', async () => {
  const actions = createPrototype();
  const load = actions.load.bind(actions);
  actions.load = async (...args) => {
    const data = await load(...args);
    return { ...data, plan: { ...data.plan, reset: undefined } };
  };
  const committed = await openPlan(actions);
  expect(committed.queryByRole('button', { name: /^Resets/u })).toBeNull();
});

it('keeps a commitment over the reset on the day before it, whichever day that is', () => {
  const plan = { week: '2026-10-12', today: '2026-10-17' };
  const reset = (date: string) => ({ date, usualDate: '2026-10-18', etag: '1' });
  expect(resetsTonight(plan)).toBe(true);
  expect(resetsTonight({ ...plan, reset: reset('2026-10-18') })).toBe(true);
  expect(resetsTonight({ ...plan, reset: reset('2026-10-25') })).toBe(false);
  expect(resetsTonight({ ...plan, today: '2026-10-14', reset: reset('2026-10-15') })).toBe(true);
});
