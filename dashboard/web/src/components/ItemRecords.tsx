/**
 * Items as dense lines (事项's ended ones and an app's 历史事项), each opening its page, by the day they ended or, while
 * they are open, by the day they began.
 */
import { dayGroups, type RecordRow, type State } from '@ziyixi/ui-charts';
import { Records } from '@ziyixi/ui-charts/react';
import type { OpsItemSummary } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import { formatClock, formatDayTime, formatDuration } from '../lib/format';
import { itemOver, itemRecovered, itemWord, waitsForOwner } from '../lib/items';
import { itemIdOf } from '../lib/ops-labels';
import { nameOf, type Reg } from '../lib/registry';
import { lossOf, signalName, type Loss } from '../lib/signals';
import { routeHash } from '../router';

const LOSS_STATE: Readonly<Record<Loss, State>> = { now: 'danger', later: 'warn', nothing: 'idle', unknown: 'unknown' };

/** An open item by what it costs; one whose error is gone as well, one set aside quietly. */
function stateOf(reg: Reg, item: OpsItemSummary): State {
  if (itemRecovered(item)) return 'ok';
  if (itemOver(item) || item.state === 'shelved') return 'idle';
  return waitsForOwner(item) ? 'warn' : LOSS_STATE[lossOf(reg, item.app, item.code)];
}

/** When its line stands: its end, or its beginning while it is open. */
const dayOf = (item: OpsItemSummary): number => Date.parse(itemOver(item) ? item.state_at : item.opened_at);

function rowOf(reg: Reg, item: OpsItemSummary, now: Date, withApp: boolean): RecordRow {
  const id = itemIdOf(item.name);
  const end = itemOver(item) ? Date.parse(item.state_at) : now.getTime();
  const until = item.shelved_until === null ? '' : `，放到 ${formatDayTime(item.shelved_until, now)}`;
  return {
    id,
    time: formatClock(new Date(dayOf(item)).toISOString()),
    state: stateOf(reg, item),
    name: withApp ? nameOf(reg, item.app) : id,
    text: `${signalName(reg, item.app, item.code)}${until}`,
    kind: itemWord(item),
    figures: [formatDuration(Math.max(60_000, end - Date.parse(item.opened_at))), ...(withApp ? [id] : [])],
    href: routeHash({ view: 'items', item: id }),
  };
}

export function ItemRecords({
  reg,
  items,
  now,
  label,
  withApp = true,
}: {
  reg: Reg;
  items: readonly OpsItemSummary[];
  now: Date;
  label: string;
  /** Off on an app's own page, where every item is its own. */
  withApp?: boolean;
}) {
  const newest = items.toSorted((a, b) => dayOf(b) - dayOf(a));
  const groups = dayGroups(
    newest,
    dayOf,
    (item) => rowOf(reg, item, now, withApp),
    (own) => `${String(own.length)} 件`,
  );
  return <Records label={label} groups={groups} figures={withApp ? ['用了多久', '编号'] : ['用了多久']} />;
}
