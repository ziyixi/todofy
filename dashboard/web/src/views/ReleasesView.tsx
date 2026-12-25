import type { Fact } from '@ziyixi/ui-charts';
import { Facts as PageFacts, Steps } from '@ziyixi/ui-charts/react';
import { useMemo, useState, type ReactNode } from 'react';
import type { ReleaseHistory } from '@ziyixi/proto/dashboard/ui/v1/release_history_wire';
import type { ReleasesView as ReleasesData, UnitRelease } from '@ziyixi/proto/dashboard/ui/v1/releases_view_wire';
import { toApiError } from '../api/client';
import { useReleaseHistory, useReleasesView } from '../api/queries';
import { PageUnread, ReadAgain, usePageAge } from '../components/PageRead';
import { Parts, type Part } from '../components/Parts';
import { ReleaseBoard, ReleaseDetail, type ReleasePick } from '../components/ReleaseCharts';
import { Empty, Notice, Pill, Row, Rows, Section, Table, Time } from '../components/ui';
import { formatRelative } from '../lib/format';
import { lastDays } from '../lib/overview';
import { appHash, type Reg } from '../lib/registry';
import { leads, median, minutes, perDay, releases } from '../lib/release-history';
import {
  INFRA_STATE,
  KIND_LABEL,
  LEDGER_NOTE,
  PRIVATE_WORKFLOW_STATE,
  UNIT_STATE,
  attributionText,
  commitUrl,
  compareText,
  counts,
  isDeferred,
  pipeline,
  runUrl,
  shortSha,
  unitEntry,
  unitName,
} from '../lib/releases';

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
            unit.source === null ? (
              '—'
            ) : (
              // A row the private lane wrote (it has an action) names a commit that has no page in this repository.
              <Commit key="source" repository={unit.last_action === undefined ? repository : null} sha={unit.source} />
            ),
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
      level={3}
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
                  {key === 'auto' && run.conclusion === 'skipped' && ' · 计划要删或替换，没有应用'}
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
      level={3}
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
    <Section id="releases-switches" level={3} title="开关" note="代码在 config/github-variables.toml。">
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

/** How many run what is asked for, today's releases, the usual way to production, and the cloud's resources. */
function facts(view: ReleasesData, history: ReleaseHistory | undefined, now: Date): Fact[] {
  const counted = counts(view);
  const behind = [
    ...(counted.converging > 0 ? [`${String(counted.converging)} 个正在发布`] : []),
    ...(counted.stuck > 0 ? [`${String(counted.stuck)} 个没发成功`] : []),
    ...(counted.deferred > 0 ? [`${String(counted.deferred)} 个暂缓`] : []),
  ];
  const today = history === undefined ? null : perDay(releases(history), lastDays(now, 1))[0];
  const usual = history === undefined ? null : median(leads(history).map((lead) => lead.total));
  const drifted = view.switches.filter((row) => row.drift).length;
  const checked = view.ledger.checked_at;
  return [
    { name: '版本', value: [`${String(counted.in_sync)} / ${String(view.units.length)} 最新`, ...behind].join('，') },
    { name: '今天上线', value: today == null ? '—' : `${String(today)} 次` },
    { name: '从合并到上线', value: usual === null ? '—' : `通常 ${minutes(usual)}` },
    { name: '云资源', value: INFRA_STATE[view.infra.state].label },
    { name: '账本读取于', value: checked === null ? '—' : formatRelative(checked, now) },
    ...(drifted > 0 ? [{ name: '开关', value: `${String(drifted)} 项和代码不一致` }] : []),
  ];
}

/** 明细's parts: the versions, the cloud's resources, the private workflows and the switches. */
function details(registry: Reg, view: ReleasesData, now: Date): Part[] {
  return [
    {
      id: 'units',
      label: '每个应用',
      body: (
        <Section id="releases-units" title="每个应用" level={3}>
          <Units registry={registry} view={view} now={now} />
        </Section>
      ),
    },
    { id: 'infra', label: '云资源', body: <Infra view={view} now={now} /> },
    ...((view.private_workflows ?? []).length > 0
      ? [{ id: 'workflows', label: '私有工作流', body: <PrivateWorkflows view={view} now={now} /> }]
      : []),
    ...(view.switches.length > 0 ? [{ id: 'switches', label: '开关', body: <Switches view={view} /> }] : []),
  ];
}

/**
 * 发布 `#/releases` (docs/design.md "Releases"): the newest commit's way to production, who went live when over two
 * weeks and how long it took, each opening its window; under it what production runs next to what main asks for, from
 * the deploy-state branch as Home's tick last read it. Read-only, with no control of any kind: what is behind
 * converges by itself or is a fix run's.
 */
export function ReleasesView({ registry, now }: { registry: Reg; now: Date }) {
  const query = useReleasesView(true);
  const past = useReleaseHistory();
  const history = past.data;
  const [picked, setPicked] = useState<ReleasePick | null>(null);
  // The charts' clock is the answer's: a page left open repaints when it reads again, not every few seconds.
  const generated = history?.generated_at;
  const at = useMemo(() => (generated === undefined ? new Date() : new Date(generated)), [generated]);
  const days = useMemo(() => lastDays(at), [at]);
  const view = query.data;
  usePageAge(view?.ledger.checked_at ?? null);
  if (view === undefined) return <PageUnread query={query} failed="读不到发布记录" />;
  const note = LEDGER_NOTE[view.ledger.status];
  const stale = query.isError ? query : past;
  return (
    <div className="view view-charts">
      <h1 className="visually-hidden">发布</h1>
      <ReadAgain query={stale} at={stale.dataUpdatedAt} now={now} />
      <PageFacts items={facts(view, history, at)} />
      {note !== null ? <Notice tone={note.tone}>{note.text}</Notice> : null}
      <Steps label="最新一次提交走到哪了" items={pipeline(view)} />
      {history === undefined ? (
        past.isError ? (
          <Notice tone="danger">读不到上线的历史：{toApiError(past.error).message}</Notice>
        ) : (
          <div className="skeleton-block" aria-hidden="true" />
        )
      ) : (
        <ReleaseBoard reg={registry} units={view.units} history={history} days={days} now={at} onPick={setPicked} />
      )}
      <Parts first="units" parts={details(registry, view, now)} />
      {picked === null || history === undefined ? null : (
        <ReleaseDetail
          reg={registry}
          view={view}
          history={history}
          days={days}
          now={at}
          pick={picked}
          onPick={setPicked}
          onClose={() => setPicked(null)}
        />
      )}
    </div>
  );
}
