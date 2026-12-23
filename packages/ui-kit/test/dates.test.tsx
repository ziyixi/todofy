import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { Calendar, DateField, KitProvider, TimeField, dayLabel, dayOf, shiftDay } from '../src/index.ts';
import { chooseDay } from '../src/testing.ts';

const TODAY = dayOf(new Date());

describe('day helpers', () => {
  it('moves days across months and years and writes them in words', () => {
    expect(shiftDay('2026-12-31', 1)).toBe('2027-01-01');
    expect(shiftDay('2026-03-01', -1)).toBe('2026-02-28');
    expect(shiftDay('2026-11-01', 7)).toBe('2026-11-08');
    expect(dayLabel('2026-12-12', '2026-12-01')).toBe('12月12日 周六');
    expect(dayLabel('2027-01-03', '2026-12-01')).toBe('2027年1月3日 周日');
    expect(dayOf(new Date(2026, 0, 5, 23, 30))).toBe('2026-01-05');
    expect(dayLabel('2026-12-12', '2026-12-01', 'en')).toBe('Sat, Dec 12');
    expect(dayLabel('2027-01-03', '2026-12-01', 'en')).toBe('Sun, Jan 3, 2027');
  });
});

describe('in English', () => {
  it('speaks the language KitProvider is given', async () => {
    const user = userEvent.setup();
    const onPick = vi.fn();
    render(
      <KitProvider language="en">
        <DateField label="Due" value="2026-12-12" onChange={onPick} clearable />
        <TimeField label="Start" value="09:30" onChange={() => {}} />
      </KitProvider>,
    );
    const trigger = screen.getByRole('button', { name: /^Due: (\w{3}, )?Dec 12/ });
    await chooseDay(user, trigger, '2027-01-04');
    expect(onPick).toHaveBeenLastCalledWith('2027-01-04');
    await user.click(trigger);
    expect(screen.getByRole('grid', { name: 'Due' })).toBeInTheDocument();
    expect(screen.getByText('December 2026')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Previous month' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Today' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Clear' })).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'Sunday' })).toHaveTextContent('Su');
    expect(screen.getByRole('textbox', { name: 'Start: hours' })).toHaveValue('09');
  });
});

function day(name: RegExp | string) {
  return screen.getByRole('gridcell', { name });
}

describe('calendar', () => {
  it('shows the chosen month with the chosen day and today marked, and picks by click', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Calendar value="2026-12-12" today="2026-12-08" onChange={onChange} />);
    expect(screen.getByText('2026年12月')).toBeInTheDocument();
    expect(screen.getByRole('grid', { name: '选择日期' })).toBeInTheDocument();
    expect(day('2026年12月12日 周六')).toHaveAttribute('aria-selected', 'true');
    expect(day('2026年12月8日 周二')).toHaveAttribute('aria-current', 'date');
    expect(day('2026年12月12日 周六')).toHaveAttribute('tabindex', '0');
    // Sunday first: the grid starts on 29 November, outside the month.
    expect(screen.getAllByRole('gridcell')[0]).toHaveAttribute('data-outside');
    await user.click(day('2026年12月20日 周日'));
    expect(onChange).toHaveBeenCalledWith('2026-12-20');
  });

  it('moves with the keyboard and turns the month', async () => {
    const user = userEvent.setup();
    render(<Calendar value="2026-12-31" onChange={() => {}} />);
    day('2026年12月31日 周四').focus();
    await user.keyboard('{ArrowRight}');
    await waitFor(() => expect(day('2027年1月1日 周五')).toHaveFocus());
    expect(screen.getByText('2027年1月')).toBeInTheDocument();
    await user.keyboard('{ArrowUp}');
    await waitFor(() => expect(day('2026年12月25日 周五')).toHaveFocus());
    await user.keyboard('{Home}');
    await waitFor(() => expect(day('2026年12月20日 周日')).toHaveFocus());
    await user.keyboard('{PageUp}');
    await waitFor(() => expect(day('2026年11月20日 周五')).toHaveFocus());
    await user.click(screen.getByRole('button', { name: '下个月' }));
    expect(screen.getByText('2026年12月')).toBeInTheDocument();
  });

  it('chooses a day of the next month with one press, and turns to it only then', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Calendar value="2026-12-15" today="2026-12-08" onChange={onChange} />);
    const day = screen.getByRole('gridcell', { name: /1月1日/ });
    // The press gives the day the focus; a grid that turned its month then would take the day from under the click.
    await user.pointer({ keys: '[MouseLeft>]', target: day });
    expect(day).toBeInTheDocument();
    expect(screen.getByRole('gridcell', { name: /12月15日/ })).toBeInTheDocument();
    await user.pointer({ keys: '[/MouseLeft]', target: day });
    expect(onChange).toHaveBeenCalledExactlyOnceWith('2027-01-01');
    expect(screen.queryByRole('gridcell', { name: /12月15日/ })).toBeNull();
  });

  it('refuses days outside min and max', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Calendar value="" today="2026-12-10" min="2026-12-10" max="2026-12-20" onChange={onChange} />);
    expect(day('2026年12月9日 周三')).toHaveAttribute('aria-disabled', 'true');
    await user.click(day('2026年12月9日 周三'));
    await user.click(day('2026年12月21日 周一'));
    expect(onChange).not.toHaveBeenCalled();
    await user.click(day('2026年12月15日 周二'));
    expect(onChange).toHaveBeenCalledWith('2026-12-15');
  });
});

