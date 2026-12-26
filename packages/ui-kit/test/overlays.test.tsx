import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import {
  Dialog,
  KitProvider,
  MenuButton,
  Select,
  TOAST_ACTION_MS,
  typeahead,
  useContextMenu,
  useKit,
  withViewTransition,
  type MenuItem,
} from '../src/index.ts';
import { chooseOption, stubPopoverApi } from '../src/testing.ts';

const AREAS = [
  { value: 'all', label: '全部' },
  { value: 'work', label: '工作', dot: 'var(--pc-series-1)' },
  { value: 'home', label: '家里', dot: 'var(--pc-series-2)' },
];

function AreaSelect({ onPick = () => {} }: { onPick?: (value: string) => void }) {
  const [value, setValue] = useState<string>('all');
  return (
    <Select
      label="范围"
      value={value}
      options={AREAS}
      onChange={(next) => {
        setValue(next);
        onPick(next);
      }}
    />
  );
}

describe('select', () => {
  it('opens its own list with the current option ticked, and picks by click', async () => {
    const onPick = vi.fn();
    render(<AreaSelect onPick={onPick} />);
    const trigger = screen.getByRole('button', { name: '范围：全部' });
    await userEvent.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    const list = screen.getByRole('listbox', { name: '范围' });
    expect(within(list).getByRole('option', { name: '全部' })).toHaveAttribute('aria-selected', 'true');
    await userEvent.click(within(list).getByRole('option', { name: '工作' }));
    expect(onPick).toHaveBeenCalledWith('work');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(screen.getByRole('button', { name: '范围：工作' })).toHaveFocus();
  });

  it('works from the keyboard: arrows, typed letters, Enter and Escape', async () => {
    const onPick = vi.fn();
    render(<AreaSelect onPick={onPick} />);
    screen.getByRole('button', { name: '范围：全部' }).focus();
    await userEvent.keyboard('{ArrowDown}');
    expect(screen.getByRole('option', { name: '全部' })).toHaveFocus();
    await userEvent.keyboard('{ArrowDown}{ArrowDown}');
    const option = screen.getByRole('option', { name: '家里' });
    expect(option).toHaveFocus();
    for (const composing of [{ isComposing: true }, { keyCode: 229 }]) {
      expect(fireEvent.keyDown(option, { key: 'Escape', ...composing })).toBe(true);
      expect(option).toHaveFocus();
    }
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(onPick).not.toHaveBeenCalled();
    await userEvent.keyboard('{Enter}');
    await userEvent.keyboard('{End}{Enter}');
    expect(onPick).toHaveBeenCalledWith('home');
  });

  it('closes on Tab and lets the browser go on from the trigger', async () => {
    const onPick = vi.fn();
    render(<AreaSelect onPick={onPick} />);
    const trigger = screen.getByRole('button', { name: '范围：全部' });
    trigger.focus();
    await userEvent.keyboard('{ArrowDown}{ArrowDown}');
    // Not prevented: the browser's own Tab then runs, from the trigger.
    expect(fireEvent.keyDown(screen.getByRole('option', { name: '工作' }), { key: 'Tab' })).toBe(true);
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(trigger).toHaveFocus();
    expect(onPick).not.toHaveBeenCalled();
  });

  it('can be drawn plain, as its value alone, and still opens its list', async () => {
    render(
      <Select label="阶段" plain value="none" options={[{ value: 'none', label: '未计划' }]} onChange={() => {}} />,
    );
    const trigger = screen.getByRole('button', { name: '阶段：未计划' });
    expect(trigger).toHaveAttribute('data-plain');
    await userEvent.click(trigger);
    expect(screen.getByRole('listbox', { name: '阶段' })).toBeVisible();
  });

  it('shows its label beside the trigger and can take the first focus in a dialog', () => {
    render(
      <Select
        label="推荐数量"
        showLabel
        firstFocus
        value="3"
        options={[{ value: '3', label: '前 3 项' }]}
        onChange={() => {}}
      />,
    );
    const trigger = screen.getByLabelText('推荐数量');
    expect(trigger).toHaveTextContent('前 3 项');
    expect(trigger).toHaveAttribute('data-autofocus');
  });

  it('is driven in app tests by chooseOption, which names the missing option', async () => {
    const onPick = vi.fn();
    render(<AreaSelect onPick={onPick} />);
    const user = userEvent.setup();
    await chooseOption(user, screen.getByRole('button', { name: '范围：全部' }), /家/);
    expect(onPick).toHaveBeenCalledWith('home');
    await expect(chooseOption(user, screen.getByRole('button', { name: '范围：家里' }), '公司')).rejects.toThrow(
      /No option 公司; the list has: .*工作/,
    );
  });
});

