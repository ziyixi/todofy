import type { ButtonHTMLAttributes, ReactNode, Ref } from 'react';

export type ButtonKind = 'primary' | 'secondary' | 'tint' | 'quiet' | 'danger' | 'danger-quiet';

export interface ButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'> {
  /** primary: the one main action (accent fill); secondary (default): paper with a hairline; tint: a soft accent;
   * quiet: no fill until hover; danger and danger-quiet: destructive. */
  kind?: ButtonKind;
  size?: 'm' | 's';
  /** An icon before the text (a lucide icon or any 14 px SVG). */
  icon?: ReactNode;
  /** Fill the container's width (a dialog's single action on a phone). */
  wide?: boolean;
  children?: ReactNode;
  /** The button element (a popover's anchor). */
  ref?: Ref<HTMLButtonElement>;
}

/** A button of the kit. It is `type="button"` unless a form submit is asked for. */
export function Button({
  kind = 'secondary',
  size = 'm',
  icon,
  wide,
  children,
  className,
  type,
  ...rest
}: ButtonProps) {
  return (
    <button
      {...rest}
      type={type ?? 'button'}
      className={className ? `pc-btn ${className}` : 'pc-btn'}
      data-kind={kind === 'secondary' ? undefined : kind}
      data-size={size === 's' ? 's' : undefined}
      data-wide={wide ? '' : undefined}
    >
      {icon}
      {children}
    </button>
  );
}

export interface IconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children' | 'aria-label'> {
  /** The button's name for assistive technology and its tooltip: an icon alone never goes unnamed. */
  label: string;
  icon: ReactNode;
  size?: 'm' | 's';
  /** Set for a button that toggles something on and off (shown filled while on). */
  pressed?: boolean;
}

/** A square button holding only an icon: muted until hover, filled while pressed. */
export function IconButton({ label, icon, size = 'm', pressed, className, type, title, ...rest }: IconButtonProps) {
  return (
    <button
      {...rest}
      type={type ?? 'button'}
      className={className ? `pc-icon-btn ${className}` : 'pc-icon-btn'}
      aria-label={label}
      title={title ?? label}
      aria-pressed={pressed}
      data-size={size === 's' ? 's' : undefined}
    >
      {icon}
    </button>
  );
}

/** A text button in the accent colour, for a light action inside a line (Add step, Retry, 撤销). */
export function LinkButton({ className, type, ...rest }: ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button {...rest} type={type ?? 'button'} className={className ? `pc-link ${className}` : 'pc-link'} />;
}
