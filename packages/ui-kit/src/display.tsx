import type { CSSProperties, ReactNode } from 'react';
import { KitIcon } from './icons.tsx';
import { useKitWords } from './words.ts';

export type TagTone = 'neutral' | 'accent' | 'ok' | 'warn' | 'danger' | 'info' | 'outline';

export interface TagProps {
  children: ReactNode;
  tone?: TagTone;
  /** A named colour (a project's, a label's) as a CSS colour value: a dot and a soft ground of it. */
  color?: string;
  icon?: ReactNode;
  /** Shows a small ✕ that removes it (a label on a task). */
  onRemove?: () => void;
  removeLabel?: string;
}

/** A small label for a date, a priority, a project or a state. Status is never colour alone: say it in the text. */
export function Tag({ children, tone = 'neutral', color, icon, onRemove, removeLabel }: TagProps) {
  const words = useKitWords();
  const style = color === undefined ? undefined : ({ '--pc-tag-color': color } as CSSProperties);
  return (
    <span
      className="pc-tag"
      data-tone={color === undefined ? (tone === 'neutral' ? undefined : tone) : 'color'}
      style={style}
    >
      {color === undefined ? icon : <span className="pc-menu-dot" aria-hidden="true" />}
      {children}
      {onRemove ? (
        <button type="button" className="pc-tag-remove" aria-label={removeLabel ?? words.remove} onClick={onRemove}>
          <KitIcon name="close" strokeWidth={2.6} />
        </button>
      ) : null}
    </span>
  );
}

export interface CardProps {
  title?: ReactNode;
  /** Quiet text on the right of the title (更新于 3 分钟前). */
  meta?: ReactNode;
  children: ReactNode;
  /** Pad the card's inside (default); off for a card that holds a full-bleed table or list. */
  padded?: boolean;
  /** One gap between its parts (paragraphs, rows, a bar), as the plain pages' cards have. */
  stack?: boolean;
  as?: 'section' | 'article' | 'div';
}

/** One section of a page on paper: a white surface, a hairline and 12 px corners. Cards never nest. */
export function Card({ title, meta, children, padded = true, stack = false, as: Element = 'section' }: CardProps) {
  return (
    <Element className="pc-card" data-pad={padded ? '' : undefined} data-stack={stack ? '' : undefined}>
      {title === undefined && meta === undefined ? null : (
        <div className="pc-card-head">
          {title === undefined ? null : <h2 className="pc-card-title">{title}</h2>}
          {meta === undefined ? null : <span className="pc-card-meta">{meta}</span>}
        </div>
      )}
      {children}
    </Element>
  );
}

/** One number with its label over it and an optional quiet line under it (a KPI). */
export function Stat({ label, value, sub }: { label: ReactNode; value: ReactNode; sub?: ReactNode }) {
  return (
    <div className="pc-stat">
      <span className="pc-stat-label">{label}</span>
      <span className="pc-stat-value">{value}</span>
      {sub === undefined ? null : <span className="pc-stat-sub">{sub}</span>}
    </div>
  );
}

export interface ProgressBarProps {
  value: number;
  max?: number;
  /** The bar's name for assistive technology (本周完成). */
  label: string;
  /** Status tones for a meter (quota used); progress toward a goal stays accent. */
  tone?: 'ok' | 'warn' | 'danger';
  /** What is announced; defaults to the percentage. */
  valueText?: string;
}

/** The share of value in max within 0–1. */
export function share(value: number, max: number): number {
  if (!(max > 0) || !Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value / max));
}

/** A thin 4 px bar: progress toward a goal, or a meter with a tone. */
export function ProgressBar({ value, max = 1, label, tone, valueText }: ProgressBarProps) {
  const part = share(value, max);
  return (
    <span
      className="pc-progress"
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={max}
      aria-valuenow={value}
      aria-valuetext={valueText ?? `${String(Math.round(part * 100))}%`}
      data-tone={tone}
    >
      <span className="pc-progress-fill" style={{ width: `${String(part * 100)}%` }} />
    </span>
  );
}

/** Three pulsing dots while something loads (no spinner), with an optional word. */
export function Loading({ text = '' }: { text?: string }) {
  return (
    <span className="pc-loading" role="status">
      <span className="pc-loading-dots" aria-hidden="true">
        <span className="pc-loading-dot" />
        <span className="pc-loading-dot" />
        <span className="pc-loading-dot" />
      </span>
      {text === '' ? <span className="pc-visually-hidden">加载中</span> : text}
    </span>
  );
}

export interface EmptyStateProps {
  title: ReactNode;
  hint?: ReactNode;
  icon?: ReactNode;
  /** Its actions (a primary button at most). */
  children?: ReactNode;
}

/** What a list says when it has nothing: one line, a hint, and at most one way forward. */
export function EmptyState({ title, hint, icon, children }: EmptyStateProps) {
  return (
    <div className="pc-empty">
      {icon}
      <span className="pc-empty-title">{title}</span>
      {hint === undefined ? null : <span>{hint}</span>}
      {children === undefined ? null : <div className="pc-empty-actions">{children}</div>}
    </div>
  );
}
