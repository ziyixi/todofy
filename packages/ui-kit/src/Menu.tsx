import { useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { IconButton } from './Button.tsx';
import { KitIcon } from './icons.tsx';
import { RowList, type Row, type Slot } from './list.tsx';
import { pointRect, type Rect } from './place.ts';
import { Popover, type Anchor, type CloseReason } from './Popover.tsx';

export interface MenuAction extends Row {
  onSelect: () => void;
}

export type MenuItem = MenuAction | { separator: true } | { caption: string };

/** The menu's slots, each action numbered among the actions. */
function slotsOf(items: readonly MenuItem[]): { slots: Slot[]; actions: MenuAction[] } {
  const actions: MenuAction[] = [];
  const slots = items.map((item): Slot => {
    if (!('onSelect' in item)) return item;
    actions.push(item);
    return { row: item, index: actions.length - 1 };
  });
  return { slots, actions };
}

export interface MenuProps {
  open: boolean;
  anchor: Anchor;
  items: readonly MenuItem[];
  onClose: (reason: CloseReason | 'pick') => void;
  /** The menu's name for assistive technology. */
  label: string;
  align?: 'start' | 'end';
  /** Opened from the keyboard: the first action starts active. */
  keyboard?: boolean;
}

/** A menu of actions on frosted glass: arrow keys and typed letters move, Enter picks, Escape closes. */
export function Menu({ open, anchor, items, onClose, label, align, keyboard }: MenuProps) {
  const { slots, actions } = slotsOf(items);
  const [active, setActive] = useState(keyboard ? 0 : -1);
  const pick = (index: number) => {
    const action = actions[index];
    if (!action || action.disabled) return;
    onClose('pick');
    action.onSelect();
  };
  return (
    <Popover open={open} anchor={anchor} onClose={onClose} align={align}>
      <RowList
        role="menu"
        label={label}
        slots={slots}
        rows={actions}
        active={active}
        onActive={setActive}
        onPick={pick}
        onLeave={() => onClose('blur')}
      />
    </Popover>
  );
}

export interface MenuButtonProps {
  /** The trigger's name (更多, Display). */
  label: string;
  /** An icon-only trigger (⋯); without it the trigger is a quiet text button showing `label`. */
  icon?: ReactNode;
  items: readonly MenuItem[];
  align?: 'start' | 'end';
  size?: 'm' | 's';
}

/** A button that opens a menu under it. */
export function MenuButton({ label, icon, items, align = 'start', size = 'm' }: MenuButtonProps) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState<false | 'mouse' | 'keyboard'>(false);
  const close = (reason: CloseReason | 'pick') => {
    setOpen(false);
    if (reason === 'escape' || reason === 'pick') trigger.current?.focus({ preventScroll: true });
  };
  const props = {
    ref: trigger,
    'aria-haspopup': 'menu' as const,
    'aria-expanded': open !== false,
    onClick: (event: MouseEvent<HTMLButtonElement>) =>
      setOpen(open ? false : event.detail === 0 ? 'keyboard' : 'mouse'),
  };
  return (
    <>
      {icon === undefined ? (
        <button
          type="button"
          className="pc-btn"
          data-kind="quiet"
          data-size={size === 's' ? 's' : undefined}
          {...props}
        >
          {label}
          <KitIcon name="chevronDown" />
        </button>
      ) : (
        <IconButton label={label} icon={icon} size={size} {...props} />
      )}
      {open === false ? null : (
        <Menu
          open
          anchor={trigger}
          items={items}
          onClose={close}
          label={label}
          align={align}
          keyboard={open === 'keyboard'}
        />
      )}
    </>
  );
}

/**
 * A right-click menu for any element: spread `onContextMenu` on it and render `menu` anywhere. The context-menu key
 * and Shift+F10 open it at the element's corner, with the first action active.
 */
export function useContextMenu(label: string, items: () => readonly MenuItem[]) {
  const [at, setAt] = useState<{ rect: Rect; items: readonly MenuItem[]; keyboard: boolean } | null>(null);
  const onContextMenu = (event: MouseEvent<HTMLElement>) => {
    event.preventDefault();
    const keyboard = event.clientX === 0 && event.clientY === 0;
    const box = event.currentTarget.getBoundingClientRect();
    const rect = keyboard ? pointRect(box.left + 12, box.top + 12) : pointRect(event.clientX, event.clientY);
    setAt({ rect, items: items(), keyboard });
  };
  const menu =
    at === null ? null : (
      <Menu open anchor={at.rect} items={at.items} label={label} keyboard={at.keyboard} onClose={() => setAt(null)} />
    );
  return { onContextMenu, menu };
}
