import { useState } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { DateCalendar } from './DateCalendar';
import { SchedulePicker } from './SchedulePicker';
import { RecurrencePicker } from './RecurrencePicker';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('allows clearing and retyping a weekly interval without prepending a one', () => {
  const change = vi.fn();
  render(<RecurrencePicker value="every week" date="2026-10-17" disabled={false} onChange={change} />);
  const field = screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Repeat interval' });
  fireEvent.change(field, { target: { value: '' } });
  expect(field.value).toBe('');
  fireEvent.change(field, { target: { value: field.value + '3' } });
  expect(change).toHaveBeenLastCalledWith('every! 3 weeks');
  fireEvent.change(field, { target: { value: '491' } });
  fireEvent.blur(field);
  expect(change).toHaveBeenLastCalledWith('every! 365 weeks');
});

it('chooses the exact date across month and DST boundaries', () => {
  const choose = vi.fn();
  render(<DateCalendar value="2026-10-31" today="2026-10-17" disabled={false} onChange={choose} />);
  const next = screen.getByRole('gridcell', {
    name: 'Sunday, November 1, 2026',
  });
  fireEvent.click(next);
  expect(choose).toHaveBeenCalledWith('2026-11-01');
  fireEvent.click(screen.getByRole('button', { name: 'Next month' }));
  expect(screen.getByText('November 2026')).toBeTruthy();
  expect(screen.getByRole('gridcell', { name: 'Sunday, November 1, 2026' }).tabIndex).toBe(0);
});

it('navigates the calendar with arrow keys without selecting a date', () => {
  const choose = vi.fn();
  render(<DateCalendar value="2026-03-08" today="2026-03-01" disabled={false} onChange={choose} />);
  fireEvent.keyDown(screen.getByRole('gridcell', { name: 'Sunday, March 8, 2026' }), { key: 'ArrowRight' });
  expect(screen.getByRole('gridcell', { name: 'Monday, March 9, 2026' }).tabIndex).toBe(0);
  expect(choose).not.toHaveBeenCalled();
});

it('starts rows on Sunday and Home/End stay inside a Sunday-to-Saturday row', () => {
  render(<DateCalendar value="2026-10-14" today="2026-10-14" disabled={false} onChange={vi.fn()} />);
  expect(screen.getAllByRole('columnheader').map((cell) => cell.textContent)).toEqual([
    'Su',
    'Mo',
    'Tu',
    'We',
    'Th',
    'Fr',
    'Sa',
  ]);
  const wednesday = screen.getByRole('gridcell', {
    name: 'Wednesday, October 14, 2026',
  });
  fireEvent.keyDown(wednesday, { key: 'Home' });
  expect(screen.getByRole('gridcell', { name: 'Sunday, October 11, 2026' }).tabIndex).toBe(0);
  fireEvent.keyDown(wednesday, { key: 'End' });
  expect(screen.getByRole('gridcell', { name: 'Saturday, October 17, 2026' }).tabIndex).toBe(0);
});

it.each([
  ['2026-10-24T19:00:00Z', '2026-10-25'],
  ['2026-10-25T19:00:00Z', '2026-11-01'],
])('Next week selects a strictly future Sunday from %s', async (now, expected) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(now));
  const choose = vi.fn();
  render(
    <SchedulePicker
      label="Date"
      value=""
      open
      onOpenChange={vi.fn()}
      disabled={false}
      timeZone="America/Los_Angeles"
      onChange={choose}
    />,
  );
  fireEvent.click(await screen.findByRole('button', { name: /^Next week/u }));
  expect(choose).toHaveBeenCalledWith(expected);
});

it('keeps the Enter that ends an input method composition from applying the typed date', async () => {
  const apply = vi.fn().mockResolvedValue(undefined);
  render(
    <SchedulePicker
      label="Date"
      value=""
      open
      onOpenChange={vi.fn()}
      disabled={false}
      timeZone="America/Los_Angeles"
      onChange={vi.fn()}
      text="2026-12-24"
      onParse={apply}
    />,
  );
  const text = await screen.findByRole('textbox', { name: 'Schedule' });
  // WebKit ends the composition before this key, which only its code tells apart.
  fireEvent.keyDown(text, { key: 'Enter', keyCode: 229 });
  expect(apply).not.toHaveBeenCalled();
  fireEvent.keyDown(text, { key: 'Enter', keyCode: 13 });
  expect(apply).toHaveBeenCalledOnce();
});

