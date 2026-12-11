import { useEffect, useRef, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { moveIndex } from './choice.tsx';
import { KitIcon } from './icons.tsx';

/** One row of a menu or a select's list. */
export interface Row {
  label: string;
  icon?: ReactNode;
  /** A colour dot instead of an icon (a CSS colour value such as var(--pc-series-2)). */
  dot?: string;
  detail?: string;
  /** A tick on the right. */
  checked?: boolean;
  danger?: boolean;
  disabled?: boolean;
}

/** A row's place in the list: a selectable row (by its index among them), a divider or a group caption. */
export type Slot = { row: Row; index: number } | { separator: true } | { caption: string };

/** The index of the next selectable row after `from` whose label starts with `letter` (type to jump). */
export function typeahead(rows: readonly Row[], from: number, letter: string): number {
  const wanted = letter.toLocaleLowerCase();
  for (let step = 1; step <= rows.length; step++) {
    const index = (from + step) % rows.length;
    const row = rows[index];
    if (row && !row.disabled && row.label.toLocaleLowerCase().startsWith(wanted)) return index;
  }
  return from;
}

export function Dot({ color }: { color: string }) {
  return <span className="pc-menu-dot" aria-hidden="true" style={{ '--pc-dot': color } as CSSProperties} />;
}

export interface RowListProps {
  /** menu (actions) or listbox (one value of a select). */
  role: 'menu' | 'listbox';
  label: string;
  slots: readonly Slot[];
  rows: readonly Row[];
  active: number;
  onActive: (index: number) => void;
  onPick: (index: number) => void;
  /** Tab leaves the list (it closes without picking). */
  onLeave: () => void;
}

/**
 * The rows inside a menu or a select's list: each a real button, the active one focused (roving focus), so arrows,
 * Home/End and typed letters move, Enter or Space picks, and readers announce each row as it is reached.
 */
export function RowList({ role, label, slots, rows, active, onActive, onPick, onLeave }: RowListProps) {
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const target = active >= 0 ? list.current?.querySelectorAll<HTMLElement>('.pc-menu-row')[active] : list.current;
    target?.focus({ preventScroll: active < 0 });
  }, [active]);
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const next = moveIndex(event.key, active, rows.length);
    if (next !== null) {
      event.preventDefault();
      onActive(next);
    } else if (event.key === 'Tab') {
      onLeave();
    } else if (event.key.length === 1 && /\S/.test(event.key)) {
      onActive(typeahead(rows, active, event.key));
    }
  };
  const itemRole = role === 'listbox' ? 'option' : undefined;
  return (
    <div className="pc-menu" role={role} aria-label={label} tabIndex={-1} ref={list} onKeyDown={onKeyDown}>
      {slots.map((slot, position) => {
        if ('separator' in slot) return <hr key={position} className="pc-menu-sep" />;
        if ('caption' in slot)
          return (
            <div key={position} className="pc-menu-caption" role="presentation">
              {slot.caption}
            </div>
          );
        const { row, index } = slot;
        const checkable = role === 'menu' && row.checked !== undefined;
        return (
          <button
            key={position}
            type="button"
            className="pc-menu-row"
            role={itemRole ?? (checkable ? 'menuitemradio' : 'menuitem')}
            tabIndex={-1}
            aria-selected={role === 'listbox' ? row.checked === true : undefined}
            aria-checked={checkable ? row.checked : undefined}
            aria-disabled={row.disabled}
            data-danger={row.danger ? '' : undefined}
            data-active={index === active ? '' : undefined}
            onPointerMove={() => {
              if (index !== active && !row.disabled) onActive(index);
            }}
            onClick={() => {
              if (!row.disabled) onPick(index);
            }}
          >
            {row.dot === undefined ? row.icon : <Dot color={row.dot} />}
            <span className="pc-menu-label">{row.label}</span>
            {row.detail === undefined ? null : <span className="pc-menu-detail">{row.detail}</span>}
            {row.checked ? (
              <span className="pc-menu-check">
                <KitIcon name="check" strokeWidth={2.4} />
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}
