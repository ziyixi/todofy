/**
 * What is not well now, on 事项 (docs/design.md §11): what waits for the owner, what they are missing now, then the
 * rest, each with one line on who has it. And, in one quiet line, what was never set up.
 */
import { Panel } from '@ziyixi/ui-charts/react';
import type { OpsInbox, OpsItemSummary } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import { askOf, handlerLine, handlerTone, lossSentence, type OpenItems } from '../lib/items';
import { itemIdOf } from '../lib/ops-labels';
import { nameOf, type Reg } from '../lib/registry';
import { cardOf, lossOf, signalName } from '../lib/signals';
import { routeHash } from '../router';
import { Empty, Pill, Row, Rows, Time } from './ui';

const hashOf = (item: OpsItemSummary): string => routeHash({ view: 'items', item: itemIdOf(item.name) });

/** Since when it stands and its number, after the error's `name` where the line above did not say it. */
function Since({ item, name, now }: { item: OpsItemSummary; name: string | null; now: Date }) {
  return (
    <span className="small muted">
      {name === null ? null : `${name} · `}开始于 <Time iso={item.opened_at} now={now} /> ·{' '}
      <span className="nowrap">{itemIdOf(item.name)}</span>
    </span>
  );
}

/** What the error costs, where its card says it; else its name. Then who has it. */
function OpenLine({ reg, item, now }: { reg: Reg; item: OpsItemSummary; now: Date }) {
  const name = signalName(reg, item.app, item.code);
  const loss = cardOf(reg, item.app, item.code)?.loss_text;
  return (
    <Row
      title={
        <a href={hashOf(item)}>
          {nameOf(reg, item.app)}：{loss ?? name}
        </a>
      }
      aside={<Pill tone={handlerTone(item)}>{handlerLine(reg, item)}</Pill>}
    >
      <Since item={item} name={loss === undefined ? null : name} now={now} />
    </Row>
  );
}

function OpenLines({ reg, items, label, now }: { reg: Reg; items: OpenItems['now']; label: string; now: Date }) {
  return (
    <Rows label={label}>
      {items.map((item) => (
        <OpenLine key={item.name} reg={reg} item={item} now={now} />
      ))}
    </Rows>
  );
}

/** One thing that only the owner can say or do. */
function AskRow({ reg, item, now }: { reg: Reg; item: OpsItemSummary; now: Date }) {
  const ask = askOf(reg, item);
  if (ask === null) return null;
  const name = signalName(reg, item.app, item.code);
  return (
    <Row title={ask.text ?? name}>
      {ask.summary === null ? null : <p className="small plain">{ask.summary}</p>}
      <p className="small">
        {nameOf(reg, item.app)}：{lossSentence(reg, item) ?? '你问的一件事。'}
        {ask.question ? '你不回答就当作「不行」，什么都不会做。' : '你做完之前，它会一直这样。'}
      </p>
      <Since item={item} name={ask.text === null ? null : name} now={now} />
      <div className="cluster row-actions">
        <a className="btn btn-primary" href={hashOf(item)}>
          {ask.question ? '去回答' : '去看看'}
          <span className="visually-hidden">：{itemIdOf(item.name)}</span>
        </a>
      </div>
    </Row>
  );
}

/** 需要你: nothing at all while nothing waits for the owner. */
export function OwnerItems({ reg, items, now }: { reg: Reg; items: OpenItems['owner']; now: Date }) {
  if (items.length === 0) return null;
  return (
    <Panel title="需要你" note="别的事不用你管，只有这些要你说一句或做一步">
      <Rows label="需要你">
        {items.map((item) => (
          <AskRow key={item.name} reg={reg} item={item} now={now} />
        ))}
      </Rows>
    </Panel>
  );
}

/** 现在少了什么 and 其余还没好的. `group`: the group they are narrowed to; `omitted`: how many more the inbox has. */
export function BrokenItems({
  reg,
  open,
  group,
  omitted,
  now,
}: {
  reg: Reg;
  open: OpenItems;
  group: string | null;
  omitted: number;
  now: Date;
}) {
  // What only the owner can repair stands above, and is missing all the same.
  const above = open.owner.some((item) => lossOf(reg, item.app, item.code) === 'now') ? '除了上面要你做的，' : '';
  const where = group === null ? '' : `「${group}」这一组`;
  return (
    <>
      <Panel title="现在少了什么" note="你现在就会碰到的，和谁在管">
        {open.now.length > 0 ? (
          <OpenLines reg={reg} items={open.now} label="现在少了什么" now={now} />
        ) : (
          <Empty>
            {above}
            {where}现在什么都不缺。
          </Empty>
        )}
      </Panel>
      {open.rest.length === 0 && omitted === 0 ? null : (
        <Panel title="其余还没好的" note="现在碰不到，放久了才有影响，或根本不影响你">
          <OpenLines reg={reg} items={open.rest} label="其余还没好的" now={now} />
          {omitted === 0 ? null : <p className="small muted">另有 {String(omitted)} 件没有列出来。</p>}
        </Panel>
      )}
    </>
  );
}

/** 还没开通: what never worked yet is not broken, so it is one quiet line and no item. */
export function NotYet({ reg, signals }: { reg: Reg; signals: NonNullable<OpsInbox['not_yet']> }) {
  if (signals.length === 0) return null;
  const apps = new Map<string, string[]>();
  for (const { app, code } of signals) apps.set(app, [...(apps.get(app) ?? []), signalName(reg, app, code)]);
  const named = [...apps].map(([app, names]) => `${nameOf(reg, app)}（${names.join('、')}）`);
  return <p className="small muted">还没开通：{named.join('；')}。用起来之后才算出错。</p>;
}
