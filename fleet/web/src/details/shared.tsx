/** What every detail window is given, and the plain rows under its chart. */
import { createContext, useContext, type ReactNode } from 'react';
import { StateMark } from '@ziyixi/ui-charts/react';
import type { State } from '@ziyixi/ui-charts';
import type { FleetStatus } from '@ziyixi/proto/fleet/ui/v1/fleet_ui_service_wire';
import type { HostReport, WorkloadObservation } from '@ziyixi/proto/fleet/telemetry/v1/host_report_wire';
import type { Node } from '@ziyixi/proto/fleet/ui/v1/node_wire';
import { failureWords, partTitle } from '../names.ts';
import { ago, time } from '../format.ts';
import type { Opened } from '../links.ts';
import type { Grid } from '../metrics.ts';
import { lastRun, type Run, type ServerApp } from '../server.ts';

export interface ServerData {
  readonly view: FleetStatus;
  readonly report: HostReport;
  readonly apps: readonly ServerApp[];
  readonly node: Node | undefined;
  /** The latest sample's values. */
  readonly values: ReadonlyMap<string, number>;
  /** The overview's window: 24 hours or 7 days. */
  readonly grid: Grid | null;
  readonly runs: readonly Run[];
  readonly window: string;
  readonly from: number;
  readonly now: number;
  readonly open: (next: Opened) => void;
}

/** Whether the report behind the page is too old to say how anything stands now. */
export const Old = createContext(false);

/** Says of an old report from when it is; `children` say what may be the reason. */
export function OldNotice({ view, now, children }: Pick<ServerData, 'view' | 'now'> & { children?: ReactNode }) {
  return (
    <p role="status" className="notice">
      最近一次上报在 {ago(view.receive_time, now)}：下面是当时的样子，不代表现在。{children}
    </p>
  );
}

export interface Row {
  readonly key: string;
  readonly name: ReactNode;
  readonly values: readonly ReactNode[];
  readonly state?: State;
  readonly pick?: () => void;
}

export function Rows({ label, rows }: { label: string; rows: readonly Row[] }) {
  const old = useContext(Old);
  return (
    <ul className="pc-detail-rows" aria-label={label}>
      {rows.map((row) => (
        <li key={row.key}>
          <span className="row-name">
            {row.state === undefined ? null : <StateMark state={old ? 'unknown' : row.state} />}
            {row.pick === undefined ? (
              row.name
            ) : (
              <button type="button" className="row-link" onClick={row.pick}>
                {row.name}
              </button>
            )}
          </span>
          {row.values.map((value, index) => (
            <span key={index}>{value}</span>
          ))}
        </li>
      ))}
    </ul>
  );
}

const STATES: Readonly<Record<WorkloadObservation['state'], State>> = {
  ready: 'ok',
  starting: 'warn',
  degraded: 'danger',
  stopped: 'idle',
  unknown: 'unknown',
};

export function serviceRow(item: WorkloadObservation, app: ServerApp, pick?: () => void): Row {
  const restarts = item.restart_count == null ? '重启次数不明' : `重启 ${String(item.restart_count)} 次`;
  return {
    key: item.workload_key,
    name: partTitle(item.workload_key, app.id),
    state: STATES[item.state],
    values: [
      ...(item.image_pull_failed === true ? ['拿不到镜像'] : []),
      `就绪 ${String(item.ready_count ?? '?')}/${String(item.desired_count ?? '?')}`,
      restarts,
      ...(item.readiness_probe ? [] : ['没有就绪检查']),
    ],
    ...(pick === undefined ? {} : { pick }),
  };
}

export function jobRow(item: WorkloadObservation, app: ServerApp, now: number, pick: () => void): Row {
  const { run: last, success, failure: told } = lastRun(item);
  const suspended = item.suspended === true;
  const failure =
    item.state === 'degraded'
      ? (failureWords(told, null) ?? failureWords(item.last_failure, item.last_exit_code) ?? '上次失败')
      : null;
  // A run ends after it was due: a success since then is the latest run's own.
  const good = !!last && !!success && Date.parse(success) >= Date.parse(last);
  return {
    key: item.workload_key,
    name: partTitle(item.workload_key, app.id),
    state: suspended ? 'idle' : STATES[item.state],
    values: [
      ...(failure === null ? [] : [failure]),
      ...(suspended ? ['手动才跑'] : []),
      ...(last ? [`${ago(last, now)}${good ? '成功' : '跑过'}`] : suspended ? [] : ['还没跑过']),
      ...(good ? [] : [success ? `上次成功 ${time(success)}` : '没有成功记录']),
    ],
    pick,
  };
}
