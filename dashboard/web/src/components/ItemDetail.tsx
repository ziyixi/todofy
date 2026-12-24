/**
 * One item in full (`#/items/M-17`, docs/design.md §11): what it costs the owner, who has it, what they can say or do,
 * what was tried, what hangs behind it, its evidence and its history. The words of a repair and the owner's own are
 * plain text and shown as whose they are.
 */
import { ChevronLeft } from 'lucide-react';
import { useState } from 'react';
import type { OpsItem, OpsItemSummary, OpsReport } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import { toApiError } from '../api/client';
import { useOpsItem } from '../api/queries';
import { formatTime } from '../lib/format';
import { askOf, handlerLine, handlerTone, isQuestion, itemOver, itemRecovered, lossSentence } from '../lib/items';
import {
  activityLabel,
  activityResult,
  activityWho,
  failedJobs,
  itemIdOf,
  reasonLabel,
  runCodeLabel,
  RUN_STATE,
  VERIFY,
} from '../lib/ops-labels';
import { nameOf, sourceHash, type Reg } from '../lib/registry';
import { signalName } from '../lib/signals';
import { routeHash } from '../router';
import { AskCard, ItemActions } from './ItemDecisions';
import { ItemEvidence } from './ItemEvidence';
import type { Outcome } from './OpsActions';
import { timelineAt } from './OpsCards';
import { PageUnread, ReadAgain } from './PageRead';
import { Card, Column, Columns, Empty, Notice, Pill, Row, Rows, Time } from './ui';

interface Shown {
  readonly reg: Reg;
  readonly item: OpsItem;
  readonly now: Date;
}

export function ItemDetail({
  reg,
  id,
  open,
  now,
}: {
  reg: Reg;
  id: string;
  /** The open items, for the one this follows from. */
  open: readonly OpsItemSummary[];
  now: Date;
}) {
  const query = useOpsItem(id);
  const [said, tell] = useState<Outcome | null>(null);
  const back = (
    <a className="back" href={routeHash({ view: 'items' })}>
      <ChevronLeft size={16} aria-hidden="true" />
      全部事项
    </a>
  );
  const item = query.data;
  const gone = query.isError && toApiError(query.error).code === 'not_found';
  if (item === undefined || gone)
    return (
      <>
        {back}
        {gone ? (
          <Notice tone="danger" alert>
            找不到事项 {id}。
          </Notice>
        ) : (
          <PageUnread query={query} failed="无法读取事项" />
        )}
      </>
    );
  return (
    <article className="view" aria-labelledby="item-title">
      {back}
      <ReadAgain query={query} at={query.dataUpdatedAt} now={now} />
      <Head reg={reg} id={id} item={item} open={open} now={now} />
      <AskCard reg={reg} id={id} item={item} tell={tell} />
      <ItemActions id={id} item={item} now={now} said={said} tell={tell} />
      <Columns>
        <Column>
          <Tried reg={reg} item={item} now={now} />
          <Joined reg={reg} item={item} now={now} />
        </Column>
        <Column>
          <History item={item} now={now} />
          <ItemEvidence item={item} reg={reg} now={now} />
        </Column>
      </Columns>
    </article>
  );
}

/** Where the item's source is shown: its app's page, Home's own page, or 用量 for the account's; nothing otherwise. */
function SourceLink({ reg, source }: { reg: Reg; source: string }) {
  const href = sourceHash(reg, source);
  if (href === null) return null;
  return (
    <a className="small" href={href}>
      {source === 'cloudflare' ? '在「用量」查看 →' : `${nameOf(reg, source)} 的应用页 →`}
    </a>
  );
}

/** The item of the error this one follows from, while that one is open. */
function CauseLink({ item, open }: Pick<Shown, 'item'> & { readonly open: readonly OpsItemSummary[] }) {
  const cause = open.find(({ app, code }) => app === item.cause?.app && code === item.cause.code);
  if (cause === undefined) return null;
  const id = itemIdOf(cause.name);
  return (
    <a className="small" href={routeHash({ view: 'items', item: id })}>
      看那一件（{id}）→
    </a>
  );
}

/** What it is by its card, what it costs, who has it, since when and how often lately. */
function Head({ reg, id, item, open, now }: Shown & { readonly id: string; readonly open: readonly OpsItemSummary[] }) {
  // One item holds every failed job of an app: the title says which fail now.
  const jobs = failedJobs(item.code, item.evidence.metrics).map((job) => job.name);
  const loss = lossSentence(reg, item);
  const often = item.openings?.length ?? 0;
  const retry = item.handler === 'claude' && item.state === 'new' ? item.retry_at : undefined;
  return (
    <header className="stack">
      <h1 id="item-title" className="wrap">
        {nameOf(reg, item.app)}：{signalName(reg, item.app, item.code)}
        {jobs.length > 0 ? `（${jobs.join('、')}）` : null}
      </h1>
      {loss === null ? null : <p>{itemOver(item) || itemRecovered(item) ? `出错的时候：${loss}` : loss}</p>}
      <div className="cluster">
        <Pill tone={handlerTone(item)} strong>
          {handlerLine(reg, item)}
        </Pill>
        <CauseLink item={item} open={open} />
        <SourceLink reg={reg} source={item.app} />
      </div>
      <p className="small muted">
        {id} · 开始于 <Time iso={item.opened_at} now={now} />
        {itemOver(item) ? (
          <>
            {' '}
            · 结束于 <Time iso={item.state_at} now={now} />
          </>
        ) : null}
        {item.reason === null || itemRecovered(item) ? null : ` · ${reasonLabel(item.reason)}`}
        {often > 1 ? ` · 30 天里第 ${String(often)} 次` : null}
        {retry === undefined ? null : (
          <>
            {' '}
            · 最早 <Time iso={retry} now={now} relative={false} /> 再来修
          </>
        )}
      </p>
    </header>
  );
}

