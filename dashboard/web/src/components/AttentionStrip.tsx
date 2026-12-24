import { Info } from 'lucide-react';
import { useState } from 'react';
import {
  ATTENTION_SHOWN,
  attentionLevel,
  type AttentionItem,
  type ShellFields,
} from '../../../worker/src/api-types.ts';
import { formatClock, formatDayTime, formatDuration, formatFullTime } from '../lib/format';
import { flowOf, nameOf, stageOf, targetHash, targetLabel, type Reg } from '../lib/registry';
import { heldName, lossOf, LOSSES, signalName, type Loss } from '../lib/signals';
import { routeHash } from '../router';
import { LevelMark, LevelShape } from './status';
import { AttentionActions } from './AttentionActions';
import { Notice } from './ui';

/**
 * "Gemini 预算超过 80%（82%）": the label, plus a rounded percent metric when the item has one. An
 * observed item's code is a tile/stage reason ("无法连接", "HTTP 状态异常").
 */
export function itemText(reg: Reg, item: Pick<AttentionItem, 'source' | 'code' | 'metrics' | 'observed'>): string {
  const name = signalName(reg, item.source, item.code);
  const percent = item.metrics.percent;
  return item.observed === undefined && typeof percent === 'number' ? `${name}（${Math.round(percent)}%）` : name;
}

/** What a reminder costs the owner, by its error's card; one whose source cannot be read is unknown. */
const lossOfItem = (reg: Reg, item: AttentionItem): Loss =>
  attentionLevel(item) === 'unknown' ? 'unknown' : lossOf(reg, item.source, item.code);

const LOSS_LEVEL = { now: 'critical', unknown: 'unknown', later: 'warning', nothing: 'unmonitored' } as const;
const LOSS_COUNT: Readonly<Record<Loss, string>> = {
  now: '项现在就有影响',
  unknown: '项看不清',
  later: '项以后才有影响',
  nothing: '项没有影响',
};

/** "1 项现在就有影响 · 2 项看不清 · 1 项以后才有影响", with the first one's mark. */
function title(reg: Reg, items: readonly AttentionItem[]): { level: (typeof LOSS_LEVEL)[Loss]; text: string } {
  const parts = LOSSES.flatMap((loss) => {
    const many = items.filter((item) => lossOfItem(reg, item) === loss).length;
    return many === 0 ? [] : [{ loss, text: `${String(many)} ${LOSS_COUNT[loss]}` }];
  });
  return { level: LOSS_LEVEL[parts[0]?.loss ?? 'nothing'], text: parts.map(({ text }) => text).join(' · ') };
}

/** What the owner is missing now first; the others in the order Home gave them. */
const byLoss = (reg: Reg, items: readonly AttentionItem[]): AttentionItem[] =>
  items.toSorted((a, b) => LOSSES.indexOf(lossOfItem(reg, a)) - LOSSES.indexOf(lossOfItem(reg, b)));

type Attention = ShellFields['attention'];

/** The reminders the owner dismissed, folded, each with its restore control; nothing when there are none. */
function DismissedList({ reg, dismissed }: { reg: Reg; dismissed: Attention['items'] }) {
  if (!dismissed.length) return null;
  return (
    <details className="attention-dismissed">
      <summary>已忽略 {dismissed.length} 项提醒 · 可恢复</summary>
      <ul>
        {dismissed.map((item) => (
          <li key={item.name ?? `${item.source}:${item.code}`}>
            <strong>
              {targetLabel(reg, item.target, item.source)}：{itemText(reg, item)}
            </strong>
            <AttentionActions reg={reg} item={item} />
          </li>
        ))}
      </ul>
    </details>
  );
}

/** Held switches as small 已暂停 tags and page-only info items as plain ones; nothing when there are neither. */
function StripExtras({ reg, held, info }: { reg: Reg; held: Attention['held']; info: Attention['info'] }) {
  if (held.length === 0 && info.length === 0) return null;
  return (
    <ul className="strip-tags" aria-label="已暂停与提示">
      {held.map((item) => {
        const flow = flowOf(reg, item.target.flow);
        const stage = stageOf(flow, item.target.stage);
        const what = `${nameOf(reg, item.entry)}${stage ? ` ${stage.name}` : ''}`;
        return (
          <li key={`held:${item.entry}:${item.code}`}>
            <a className="tag tag-held" href={targetHash(reg, item.target)}>
              <LevelShape level="held" size={10} />
              已暂停：{what}（{heldName(reg, item.entry, item.code)}）
            </a>
          </li>
        );
      })}
      {info.map((item) => (
        <li key={`info:${item.source}:${item.code}`}>
          <a className="tag" href={targetHash(reg, item.target)}>
            <Info size={13} aria-hidden="true" />
            {signalName(reg, item.source, item.code)}
          </a>
        </li>
      ))}
    </ul>
  );
}

/** The quiet line's word: no patrol yet, what waits in the inbox, only dismissed reminders, or 全部正常. */
function QuietTitle({ neverRan, owner, anyDismissed }: { neverRan: boolean; owner: number; anyDismissed: boolean }) {
  if (neverRan) return <LevelMark level="unknown" word="尚未完成巡检" />;
  if (owner > 0) {
    return (
      <a href={routeHash({ view: 'items' })}>
        <LevelMark level="warning" word={`有 ${String(owner)} 件等你`} />
      </a>
    );
  }
  if (anyDismissed) return <span>暂无未处理提醒</span>;
  return <LevelMark level="ok" word="全部正常" />;
}

