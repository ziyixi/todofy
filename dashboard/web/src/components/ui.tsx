/**
 * The base components (styles/base.css; docs/design.md "Styles"): card, status pill, number, table, button, tabs (the
 * page's filters; the views' bar is TabBar), list, notice, section and layout. The status marks themselves are in
 * status.tsx. A page is made of these and the tokens only.
 */
import { ChevronRight, CircleAlert, CircleCheck, CircleDashed, Info, TriangleAlert } from 'lucide-react';
import { useEffect, useState, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { formatFullTime, formatRelative, formatTime } from '../lib/format';
import { counterInfo, counterValue, isKnownCounter, type Tone } from '../lib/labels';
import { Mark, toneShape } from './status';

const NOTICE_ICON = {
  ok: CircleCheck,
  warn: TriangleAlert,
  danger: CircleAlert,
  info: Info,
  neutral: CircleDashed,
} as const;

/** A severity's hairline on a card's edge. */
export type CardTone = 'critical' | 'warning' | 'info';

/** A status label: shape + text, coloured by tone. The text carries the meaning, never the colour alone. */
export function Pill({ tone, children, strong = false }: { tone: Tone; children: ReactNode; strong?: boolean }) {
  return (
    <span className={`pill pill-${tone}${strong ? ' pill-strong' : ''}`}>
      <Mark shape={toneShape(tone)} tone={tone} size={10} />
      <span>{children}</span>
    </span>
  );
}

/** One thing, in a card: a title (a heading of `level`), optional actions on its right, and its content. */
export function Card({
  title,
  id,
  actions,
  children,
  className = '',
  level = 3,
  tone,
}: {
  title?: ReactNode;
  id?: string;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  /** Heading level of the title (views have an h2, their cards h3). */
  level?: 2 | 3;
  tone?: CardTone;
}) {
  const headingId = id ? `${id}-title` : undefined;
  const Heading = level === 2 ? 'h2' : 'h3';
  return (
    <section
      className={`card${tone ? ` card-tone-${tone}` : ''} ${className}`.trim()}
      id={id}
      aria-labelledby={title !== undefined ? headingId : undefined}
    >
      {title !== undefined || actions ? (
        <div className="card-head">
          {title !== undefined ? (
            <Heading id={headingId} className="card-title">
              {title}
            </Heading>
          ) : null}
          {actions ? <div className="cluster">{actions}</div> : null}
        </div>
      ) : null}
      {children}
    </section>
  );
}

/** A card that is one link (to a page of this site): the whole card opens it, its chevron says so. */
export function CardLink({
  href,
  label,
  tone,
  className = '',
  children,
}: {
  href: string;
  label?: string;
  tone?: CardTone;
  className?: string;
  children: ReactNode;
}) {
  return (
    <a
      className={`card card-link${tone ? ` card-tone-${tone}` : ''} ${className}`.trim()}
      href={href}
      aria-label={label}
    >
      {children}
      <ChevronRight className="chevron" size={16} aria-hidden="true" />
    </a>
  );
}

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'secondary' | 'danger' | 'ghost' };

export function Button({ variant = 'secondary', className = '', type = 'button', ...rest }: ButtonProps) {
  return <button type={type} className={`btn btn-${variant} ${className}`.trim()} {...rest} />;
}

/** A time in the browser's time zone with its relative form; the full timestamp on hover. */
export function Time({ iso, now, relative = true }: { iso: string; now: Date; relative?: boolean }) {
  return (
    <time dateTime={iso} title={formatFullTime(iso)} className="nowrap">
      {formatTime(iso, now)}
      {relative ? <span className="muted">（{formatRelative(iso, now)}）</span> : null}
    </time>
  );
}

/** Plain-text inline notice; `role="alert"` only for errors the owner must see now. */
export function Notice({ tone, children, alert = false }: { tone: Tone; children: ReactNode; alert?: boolean }) {
  const Icon = NOTICE_ICON[tone];
  return (
    <div className={`notice notice-${tone}`} role={alert ? 'alert' : undefined}>
      <Icon size={16} aria-hidden="true" />
      <div>{children}</div>
    </div>
  );
}

/** Nothing to show: one quiet line. */
export function Empty({ children }: { children: ReactNode }) {
  return <p className="empty">{children}</p>;
}

