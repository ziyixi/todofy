import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { usePlusData } from '../src/app-data';
import { createPrototype, describeError } from './fixture';
import type { PlusActions, PlusData, PlusSnapshot, View } from '../src/model';
import { settle } from './setup';

afterEach(cleanup);

function mount(
  actions: PlusActions,
  view: View = 'plan',
  snapshot?: PlusSnapshot,
  onSnapshot?: (snapshot?: PlusSnapshot) => void,
) {
  return render(
    <App
      actions={actions}
      view={view}
      language="en"
      onOpenTask={() => {}}
      describeError={describeError}
      snapshot={snapshot}
      onSnapshot={onSnapshot}
    />,
  );
}
function moveButtons() {
  return screen.getAllByRole<HTMLButtonElement>('button', {
    name: /^Move outcome:/u,
  });
}
function scheduled(date: string, id: string) {
  return document.querySelector(
    `.planning-calendar-day[data-date="${date}"] .planning-calendar-step[data-task-id="${id}"]`,
  );
}
function held(actions: PlusActions) {
  const reads: ((data: PlusData) => void)[] = [];
  const original = actions.load;
  actions.load = vi.fn(() => new Promise<PlusData>((resolve) => reads.push(resolve)));
  return { reads, original };
}

it('keeps the board usable during a refresh and never shows an older read over a newer write', async () => {
  const actions = createPrototype();
  mount(actions);
  await screen.findByRole('region', { name: 'Committed' });
  fireEvent.click(screen.getByRole('tab', { name: 'Week' }));
  const before = await actions.load();
  const { reads, original } = held(actions);
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  expect(document.querySelector('.plus-page-header .plus-spin')).toBeTruthy();
  const remove = screen.getByRole<HTMLButtonElement>('button', {
    name: 'Remove from 2026-10-14: Clear out the old development branch',
  });
  expect(remove.disabled).toBe(false);
  fireEvent.click(remove);
  await waitFor(() => expect(scheduled('2026-10-14', 'cleanup')).toBeNull());
  actions.load = original;
  // The read began before the write, so it is discarded and read again.
  await settle(() => reads[0]!(before));
  await waitFor(() => expect(document.querySelector('.plus-page-header .plus-spin')).toBeNull());
  expect(scheduled('2026-10-14', 'cleanup')).toBeNull();
  expect((await actions.load()).days.find((day) => day.date === '2026-10-14')?.taskIds).toEqual([]);
});

it('shows confirmed queue and Bet results without reading the week or plan again', async () => {
  const actions = createPrototype();
  const load = vi.spyOn(actions, 'load');
  const loadDays = vi.spyOn(actions, 'loadDays');
  mount(actions);
  await screen.findByRole('region', { name: 'Committed' });
  fireEvent.click(screen.getByRole('tab', { name: 'Week' }));
  fireEvent.click(
    screen.getByRole('button', {
      name: 'Remove from 2026-10-12: Check the layout on a phone',
    }),
  );
  await waitFor(() => expect(scheduled('2026-10-12', 'layout')).toBeNull());

  const goals = within(screen.getByRole('region', { name: 'Weekly goals' }));
  fireEvent.click(goals.getByRole('button', { name: /^Edit work goal:/u }));
  const input = goals.getByRole('textbox');
  fireEvent.change(input, { target: { value: 'Shown from its answer' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  await goals.findByRole('button', {
    name: 'Edit work goal: Shown from its answer',
  });
  expect(load).toHaveBeenCalledOnce();
  expect(loadDays).not.toHaveBeenCalled();
});

it('re-reads on returning to the tab only after a minute and without disabling controls', async () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
  const actions = createPrototype();
  const load = vi.spyOn(actions, 'load');
  mount(actions);
  await screen.findByRole('region', { name: 'Committed' });
  const visible = () =>
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: 'visible',
  });
  now.mockReturnValue(1_000_000 + 59_000);
  visible();
  expect(load).toHaveBeenCalledOnce();
  now.mockReturnValue(1_000_000 + 60_000);
  const { reads, original } = held(actions);
  visible();
  expect(actions.load).toHaveBeenCalledOnce();
  expect(
    (
      screen.getAllByRole('button', {
        name: /^Move outcome:/u,
      })[0] as HTMLButtonElement
    ).disabled,
  ).toBe(false);
  await act(async () => reads[0]!(await original()));
  await waitFor(() => expect(document.querySelector('.plus-page-header .plus-spin')).toBeNull());
});