it('unlocks Repeat when undated, auto-fills the first matching occurrence, and keeps the popover open on calendar clicks while Repeat is active', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  // Saturday, 2026-12-12 in America/Los_Angeles
  vi.setSystemTime(new Date('2026-12-12T19:00:00Z'));
  const onChange = vi.fn();
  const onRecurrenceChange = vi.fn();
  const onOpenChange = vi.fn();
  const { rerender } = render(
    <SchedulePicker
      label="Date"
      value=""
      recurrence=""
      open
      onOpenChange={onOpenChange}
      disabled={false}
      timeZone="America/Los_Angeles"
      onChange={onChange}
      onRecurrenceChange={onRecurrenceChange}
    />,
  );
  // Clicking the Weekdays preset on an undated Saturday auto-fills Monday 2026-12-14 without closing the panel.
  fireEvent.click(await screen.findByRole('button', { name: 'Weekdays' }));
  expect(onRecurrenceChange).toHaveBeenCalledWith('RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR');
  expect(onChange).toHaveBeenCalledWith('2026-12-14');
  expect(onOpenChange).not.toHaveBeenCalledWith(false);

  // Re-render with the filled date & recurrence: clicking a calendar day updates the date and keeps the panel open.
  rerender(
    <SchedulePicker
      label="Date"
      value="2026-12-14"
      recurrence="RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR"
      open
      onOpenChange={onOpenChange}
      disabled={false}
      timeZone="America/Los_Angeles"
      onChange={onChange}
      onRecurrenceChange={onRecurrenceChange}
    />,
  );
  fireEvent.click(screen.getByRole('gridcell', { name: 'Tuesday, December 15, 2026' }));
  expect(onChange).toHaveBeenLastCalledWith('2026-12-15');
  expect(onOpenChange).not.toHaveBeenCalledWith(false);

  // No date clears date & recurrence and closes immediately.
  fireEvent.click(screen.getByRole('button', { name: 'No date' }));
  await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  expect(onChange).toHaveBeenLastCalledWith('');
  expect(onRecurrenceChange).toHaveBeenLastCalledWith('');
});

it('shows 0ms local live preview for natural recurrence phrases and applies Date + Repeat on Enter', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(new Date('2026-12-25T20:00:00Z'));
  const onChange = vi.fn();
  const onRecurrenceChange = vi.fn();
  const onOpenChange = vi.fn();
  const Controlled = () => {
    const [text, setText] = useState('');
    return (
      <SchedulePicker
        label="Date"
        value=""
        recurrence=""
        text={text}
        onTextChange={setText}
        open
        onOpenChange={onOpenChange}
        disabled={false}
        timeZone="America/Los_Angeles"
        onChange={onChange}
        onRecurrenceChange={onRecurrenceChange}
      />
    );
  };
  render(<Controlled />);
  const input = await screen.findByLabelText('Schedule');
  fireEvent.change(input, { target: { value: 'every 2 months on the 1st saturday' } });
  expect(screen.getByRole('status').textContent).toBe('Every 2 months · 1st Sat · Starts Sat, Jan 2');
  fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() => expect(onChange).toHaveBeenCalledWith('2027-01-02'));
  expect(onRecurrenceChange).toHaveBeenCalledWith('RRULE:FREQ=MONTHLY;INTERVAL=2;BYDAY=+1SA');
});