/** One reminder in the strip: its shape, where and what, since when, the link to its explanation and its controls. */
function StripItem({ reg, item, now }: { reg: Reg; item: Attention['items'][number]; now: Date }) {
  const where = targetLabel(reg, item.target, item.source);
  const text = `${where}：${itemText(reg, item)}`;
  return (
    <li className="strip-item">
      <LevelShape level={LOSS_LEVEL[lossOfItem(reg, item)]} size={10} />
      <span className="strip-text">
        {text}
        {item.since ? (
          <span className="strip-since">
            {' · 开始于 '}
            <time dateTime={item.since} title={formatFullTime(item.since)}>
              {formatDayTime(item.since, now)}
            </time>
          </span>
        ) : null}
      </span>
      <a className="strip-link" href={targetHash(reg, item.target)}>
        查看<span className="visually-hidden">：{text}</span>
        <span aria-hidden="true"> →</span>
      </a>
      <AttentionActions reg={reg} item={item} />
    </li>
  );
}

/**
 * Home's own reminders, a part of 事项 (docs/design-v2.md §1): one quiet line when all is fine, else what the owner is
 * missing now first (at most 3, then "还有 N 项"), each explained and linking to where it is shown. Held switches are small ‖ 已暂停
 * tags and page-only info items are plain notes; neither counts as an alarm. While the inbox has something for the
 * owner, the quiet line says how many and links to them instead of 全部正常, and beside reminders the same count does.
 */
export function AttentionStrip({
  reg,
  shell,
  now,
  owner = 0,
}: {
  reg: Reg;
  shell: ShellFields;
  now: Date;
  /** How many items wait for the owner (the count beside 事项), once the inbox was read. */
  owner?: number | undefined;
}) {
  const [expanded, setExpanded] = useState(false);
  const { info, held } = shell.attention;
  const items = byLoss(reg, shell.attention.items);
  const dismissed = shell.attention.dismissed_items ?? [];
  const unavailable = shell.attention.control_unavailable_count ?? 0;
  const nextTick = formatClock(shell.refresh.next_tick_at);
  const ticksStopped = items.some((item) => item.code === 'tick_stale');
  const lastTick = shell.refresh.last_tick_at;
  const shown = expanded ? items : items.slice(0, ATTENTION_SHOWN);
  const rest = items.length - shown.length;
  const dismissedList = <DismissedList reg={reg} dismissed={dismissed} />;

  const extras = <StripExtras reg={reg} held={held} info={info} />;

  if (items.length === 0) {
    const neverRan = shell.attention.level === 'unknown' || lastTick === null;
    return (
      <section className="strip strip-quiet" aria-labelledby="strip-title">
        <h2 id="strip-title" className="strip-title">
          <QuietTitle neverRan={neverRan} owner={owner} anyDismissed={dismissed.length > 0} />
          <span className="strip-meta"> · 下次巡检 {nextTick}</span>
        </h2>
        {extras}
        {dismissedList}
      </section>
    );
  }

  const head = title(reg, items);
  return (
    <section
      className={`strip strip-${head.level === 'unmonitored' ? 'quiet' : head.level}`}
      aria-labelledby="strip-title"
    >
      <div className="strip-head">
        <h2 id="strip-title" className="strip-title">
          <LevelMark level={head.level} word={head.text} size={13} />
        </h2>
        {/* The reminders are not the inbox: what waits for the owner is counted beside them. */}
        {owner > 0 ? (
          <a className="strip-owner" href={routeHash({ view: 'items' })}>
            {owner} 件等你
          </a>
        ) : null}
        <span className="strip-meta">下次巡检 {nextTick}</span>
      </div>
      {ticksStopped ? (
        <p className="strip-note">
          {lastTick
            ? `定时检查已 ${formatDuration(now.getTime() - new Date(lastTick).getTime())} 未运行`
            : '定时检查还没有运行过'}
          ：自动降载和金丝雀都已停止，页面数据可能过时。
        </p>
      ) : null}
      {unavailable > 0 ? (
        <Notice tone="warn">
          {unavailable}{' '}
          项提醒暂不能关闭：提醒控制存储已满。请先处理部分异常或精简监控范围，再刷新重试；现有关闭状态仍保留。
        </Notice>
      ) : null}
      <ul className="strip-items" aria-label="需关注的项目">
        {shown.map((item) => (
          <StripItem
            key={`${item.source}:${item.code}:${item.target.view}:${item.target.flow ?? ''}:${item.target.stage ?? ''}:${item.target.script ?? ''}`}
            reg={reg}
            item={item}
            now={now}
          />
        ))}
      </ul>
      {items.length > ATTENTION_SHOWN ? (
        <button
          type="button"
          className="strip-more"
          aria-expanded={expanded}
          onClick={() => setExpanded((open) => !open)}
        >
          {expanded ? '收起' : `还有 ${rest} 项`}
        </button>
      ) : null}
      {extras}
      {dismissedList}
    </section>
  );
}
