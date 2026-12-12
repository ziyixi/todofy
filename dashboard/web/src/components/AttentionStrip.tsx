import { Info } from 'lucide-react';
import { useState } from 'react';
import {
  ATTENTION_SHOWN,
  attentionLevel,
  type AttentionItem,
  type ShellFields,
} from '../../../worker/src/api-types.ts';
import { formatClock, formatDayTime, formatDuration, formatFullTime } from '../lib/format';
import { reasonLabel, signalLabel } from '../lib/labels';
import { flowOf, nameOf, stageOf, targetHash, targetLabel, type Reg } from '../lib/registry';
import { routeHash } from '../router';
import { LevelMark, LevelShape } from './status';
import { AttentionActions } from './AttentionActions';
import { Notice } from './ui';

/**
 * "Gemini 预算超过 80%（82%）": the label, plus a rounded percent metric when the item has one. An
 * observed item's code is a tile/stage reason ("无法连接", "HTTP 状态异常").
 */
export function itemText(item: Pick<AttentionItem, 'code' | 'metrics' | 'observed'>): string {
  if (item.observed !== undefined) return reasonLabel(item.code);
  const percent = item.metrics.percent;
  return `${signalLabel(item.code)}${typeof percent === 'number' ? `（${Math.round(percent)}%）` : ''}`;
}

type StripLevel = 'critical' | 'unknown' | 'warning';

/**
 * The incident inbox's count for the owner, and whether any of it is critical (an incident, or a critical item):
 * OpsCards.tsx ownerWaiting, which leaves out the items that only wait for Home to close them.
 */
interface OwnerWaiting {
  readonly count: number;
  readonly critical: boolean;
}

const STRIP_WORDS: readonly (readonly [StripLevel, string])[] = [
  ['critical', '项故障'],
  ['unknown', '项未知'],
  ['warning', '项需关注'],
];

/** "1 项故障 · 2 项未知 · 1 项需关注", with the worst level (critical > unknown > warning) for the mark. */
function title(items: readonly AttentionItem[]): { level: StripLevel; text: string } {
  const count = (level: StripLevel) => items.filter((item) => stripLevel(item) === level).length;
  const parts = STRIP_WORDS.flatMap(([level, word]) =>
    count(level) > 0 ? [{ level, text: `${count(level)} ${word}` }] : [],
  );
  return { level: parts[0]?.level ?? 'warning', text: parts.map((part) => part.text).join(' · ') };
}

function stripLevel(item: AttentionItem): StripLevel {
  const level = attentionLevel(item);
  return level === 'info' ? 'warning' : level;
}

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
              {targetLabel(reg, item.target, item.source)}：{itemText(item)}
            </strong>
            <AttentionActions item={item} />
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
              已暂停：{what}（{signalLabel(item.code)}）
            </a>
          </li>
        );
      })}
      {info.map((item) => (
        <li key={`info:${item.source}:${item.code}`}>
          <a className="tag" href={targetHash(reg, item.target)}>
            <Info size={13} aria-hidden="true" />
            {signalLabel(item.code)}
          </a>
        </li>
      ))}
    </ul>
  );
}

/** The quiet strip's word: no patrol yet, what waits in the inbox, only dismissed reminders, or 全部正常. */
function QuietTitle({
  neverRan,
  owner,
  anyDismissed,
}: {
  neverRan: boolean;
  owner: OwnerWaiting | undefined;
  anyDismissed: boolean;
}) {
  if (neverRan) return <LevelMark level="unknown" word="尚未完成巡检" />;
  if (owner !== undefined && owner.count > 0) {
    return (
      <a href={routeHash({ view: 'items' })}>
        <LevelMark level={owner.critical ? 'critical' : 'warning'} word={`有 ${String(owner.count)} 件需要你处理`} />
      </a>
    );
  }
  if (anyDismissed) return <span>暂无未处理提醒</span>;
  return <LevelMark level="ok" word="全部正常" />;
}

/** One reminder in the strip: its shape, where and what, since when, the link to its explanation and its controls. */
function StripItem({ reg, item, now, full }: { reg: Reg; item: Attention['items'][number]; now: Date; full: boolean }) {
  const where = targetLabel(reg, item.target, item.source);
  const text = `${where}：${itemText(item)}`;
  return (
    <li className="strip-item">
      <LevelShape level={stripLevel(item)} size={10} />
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
      <AttentionActions item={item} compact={!full} />
    </li>
  );
}

/**
 * The strip under the top bar, the same items on every tab (docs/design-v2.md §1): one quiet line when all
 * is fine, else the worst items first (at most 3, then "还有 N 项") each linking to where it is
 * explained; only 首页 spells out each item's explanation. Held switches are small ‖ 已暂停 tags and page-only info items are plain notes; neither
 * counts as an alarm. The incident inbox is not in the strip (its items and incidents are 事项's): while it has
 * something for the owner, the quiet line says how many and links there instead of 全部正常, and beside reminders
 * the same count links there too.
 */
export function AttentionStrip({
  reg,
  shell,
  now,
  owner,
  full = true,
}: {
  reg: Reg;
  shell: ShellFields;
  now: Date;
  /** What waits for the owner in the incident inbox (the 事项 tab's count), once the inbox was read. */
  owner?: OwnerWaiting;
  /** 首页 explains each item; the other tabs fold the explanation under 说明. */
  full?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const { items, info, held } = shell.attention;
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

  const head = title(items);
  return (
    <section className={`strip strip-${head.level}`} aria-labelledby="strip-title">
      <div className="strip-head">
        <h2 id="strip-title" className="strip-title">
          <LevelMark level={head.level} word={head.text} size={13} />
        </h2>
        {/* The reminders are not the inbox: what waits for the owner is counted beside them, never left to contradict 需要你处理. */}
        {owner !== undefined && owner.count > 0 ? (
          <a className="strip-owner" href={routeHash({ view: 'items' })}>
            {owner.count} 件需要你处理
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
            full={full}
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
