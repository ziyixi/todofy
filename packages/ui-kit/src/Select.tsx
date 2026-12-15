import { useId, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { KitIcon } from './icons.tsx';
import { Dot, RowList, type Row } from './list.tsx';
import { Popover, type CloseReason } from './Popover.tsx';
import { useKitWords } from './words.ts';

export interface SelectOption<T> extends Omit<Row, 'checked' | 'danger'> {
  value: T;
}

export interface SelectProps<T> {
  /** What is being chosen: the trigger's name, and its visible label with `showLabel`. */
  label: string;
  showLabel?: boolean;
  value: T | null;
  options: readonly SelectOption<T>[];
  onChange: (value: T) => void;
  /** Shown when nothing is chosen. */
  placeholder?: string;
  size?: 'm' | 's';
  disabled?: boolean;
  /** An icon at the trigger's start. */
  icon?: ReactNode;
  /** Take the focus when a dialog opens (a dialog focuses the first element marked `data-autofocus`). */
  firstFocus?: boolean;
  /** The value alone with its chevron, no field box (a property row's Stage or Context); hovering fills it. */
  plain?: boolean;
}

/**
 * One value from a list, drawn by the kit (never the browser's own pop-up): a field-like trigger and a frosted list
 * with the chosen option ticked. Arrow keys, Home/End and typed letters move; Enter or a click picks; Escape closes.
 */
export function Select<T extends string | number>(props: SelectProps<T>) {
  const words = useKitWords();
  const { label, showLabel, value, options, size = 'm', disabled, icon, firstFocus, plain } = props;
  const placeholder = props.placeholder ?? words.unselected;
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState<false | 'mouse' | 'keyboard'>(false);
  const chosen = options.findIndex((option) => option.value === value);
  const current = options[chosen];
  const close = (reason: CloseReason | 'pick') => {
    setOpen(false);
    if (reason === 'escape' || reason === 'pick') trigger.current?.focus({ preventScroll: true });
  };
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(event.key)) return;
    event.preventDefault();
    setOpen('keyboard');
  };
  const button = (
    <button
      ref={trigger}
      type="button"
      id={id}
      className="pc-select"
      data-size={size === 's' ? 's' : undefined}
      data-plain={plain ? '' : undefined}
      aria-haspopup="listbox"
      aria-expanded={open !== false}
      aria-label={showLabel ? undefined : `${label}${words.colon}${current?.label ?? placeholder}`}
      aria-labelledby={showLabel ? `${id}-label ${id}` : undefined}
      disabled={disabled}
      data-autofocus={firstFocus ? '' : undefined}
      onClick={(event) => setOpen(open ? false : event.detail === 0 ? 'keyboard' : 'mouse')}
      onKeyDown={onKeyDown}
    >
      {current?.dot === undefined ? (current?.icon ?? icon) : <Dot color={current.dot} />}
      <span className="pc-select-value" data-empty={current ? undefined : ''}>
        {current?.label ?? placeholder}
      </span>
      <span className="pc-select-chevron">
        <KitIcon name="chevronDown" />
      </span>
    </button>
  );
  return (
    <>
      {showLabel ? (
        <div className="pc-form-row">
          <span className="pc-label" id={`${id}-label`}>
            {label}
          </span>
          {button}
        </div>
      ) : (
        button
      )}
      {open === false ? null : (
        <OptionList {...props} chosen={chosen} keyboard={open === 'keyboard'} anchor={trigger} onClose={close} />
      )}
    </>
  );
}

interface OptionListProps<T> extends SelectProps<T> {
  chosen: number;
  keyboard: boolean;
  anchor: RefObject<HTMLButtonElement | null>;
  onClose: (reason: CloseReason | 'pick') => void;
}

function OptionList<T extends string | number>({
  label,
  options,
  value,
  onChange,
  chosen,
  keyboard,
  anchor,
  onClose,
}: OptionListProps<T>) {
  const [active, setActive] = useState(keyboard ? Math.max(chosen, 0) : -1);
  const rows = options.map((option, index) => ({ ...option, checked: index === chosen }));
  const pick = (index: number) => {
    const option = options[index];
    if (!option || option.disabled) return;
    onClose('pick');
    if (option.value !== value) onChange(option.value);
  };
  return (
    <Popover open anchor={anchor} onClose={onClose}>
      <RowList
        role="listbox"
        label={label}
        slots={rows.map((row, index) => ({ row, index }))}
        rows={rows}
        active={active}
        onActive={setActive}
        onPick={pick}
        onLeave={() => onClose('blur')}
      />
    </Popover>
  );
}
