import type { ReactNode } from 'react';
import type { ReleasesView as ReleasesData, UnitRelease } from '@ziyixi/proto/dashboard/ui/v1/releases_view_wire';
import { useReleasesView } from '../api/queries';
import { Empty, Notice, Pill, Row, Rows, Section, Stats, Table, Time } from '../components/ui';
import { formatNumber } from '../lib/format';
import { appHash, type Reg } from '../lib/registry';
import {
  INFRA_STATE,
  KIND_LABEL,
  LEDGER_NOTE,
  PRIVATE_WORKFLOW_STATE,
  UNIT_STATE,
  attributionText,
  changes,
  commitUrl,
  compareText,
  counts,
  isDeferred,
  pipeline,
  runUrl,
  shortSha,
  unitEntry,
  unitName,
  type StepState,
} from '../lib/releases';

const STEP_TONE: Readonly<Record<StepState, 'ok' | 'info' | 'warn' | 'neutral'>> = {
  done: 'ok',
  running: 'info',
  failed: 'warn',
  waiting: 'neutral',
};
const STEP_WORD: Readonly<Record<StepState, string>> = {
  done: '完成',
  running: '进行中',
  failed: '没成功',
  waiting: '等待',
};

/** A commit as a link to it on GitHub (its first seven characters), or plain text without the repository. */
function Commit({ repository, sha }: { repository: string | null; sha: string }) {
  const text = <code>{shortSha(sha)}</code>;
  const href = repository === null ? null : commitUrl(repository, sha);
  return href === null ? (
    text
  ) : (
    <a href={href} target="_blank" rel="noreferrer noopener">
      {text}
    </a>
  );
}

function RunLink({ repository, id, children }: { repository: string | null; id: string | null; children: ReactNode }) {
  const href = repository === null || id === null ? null : runUrl(repository, id);
  if (href === null) return <>{children}</>;
  return (
    <a href={href} target="_blank" rel="noreferrer noopener">
      {children}
    </a>
  );
}

function unitState(unit: UnitRelease, now: Date): ReactNode {
  if (isDeferred(unit)) {
    return (
      <Pill tone="neutral">
        暂缓
        {unit.hold_until !== undefined ? (
          <>
            {' · 至 '}
            <Time iso={unit.hold_until} now={now} relative={false} />
          </>
        ) : null}
      </Pill>
    );
  }
  const state = UNIT_STATE[unit.state];
  return (
    <Pill tone={state.tone} strong={unit.state === 'stuck'}>
      {state.label}
      {unit.since !== null && (unit.state === 'stuck' || unit.state === 'converging') ? (
        <>
          {' · 自 '}
          <Time iso={unit.since} now={now} relative={false} />
        </>
      ) : null}
    </Pill>
  );
}

function Units({ registry, view, now }: { registry: Reg; view: ReleasesData; now: Date }) {
  const repository = view.ledger.repository_url;
  if (view.units.length === 0) return <Empty>账本里还没有发布记录。</Empty>;
  return (
    <Table
      caption="每个应用线上在跑的版本"
      columns={[
        { label: '应用' },
        { label: '线上版本' },
        { label: '核验于' },
        { label: '和期望比' },
        { label: '状态' },
      ]}
      rows={view.units.map((unit) => {
        const entry = unitEntry(registry, unit.unit);
        const name = unitName(registry, unit.unit);
        const attribution = attributionText(unit);
        return {
          key: unit.unit,
          cells: [
            <span key="name" className="release-unit">
              {entry === null ? name : <a href={appHash(entry)}>{name}</a>}
              {KIND_LABEL[unit.kind] !== '' ? <span className="small muted">{KIND_LABEL[unit.kind]}</span> : null}
            </span>,
            unit.source === null ? '—' : <Commit key="source" repository={repository} sha={unit.source} />,
            unit.verified_at === null ? (
              '—'
            ) : (
              <RunLink key="at" repository={repository} id={unit.run_id}>
                <Time iso={unit.verified_at} now={now} relative={false} />
              </RunLink>
            ),
            <span key="compare">
              {compareText(unit, view.ci)}
              {attribution !== null ? <span className="small muted"> · {attribution}</span> : null}
            </span>,
            unitState(unit, now),
          ],
        };
      })}
    />
  );
}

function Steps({ view }: { view: ReleasesData }) {
  const head = view.ci_pending ?? view.ci;
  return (
    <Section
      id="releases-steps"
      title="最新一次提交走到哪了"
      aside={head === null ? null : <Commit repository={view.ledger.repository_url} sha={head.source} />}
    >
      <ol className="release-steps" aria-label="从 main 到线上">
        {pipeline(view).map((step, index) => (
          <li key={step.title} className={`release-step release-step-${step.state}`}>
            <span className="small muted">
              {String(index + 1)} · {step.title}
            </span>
            <Pill tone={STEP_TONE[step.state]}>{STEP_WORD[step.state]}</Pill>
            <strong>{step.label}</strong>
            <span className="small muted">{step.detail}</span>
          </li>
        ))}
      </ol>
    </Section>
  );
}

