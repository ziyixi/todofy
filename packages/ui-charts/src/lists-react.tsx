/** Many records over time for the React pages: the markup is lists.ts's. */
import { Segmented } from '@ziyixi/ui-kit';
import type { CSSProperties } from 'react';
import {
  rangeNote,
  recordBar,
  recordColumns,
  recordGrid,
  type RangeBarOptions,
  type RecordColumns,
  type RecordRow,
  type RecordsOptions,
} from './lists.ts';
import { rangeChoices } from './range.ts';
import { StateMark } from './StateMark.tsx';

/** The time the page reads: the ready stretches to press, and the one picked by hand in the chart. */
export function RangeBar(options: RangeBarOptions) {
  const { range, onRange, ready } = options;
  return (
    <div className="pc-range">
      <Segmented
        label="时间范围"
        options={rangeChoices(range, ready).map(({ value, name }) => ({ value, label: name }))}
        value={range}
        onChange={onRange}
      />
      <span className="pc-range-note">{rangeNote(options)}</span>
    </div>
  );
}

function Cells({ row, columns }: { row: RecordRow; columns: RecordColumns }) {
  const size = { '--pc-record-size': recordBar(row.size) } as CSSProperties;
  return (
    <>
      {columns.time && <span className="pc-record-time">{row.time}</span>}
      {columns.state && (row.state === undefined ? <span /> : <StateMark state={row.state} />)}
      <b className="pc-record-name">{row.name}</b>
      {columns.text && <span className="pc-record-text">{row.text}</span>}
      {columns.kind && <span className="pc-record-kind">{row.kind}</span>}
      {columns.size && (
        <span className="pc-record-size" style={size}>
          {row.size !== undefined && <i />}
        </span>
      )}
      {Array.from({ length: columns.figures }, (_, index) => (
        <span key={index} className="pc-record-figure">
          {row.figures?.[index]}
        </span>
      ))}
    </>
  );
}

function Line({ row, columns }: { row: RecordRow; columns: RecordColumns }) {
  const inside = <Cells row={row} columns={columns} />;
  if (row.href !== undefined)
    return (
      <a className="pc-record" data-state={row.state} href={row.href}>
        {inside}
      </a>
    );
  if (row.pick === undefined)
    return (
      <div className="pc-record" data-state={row.state}>
        {inside}
      </div>
    );
  return (
    <button className="pc-record" data-state={row.state} type="button" onClick={row.pick}>
      {inside}
    </button>
  );
}

/** The records, newest day first as they are given, each one line that opens its detail. */
export function Records(options: RecordsOptions) {
  const columns = recordColumns(options);
  const { label, groups, figures = [] } = options;
  const grid = { '--pc-records-grid': recordGrid(columns) } as CSSProperties;
  return (
    <div className="pc-records" role="group" aria-label={label} style={grid}>
      {figures.length > 0 && (
        <p className="pc-records-head" aria-hidden="true">
          {figures.map((name) => (
            <span key={name}>{name}</span>
          ))}
        </p>
      )}
      {groups.map((group) => (
        <section key={group.title} className="pc-records-group">
          <h3>
            {group.title}
            {group.note !== undefined && <small>{group.note}</small>}
          </h3>
          <ul>
            {group.rows.map((row) => (
              <li key={row.id}>
                <Line row={row} columns={columns} />
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}
