import { useId, type ChangeEvent, type ReactNode } from 'react';
import { KitIcon } from './icons.tsx';

export interface CheckboxProps {
  checked: boolean;
  /** The new state, and the change itself (a click's shiftKey, say, for a range of rows). */
  onChange: (checked: boolean, event: ChangeEvent<HTMLInputElement>) => void;
  /** The text beside the box; it is the box's name. */
  children?: ReactNode;
  /** A name for a box drawn without text (a row's own check). */
  label?: string;
  /** Round, as a task's completion ring. */
  round?: boolean;
  disabled?: boolean;
  name?: string;
}

/** A check box drawn by the kit over a real (visually hidden) input, so forms, keyboards and readers work as usual. */
export function Checkbox({ checked, onChange, children, label, round, disabled, name }: CheckboxProps) {
  return (
    <label className="pc-check" data-shape={round ? 'round' : undefined}>
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        name={name}
        aria-label={label}
        onChange={(event) => onChange(event.currentTarget.checked, event)}
      />
      <span className="pc-check-box" aria-hidden="true">
        <KitIcon name="check" strokeWidth={3} />
      </span>
      {children}
    </label>
  );
}

export interface SwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  /** The setting's name, shown before the switch. */
  children: ReactNode;
  /** A line under the name on what the setting does (read as the switch's description). */
  detail?: ReactNode;
  disabled?: boolean;
}

/** An on/off setting that applies at once (Pause when I am away). For a choice that is submitted later, use Checkbox. */
export function Switch({ checked, onChange, children, detail, disabled }: SwitchProps) {
  const id = useId();
  const described = detail !== undefined && detail !== null;
  return (
    <label className="pc-toggle" data-detail={described ? '' : undefined}>
      <span className="pc-toggle-text">
        <span id={`${id}-name`}>{children}</span>
        {described ? (
          <span className="pc-toggle-detail" id={`${id}-detail`}>
            {detail}
          </span>
        ) : null}
      </span>
      <button
        type="button"
        role="switch"
        className="pc-switch"
        aria-checked={checked}
        aria-labelledby={`${id}-name`}
        aria-describedby={described ? `${id}-detail` : undefined}
        disabled={disabled}
        onClick={() => onChange(!checked)}
      />
    </label>
  );
}