function Infra({ view, now }: { view: ReleasesData; now: Date }) {
  const { infra } = view;
  const state = INFRA_STATE[infra.state];
  const repository = view.ledger.repository_url;
  const rows = [
    { key: 'reconcile', label: '最近一次对账', run: infra.reconcile },
    { key: 'auto', label: '最近一次自动应用', run: infra.infra_auto_apply },
    { key: 'apply', label: '最近一次 Infra apply', run: infra.infra_apply },
  ];
  return (
    <Section
      id="releases-infra"
      title="Cloudflare 基础设施"
      note="代码在 infra/。删除和替换以外的变化合进 main 后自动应用。"
    >
      <p>
        <Pill tone={state.tone}>{state.label}</Pill>
      </p>
      <Rows label="基础设施的最近运行">
        {rows.map(({ key, label, run }) => (
          <Row
            key={key}
            title={label}
            aside={
              run === null ? (
                <span className="muted">没有记录</span>
              ) : (
                <span>
                  <RunLink repository={repository} id={run.run_id}>
                    {run.finished_at === null ? '—' : <Time iso={run.finished_at} now={now} relative={false} />}
                  </RunLink>
                  {' · '}
                  <Commit repository={repository} sha={run.source} />
                </span>
              )
            }
          />
        ))}
      </Rows>
    </Section>
  );
}

function PrivateWorkflows({ view, now }: { view: ReleasesData; now: Date }) {
  const workflows = view.private_workflows ?? [];
  if (workflows.length === 0) return null;
  return (
    <Section
      id="releases-private-workflows"
      title="私有工作流"
      note="通过加盐摘要汇总到公开账本，仅在登录控制台后反查名称。"
    >
      <Table
        caption="私有仓库定时工作流状态"
        columns={[{ label: '工作流' }, { label: '最近运行' }, { label: '周期上限' }, { label: '状态' }]}
        rows={workflows.map((row) => {
          const badge = PRIVATE_WORKFLOW_STATE[row.state];
          return {
            key: row.workflow,
            cells: [
              <code key="name">{row.workflow}</code>,
              row.finished_at === null ? '—' : <Time key="at" iso={row.finished_at} now={now} relative={false} />,
              row.overdue_hours > 0 ? `${String(row.overdue_hours)} 小时` : '按需',
              <Pill key="state" tone={badge.tone} strong={row.state === 'failed' || row.state === 'disabled'}>
                {badge.label}
              </Pill>,
            ],
          };
        })}
      />
    </Section>
  );
}

function Switches({ view }: { view: ReleasesData }) {
  if (view.switches.length === 0) return null;
  return (
    <Section id="releases-switches" title="开关" note="代码在 config/github-variables.toml。">
      <Table
        caption="Actions 开关和代码的比较"
        columns={[{ label: '开关' }, { label: '线上' }, { label: '状态' }]}
        rows={view.switches.map((row) => ({
          key: row.name,
          cells: [
            <code key="name">{row.name}</code>,
            row.digest_only ? '只记摘要' : (row.value ?? '—'),
            row.drift ? (
              <Pill key="state" tone="warn">
                {row.expected === null ? '和代码不一致' : `和代码不一致（代码是 ${row.expected}）`}
              </Pill>
            ) : (
              <Pill key="state" tone="ok">
                一致
              </Pill>
            ),
          ],
        }))}
      />
    </Section>
  );
}

/**
 * 发布 `#/releases` (docs/design.md "Home's pages", §4.4): what production runs next to what main asks for, from the
 * deploy-state branch as Home's tick last read it. Read-only, with no control of any kind: what is behind converges by
 * itself or is a fix run's.
 */
export function ReleasesView({ registry, now }: { registry: Reg; now: Date }) {
  const query = useReleasesView(true);
  const view = query.data;
  if (view === undefined) {
    return query.isError ? (
      <Notice tone="danger" alert>
        读不到发布记录，请稍后重试。
      </Notice>
    ) : null;
  }
  const counted = counts(view);
  const note = LEDGER_NOTE[view.ledger.status];
  const drifted = view.switches.filter((row) => row.drift).length;
  return (
    <div className="view">
      <div className="view-head">
        <h1>发布</h1>
        <p className="small muted">
          main 的绿色运行折叠成期望状态，Deploy 把每个应用发布到它；deploy-state
          账本记下线上实际在跑的，落后的会自己收敛回来。
          {view.ledger.checked_at !== null ? (
            <>
              {' Home 读到账本于 '}
              <Time iso={view.ledger.checked_at} now={now} />。
            </>
          ) : null}
        </p>
      </div>
      {note !== null ? <Notice tone={note.tone}>{note.text}</Notice> : null}
      <Stats
        label="发布概况"
        items={[
          { label: '一致', value: formatNumber(counted.in_sync), hint: '线上就是期望的' },
          { label: '收敛中', value: formatNumber(counted.converging), hint: '新版本在路上' },
          ...(counted.deferred > 0
            ? [{ label: '暂缓', value: formatNumber(counted.deferred), hint: '窗口内暂缓或已冻结' }]
            : []),
          { label: '卡住', value: formatNumber(counted.stuck), hint: '最新的发布没有成功' },
          {
            label: '漂移',
            value: formatNumber(drifted + (view.infra.state === 'drift' ? 1 : 0)),
            hint: `基础设施${INFRA_STATE[view.infra.state].label}；${
              drifted === 0
                ? `开关 ${formatNumber(view.switches.length)} 项都一致`
                : `开关 ${formatNumber(drifted)} 项不一致`
            }`,
          },
        ]}
      />
      <Steps view={view} />
      <Section id="releases-units" title="每个应用">
        <Units registry={registry} view={view} now={now} />
      </Section>
      <Infra view={view} now={now} />
      <PrivateWorkflows view={view} now={now} />
      <Switches view={view} />
      <Section id="releases-changes" title="最近的变化">
        <Rows timeline label="最近的变化">
          {changes(registry, view).map((change) => (
            <Row key={change.key} at={<Time iso={change.at} now={now} relative={false} />}>
              <Pill tone={change.tone}>{change.text}</Pill>
            </Row>
          ))}
        </Rows>
      </Section>
    </div>
  );
}
