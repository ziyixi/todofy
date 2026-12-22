import type { NodeStatus } from '@ziyixi/proto/platform/runtime/v1/runtime_wire';
import { label, stateOf, time } from '../format.ts';
import { appTitle } from '../names.ts';
import { ReconcileView } from './ReconcileView.tsx';
import { Rows, type Row } from './shared.tsx';

const short = (sha: string | undefined): string => (sha === undefined ? '未知' : sha.slice(0, 7));

type Workload = NodeStatus['workloads'][number];

/** Wanted beside running; the image and the last check are named only when they disagree. */
function workloadRow(item: Workload): Row {
  const { desired, actual, observed_generation: checked } = item.release;
  const same = desired?.source_sha !== undefined && desired.source_sha === actual?.source_sha;
  const image = desired != null && actual != null && desired.image_digest !== actual.image_digest;
  const behind = desired != null && checked != null && desired.generation !== checked;
  return {
    key: item.workload_key,
    name: appTitle(item.workload_key),
    state: stateOf(item.release.state),
    values: [
      same
        ? `版本 ${short(desired.source_sha)}`
        : `要 ${short(desired?.source_sha)}，在跑 ${short(actual?.source_sha)}`,
      ...(image ? ['镜像不一致'] : []),
      ...(behind ? ['新配置还没核验'] : []),
      label(item.release.state),
      `${time(item.release.observed_at)} 核验`,
    ],
  };
}

function currentRows(release: NonNullable<NodeStatus['current_release']>): Row[] {
  return [
    {
      key: 'phase',
      name: '这次发布',
      state: stateOf(release.phase),
      values: [label(release.phase), time(release.update_time)],
    },
    ...(release.error_code ? [{ key: 'error', name: '停下的原因', values: [release.error_code] }] : []),
  ];
}

/** What the release service on the server says it wants and runs; a workload it does not manage is not here. */
export function RuntimeView({ runtime }: { runtime: NodeStatus | null | undefined }) {
  if (!runtime) return <p>没有收到发布服务的状态，不能确认在跑的是哪个版本。</p>;
  return (
    <>
      <Rows
        label="在跑的版本"
        rows={[
          ...(runtime.current_release ? currentRows(runtime.current_release) : []),
          ...runtime.workloads.map(workloadRow),
        ]}
      />
      {runtime.reconcile_plan && <ReconcileView plan={runtime.reconcile_plan} />}
    </>
  );
}
