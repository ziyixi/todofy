/**
 * Items as dense lines (事项's list and an app's 历史事项), each opening its page: those that wait for the owner first,
 * then the others by the day they opened.
 */
import { dayGroups, shortDay, type RecordGroup, type RecordRow, type State } from '@ziyixi/ui-charts';
import { Records } from '@ziyixi/ui-charts/react';
import type { OpsInbox, OpsItemSummary } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import { formatClock, formatDayTime, formatDuration } from '../lib/format';
import { signalName } from '../lib/signals';
import { itemIdOf, ITEM_STATE } from '../lib/ops-labels';
import { itemOver } from '../lib/past';
import { nameOf, type Reg } from '../lib/registry';
import { routeHash } from '../router';
import { awaitsClose, conditionRecovered } from './OpsCards';

/** How it stands: an open item by how bad it is; one that is over, and one that only informs, quietly. */
const stateOf = (item: OpsItemSummary): State =>
  itemOver(item) || item.state === 'shelved'
    ? 'idle'
    : item.severity === 'critical'
      ? 'danger'
      : item.severity === 'warning'
        ? 'warn'
        : 'idle';

/** Its one line of reason, and what else the owner should know before opening it: a sentence with its full stop stays one. */
function words(reg: Reg, item: OpsItemSummary, now: Date): string {
  const reason = item.conclusion ?? signalName(reg, item.app, item.code);
  const rest = [
    ...(item.security ? ['安全类'] : []),
    ...(item.shelved_until === null ? [] : [`搁置到 ${formatDayTime(item.shelved_until, now)}`]),
    ...(!itemOver(item) && conditionRecovered(item) ? ['条件已恢复'] : []),
  ].join('，');
  return rest === '' || /[。！？.!?…]$/.test(reason) ? `${reason}${rest}` : `${reason}，${rest}`;
}

/** `timed`: under its day, so its clock is enough; else its day too. */
function rowOf(reg: Reg, item: OpsItemSummary, now: Date, withApp: boolean, timed: boolean): RecordRow {
  const id = itemIdOf(item.name);
  const end = itemOver(item) ? Date.parse(item.state_at) : now.getTime();
  return {
    id,
    time: timed ? formatClock(item.opened_at) : shortDay(Date.parse(item.opened_at)),
    state: stateOf(item),
    name: withApp ? nameOf(reg, item.app) : id,
    text: words(reg, item, now),
    kind: ITEM_STATE[item.state].label,
    figures: [formatDuration(Math.max(60_000, end - Date.parse(item.opened_at))), ...(withApp ? [id] : [])],
    href: routeHash({ view: 'items', item: id }),
  };
}

export function ItemRecords({
  reg,
  items,
  now,
  label,
  policy = 'active',
  withApp = true,
}: {
  reg: Reg;
  items: readonly OpsItemSummary[];
  now: Date;
  label: string;
  /** Without one it can use, Home closes no recovered item by itself: that one waits for the owner too. */
  policy?: OpsInbox['policy'] | undefined;
  /** Off on an app's own page, where every item is its own. */
  withApp?: boolean;
}) {
  const newest = items.toSorted((a, b) => Date.parse(b.opened_at) - Date.parse(a.opened_at));
  const waits = (item: OpsItemSummary) => item.state === 'needs_owner' && !awaitsClose(item, policy);
  const count = (own: readonly OpsItemSummary[]) => `${String(own.length)} 件`;
  const row = (item: OpsItemSummary, timed: boolean) => rowOf(reg, item, now, withApp, timed);
  const waiting = newest.filter(waits);
  const groups: RecordGroup[] = [
    ...(waiting.length === 0
      ? []
      : [{ title: '等你决定', note: count(waiting), rows: waiting.map((item) => row(item, false)) }]),
    ...dayGroups(
      newest.filter((item) => !waits(item)),
      (item) => Date.parse(item.opened_at),
      (item) => row(item, true),
      count,
    ),
  ];
  return <Records label={label} groups={groups} figures={withApp ? ['开了多久', '编号'] : ['开了多久']} />;
}