/** Key/value rows: each value on its key's line, or under it (`stacked`) wherever a value may be long. */
export function Facts({
  children,
  label,
  stacked = false,
}: {
  children: ReactNode;
  label?: string;
  stacked?: boolean;
}) {
  return (
    <dl className={`facts${stacked ? ' facts-stacked' : ''}`} aria-label={label}>
      {children}
    </dl>
  );
}

export function Fact({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <div className="fact">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

/** One of the few numbers that matter: its word above, the number large, an optional line under it. */
export interface StatItem {
  readonly label: string;
  readonly value: ReactNode;
  readonly hint?: ReactNode;
}

/** A row of numbers in one band (at most three to a row). */
export function Stats({ items, label }: { items: readonly StatItem[]; label: string }) {
  if (items.length === 0) return null;
  return (
    <dl className="stats" aria-label={label}>
      {items.map((item) => (
        <div key={item.label} className="stat">
          <dt className="stat-label">{item.label}</dt>
          <dd className="stat-value">{item.value}</dd>
          {item.hint !== undefined ? <dd className="stat-hint">{item.hint}</dd> : null}
        </div>
      ))}
    </dl>
  );
}

export interface TableColumn {
  readonly label: string;
  /** A number: right-aligned, never wrapped. */
  readonly num?: boolean;
}

export interface TableRow {
  readonly key: string;
  /** The row's name (its header cell), then one cell per column after the first. */
  readonly cells: readonly ReactNode[];
}

/**
 * A table whose first column names each row. On a phone every row becomes a block of label and value pairs (each
 * cell carries its column's label), never a table that scrolls sideways.
 */
export function Table({
  caption,
  columns,
  rows,
}: {
  caption: string;
  columns: readonly TableColumn[];
  rows: readonly TableRow[];
}) {
  return (
    <table className="table">
      <caption className="visually-hidden">{caption}</caption>
      <thead>
        <tr>
          {columns.map((column) => (
            <th key={column.label} scope="col" className={column.num ? 'num' : undefined}>
              {column.label}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.key}>
            {row.cells.map((cell, index) =>
              index === 0 ? (
                <th key={index} scope="row">
                  {cell}
                </th>
              ) : (
                <td key={index} data-label={columns[index]?.label} className={columns[index]?.num ? 'num' : undefined}>
                  {cell}
                </td>
              ),
            )}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Records, one per row: an ordered list for a timeline (its rows lead with their time). */
export function Rows({
  children,
  label,
  timeline = false,
  ordered = timeline,
}: {
  children: ReactNode;
  label?: string;
  timeline?: boolean;
  ordered?: boolean;
}) {
  const List = ordered ? 'ol' : 'ul';
  return (
    <List className={`rows${timeline ? ' rows-timeline' : ''}`} aria-label={label}>
      {children}
    </List>
  );
}

/** One record: an optional head line (a title and what sits on its right), then its details. */
export function Row({
  title,
  aside,
  at,
  children,
}: {
  title?: ReactNode;
  aside?: ReactNode;
  at?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <li className="row">
      {at !== undefined ? <span className="row-at">{at}</span> : null}
      {title !== undefined || aside !== undefined ? (
        <div className="row-head">
          {title !== undefined ? <span className="row-title">{title}</span> : null}
          {aside}
        </div>
      ) : null}
      {children}
    </li>
  );
}

/** A part of a page: its heading (and a link or action on its right), an optional note, then its content. */
export function Section({
  id,
  title,
  aside,
  note,
  children,
  level = 2,
  className = '',
}: {
  id: string;
  title: ReactNode;
  aside?: ReactNode;
  note?: ReactNode;
  children: ReactNode;
  level?: 2 | 3;
  className?: string;
}) {
  const Heading = level === 2 ? 'h2' : 'h3';
  return (
    <section className={`section ${className}`.trim()} aria-labelledby={`${id}-title`}>
      <div className="section-head">
        <Heading id={`${id}-title`}>{title}</Heading>
        {aside}
      </div>
      {note !== undefined ? <p className="section-note">{note}</p> : null}
      {children}
    </section>
  );
}

/** Two columns on a wide screen (the first wider unless `even`), one on a phone in the same order. */
export function Columns({ children, even = false }: { children: ReactNode; even?: boolean }) {
  return <div className={`cols${even ? ' cols-even' : ''}`}>{children}</div>;
}

export function Column({ children }: { children: ReactNode }) {
  return <div className="col">{children}</div>;
}

/**
 * Cards of one kind, as many to a row as fit: a list (`<ul>` of `<li>`) when `list`. `narrow` for small cards (two to
 * a row on a phone); `fit` stretches a few cards across the whole row instead of leaving its end empty.
 */
export function Grid({
  children,
  narrow = false,
  fit = false,
  list = false,
  label,
}: {
  children: ReactNode;
  narrow?: boolean;
  fit?: boolean;
  list?: boolean;
  label?: string;
}) {
  const Box = list ? 'ul' : 'div';
  return (
    <Box className={`grid${narrow ? ' grid-narrow' : ''}${fit ? ' grid-fit' : ''}`} aria-label={label}>
      {children}
    </Box>
  );
}

/** A page's filters: links, the current one marked, each with its count when it has one. */
export interface FilterItem {
  readonly href: string;
  readonly label: string;
  readonly count?: number;
  readonly current: boolean;
}

export function Filters({ label, items }: { label: string; items: readonly FilterItem[] }) {
  return (
    <nav className="filters" aria-label={label}>
      {items.map((item) => (
        <a key={item.href} className="filter" href={item.href} aria-current={item.current ? 'page' : undefined}>
          {item.label}
          {item.count !== undefined && item.count > 0 ? <span className="filter-count">{item.count}</span> : null}
        </a>
      ))}
    </nav>
  );
}

/** The current time, re-read every `intervalMs` so relative times and the refresh gate stay current. */
export function useNow(intervalMs = 15_000): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), intervalMs);
    return () => window.clearInterval(timer);
  }, [intervalMs]);
  return now;
}

const rawNumber = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });

