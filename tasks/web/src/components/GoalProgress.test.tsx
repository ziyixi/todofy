import type { ReactNode } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { create } from '@ziyixi/proto/protobuf';
import { GoalProgressSchema } from '@ziyixi/proto/tasks/ui/v1/goals_pb';
import { GoalProgress, goalDate } from './GoalProgress';

vi.mock('./Dialog', () => ({
  Dialog: ({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) => (
    <section role="dialog" aria-label={title}>
      <button onClick={onClose}>Close dialog</button>
      {children}
    </section>
  ),
}));
afterEach(cleanup);

it('uses account-local Today and shows the year on earlier progress or milestones', () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-01-01T07:30:00Z'));
  const timestamp = (value: string) => ({
    seconds: BigInt(Date.parse(value) / 1000),
  });
  try {
    expect(goalDate(timestamp('2026-01-01T06:00:00Z'), 'America/Los_Angeles')).toBe('Today');
    expect(goalDate(timestamp('2024-12-31T12:00:00Z'), 'America/Los_Angeles')).toContain('2024');
  } finally {
    vi.useRealTimers();
  }
});

it('opens a progress note again with what was typed, each note and each new one its own', () => {
  const entry = create(GoalProgressSchema, { id: 'note', name: 'goalProgress/note', note: 'Synthetic saved note' });
  const page = (keyResultId: string) => (
    <GoalProgress
      key={keyResultId}
      keyResultId={keyResultId}
      entries={[entry]}
      nextPage=""
      loading={false}
      timeZone="UTC"
      onMore={() => {}}
      onChanged={() => Promise.resolve()}
    />
  );
  const { rerender } = render(page('first'));
  const press = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
  const note = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Progress note' });
  press('Record progress');
  fireEvent.change(note(), { target: { value: 'Synthetic typed note' } });
  press('Close dialog');
  press(/^Edit progress/u);
  expect(note().value).toBe('Synthetic saved note');
  press('Close dialog');
  rerender(page('second'));
  press('Record progress');
  expect(note().value).toBe('');
  press('Close dialog');
  rerender(page('first'));
  press('Record progress');
  expect(note().value).toBe('Synthetic typed note');
  press('Cancel');
  press('Record progress');
  expect(note().value).toBe('');
});
