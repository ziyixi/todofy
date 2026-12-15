import { useId, useRef, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { KitIcon } from './icons.tsx';
import { moveIndex } from './keys.ts';
import { useKitWords } from './words.ts';

export interface Choice<T> {
  value: T;
  label: ReactNode;
  /** The option's own colour as a CSS colour value (a priority's red): a plain segment's pressed ground and text. */
  color?: string;
  /** Its full name, read out and shown on hover, when the label is short (P1 for Priority 1). */
  name?: string;
}

export interface SegmentedProps<T> {
  /** What is being chosen, for assistive technology (the group's name). */
  label: string;
  options: readonly Choice<T>[];
  value: T;
  onChange: (value: T) => void;
  size?: 'm' | 's';
  /** Every option at once, while a save runs. */
  disabled?: boolean;
  /** Chips with no track (a priority's P1–P4): the pressed one takes a soft ground of its colour. */
  plain?: boolean;
}

/**
 * One choice of two to four short options (Review / Week, List / Board): a sunken track and a raised pill, or with
 * `plain` a row of chips whose pressed one is tinted with its own colour.
 */
export function Segmented<T extends string | number>({
  label,
  options,
  value,
  onChange,
  size = 'm',
  disabled,
  plain,
}: SegmentedProps<T>) {
  return (
    <div
      className="pc-seg"
      role="group"
      aria-label={label}
      data-size={size === 's' ? 's' : undefined}
      data-plain={plain ? '' : undefined}
    >
      {options.map((option) => (
        <button
          key={String(option.value)}
          type="button"
          className="pc-seg-option"
          aria-pressed={option.value === value}
          aria-label={option.name}
          title={option.name}
          style={option.color === undefined ? undefined : ({ '--pc-seg-color': option.color } as CSSProperties)}
          disabled={disabled}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

export interface Pill<T> {
  value: T;
  /** The pill's own text: a letter or two (M, Tu). */
  short: string;
  /** Its full name, read out (Monday). */
  label: string;
}

export interface PillsProps<T> {
  /** What is being chosen (the group's name). */
  label: string;
  options: readonly Pill<T>[];
  /** The values that are on, in any order; onChange returns them in the options' order. */
  values: readonly T[];
  onChange: (values: T[]) => void;
  /** At least one stays on: the last one on cannot be switched off. */
  keepOne?: boolean;
  disabled?: boolean;
}

/**
 * Several short on/off choices in a row, any number on at once (a weekly repeat's days): round pills, accent when on.
 */
export function Pills<T extends string | number>({
  label,
  options,
  values,
  onChange,
  keepOne,
  disabled,
}: PillsProps<T>) {
  return (
    <div className="pc-pills" role="group" aria-label={label}>
      {options.map((option) => {
        const on = values.includes(option.value);
        return (
          <button
            key={String(option.value)}
            type="button"
            className="pc-pill"
            aria-label={option.label}
            aria-pressed={on}
            disabled={disabled || (keepOne === true && on && values.length === 1)}
            onClick={() =>
              onChange(
                options
                  .map((item) => item.value)
                  .filter((value) => (value === option.value ? !on : values.includes(value))),
              )
            }
          >
            {option.short}
          </button>
        );
      })}
    </div>
  );
}

export interface ChoiceCard<T> {
  value: T;
  title: ReactNode;
  /** A sentence on what choosing it does. */
  detail?: ReactNode;
  icon?: ReactNode;
  disabled?: boolean;
}

export interface ChoiceCardsProps<T> {
  /** What is being chosen (the radio group's name). */
  label: string;
  options: readonly ChoiceCard<T>[];
  value: T;
  onChange: (value: T) => void;
}

/**
 * One choice among a few options that each need a sentence (仅收件 / 自动投递): stacked cards with an icon, a title
 * and a line of detail (its description), the chosen one outlined in the accent. A radio group: one tab stop, arrows
 * move and choose.
 */
export function ChoiceCards<T extends string | number>({ label, options, value, onChange }: ChoiceCardsProps<T>) {
  const id = useId();
  const group = useRef<HTMLDivElement>(null);
  const enabled = options.filter((option) => option.disabled !== true);
  const chosen = enabled.find((option) => option.value === value);
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const index = chosen === undefined ? 0 : enabled.indexOf(chosen);
    const next = moveIndex(event.key, index, enabled.length);
    if (next === null) return;
    event.preventDefault();
    const option = enabled[next];
    if (!option) return;
    onChange(option.value);
    group.current?.querySelectorAll<HTMLElement>('[role="radio"]')[options.indexOf(option)]?.focus();
  };
  return (
    <div className="pc-choice-cards" role="radiogroup" aria-label={label} ref={group}>
      {options.map((option, index) => {
        const on = option.value === value;
        const tabbable = chosen === undefined ? option === enabled[0] : option === chosen;
        const described = option.detail !== undefined;
        return (
          <button
            key={String(option.value)}
            type="button"
            role="radio"
            className="pc-choice-card"
            aria-checked={on}
            aria-labelledby={`${id}-${String(index)}`}
            aria-describedby={described ? `${id}-${String(index)}-detail` : undefined}
            disabled={option.disabled}
            tabIndex={tabbable ? 0 : -1}
            onClick={() => onChange(option.value)}
            onKeyDown={onKeyDown}
          >
            {option.icon === undefined ? null : (
              <span className="pc-choice-card-icon" aria-hidden="true">
                {option.icon}
              </span>
            )}
            <span className="pc-choice-card-text">
              <span className="pc-choice-card-title" id={`${id}-${String(index)}`}>
                {option.title}
              </span>
              {described ? (
                <span className="pc-choice-card-detail" id={`${id}-${String(index)}-detail`}>
                  {option.detail}
                </span>
              ) : null}
            </span>
          </button>
        );
      })}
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
export function Pager({ children, onPrevious, onNext, previousLabel: previous, nextLabel: next }: PagerProps) {
  const words = useKitWords();
  const previousLabel = previous ?? words.previousPage;
  const nextLabel = next ?? words.nextPage;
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
