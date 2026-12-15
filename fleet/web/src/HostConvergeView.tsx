import type { HostComponent, HostConvergeObservation } from '@ziyixi/proto/fleet/telemetry/v1/host_report_wire';
import { time } from './format.ts';
import { Mark } from './Mark.tsx';

function ArmDetails({ converge }: { converge: HostConvergeObservation }) {
  const { arm, arm_refusal: refusal } = converge;
  const refusalActive =
    refusal != null &&
    (!converge.armed || arm == null || Date.parse(refusal.update_time) > Date.parse(arm.update_time));
  return (
    <>
      {arm ? (
        <p className="muted">
          最近启用：{arm.mode === 'repair' ? '修复' : '首次'} · 序列 {arm.epoch}/{arm.sequence} · 下限 {arm.floor_epoch}
          /{arm.floor_sequence} · <code>{arm.source_sha.slice(0, 12)}</code> · {time(arm.update_time)}
        </p>
      ) : null}
      {refusalActive && refusal ? (
        <p role="status" className="notice">
          启用被拒：<code>{refusal.code}</code>（序列 {refusal.sequence} ·{' '}
          <code>{refusal.source_sha.slice(0, 12)}</code>
          {refusal.refused?.length ? ` · ${refusal.refused.map((item) => item.category).join(', ')}` : ''}）
        </p>
      ) : null}
    </>
  );
}

/** Host component pins and root's host-converge-v1 agent status. */
export function HostConvergeView({
  components,
  converge,
}: {
  components: readonly HostComponent[] | undefined;
  converge: HostConvergeObservation | null | undefined;
}) {
  if (!components?.length && !converge) {
    return <p className="muted">此报告未包含宿主组件或收敛观测。</p>;
  }
  const agent = converge?.agent;
  return (
    <>
      {components?.length ? (
        <ul className="states">
          {components.map((item) => (
            <li key={item.component}>
              <span>{item.component}</span>
              <Mark state={item.state} />
            </li>
          ))}
        </ul>
      ) : null}
      {converge ? (
        <>
          <p>
            主机收敛代理：
            <Mark state={converge.armed ? 'ready' : 'unknown'} text={converge.armed ? '已启用' : '未启用'} />
            {agent ? (
              <>
                {' · '}最新状态：
                <Mark state={agent.lockout ? 'failed' : agent.state} />
                {agent.code ? (
                  <>
                    {' · '}
                    <code>{agent.code}</code>
                  </>
                ) : null}
              </>
            ) : (
              ' · 尚无收敛记录'
            )}
          </p>
          {agent ? (
            <p className="muted">
              {agent.epoch != null && agent.sequence != null ? `序列 ${agent.epoch}/${agent.sequence} · ` : ''}
              {agent.source_sha ? (
                <>
                  提交 <code>{agent.source_sha.slice(0, 12)}</code> ·{' '}
                </>
              ) : null}
              {agent.detail ? (
                <>
                  详情 <code>{agent.detail}</code> ·{' '}
                </>
              ) : null}
              {agent.lockout ? (
                <>
                  锁定 <code>{agent.lockout}</code> ·{' '}
                </>
              ) : null}
              {agent.retry_streak > 0 ? `连续重试 ${agent.retry_streak} 次 · ` : ''}
              更新于 {time(agent.update_time)}
            </p>
          ) : null}
          <ArmDetails converge={converge} />
        </>
      ) : null}
    </>
  );
}
