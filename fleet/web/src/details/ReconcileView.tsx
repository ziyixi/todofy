import type { ReconcilePlan } from '@ziyixi/proto/platform/runtime/v1/runtime_wire';
import { ACTIONS_RECONCILE_URL, REBUILD_DOC_URL } from '../deployment.ts';
import { time } from '../format.ts';
import { appTitle } from '../names.ts';
import { Rows } from './shared.tsx';

const STATES: Readonly<Record<ReconcilePlan['state'], string>> = {
  clean: '和代码一致，不用修复，也不会重启服务。',
  repairable: '有差异，可以修复：在 GitHub 上运行 repair，会恢复成当前已接受的版本。',
  manual_required: '有差异，需要人工处理。',
  unavailable: '没能完成检查。',
};
const REASONS: Readonly<Record<string, string>> = {
  NO_ACCEPTED_RELEASE: '还没有已接受的发布，要先完成第一次发布。',
  RELEASE_IN_PROGRESS: '正在发布，还没完成。',
  BUSINESS_PAUSED: '每日简报暂停了。修复会保留暂停状态，先确认要不要恢复原来的发布。',
  RUNTIME_OWNERSHIP_CONFLICT: '有的设置由别的部署工具管理，要先核对归谁，不能自动覆盖。',
  RUNTIME_COMPARISON_UNAVAILABLE: '读不到完整的集群状态，要检查发布服务和隧道。',
  RUNTIME_SOURCE_MISMATCH: '发布服务的版本和发布记录不一致，要用固定安装包恢复。',
  RUNTIME_FIELDS_CHANGED: '设置和已接受的版本不同',
  RUNTIME_RESOURCE_MISSING: '少了一个声明过的资源',
};
const reason = (code: string): string => REASONS[code] ?? code;

/** Whether what runs is configured as the accepted release says, and where a repair is started. */
export function ReconcileView({ plan }: { plan: ReconcilePlan | null | undefined }) {
  return (
    <>
      <h3>运行配置</h3>
      {plan ? (
        <>
          <p>
            {STATES[plan.state]}
            {plan.reason_code ? reason(plan.reason_code) : ''}
          </p>
          {plan.changes.length > 0 && (
            <Rows
              label="有差异的配置"
              rows={plan.changes.map((change) => ({
                key: change.resource_key,
                name: appTitle(change.resource_key),
                state: 'warn',
                values: [reason(change.reason_code)],
              }))}
            />
          )}
          <p className="muted">{time(plan.observed_at)} 检查</p>
        </>
      ) : (
        <p>还没有收到检查结果，不能确认和代码一致。</p>
      )}
      <p className="muted">
        <a href={ACTIONS_RECONCILE_URL}>在 GitHub 上检查或修复</a> ·{' '}
        <a href={REBUILD_DOC_URL}>发布服务或服务器连不上时怎么恢复</a>
      </p>
    </>
  );
}