it('prefills nth weekday from date, hides Count from completion for fixed anchors, and supports multi-day & Ends', () => {
  const onChange = vi.fn();
  // 2026-12-25 is the 4th Friday of December
  const { rerender } = render(
    <RecurrencePicker
      value="RRULE:FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=25,-1;BYSETPOS=1"
      date="2026-12-25"
      today="2026-12-25"
      disabled={false}
      onChange={onChange}
    />,
  );
  expect(screen.getByRole('switch', { name: 'Count from completion' })).toBeTruthy();
  expect(screen.getByText('Next: Mon, Jan 25')).toBeTruthy();

  // Switch to On weekday -> auto-prefills 4th Friday (+4FR)
  fireEvent.click(screen.getByRole('button', { name: 'On weekday' }));
  expect(onChange).toHaveBeenLastCalledWith('RRULE:FREQ=MONTHLY;INTERVAL=1;BYDAY=+4FR');

  // Re-render with nth weekday rule -> Count from completion switch is hidden
  rerender(
    <RecurrencePicker
      value="RRULE:FREQ=MONTHLY;INTERVAL=1;BYDAY=+4FR"
      date="2026-12-25"
      today="2026-12-25"
      disabled={false}
      onChange={onChange}
    />,
  );
  expect(screen.queryByRole('switch', { name: 'Count from completion' })).toBeNull();

  // Multi-day picker hides Count from completion and emits BYMONTHDAY=1,15
  rerender(
    <RecurrencePicker
      value="RRULE:FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=15,-1;BYSETPOS=1"
      date="2026-12-15"
      today="2026-12-15"
      disabled={false}
      onChange={onChange}
    />,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Multiple days' }));
  fireEvent.click(screen.getByRole('button', { name: '1' }));
  expect(onChange).toHaveBeenLastCalledWith('RRULE:FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=1,15');
});

it('keeps Weekly details open when clicking Weekdays shortcut, exposes Ends on Weekdays, and resets Weekends/Last day via presets', () => {
  const Controlled = ({ initial }: { initial: string }) => {
    const [rule, setRule] = useState(initial);
    return (
      <>
        <RecurrencePicker value={rule} date="2026-12-25" today="2026-12-25" disabled={false} onChange={setRule} />
        <output data-testid="rule">{rule}</output>
      </>
    );
  };

  // 1) In Weekly, clicking the Weekdays shortcut keeps day pills & Ends visible instead of collapsing.
  const first = render(<Controlled initial="RRULE:FREQ=WEEKLY;INTERVAL=1;BYDAY=FR" />);
  const weekdayButtons = screen.getAllByRole('button', { name: 'Weekdays' });
  expect(weekdayButtons).toHaveLength(2);
  fireEvent.click(weekdayButtons[1]!);
  expect(screen.getByTestId('rule').textContent).toBe('RRULE:FREQ=WEEKLY;INTERVAL=1;BYDAY=MO,TU,WE,TH,FR');
  expect(screen.getByRole('button', { name: 'Monday' })).toBeTruthy();
  expect(screen.getByRole('button', { name: /^Ends/u })).toBeTruthy();
  first.unmount();

  // 2) Choosing Weekdays directly still exposes Ends and serializes COUNT cleanly.
  const second = render(<Controlled initial="RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR" />);
  fireEvent.click(screen.getByRole('button', { name: /^Ends/u }));
  fireEvent.click(screen.getByRole('option', { name: 'After' }));
  const countField = screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Repeat count' });
  fireEvent.change(countField, { target: { value: '10' } });
  expect(screen.getByTestId('rule').textContent).toBe('RRULE:FREQ=WEEKLY;INTERVAL=1;BYDAY=MO,TU,WE,TH,FR;COUNT=10');
  second.unmount();

  // 3) Weekends (multi-day Weekly) and Last day (Monthly -1) do not lock out 1-click Weekly / Monthly preset reset.
  const third = render(<Controlled initial="RRULE:FREQ=WEEKLY;INTERVAL=1;BYDAY=SA,SU" />);
  const weeklyPreset = screen.getByRole('button', { name: 'Weekly' });
  expect(weeklyPreset.getAttribute('aria-pressed')).toBe('false');
  fireEvent.click(weeklyPreset);
  expect(screen.getByTestId('rule').textContent).toBe('RRULE:FREQ=WEEKLY;INTERVAL=1;BYDAY=FR');
  third.unmount();

  const fourth = render(<Controlled initial="RRULE:FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=-1" />);
  const monthlyPreset = screen.getByRole('button', { name: 'Monthly' });
  expect(monthlyPreset.getAttribute('aria-pressed')).toBe('false');
  fireEvent.click(monthlyPreset);
  expect(screen.getByTestId('rule').textContent).toBe('RRULE:FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=25,-1;BYSETPOS=1');
  fourth.unmount();
});
