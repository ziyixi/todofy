import { Delivery_State, type Delivery } from '@ziyixi/proto/mailhero/ui/v2/delivery_pb';
import { dayGroups, tookBar, tookWords, type RecordGroup, type State } from '@ziyixi/ui-charts';
import { enumName, idOf, timeOf } from '../api/client';
import { deliveryLabel } from './UI';

/** One line for each delivery: where to, which letter, how it went and how long it took. */

const STATES: Readonly<Partial<Record<Delivery_State, State>>> = {
  [Delivery_State.DELIVERED]: 'ok',
  [Delivery_State.RETRY_WAIT]: 'warn',
  [Delivery_State.PAUSED]: 'warn',
  [Delivery_State.FAILED]: 'danger',
};

/** What the owner sees: PAUSED while its target or all sending is paused. */
const shownState = ({ state, effectiveState }: Delivery) => effectiveState || state;

export const deliveryWords = (delivery: Delivery) => deliveryLabel(enumName(Delivery_State, shownState(delivery)));

export const deliveryTarget = ({ endpointDisplayName, endpoint }: Delivery) =>
  endpointDisplayName || (endpoint === '' ? '已删除的目标' : idOf(endpoint));

/** When it is tried again; null while it is held, for the stored time then promises nothing. */
export const nextAttempt = ({ effectiveState, nextAttemptTime }: Delivery) =>
  effectiveState === Delivery_State.PAUSED ? null : timeOf(nextAttemptTime);

/** From when it was made until its target took it over, in ms; null while it is not delivered. */
export function deliveryTook({ createTime, deliverTime }: Delivery): number | null {
  const [made, delivered] = [timeOf(createTime), timeOf(deliverTime)];
  return made === null || delivered === null ? null : Date.parse(delivered) - Date.parse(made);
}

function about({ subject, canary, sourceDelivery }: Delivery): string {
  if (canary) return '检查用的合成信';
  const words = subject || '内容已删除的信';
  return sourceDelivery ? `又发一次：${words}` : words;
}

export function deliveryRows(items: readonly Delivery[], open: (id: string) => void): readonly RecordGroup[] {
  const bar = tookBar(items.map(deliveryTook).filter((took) => took !== null));
  return dayGroups(
    items,
    (item) => Date.parse(timeOf(item.createTime) ?? ''),
    (item, time) => {
      const took = deliveryTook(item);
      return {
        id: item.name,
        time,
        state: STATES[shownState(item)] ?? 'idle',
        name: deliveryTarget(item),
        text: about(item),
        kind: deliveryWords(item),
        ...(took === null ? {} : { size: bar(took) }),
        figures: [took === null ? '—' : tookWords(took), `${item.attemptCount} 次`],
        pick: () => open(idOf(item.name)),
      };
    },
  );
}