describe('menus', () => {
  const items = (onDelete: () => void): MenuItem[] => [
    { caption: '日期' },
    { label: '今天', detail: '周五', onSelect: () => {} },
    { label: '明天', onSelect: () => {} },
    { separator: true },
    { label: '删除', danger: true, onSelect: onDelete },
  ];

  it('opens under its button, picks an action and closes', async () => {
    const onDelete = vi.fn();
    render(<MenuButton label="更多" icon={<svg />} items={items(onDelete)} />);
    const button = screen.getByRole('button', { name: '更多' });
    await userEvent.click(button);
    const menu = screen.getByRole('menu', { name: '更多' });
    expect(within(menu).getAllByRole('menuitem')).toHaveLength(3);
    await userEvent.click(within(menu).getByRole('menuitem', { name: '删除' }));
    expect(onDelete).toHaveBeenCalledOnce();
    expect(screen.queryByRole('menu')).toBeNull();
    expect(button).toHaveFocus();
  });

  it('moves with the arrows and jumps with a typed letter', () => {
    const actions = [
      { label: 'Today', onSelect: () => {} },
      { label: 'Tomorrow', onSelect: () => {} },
      { label: 'Delete', onSelect: () => {} },
    ];
    expect(typeahead(actions, 0, 't')).toBe(1);
    expect(typeahead(actions, 1, 'T')).toBe(0);
    expect(typeahead(actions, 1, 'x')).toBe(1);
  });

  it('closes on Escape without picking', async () => {
    const onDelete = vi.fn();
    render(<MenuButton label="更多" icon={<svg />} items={items(onDelete)} />);
    await userEvent.click(screen.getByRole('button', { name: '更多' }));
    await userEvent.keyboard('{ArrowDown}{Escape}');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(onDelete).not.toHaveBeenCalled();
  });

  it('closes on Tab, and the focus goes on from its button', async () => {
    render(<MenuButton label="更多" icon={<svg />} items={items(() => {})} />);
    const button = screen.getByRole('button', { name: '更多' });
    await userEvent.click(button);
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Tab', shiftKey: true });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(button).toHaveFocus();
  });

  it('opens on a right click at the pointer', async () => {
    const onDelete = vi.fn();
    function Row() {
      const { onContextMenu, menu } = useContextMenu('任务操作', () => items(onDelete));
      return (
        <>
          <div onContextMenu={onContextMenu}>写周报</div>
          {menu}
        </>
      );
    }
    render(<Row />);
    await userEvent.pointer({ keys: '[MouseRight]', target: screen.getByText('写周报') });
    const menu = screen.getByRole('menu', { name: '任务操作' });
    await userEvent.click(within(menu).getByRole('menuitem', { name: '删除' }));
    expect(onDelete).toHaveBeenCalledOnce();
  });
});