const RESULTS: Readonly<Record<Exclude<OpsReport['result'], 'ask'>, string>> = {
  merged: '改好了，已经合入',
  explained: '看过，不用改',
  failed: '没有修好',
};

/** What a repair run said it found and did, and the owner's answer to what it asked. */
function Report({ report, now }: { report: OpsReport; now: Date }) {
  const { result, pull_request: change, step, answer } = report;
  const asked = isQuestion(report) ? '来问你' : '要你做一步';
  const ended = result === 'ask' ? asked : RESULTS[result];
  return (
    <Row title={`Claude：${ended}${change === null ? '' : `（改动 #${String(change)}）`}`}>
      <p className="plain">{report.summary}</p>
      {step === null ? null : (
        <p className="small">
          {step}
          {answer === null ? null : ` 你答了「${answer ? '可以' : '不行'}」。`}
        </p>
      )}
      <span className="small muted">
        <Time iso={report.at} now={now} />
      </span>
    </Row>
  );
}

function RunRow({ reg, run, now }: { reg: Reg; run: OpsItem['runs'][number]; now: Date }) {
  const helped = run.state === 'succeeded' ? VERIFY[run.verify]?.label : undefined;
  return (
    <Row title={`Home：${run.op_title ?? run.op}`}>
      <span className="small">
        {RUN_STATE[run.state] ?? run.state}
        {run.code === null ? null : <span title={run.code}>（{runCodeLabel(run.code)}）</span>}
        {helped === undefined ? null : `，${helped}`}
      </span>
      <span className="small muted">
        {nameOf(reg, run.app)} · <Time iso={run.at} now={now} />
      </span>
    </Row>
  );
}

/** 试过什么: Home's own operations, the last repair in its own words, and what the owner said. */
function Tried({ reg, item, now }: Shown) {
  const { runs, owner_note: note } = item;
  // An open question stands above in full.
  const report = askOf(reg, item)?.summary === item.report?.summary ? undefined : item.report;
  if (report === undefined && runs.length === 0 && note === null)
    return (
      <Card id="tried" title="试过什么" level={2}>
        <Empty>还没有动过手。</Empty>
      </Card>
    );
  return (
    <Card id="tried" title="试过什么" level={2}>
      <Rows label="试过什么">
        {report === undefined ? null : <Report report={report} now={now} />}
        {note === null ? null : (
          <Row title="你说过">
            <p className="plain">{note.text}</p>
            <span className="small muted">
              <Time iso={note.at} now={now} />
            </span>
          </Row>
        )}
        {runs.map((run) => (
          <RunRow key={run.run_id} reg={reg} run={run} now={now} />
        ))}
      </Rows>
    </Card>
  );
}

/** 等它一起好的: the errors that follow from this one; nobody repairs those by themselves. */
function Joined({ reg, item, now }: Shown) {
  const joined = item.joined ?? [];
  if (joined.length === 0) return null;
  return (
    <Card id="joined" title="等它一起好的" level={2}>
      <Rows label="等它一起好的">
        {joined.map((each) => (
          <Row
            key={each.name}
            title={
              <a href={routeHash({ view: 'items', item: itemIdOf(each.name) })}>
                {nameOf(reg, each.app)}：{signalName(reg, each.app, each.code)}
              </a>
            }
          >
            <span className="small muted">
              开始于 <Time iso={each.opened_at} now={now} /> · {itemIdOf(each.name)}
            </span>
          </Row>
        ))}
      </Rows>
    </Card>
  );
}

/** What another row of the history already says: an operation is a row of its own, and so is a repair that starts. */
const SAID_TWICE: ReadonlySet<string> = new Set(['run_op', 'fix_lock']);

function History({ item, now }: Omit<Shown, 'reg'>) {
  const rows = item.history.filter(({ op }) => !SAID_TWICE.has(op));
  return (
    <Card id="history" title="经过" level={2}>
      {rows.length === 0 ? (
        <Empty>还没有记录。</Empty>
      ) : (
        <Rows timeline label="经过">
          {rows.map((row, index) => {
            const result = activityResult(row.result);
            return (
              <Row
                key={`${row.at}-${String(index)}`}
                at={
                  <time dateTime={row.at} title={formatTime(row.at, now)}>
                    {timelineAt(row.at, now)}
                  </time>
                }
              >
                <span>
                  {activityWho(row)}：{activityLabel(row)}
                  {result === null ? null : <span className="muted">（{result}）</span>}
                </span>
              </Row>
            );
          })}
        </Rows>
      )}
    </Card>
  );
}
