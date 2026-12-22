/**
 * 事项's first screen (docs/design.md "Home's pages"): the way an item takes as steps with how many stand at each, the
 * items of two weeks on one time axis by app, and under them the items themselves as dense lines.
 */
import { timeline, type State, type TimelineLane, type TimelineRun } from '@ziyixi/ui-charts';
import { Chart, Legend, Panel, Steps } from '@ziyixi/ui-charts/react';
import { useMemo } from 'react';
import type { OpsActivity, OpsInbox, OpsItemSummary } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import type { ItemsShown } from '../api/client';
import { formatDayTime } from '../lib/format';
import { activityLabel, itemIdOf, VIA } from '../lib/ops-labels';
import { lastDays } from '../lib/overview';
import { itemOver, itemRun } from '../lib/past';
import { byDomain, domainOf, nameOf, type Reg } from '../lib/registry';
import { routeHash } from '../router';

/** The list's address with one of its two filters changed. */
export const listHash = ({ state, domain }: ItemsShown): string =>
  routeHash({ view: 'items', ...(state === null ? {} : { state }), ...(domain === null ? {} : { domain }) });

type ItemState = OpsItemSummary['state'];

/** The way from found to closed; what is set aside or harmless is not on it. */
const WAY: readonly { readonly state: ItemState; readonly name: string; readonly tone: State }[] = [
  { state: 'new', name: '新发现', tone: 'warn' },
  { state: 'in_progress', name: 'Agent 在处理', tone: 'warn' },
  { state: 'needs_owner', name: '等你决定', tone: 'warn' },
  { state: 'approved_pending_fix', name: '已批准，待修复', tone: 'ok' },
  { state: 'fixed_pending_verify', name: '已修复，待验证', tone: 'ok' },
];

export function ItemSteps({ counts, shown }: { counts: Readonly<Record<string, number>>; shown: ItemsShown }) {
  return (
    <Steps
      label="一件事项走到哪"
      items={[
        ...WAY.map(({ state, name, tone }) => {
          const many = counts[state] ?? 0;
          return {
            name,
            text: many === 0 ? '没有' : `${String(many)} 件`,
            state: many === 0 ? ('idle' as const) : tone,
            current: shown.state === state,
            href: listHash({ ...shown, state }),
          };
        }),
        {
          name: '已关闭',
          text: '看最近关掉的',
          state: 'ok' as const,
          current: shown.state === 'closed',
          href: listHash({ ...shown, state: 'closed' }),
        },
      ]}
    />
  );
}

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
      title: item === null ? 'Agent' : itemIdOf(item),
      rows: [
        { name: formatDayTime(row.at, now), value: activityLabel(row) },
        ...(row.app === null ? [] : [{ name: '应用', value: nameOf(reg, row.app) }]),
        { name: '谁', value: VIA[row.via] },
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
      itemRun(item, now, () => window.location.assign(routeHash({ view: 'items', item: itemIdOf(item.name) }))),
    ),
  }));
}

export function ItemsPast({
  reg,
  items,
  activity,
  now,
}: {
  reg: Reg;
  /** The open items and the ones closed lately. */
  items: readonly OpsItemSummary[];
  activity: OpsInbox['activity'];
  now: Date;
}) {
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
        series: [{ name: '件开着', values: open.values, area: true }],
        format: (value) => String(Math.round(value)),
      },
      lanes: [
        ...lanesOf(reg, recent, now),
        ...(acts.length === 0
          ? []
          : [
              {
                name: 'Agent 做了什么',
                group: '处理',
                note: `${String(acts.length)} 次`,
                runs: acts.map((row) => activityRun(reg, row, now)),
              },
            ]),
      ],
    });
  }, [reg, items, activity, now]);
  return (
    <Panel
      title="这两周出过什么事"
      note="上面是每天有几件开着，下面每条色带是一件事项从发现到关闭；点一条进它的页面"
      aside={
        <Legend
          items={[
            { name: '严重', colour: 'danger' },
            { name: '要留意', colour: 'warn' },
            { name: '提示', colour: 1 },
            { name: '已关闭', colour: 'quiet' },
          ]}
        />
      }
    >
      <Chart drawing={drawing} />
    </Panel>
  );
}