function Due({ initial, clearable, onPick }: { initial: string; clearable?: boolean; onPick: (day: string) => void }) {
  const [value, setValue] = useState(initial);
  return (
    <DateField
      label="截止日期"
      value={value}
      clearable={clearable}
      onChange={(next) => {
        setValue(next);
        onPick(next);
      }}
    />
  );
}

describe('date field', () => {
  it('names the day in words and picks from its own panel with the keyboard', async () => {
    const user = userEvent.setup();
    const onPick = vi.fn();
    render(<Due initial={TODAY} onPick={onPick} />);
    const trigger = screen.getByRole('button', { name: `截止日期：${dayLabel(TODAY)}` });
    await user.click(trigger);
    const panel = screen.getByRole('dialog', { name: '截止日期' });
    expect(within(panel).getByRole('grid')).toBeInTheDocument();
    await waitFor(() => expect(within(panel).getByRole('gridcell', { selected: true })).toHaveFocus());
    await user.keyboard('{ArrowRight}');
    const tomorrow = shiftDay(TODAY, 1);
    await waitFor(() => expect(panel.querySelector(`[data-day="${tomorrow}"]`)).toHaveFocus());
    await user.keyboard('{Enter}');
    expect(onPick).toHaveBeenCalledWith(tomorrow);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAccessibleName(`截止日期：${dayLabel(tomorrow)}`);
  });

  it('offers 今天, and 清除 only when it may be empty', async () => {
    const user = userEvent.setup();
    const onPick = vi.fn();
    const { unmount } = render(<Due initial={shiftDay(TODAY, 3)} onPick={onPick} />);
    await user.click(screen.getByRole('button', { name: /^截止日期：/ }));
    expect(screen.queryByRole('button', { name: '清除' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '今天' }));
    expect(onPick).toHaveBeenLastCalledWith(TODAY);
    unmount();

    render(<Due initial={TODAY} clearable onPick={onPick} />);
    await user.click(screen.getByRole('button', { name: /^截止日期：/ }));
    await user.click(screen.getByRole('button', { name: '清除' }));
    expect(onPick).toHaveBeenLastCalledWith('');
    expect(screen.getByRole('button', { name: '截止日期：选择日期' })).toBeInTheDocument();
  });

  it('lets a test pick any day through the panel, and refuses one outside min/max', async () => {
    const user = userEvent.setup();
    const onPick = vi.fn();
    render(<Due initial="2026-12-12" onPick={onPick} />);
    await chooseDay(user, screen.getByRole('button', { name: /^截止日期：/ }), '2026-03-07');
    expect(onPick).toHaveBeenLastCalledWith('2026-03-07');
    await chooseDay(user, screen.getByRole('button', { name: /^截止日期：/ }), '2027-01-31');
    expect(onPick).toHaveBeenLastCalledWith('2027-01-31');
    render(<DateField label="搁置到" value="" min="2026-12-10" max="2026-12-20" onChange={() => {}} />);
    await expect(chooseDay(user, screen.getByRole('button', { name: /^搁置到：/ }), '2026-12-21')).rejects.toThrow(
      'cannot be chosen',
    );
  });

  it('closes on Escape and gives the focus back', async () => {
    const user = userEvent.setup();
    render(<Due initial={TODAY} onPick={() => {}} />);
    const trigger = screen.getByRole('button', { name: /^截止日期：/ });
    trigger.focus();
    await user.keyboard('{ArrowDown}');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('lets Tab walk the panel, and past its last stop goes on from the trigger', async () => {
    const user = userEvent.setup();
    render(<Due initial={TODAY} onPick={() => {}} />);
    const trigger = screen.getByRole('button', { name: /^截止日期：/ });
    await user.click(trigger);
    await waitFor(() => expect(screen.getByRole('gridcell', { selected: true })).toHaveFocus());
    await user.keyboard('{Tab}');
    expect(screen.getByRole('button', { name: '今天' })).toHaveFocus();
    // Not prevented: the browser's own Tab then runs, from the trigger.
    expect(fireEvent.keyDown(screen.getByRole('button', { name: '今天' }), { key: 'Tab' })).toBe(true);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();

    await user.click(trigger);
    screen.getByRole('button', { name: '上个月' }).focus();
    fireEvent.keyDown(screen.getByRole('button', { name: '上个月' }), { key: 'Tab', shiftKey: true });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });
});

function Start({ initial, onPick }: { initial: string; onPick: (time: string) => void }) {
  const [value, setValue] = useState(initial);
  return (
    <TimeField
      label="开始"
      value={value}
      onChange={(next) => {
        setValue(next);
        onPick(next);
      }}
    />
  );
}

describe('time field', () => {
  it('commits only once hours and minutes are both valid, and a single digit once the focus leaves', async () => {
    const user = userEvent.setup();
    const onPick = vi.fn();
    render(<Start initial="" onPick={onPick} />);
    expect(screen.getByRole('group', { name: '开始' })).toBeInTheDocument();
    await user.type(screen.getByRole('textbox', { name: '开始：时' }), '9');
    await user.tab();
    expect(screen.getByRole('textbox', { name: '开始：时' })).toHaveValue('9');
    expect(onPick).not.toHaveBeenCalled();
    await user.type(screen.getByRole('textbox', { name: '开始：分' }), '5');
    expect(onPick).not.toHaveBeenCalled();
    await user.tab();
    expect(onPick).toHaveBeenLastCalledWith('09:05');
    expect(screen.getByRole('textbox', { name: '开始：分' })).toHaveValue('05');
    await user.clear(screen.getByRole('textbox', { name: '开始：时' }));
    await user.type(screen.getByRole('textbox', { name: '开始：时' }), '25');
    expect(screen.getByRole('textbox', { name: '开始：时' })).toHaveValue('25');
    expect(onPick).not.toHaveBeenCalledWith('25:05');
  });

  it('never takes the first digit of two for the whole part', async () => {
    const user = userEvent.setup();
    const onPick = vi.fn();
    const { unmount } = render(<Start initial="" onPick={onPick} />);
    await user.click(screen.getByRole('textbox', { name: '开始：时' }));
    await user.keyboard('10{Tab}30{Tab}');
    expect(onPick.mock.calls).toEqual([['10:30']]);
    unmount();

    onPick.mockClear();
    render(<Start initial="09:30" onPick={onPick} />);
    const hours = screen.getByRole<HTMLInputElement>('textbox', { name: '开始：时' });
    await user.click(hours);
    await user.keyboard('14');
    expect(onPick.mock.calls).toEqual([['14:30']]);
    await user.click(hours);
    await user.keyboard('8{Enter}');
    expect(onPick).toHaveBeenLastCalledWith('08:30');
    await user.tab();
    await user.tab();
    expect(onPick).toHaveBeenCalledTimes(2);
  });

  it('is typed straight over: a press marks the hour, and a whole hour goes on to the minutes', async () => {
    const user = userEvent.setup();
    const onPick = vi.fn();
    render(<Start initial="09:30" onPick={onPick} />);
    const hours = screen.getByRole<HTMLInputElement>('textbox', { name: '开始：时' });
    const minutes = screen.getByRole<HTMLInputElement>('textbox', { name: '开始：分' });
    await user.click(hours);
    expect([hours.selectionStart, hours.selectionEnd]).toEqual([0, 2]);
    await user.keyboard('14');
    expect(minutes).toHaveFocus();
    expect([minutes.selectionStart, minutes.selectionEnd]).toEqual([0, 2]);
    // A Tab by habit after the hour stays in the minutes; the next one leaves the field.
    await user.keyboard('{Tab}');
    expect(minutes).toHaveFocus();
    await user.keyboard('45');
    expect(onPick).toHaveBeenLastCalledWith('14:45');
    await user.keyboard('{Tab}');
    expect(minutes).not.toHaveFocus();

    // 25 is no hour: the focus stays, to put it right.
    await user.click(hours);
    await user.keyboard('25');
    expect(hours).toHaveFocus();
  });

  it('steps with the arrows and empties when both parts are cleared', async () => {
    const user = userEvent.setup();
    const onPick = vi.fn();
    render(<Start initial="23:59" onPick={onPick} />);
    const hours = screen.getByRole('textbox', { name: '开始：时' });
    const minutes = screen.getByRole('textbox', { name: '开始：分' });
    hours.focus();
    await user.keyboard('{ArrowUp}');
    expect(onPick).toHaveBeenLastCalledWith('00:59');
    minutes.focus();
    await user.keyboard('{ArrowDown}');
    expect(onPick).toHaveBeenLastCalledWith('00:58');
    await user.clear(minutes);
    await user.clear(hours);
    expect(onPick).toHaveBeenLastCalledWith('');
  });
});