describe('dialogs, confirmations and toasts', () => {
  it('opens a modal dialog with a name and closes it with Escape', () => {
    const onClose = vi.fn();
    render(
      <Dialog open title="设置" onClose={onClose}>
        内容
      </Dialog>,
    );
    const dialog = screen.getByRole('dialog', { name: '设置' });
    expect(dialog).toHaveAttribute('open');
    dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('closes on a press of its scrim, not when a press inside is let go there', () => {
    const onClose = vi.fn();
    render(
      <Dialog open title="设置" onClose={onClose}>
        <input aria-label="名称" />
      </Dialog>,
    );
    const dialog = screen.getByRole('dialog', { name: '设置' });
    // Selecting a field's text and letting go outside the panel clicks what both ends share, the dialog itself.
    fireEvent.pointerDown(screen.getByRole('textbox', { name: '名称' }));
    fireEvent.click(dialog);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.pointerDown(dialog);
    fireEvent.click(dialog);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("closes with the browser's Back, and stays on the page", async () => {
    const onClose = vi.fn();
    window.history.pushState(null, '', '#/settings');
    document.body.click();
    render(
      <Dialog open title="设置" onClose={onClose}>
        内容
      </Dialog>,
    );
    window.history.back();
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(window.location.hash).toBe('#/settings');
  });

  it('with buttonsOnly is closed by its own buttons alone', () => {
    const onClose = vi.fn();
    render(
      <Dialog open buttonsOnly title="只显示一次" onClose={onClose} footer={<button onClick={onClose}>存好了</button>}>
        内容
      </Dialog>,
    );
    const dialog = screen.getByRole('dialog', { name: '只显示一次' });
    // What keeps the browser from closing it at Escape.
    expect(dialog).toHaveAttribute('closedby', 'none');
    dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
    fireEvent.pointerDown(dialog);
    fireEvent.click(dialog);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button'));
    expect(onClose).toHaveBeenCalledOnce();
  });

  function Delete({ onDone }: { onDone: (answer: string) => void }) {
    const kit = useKit();
    return (
      <button
        type="button"
        onClick={() => {
          void kit.confirm({ title: '删除这个任务？', danger: true, confirmLabel: '删除' }).then((yes) => {
            if (!yes) return onDone('kept');
            kit.toast({ message: '已删除', action: { label: '撤销', onAction: () => onDone('undone') } });
            onDone('deleted');
          });
        }}
      >
        删除任务
      </button>
    );
  }

  it('asks before deleting and offers 撤销 after', async () => {
    const onDone = vi.fn();
    render(
      <KitProvider>
        <Delete onDone={onDone} />
      </KitProvider>,
    );
    await userEvent.click(screen.getByRole('button', { name: '删除任务' }));
    const ask = screen.getByRole('alertdialog', { name: '删除这个任务？' });
    expect(within(ask).getByRole('button', { name: '删除' })).toHaveAttribute('data-kind', 'danger');
    await userEvent.click(within(ask).getByRole('button', { name: '取消' }));
    expect(onDone).toHaveBeenLastCalledWith('kept');

    await userEvent.click(screen.getByRole('button', { name: '删除任务' }));
    await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '删除' }));
    expect(onDone).toHaveBeenLastCalledWith('deleted');
    expect(screen.getByRole('status')).toHaveTextContent('已删除');
    await userEvent.click(screen.getByRole('button', { name: '撤销' }));
    expect(onDone).toHaveBeenLastCalledWith('undone');
    expect(screen.queryByText('已删除')).toBeNull();
  });

  it('lets a toast go by itself', () => {
    vi.useFakeTimers();
    function Say() {
      const kit = useKit();
      return (
        <button
          type="button"
          onClick={() => kit.toast({ message: '已保存', action: { label: '撤销', onAction: () => {} } })}
        >
          保存
        </button>
      );
    }
    render(
      <KitProvider>
        <Say />
      </KitProvider>,
    );
    act(() => screen.getByRole('button', { name: '保存' }).click());
    expect(screen.getByText('已保存')).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(TOAST_ACTION_MS);
    });
    expect(screen.queryByText('已保存')).toBeNull();
    vi.useRealTimers();
  });

  it('says what became of a press in a dialog inside that dialog, and stays when it closes', async () => {
    const api = stubPopoverApi();
    function Editor() {
      const kit = useKit();
      const [open, setOpen] = useState(true);
      return (
        <Dialog open={open} title="额度" onClose={() => setOpen(false)}>
          <button type="button" onClick={() => kit.toast({ message: '没有保存', tone: 'danger' })}>
            保存
          </button>
        </Dialog>
      );
    }
    try {
      render(
        <KitProvider>
          <Editor />
        </KitProvider>,
      );
      const dialog = screen.getByRole('dialog', { name: '额度' });
      await userEvent.click(within(dialog).getByRole('button', { name: '保存' }));
      // jsdom draws no popover, so the region is hidden to it.
      const region = within(dialog).getByRole('status', { hidden: true });
      expect(region).toHaveTextContent('没有保存');
      expect(region).toHaveAttribute('popover', 'manual');
      await userEvent.click(within(dialog).getByRole('button', { name: '关闭' }));
      // The browser's close event, which jsdom does not send here.
      fireEvent(dialog, new Event('close'));
      expect(region.parentElement).toBe(document.body);
      expect(screen.getByRole('status')).toHaveTextContent('没有保存');
    } finally {
      api.restore();
    }
  });

  it('refuses useKit outside a provider', () => {
    function Lost() {
      useKit();
      return null;
    }
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => render(<Lost />)).toThrow(/KitProvider/);
  });

  it('promotes Popover to Top Layer via popover="manual" when supported and hides on close', async () => {
    const api = stubPopoverApi();
    try {
      render(<AreaSelect />);
      await userEvent.click(screen.getByRole('button', { name: '范围：全部' }));
      const pop = document.querySelector('.pc-pop');
      expect(pop).toHaveAttribute('popover', 'manual');
      expect(api.shows).toBe(1);
      await userEvent.keyboard('{Escape}');
      expect(api.hides).toBe(1);
    } finally {
      api.restore();
    }
  });

  it('uses startViewTransition in withViewTransition and swallows skipped-transition rejections', async () => {
    const startViewTransition = vi.fn((cb: () => void) => {
      cb();
      return {
        ready: Promise.reject(new DOMException('Transition was skipped', 'AbortError')),
        finished: Promise.reject(new DOMException('Transition was skipped', 'AbortError')),
      } as unknown as ViewTransition;
    });
    const orig = Object.getOwnPropertyDescriptor(document, 'startViewTransition');
    Object.defineProperty(document, 'startViewTransition', { configurable: true, value: startViewTransition });
    try {
      const update = vi.fn();
      const flush = vi.fn((fn: () => void) => fn());
      withViewTransition(update, flush);
      await Promise.resolve();
      expect(startViewTransition).toHaveBeenCalledOnce();
      expect(flush).toHaveBeenCalledOnce();
      expect(update).toHaveBeenCalledOnce();
    } finally {
      if (orig) Object.defineProperty(document, 'startViewTransition', orig);
      else Reflect.deleteProperty(document, 'startViewTransition');
    }
  });
});
