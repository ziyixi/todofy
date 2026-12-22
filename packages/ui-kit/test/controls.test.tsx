import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createRef, useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import {
  Button,
  Checkbox,
  ChoiceCards,
  IconButton,
  Pager,
  Pills,
  Segmented,
  Switch,
  Tabs,
  TextField,
  moveIndex,
} from '../src/index.ts';

describe('buttons', () => {
  it('draw the kit classes and never submit a form by accident', () => {
    render(
      <>
        <Button kind="primary">保存</Button>
        <Button size="s">取消</Button>
      </>,
    );
    const save = screen.getByRole('button', { name: '保存' });
    expect(save).toHaveClass('pc-btn');
    expect(save).toHaveAttribute('data-kind', 'primary');
    expect(save).toHaveAttribute('type', 'button');
    const cancel = screen.getByRole('button', { name: '取消' });
    expect(cancel).not.toHaveAttribute('data-kind');
    expect(cancel).toHaveAttribute('data-size', 's');
  });

  it('hand their element to a ref, so a popover can hang from one', () => {
    const anchor = createRef<HTMLButtonElement>();
    render(<Button ref={anchor}>本周进度</Button>);
    expect(anchor.current).toBe(screen.getByRole('button', { name: '本周进度' }));
  });

  it('name an icon button and mark it pressed', () => {
    render(<IconButton label="置顶" icon={<svg />} pressed />);
    const button = screen.getByRole('button', { name: '置顶' });
    expect(button).toHaveAttribute('aria-pressed', 'true');
    expect(button).toHaveAttribute('title', '置顶');
  });
});