it('keeps a confirmed completion visible but pending until the re-read shows the result', async () => {
  const actions = createPrototype();
  mount(actions, 'focus');
  const checkbox = await screen.findByRole<HTMLButtonElement>('button', {
    name: 'Complete task: Write the introduction',
  });
  const { reads, original } = held(actions);
  fireEvent.click(checkbox);
  await waitFor(() => expect(checkbox.disabled).toBe(true));
  expect(checkbox.getAttribute('aria-label')).toBe('Complete task: Write the introduction, Updating…');
  const block = document.querySelector('.plus-focus-slot[data-task-id="copy"]')!;
  expect(block.querySelector('[aria-busy=true]')).toBeTruthy();
  expect(screen.getByRole('img', { name: 'Updating…' })).toBeTruthy();
  expect(
    screen.getByRole<HTMLButtonElement>('button', {
      name: 'Start: Write the introduction',
    }).disabled,
  ).toBe(true);
  // Other steps stay usable while the completion is re-read.
  expect(
    screen.getByRole<HTMLButtonElement>('button', {
      name: 'Complete task: Outline three questions for the check-in',
    }).disabled,
  ).toBe(false);
  await act(async () => reads[0]!(await original()));
  await waitFor(() => expect(screen.queryByText('Write the introduction')).toBeNull());
});

it('paints remembered data at once on re-entry and re-reads it in the background', async () => {
  const actions = createPrototype();
  const data = await actions.load();
  const kept = vi.fn();
  const { reads, original } = held(actions);
  render(
    <App
      actions={actions}
      view="plan"
      language="en"
      onOpenTask={() => {}}
      describeError={describeError}
      snapshot={{ data, readAt: 0 }}
      onSnapshot={kept}
    />,
  );
  expect(screen.queryByText('Loading your plan…')).toBeNull();
  const committed = within(screen.getByRole('region', { name: 'Committed' }));
  expect(actions.load).toHaveBeenCalledOnce();
  expect(document.querySelector('.plus-page-header .plus-spin')).toBeTruthy();
  // It may predate a completion or midnight, so writes wait for this visit's read.
  expect(moveButtons().every((button) => button.disabled)).toBe(true);
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Refresh' }).disabled).toBe(false);
  const fresh = await original();
  fresh.plan.tasks = fresh.plan.tasks.map((task) => (task.id === 'cleanup' ? { ...task, stage: 'committed' } : task));
  await settle(() => reads[0]!(fresh));
  expect(committed.getByText('Clear out the old development branch')).toBeTruthy();
  expect(moveButtons().some((button) => button.disabled)).toBe(false);
  const readAt: unknown = expect.any(Number);
  expect(kept).toHaveBeenLastCalledWith({ data: fresh, readAt });
});

it("keeps a remembered other week but follows the server's current week after a rollover", async () => {
  const actions = createPrototype();
  const browsed = await actions.load('2026-10-18');
  const ended = await actions.load('2026-10-04');
  ended.plan.week = '2026-10-05';
  const dates = () =>
    [...document.querySelectorAll('.planning-calendar-day')].map((day) => day.getAttribute('data-date'));
  for (const [snapshot, first] of [
    [browsed, '2026-10-18'],
    [ended, '2026-10-11'],
  ] as const) {
    render(
      <App
        actions={actions}
        view="plan"
        language="en"
        onOpenTask={() => {}}
        describeError={describeError}
        snapshot={{ data: snapshot, readAt: 0 }}
      />,
    );
    fireEvent.click(screen.getByRole('tab', { name: 'Week' }));
    await waitFor(() => expect(document.querySelector('.plus-page-header .plus-spin')).toBeNull());
    expect(dates()[0]).toBe(first);
    cleanup();
  }
});

