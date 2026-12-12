import { useId, type InputHTMLAttributes, type ReactNode, type TextareaHTMLAttributes } from 'react';

interface FieldFrame {
  /** The visible label above the box (also its name). Leave it out only inside a row that names it otherwise, and
   * give `aria-label` then. */
  label?: ReactNode;
  /** A quiet line under the box. */
  hint?: ReactNode;
  /** What is wrong with the value; marks the box invalid. */
  error?: ReactNode;
  /** An icon at the box's start (a search glass). */
  icon?: ReactNode;
  /** A unit at the box's end (minutes). */
  suffix?: ReactNode;
}

function FieldRow({
  id,
  label,
  hint,
  error,
  children,
}: Pick<FieldFrame, 'label' | 'hint' | 'error'> & { id: string; children: ReactNode }) {
  if (label === undefined && hint === undefined && error === undefined) return children;
  return (
    <div className="pc-form-row">
      {label === undefined ? null : (
        <label className="pc-label" htmlFor={id}>
          {label}
        </label>
      )}
      {children}
      {error === undefined ? null : (
        <span className="pc-error" id={`${id}-error`}>
          {error}
        </span>
      )}
      {hint === undefined ? null : (
        <span className="pc-hint" id={`${id}-hint`}>
          {hint}
        </span>
      )}
    </div>
  );
}

function describedBy(id: string, frame: FieldFrame): string | undefined {
  const ids = [frame.error === undefined ? '' : `${id}-error`, frame.hint === undefined ? '' : `${id}-hint`];
  return ids.filter(Boolean).join(' ') || undefined;
}

export type TextFieldProps = FieldFrame &
  Omit<InputHTMLAttributes<HTMLInputElement>, 'size' | 'onChange' | 'value'> & {
    value: string;
    onChange: (value: string) => void;
  };

/** A one-line text box with an optional label, icon, unit, hint and error. */
export function TextField({ label, hint, error, icon, suffix, value, onChange, id, ...rest }: TextFieldProps) {
  const own = useId();
  const fieldId = id ?? own;
  return (
    <FieldRow id={fieldId} label={label} hint={hint} error={error}>
      <div className="pc-field" data-invalid={error === undefined ? undefined : ''}>
        {icon}
        <input
          {...rest}
          id={fieldId}
          value={value}
          aria-invalid={error === undefined ? undefined : true}
          aria-describedby={describedBy(fieldId, { hint, error })}
          onChange={(event) => onChange(event.currentTarget.value)}
        />
        {suffix === undefined ? null : <span className="pc-field-suffix">{suffix}</span>}
      </div>
    </FieldRow>
  );
}

export type TextAreaProps = Omit<FieldFrame, 'icon' | 'suffix'> &
  Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'onChange' | 'value'> & {
    value: string;
    onChange: (value: string) => void;
  };

/** A text box of several lines (a description, a note). */
export function TextArea({ label, hint, error, value, onChange, id, rows = 4, ...rest }: TextAreaProps) {
  const own = useId();
  const fieldId = id ?? own;
  return (
    <FieldRow id={fieldId} label={label} hint={hint} error={error}>
      <div className="pc-field" data-invalid={error === undefined ? undefined : ''}>
        <textarea
          {...rest}
          id={fieldId}
          rows={rows}
          value={value}
          aria-invalid={error === undefined ? undefined : true}
          aria-describedby={describedBy(fieldId, { hint, error })}
          onChange={(event) => onChange(event.currentTarget.value)}
        />
      </div>
    </FieldRow>
  );
}