describe('choices', () => {
  it('press one segment and report the change', async () => {
    const onChange = vi.fn();
    render(
      <Segmented
        label="视图"
        value="list"
        onChange={onChange}
        options={[
          { value: 'list', label: '列表' },
          { value: 'board', label: '看板' },
        ]}
      />,
    );
    expect(screen.getByRole('button', { name: '列表' })).toHaveAttribute('aria-pressed', 'true');
    await userEvent.click(screen.getByRole('button', { name: '看板' }));
    expect(onChange).toHaveBeenCalledWith('board');
  });

  it('name a plain segment by its full name and tint the pressed one with its colour', async () => {
    const onChange = vi.fn();
    const { container } = render(
      <Segmented
        label="优先级"
        plain
        value={2}
        onChange={onChange}
        options={[
          { value: 1, label: 'P1', name: '优先级 1', color: 'var(--pc-danger)' },
          { value: 2, label: 'P2', name: '优先级 2', color: 'var(--pc-warn)' },
        ]}
      />,
    );
    expect(container.querySelector('.pc-seg')).toHaveAttribute('data-plain');
    const pressed = screen.getByRole('button', { name: '优先级 2' });
    expect(pressed).toHaveAttribute('aria-pressed', 'true');
    expect(pressed.style.getPropertyValue('--pc-seg-color')).toBe('var(--pc-warn)');
    await userEvent.click(screen.getByRole('button', { name: '优先级 1' }));
    expect(onChange).toHaveBeenCalledWith(1);
  });

  it('move between tabs with the arrow keys, one tab stop', async () => {
    function Host() {
      const [value, setValue] = useState('a');
      return (
        <Tabs
          label="部分"
          value={value}
          onChange={setValue}
          options={[
            { value: 'a', label: '概览' },
            { value: 'b', label: '完成', count: 3 },
            { value: 'c', label: '时间' },
          ]}
        />
      );
    }
    render(<Host />);
    const first = screen.getByRole('tab', { name: '概览' });
    expect(first).toHaveAttribute('tabindex', '0');
    expect(screen.getByRole('tab', { name: /完成/ })).toHaveAttribute('tabindex', '-1');
    first.focus();
    await userEvent.keyboard('{ArrowLeft}');
    expect(screen.getByRole('tab', { name: '时间' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: '时间' })).toHaveFocus();
  });

  it('wrap arrow, Home and End keys', () => {
    expect(moveIndex('ArrowRight', 2, 3)).toBe(0);
    expect(moveIndex('ArrowUp', 0, 3)).toBe(2);
    // A list opened with the mouse has no item yet: forward starts at the first, back at the last.
    expect(moveIndex('ArrowDown', -1, 3)).toBe(0);
    expect(moveIndex('ArrowUp', -1, 3)).toBe(2);
    expect(moveIndex('Home', 2, 3)).toBe(0);
    expect(moveIndex('End', 0, 3)).toBe(2);
    expect(moveIndex('a', 0, 3)).toBeNull();
    expect(moveIndex('ArrowDown', -1, 0)).toBeNull();
  });

  it('switch pills on and off, any number, keeping the last one on when asked', async () => {
    const days = [
      { value: 'MO', short: 'M', label: 'Monday' },
      { value: 'TU', short: 'T', label: 'Tuesday' },
      { value: 'WE', short: 'W', label: 'Wednesday' },
    ] as const;
    function Host() {
      const [on, setOn] = useState<string[]>(['WE']);
      return <Pills label="On" options={days} values={on} onChange={setOn} keepOne />;
    }
    render(<Host />);
    const user = userEvent.setup();
    const group = screen.getByRole('group', { name: 'On' });
    expect(group).toHaveClass('pc-pills');
    // The only day on cannot be switched off.
    expect(screen.getByRole('button', { name: 'Wednesday' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Monday' }));
    expect(screen.getByRole('button', { name: 'Monday' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Wednesday' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'Wednesday' }));
    expect(screen.getByRole('button', { name: 'Wednesday' })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('button', { name: 'Monday' })).toBeDisabled();
  });

  it('step a pager both ways', async () => {
    const previous = vi.fn();
    const next = vi.fn();
    render(
      <Pager onPrevious={previous} onNext={next}>
        12 月 6 – 12 日
      </Pager>,
    );
    await userEvent.click(screen.getByRole('button', { name: '上一页' }));
    await userEvent.click(screen.getByRole('button', { name: '下一页' }));
    expect(previous).toHaveBeenCalledOnce();
    expect(next).toHaveBeenCalledOnce();
  });
});

describe('check boxes and switches', () => {
  it('toggle a drawn check box through its real input, by its text', async () => {
    const onChange = vi.fn();
    render(
      <Checkbox checked={false} onChange={onChange}>
        显示已完成
      </Checkbox>,
    );
    await userEvent.click(screen.getByText('显示已完成'));
    expect(onChange).toHaveBeenCalledWith(true, expect.anything());
    expect(screen.getByRole('checkbox', { name: '显示已完成' })).not.toBeChecked();
  });

  it('hand the click along, so a list can select a range with Shift', async () => {
    const onChange = vi.fn();
    render(<Checkbox checked={false} onChange={onChange} label="选择 第一项" />);
    const user = userEvent.setup();
    await user.keyboard('{Shift>}');
    await user.click(screen.getByRole('checkbox', { name: '选择 第一项' }));
    await user.keyboard('{/Shift}');
    const [checked, event] = onChange.mock.calls[0] as [boolean, { nativeEvent: MouseEvent }];
    expect(checked).toBe(true);
    expect(event.nativeEvent.shiftKey).toBe(true);
  });

  it('switch a setting by its label', async () => {
    function Host() {
      const [on, setOn] = useState(false);
      return (
        <Switch checked={on} onChange={setOn}>
          离开时暂停
        </Switch>
      );
    }
    render(<Host />);
    const toggle = screen.getByRole('switch', { name: '离开时暂停' });
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    await userEvent.click(screen.getByText('离开时暂停'));
    expect(toggle).toHaveAttribute('aria-checked', 'true');
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-checked', 'false');
  });

  it('name a switch by its title and describe it with its detail', () => {
    render(
      <Switch checked={false} onChange={() => {}} detail="恢复后按限流逐条发送。">
        暂停投递
      </Switch>,
    );
    const toggle = screen.getByRole('switch', { name: '暂停投递' });
    expect(toggle).toHaveAccessibleDescription('恢复后按限流逐条发送。');
  });
});

describe('choice cards', () => {
  const MODES = [
    { value: 'archive', title: '仅收件', detail: '只保存。' },
    { value: 'forward', title: '自动投递', detail: '发往目标。' },
    { value: 'later', title: '以后再说', disabled: true },
  ] as const;

  it('choose one card by click or arrows, as a radio group with one tab stop', async () => {
    const user = userEvent.setup();
    const onPick = vi.fn();
    function Host() {
      const [mode, setMode] = useState<string>('archive');
      return (
        <ChoiceCards
          label="邮件处理"
          options={MODES}
          value={mode}
          onChange={(next) => {
            setMode(next);
            onPick(next);
          }}
        />
      );
    }
    render(<Host />);
    expect(screen.getByRole('radiogroup', { name: '邮件处理' })).toBeInTheDocument();
    const archive = screen.getByRole('radio', { name: '仅收件' });
    const forward = screen.getByRole('radio', { name: '自动投递' });
    expect(archive).toHaveAccessibleDescription('只保存。');
    expect(archive).toHaveAttribute('aria-checked', 'true');
    expect(archive).toHaveAttribute('tabindex', '0');
    expect(forward).toHaveAttribute('tabindex', '-1');
    await user.click(forward);
    expect(onPick).toHaveBeenLastCalledWith('forward');
    expect(forward).toHaveAttribute('aria-checked', 'true');
    // The disabled card is skipped: from the last enabled card the arrow wraps to the first.
    await user.keyboard('{ArrowDown}');
    expect(onPick).toHaveBeenLastCalledWith('archive');
    expect(archive).toHaveFocus();
    expect(screen.getByRole('radio', { name: '以后再说' })).toBeDisabled();
  });
});

describe('text fields', () => {
  it('label the box and describe it with its error and hint', async () => {
    const onChange = vi.fn();
    render(<TextField label="名称" value="" onChange={onChange} error="不能为空" hint="最多 80 字" suffix="字" />);
    const box = screen.getByRole('textbox', { name: '名称' });
    expect(box).toHaveAttribute('aria-invalid', 'true');
    expect(box).toHaveAccessibleDescription('不能为空 最多 80 字');
    expect(box.closest('.pc-field')).toHaveAttribute('data-invalid');
    await userEvent.type(box, 'a');
    expect(onChange).toHaveBeenCalledWith('a');
  });

  it('need no row when there is no label, hint or error', () => {
    const { container } = render(<TextField aria-label="搜索" value="x" onChange={() => {}} />);
    expect(container.querySelector('.pc-form-row')).toBeNull();
    expect(screen.getByRole('textbox', { name: '搜索' })).toHaveValue('x');
  });
});