it('does not complete a task again from a board remembered before its re-read landed', async () => {
  const actions = createPrototype();
  const complete = vi.spyOn(actions, 'completeTask');
  let kept: PlusSnapshot | undefined;
  const keep = (next?: PlusSnapshot) => (kept = next);
  mount(actions, 'focus', undefined, keep);
  const checkbox = await screen.findByRole('button', {
    name: 'Complete task: Write the introduction',
  });
  const { reads, original } = held(actions);
  await settle(() => fireEvent.click(checkbox));
  expect(complete).toHaveBeenCalledOnce();
  // The owner leaves Plus before the re-read lands, then comes back.
  cleanup();
  mount(actions, 'focus', kept, keep);
  const again = screen.getByRole<HTMLButtonElement>('button', {
    name: 'Complete task: Write the introduction',
  });
  expect(again.disabled).toBe(true);
  fireEvent.click(again);
  expect(
    screen.getByRole<HTMLButtonElement>('button', {
      name: 'Start: Write the introduction',
    }).disabled,
  ).toBe(true);
  const fresh = await original();
  for (const read of reads) await settle(() => read(fresh));
  await waitFor(() => expect(screen.queryByText('Write the introduction')).toBeNull());
  expect(complete).toHaveBeenCalledOnce();
});

it('shows only the error when the first read after re-entry fails, and forgets the remembered board', async () => {
  const actions = createPrototype();
  const data = await actions.load();
  const keep = vi.fn();
  actions.load = vi.fn(() => {
    return Promise.reject(new Error('Connection expired or revoked. Open connection settings.'));
  });
  mount(actions, 'plan', { data, readAt: 0 }, keep);
  await screen.findByRole('alert');
  expect(screen.queryByRole('region', { name: 'Committed' })).toBeNull();
  // App reports the snapshot from an effect, which can run after the alert renders.
  await waitFor(() => expect(keep).toHaveBeenLastCalledWith(undefined));
});

it('never lets an older overlapping read replace a newer one', async () => {
  const actions = createPrototype();
  mount(actions);
  await screen.findByRole('region', { name: 'Committed' });
  const before = await actions.load();
  const { reads, original } = held(actions);
  const refresh = screen.getByRole('button', { name: 'Refresh' });
  fireEvent.click(refresh);
  fireEvent.click(refresh);
  expect(reads).toHaveLength(2);
  // Another device commits a task between the two reads; the newer read lands first.
  const newer = await original();
  newer.plan.tasks = newer.plan.tasks.map((task) => (task.id === 'cleanup' ? { ...task, stage: 'committed' } : task));
  await settle(() => reads[1]!(newer));
  await settle(() => reads[0]!(before));
  expect(
    within(screen.getByRole('region', { name: 'Committed' })).getByText('Clear out the old development branch'),
  ).toBeTruthy();
});

it('clears a week error after a successful load without clearing a write failure', async () => {
  const actions = createPrototype();
  const data = await actions.load();
  vi.spyOn(actions, 'loadDays').mockRejectedValueOnce(new Error('week unavailable'));
  const { result } = renderHook(() =>
    usePlusData({
      actions,
      language: 'en',
      describeError,
      snapshot: { data, readAt: Date.now() },
      background: false,
    }),
  );
  const read = () =>
    act(async () => {
      await result.current.changeWeek('2026-10-18');
    });
  await read();
  expect(result.current.error).toBe('week unavailable');
  await read();
  expect(result.current.error).toBe('');
  act(() => result.current.setError('save failed'));
  await read();
  expect(result.current.error).toBe('save failed');
});
