/**
 * The archive in the owner's notes: which issues and materials are there, day by day. Everything here is what
 * Newsletter wrote down when a copy was acknowledged; reading the page asks the notes nothing.
 */
import { useQuery } from '@tanstack/react-query';
import { columns, matrix } from '@ziyixi/ui-charts';
import { Board, Chart, Detail, Facts, Legend, Panel, Records, StateMark } from '@ziyixi/ui-charts/react';
import { useMemo } from 'react';
import type { ArchivedIssue, ArchiveStatus } from '@ziyixi/proto/newsletter/ui/v1/archive_status_wire';
import { read, REFETCH_MS } from './api.ts';
import {
  archiveFacts,
  copyWords,
  failedMaterials,
  issueMaterials,
  issueName,
  issuesByDay,
  materialColumns,
  monthsGrid,
  recentIssues,
} from './archive.ts';
import { count, editionKind, issueDate } from './format.ts';
import { issueHref, openBackup } from './route.ts';

/** What the page stands on: the record is Newsletter's, the notes hold a copy. */
export const AUTHORITY = '以 Newsletter 引擎自己的记录为准，思源里的是副本：在思源里改了不会写回来，删了也不会丢。';

const NO_ISSUES: readonly ArchivedIssue[] = [];

function DayWindow({ day, issues }: { day: string; issues: readonly ArchivedIssue[] }) {
  const shown = useMemo(() => issuesByDay(issues).get(day) ?? [], [issues, day]);
  const drawing = useMemo(() => columns(issueMaterials(issues, day)), [issues, day]);
  return (
    <Detail title={`${issueDate(day, true)}的存档`} onClose={() => openBackup()}>
      {shown.length === 0 ? (
        <p className="pc-detail-lead">这天没有期刊。</p>
      ) : (
        <>
          <h3>前后几期各带了多少条材料</h3>
          <Chart drawing={drawing} />
          <h3>这天的期刊</h3>
          <ul className="archive-issues">
            {shown.map((issue) => (
              <li key={issue.edition}>
                <a href={issueHref(issue.edition)}>{issueName(issue)}</a>
                <p className="muted">
                  {editionKind(issue.kind)}，{copyWords(issue.copy)}，
                  {issue.material_count ? `带了 ${count(issue.material_count)} 条材料` : '没有带材料'}
                </p>
              </li>
            ))}
          </ul>
        </>
      )}
    </Detail>
  );
}

function MonthsPanel({ issues }: { issues: readonly ArchivedIssue[] }) {
  const drawing = useMemo(() => matrix(monthsGrid(issues, openBackup)), [issues]);
  return (
    <Panel
      title="每一期有没有存进思源"
      note="一格是一天，点开看那天的几期"
      aside={
        <Legend
          items={[
            { name: '已存', colour: 'ok-soft' },
            { name: '等着存', colour: 'warn' },
            { name: '没存成', colour: 'danger' },
            { name: '删掉了，或没有期刊', colour: 'quiet' },
          ]}
        />
      }
    >
      {issues.length === 0 ? <p className="muted">还没有可以存的期刊。</p> : <Chart drawing={drawing} />}
    </Panel>
  );
}

function MaterialsPanel({ status }: { status: ArchiveStatus }) {
  const options = useMemo(() => materialColumns(status), [status]);
  const drawing = useMemo(() => columns(options), [options]);
  const seen = options.series.filter(({ values }) => values.some(Boolean));
  return (
    <Panel
      title="每天新收的材料"
      note="一条材料是写作时读过的一个来源"
      span={7}
      aside={<Legend items={seen.map(({ name, colour = 1 }) => ({ name, colour }))} />}
    >
      {seen.length === 0 ? <p className="muted">还没有材料。</p> : <Chart drawing={drawing} />}
    </Panel>
  );
}

/** What failed, or nothing: a page without trouble has no empty box about it. */
function FailedPanel({ status }: { status: ArchiveStatus }) {
  const groups = failedMaterials(status);
  const unprepared = status.unprepared_count ?? 0;
  if (groups.length === 0 && unprepared === 0) return null;
  return (
    <Panel title="没存成的材料">
      {groups.length > 0 ? <Records label="没存成的材料" groups={groups} /> : null}
      {unprepared > 0 ? <p className="muted">另有 {count(unprepared)} 份记录整理不出可以存的正文。</p> : null}
    </Panel>
  );
}

function Archive({ status, day }: { status: ArchiveStatus; day: string | undefined }) {
  const issues = status.issues ?? NO_ISSUES;
  return (
    <div className="backup">
      <Facts items={archiveFacts(status)} />
      {status.enabled ? null : (
        <p className="notice">
          <StateMark state="idle" />
          现在没有往思源里存。下面是关掉之前存下的。
        </p>
      )}
      <Board>
        <MonthsPanel issues={issues} />
        <MaterialsPanel status={status} />
        <Panel title="最近几期" span={5}>
          <Records label="最近几期" figures={['存好的时间']} groups={recentIssues(issues, openBackup)} />
        </Panel>
        <FailedPanel status={status} />
      </Board>
      <p className="muted page-note" role="note">
        {AUTHORITY}
        {status.includes_personal ? '个人事项也一起存。' : '个人事项不存进去，只在这里和邮件里看得到。'}
      </p>
      {day === undefined ? null : <DayWindow day={day} issues={issues} />}
    </div>
  );
}

export function BackupPage({ day }: { day: string | undefined }) {
  const status = useQuery({ queryKey: ['archiveStatus'], queryFn: read.archiveStatus, refetchInterval: REFETCH_MS });
  if (status.data !== undefined) return <Archive status={status.data} day={day} />;
  return (
    <p className={status.isPending ? 'muted' : 'notice'}>
      存档到思源笔记，{status.isPending ? '正在读取结果…' : '结果暂时读不到，稍后刷新。'}
    </p>
  );
}
