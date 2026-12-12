import { useRef, type KeyboardEvent, type ReactNode } from 'react';
import { KitIcon } from './icons.tsx';

export interface Choice<T> {
  value: T;
  label: ReactNode;
}

/** The next index for an arrow, Home or End key over `count` items, or null for any other key. */
export function moveIndex(key: string, index: number, count: number): number | null {
  if (count === 0) return null;
  if (key === 'ArrowRight' || key === 'ArrowDown') return (index + 1) % count;
  if (key === 'ArrowLeft' || key === 'ArrowUp') return (index - 1 + count) % count;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  return null;
}

export interface SegmentedProps<T> {
  /** What is being chosen, for assistive technology (the group's name). */
  label: string;
  options: readonly Choice<T>[];
  value: T;
  onChange: (value: T) => void;
  size?: 'm' | 's';
}

/** One choice of two to four short options (Review / Week, List / Board): a sunken track and a raised pill. */
export function Segmented<T extends string | number>({
  label,
  options,
  value,
  onChange,
  size = 'm',
}: SegmentedProps<T>) {
  return (
    <div className="pc-seg" role="group" aria-label={label} data-size={size === 's' ? 's' : undefined}>
      {options.map((option) => (
        <button
          key={String(option.value)}
          type="button"
          className="pc-seg-option"
          aria-pressed={option.value === value}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

export interface TabsProps<T> {
  label: string;
  options: readonly (Choice<T> & { count?: number })[];
  value: T;
  onChange: (value: T) => void;
  /** The id prefix of the panels: tab `<id>-<value>` controls panel `<id>-<value>-panel`. */
  id?: string;
}

/** A page's sections as underlined tabs. Arrow keys move between tabs (one tab stop); the page draws the panel. */
export function Tabs<T extends string | number>({ label, options, value, onChange, id }: TabsProps<T>) {
  const list = useRef<HTMLDivElement>(null);
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const index = options.findIndex((option) => option.value === value);
    const next = moveIndex(event.key, index, options.length);
    if (next === null) return;
    event.preventDefault();
    const option = options[next];
    if (!option) return;
    onChange(option.value);
    list.current?.querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus();
  };
  return (
    <div className="pc-tabbar" role="tablist" aria-label={label} ref={list}>
      {options.map((option) => {
        const on = option.value === value;
        return (
          <button
            key={String(option.value)}
            type="button"
            className="pc-tabbar-item"
            role="tab"
            id={id ? `${id}-${String(option.value)}` : undefined}
            aria-controls={id ? `${id}-${String(option.value)}-panel` : undefined}
            aria-selected={on}
            tabIndex={on ? 0 : -1}
            onClick={() => onChange(option.value)}
            onKeyDown={onKeyDown}
          >
            {option.label}
            {option.count === undefined ? null : <span className="pc-tabbar-count">{option.count}</span>}
          </button>
        );
      })}
    </div>
  );
}

export interface PagerProps {
  /** The period shown (Dec 6 – 12). */
  children: ReactNode;
  onPrevious: () => void;
  onNext: () => void;
  previousLabel?: string;
  nextLabel?: string;
}

/** Steps through periods: previous, the current one, next. */
export function Pager({ children, onPrevious, onNext, previousLabel = '上一页', nextLabel = '下一页' }: PagerProps) {
  return (
    <div className="pc-pager">
      <button
        type="button"
        className="pc-icon-btn"
        aria-label={previousLabel}
        title={previousLabel}
        onClick={onPrevious}
      >
        <KitIcon name="chevronLeft" />
      </button>
      <span className="pc-pager-label" aria-live="polite">
        {children}
      </span>
      <button type="button" className="pc-icon-btn" aria-label={nextLabel} title={nextLabel} onClick={onNext}>
        <KitIcon name="chevronRight" />
      </button>
    </div>
  );
}
