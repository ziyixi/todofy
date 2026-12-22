import type { HostComponent, HostConvergeObservation } from '@ziyixi/proto/fleet/telemetry/v1/host_report_wire';
import { label, stateOf, time } from '../format.ts';
import { daemonName } from '../names.ts';
import { Rows, type Row } from './shared.tsx';

function agentRow({ armed, agent }: HostConvergeObservation): Row {
  if (!agent)
    return { key: 'agent', name: '自动更新', state: 'unknown', values: [armed ? '已启用' : '未启用', '还没跑过'] };
  return {
    key: 'agent',
    name: '自动更新',
    state: agent.lockout ? 'danger' : stateOf(agent.state),
    values: [
      armed ? '已启用' : '未启用',
      label(agent.state),
      ...(agent.code && agent.state !== 'converged' ? [agent.code] : []),
      ...(agent.lockout ? [`锁定 ${agent.lockout}`] : []),
      ...(agent.detail ? [agent.detail] : []),
      ...(agent.retry_streak > 0 ? [`重试 ${String(agent.retry_streak)} 次`] : []),
      time(agent.update_time),
    ],
  };
}

/** The last time the owner's side enabled updates, and a refusal newer than it. */
function armRows({ armed, arm, arm_refusal: refusal }: HostConvergeObservation): Row[] {
  const refused = refusal && (!armed || !arm || Date.parse(refusal.update_time) > Date.parse(arm.update_time));
  return [
    ...(arm
      ? [
          {
            key: 'arm',
            name: arm.mode === 'repair' ? '最近启用（修复）' : '最近启用',
            values: [`提交 ${arm.source_sha.slice(0, 7)}`, `序列 ${String(arm.sequence)}`, time(arm.update_time)],
          },
        ]
      : []),
    ...(refused
      ? [
          {
            key: 'refusal',
            name: '启用被拒绝',
            state: 'danger' as const,
            values: [
              refusal.code,
              ...(refusal.refused ?? []).map((item) => item.category),
              `提交 ${refusal.source_sha.slice(0, 7)}`,
              time(refusal.update_time),
            ],
          },
        ]
      : []),
  ];
}

/** The programs on the host against their pinned versions, and the agent that updates them. */
export function HostConvergeView({
  components,
  converge,
}: {
  components: readonly HostComponent[] | undefined;
  converge: HostConvergeObservation | null | undefined;
}) {
  if (!components?.length && !converge) return <p className="muted">这次上报没有主机组件的版本。</p>;
  const rows: Row[] = [
    ...(components ?? []).map((item) => ({
      key: item.component,
      name: daemonName(item.component),
      state: stateOf(item.state),
      values: [item.state === 'current' ? '是最新的' : label(item.state)],
    })),
    ...(converge ? [agentRow(converge), ...armRows(converge)] : []),
  ];
  return <Rows label="主机组件" rows={rows} />;
}