/**
 * Counters or metrics without a Chinese name (isKnownCounter): never inline, only behind one folded 原始计数 line, with
 * their keys as the app sent them.
 */
export function RawCounts({ entries }: { entries: readonly (readonly [string, number])[] }) {
  if (entries.length === 0) return null;
  return (
    <details className="more">
      <summary>原始计数（{String(entries.length)} 项）</summary>
      <Facts label="原始计数">
        {entries.map(([key, value]) => (
          <Fact key={key} label={<code>{key}</code>}>
            {rawNumber.format(value)}
          </Fact>
        ))}
      </Facts>
    </details>
  );
}

/**
 * Short parts of one line separated by "·" (a title's id and name, a level and its reason): a part wraps whole, and the
 * part that starts a line drops its "·" (base.css .parts clips it), so no line ends or starts with one. The stylesheet
 * draws the separators; the text keeps them for a screen reader, unseen.
 */
export function Parts({ children, className = '' }: { children: readonly ReactNode[]; className?: string }) {
  const shown = children.filter((child) => child !== null && child !== undefined && child !== false && child !== '');
  return (
    <span className={`parts ${className}`.trim()}>
      <span className="parts-row">
        {shown.map((child, index) => (
          // A caller's parts are fixed in number and order: the index is their identity.
          <span key={index} className="part">
            {index > 0 ? <span className="visually-hidden"> · </span> : null}
            {child}
          </span>
        ))}
      </span>
    </span>
  );
}

/**
 * Numeric metrics of a signal or digest item in one quiet line, each by its Chinese name and in its unit ("等待投递 3 ·
 * 比例 82.4%"); a key without a name goes under 原始计数, never inline.
 */
export function Metrics({ metrics }: { metrics: Readonly<Record<string, number>> }) {
  const entries = Object.entries(metrics);
  const known = entries.filter(([key]) => isKnownCounter(key));
  const raw = entries.filter(([key]) => !isKnownCounter(key));
  return (
    <>
      {known.length > 0 ? (
        <ul className="metrics" aria-label="指标">
          {known.map(([key, value]) => (
            <li key={key}>
              {counterInfo(key).label} <span className="nowrap">{counterValue(key, value)}</span>
            </li>
          ))}
        </ul>
      ) : null}
      <RawCounts entries={raw} />
    </>
  );
}

/** More of a part behind one line (说明 by default): an explanation or a long list, folded. */
export function More({ summary = '说明', children }: { summary?: ReactNode; children: ReactNode }) {
  return (
    <details className="more">
      <summary>{summary}</summary>
      <div className="more-body">{children}</div>
    </details>
  );
}
