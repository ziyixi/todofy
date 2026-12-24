/** 事项's two weeks (docs/design.md "Home's pages"): how many items were open, and each one on a time axis by app. */
import { timeline, type TimelineLane, type TimelineRun } from '@ziyixi/ui-charts';
import { Chart, Legend, Panel } from '@ziyixi/ui-charts/react';
import { useMemo } from 'react';
import type { OpsActivity, OpsInbox, OpsItemSummary } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import { formatDayTime } from '../lib/format';
import { itemOver } from '../lib/items';
import { LOSS } from '../lib/labels';
import { activityLabel, activityWho, itemIdOf } from '../lib/ops-labels';
import { lastDays } from '../lib/overview';
import { itemRun } from '../lib/past';
import { byDomain, domainOf, nameOf, type Reg } from '../lib/registry';
import { routeHash } from '../router';
import { Empty } from './ui';

const DAY_MS = 86_400_000;

/** How many of the items stood open at each day's end, or now for today. */
function openByDay(items: readonly OpsItemSummary[], now: Date) {
  const days = lastDays(now);
  const at = days.map((day) => Math.min(day.to, now.getTime()));
  return {
    at,
    values: at.map(
      (moment) =>
        items.filter(
          (item) => Date.parse(item.opened_at) <= moment && !(itemOver(item) && Date.parse(item.state_at) <= moment),
        ).length,
    ),
  };
}

const activityRun = (reg: Reg, row: OpsActivity, now: Date): TimelineRun => {
  const at = Date.parse(row.at);
  const item = row.item;
  return {
    from: at,
    to: at,
    colour: 5,
    tip: {
      title: item === null ? activityWho(row) : itemIdOf(item),
      rows: [
        { name: formatDayTime(row.at, now), value: activityLabel(row) },
        ...(row.app === null ? [] : [{ name: '应用', value: nameOf(reg, row.app) }]),
        { name: '谁', value: activityWho(row) },
      ],
    },
    ...(item === null
      ? {}
      : { pick: () => window.location.assign(routeHash({ view: 'items', item: itemIdOf(item) })) }),
  };
};

/** One lane an app with items in the two weeks, in the groups' order. */
function lanesOf(reg: Reg, items: readonly OpsItemSummary[], now: Date): TimelineLane[] {
  const byApp = new Map<string, OpsItemSummary[]>();
  for (const item of items) byApp.set(item.app, [...(byApp.get(item.app) ?? []), item]);
  return byDomain(reg, [...byApp], ([app]) => app).map(([app, own]) => ({
    name: nameOf(reg, app),
    group: domainOf(reg, app)?.name ?? '其他',
    note: `${String(own.length)} 件`,
    runs: own.map((item) =>
      itemRun(reg, item, now, () => window.location.assign(routeHash({ view: 'items', item: itemIdOf(item.name) }))),
    ),
  }));
}

interface PastProps {
  reg: Reg;
  /** The open items and the ones that ended in the days shown. */
  items: readonly OpsItemSummary[];
  activity: OpsInbox['activity'];
  now: Date;
}

function PastChart({ reg, items, activity, now }: PastProps) {
  const drawing = useMemo(() => {
    const from = lastDays(now)[0]?.from ?? now.getTime() - 14 * DAY_MS;
    const recent = items.filter((item) => !itemOver(item) || Date.parse(item.state_at) >= from);
    const open = openByDay(items, now);
    const acts = activity.filter((row) => Date.parse(row.at) >= from);
    return timeline({
      label: '最近 14 天的事项，按应用排',
      from,
      to: now.getTime(),
      zoom: true,
      laneHeight: 24,
      lines: {
        at: open.at,
        height: 104,
        series: [{ name: '件没好', values: open.values, area: true }],
        format: (value) => String(Math.round(value)),
      },
      lanes: [
        ...lanesOf(reg, recent, now),
        ...(acts.length === 0
          ? []
          : [
              {
                name: 'Home 和 Claude',
                group: '动手',
                note: `${String(acts.length)} 次`,
                runs: acts.map((row) => activityRun(reg, row, now)),
              },
            ]),
      ],
    });
  }, [reg, items, activity, now]);
  return <Chart drawing={drawing} />;
}

/** `items` is undefined until every one of them is read, `failed` when that did not work: no chart of nothing then. */
export function ItemsPast({
  items,
  failed,
  ...rest
}: Omit<PastProps, 'items'> & { items: PastProps['items'] | undefined; failed: boolean }) {
  return (
    <Panel
      title="这两周出过什么事"
      note="上面是每天有几件没好，下面每条色带是一件事从出现到结束，先放着的不画；点一条进它的页面"
      aside={
        <Legend
          items={[
            { name: LOSS.now.label, colour: 'danger' },
            { name: LOSS.later.label, colour: 'warn' },
            { name: '没有影响或不清楚', colour: 1 },
            { name: '已经好了', colour: 'quiet' },
          ]}
        />
      }
    >
      {items !== undefined ? (
        <PastChart items={items} {...rest} />
      ) : failed ? (
        <Empty>这次没有读到事项，画不出来。</Empty>
      ) : (
        <div className="skeleton-block" aria-hidden="true" />
      )}
    </Panel>
  );
}
