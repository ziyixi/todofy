import type { WorkloadInventory, WorkloadObservation } from '@ziyixi/proto/fleet/telemetry/v1/host_report_wire';
import { VPS_APPS } from './apps.ts';
import { time } from './format.ts';
import { Mark } from './Mark.tsx';

/** A scheduled job's state in its own words: its last run, not replica readiness. */
const JOB_MARKS: Readonly<Record<WorkloadObservation['state'], { state: string; text: string }>> = {
  ready: { state: 'ready', text: '上次成功' },
  starting: { state: 'starting', text: '运行中' },
  degraded: { state: 'failed', text: '上次运行失败' },
  stopped: { state: 'unknown', text: '已暂停' },
  unknown: { state: 'unknown', text: '未知' },
};

/** Why the observer says a job's last failed run ended (its failed Pod's reason). */
const FAILURES: Readonly<Record<NonNullable<WorkloadObservation['last_failure']>, string>> = {
  oom_killed: '超出内存上限被终止',
  deadline_exceeded: '超过运行时限',
  evicted: '被节点驱逐',
  error: '出错退出',
};

function failure(item: WorkloadObservation): string | null {
  if (!item.last_failure) return null;
  const code = item.last_exit_code == null ? '' : `（退出码 ${item.last_exit_code}）`;
  return `失败原因 ${FAILURES[item.last_failure]}${code}`;
}

interface Row {
  readonly item: WorkloadObservation;
  readonly job: boolean;
}

/** Rows by the app their `app.kubernetes.io/part-of` label names, services before jobs; unlabelled rows last. */
function groups(rows: readonly Row[]): { app: string | null; rows: Row[] }[] {
  const byApp = new Map<string | null, Row[]>();
  for (const row of rows) byApp.set(row.item.app ?? null, [...(byApp.get(row.item.app ?? null) ?? []), row]);
  return [...byApp.entries()]
    .map(([app, rows]) => ({ app, rows }))
    .sort((a, b) => (a.app === null ? 1 : b.app === null ? -1 : a.app.localeCompare(b.app)));
}

function appTitle(app: string | null): string {
  if (app === null) return '未归属应用';
  return VPS_APPS[app] ?? app;
}

function Details({ item, job }: Row) {
  if (job) {
    return (
      <>
        <span>上次运行 {item.last_schedule_time ? time(item.last_schedule_time) : '从未'}</span>
        <span>上次成功 {item.last_success_time ? time(item.last_success_time) : '从未'}</span>
        {item.active_count ? <span>运行中 {item.active_count} 个</span> : null}
        {failure(item) ? <span>{failure(item)}</span> : null}
      </>
    );
  }
  return (
    <>
      <span>
        就绪 {item.ready_count ?? '?'} / {item.desired_count ?? '?'}
      </span>
      <span>{item.restart_count == null ? '重启次数未知' : `重启 ${item.restart_count} 次`}</span>
      <span>{item.readiness_probe ? '已声明就绪探针' : '未声明就绪探针'}</span>
    </>
  );
}

/** Discovery readiness is independent of the runtime daemon's release evidence. */
export function WorkloadInventoryView({ inventory }: { inventory: WorkloadInventory | null | undefined }) {
  if (!inventory) return <p className="muted">未知：此报告未提供工作负载就绪观测。</p>;
  if (inventory.state === 'unavailable') return <p className="muted">未知：本次未能读取工作负载清单。</p>;
  const workloads: Row[] = [
    ...(inventory.workloads ?? []).map((item) => ({ item, job: false })),
    ...(inventory.jobs ?? []).map((item) => ({ item, job: true })),
  ];
  return (
    <>
      {inventory.state === 'truncated' ? (
        <p className="muted">清单不完整：已达到观测上限或未能读取定时任务，其余工作负载状态未知。</p>
      ) : null}
      {workloads.length ? (
        <div className="table-scroll" role="region" aria-label="工作负载表" tabIndex={0}>
          <table>
            <thead>
              <tr>
                <th>工作负载</th>
                <th>类型</th>
                <th>状态</th>
                <th>详情</th>
              </tr>
            </thead>
            {groups(workloads).map(({ app, rows }) => (
              <tbody key={app ?? ''}>
                <tr>
                  <th scope="rowgroup" colSpan={4}>
                    {appTitle(app)}
                  </th>
                </tr>
                {rows.map(({ item, job }) => {
                  const mark = job ? JOB_MARKS[item.state] : { state: item.state, text: undefined };
                  return (
                    <tr key={item.workload_key}>
                      <th scope="row">
                        <code>{item.workload_key}</code>
                      </th>
                      <td>{job ? '定时任务' : '常驻服务'}</td>
                      <td>
                        <Mark state={mark.state} text={mark.text} />
                      </td>
                      <td className="details">
                        <Details item={item} job={job} />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            ))}
          </table>
        </div>
      ) : inventory.state === 'observed' ? (
        <p className="muted">本次未发现声明监控的工作负载。</p>
      ) : null}
      <p className="muted">Kubernetes 就绪观测不证明发布版本或业务处理成功；定时任务只看最近一次按计划运行的结果。</p>
    </>
  );
}
