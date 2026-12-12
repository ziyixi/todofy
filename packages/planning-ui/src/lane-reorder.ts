import { useEffect, useRef, useState } from 'react';
import { MAX_LANE_TASKS } from './planning-outcomes';
import { moved, pendingTask, predictLaneOrder } from './plan-updates';
import type { LaneId, PlanningTask, PlusActions, RunOperation } from './model';

// feature: plan.board.lane-order
/**
 * A lane reorder, as Review's lanes and Week's Committed row write it. `reorderLane` moves `task`
 * from `from` to `to`, both positions in the whole lane (`laneTasks`, which an area filter never
 * shortens): one ReorderTasks with the lane's new order, at most 100, under the etags Plan holds
 * for the cards. The card shows in its new place at once and waits there until Tasks confirms. It
 * returns true when it queued a write; the caller then puts focus back on the moved card's grip.
 */
export function useLaneReorder(actions: PlusActions, run: RunOperation) {
  // A reorder's request ID, reused when the same reorder is tried again.
  const requests = useRef(new Map<string, string>());
  return function reorderLane(
    task: PlanningTask,
    lane: LaneId,
    laneTasks: readonly PlanningTask[],
    from: number,
    to: number,
  ): boolean {
    let ordered = moved(laneTasks, from, to);
    if (ordered.every((item, index) => item === laneTasks[index])) return false;
    if (ordered.length > MAX_LANE_TASKS) {
      if (ordered.findIndex((item) => item.id === task.id) >= MAX_LANE_TASKS) return false;
      ordered = ordered.slice(0, MAX_LANE_TASKS);
    }
    const next = ordered.map((item) => item.id);
    // The etags the request is built with are part of the key: once a task changed elsewhere, so
    // that Tasks refuses the old request, the read that follows makes the next drop a new one.
    const key = [lane, task.id, next.join(','), laneTasks.map((item) => item.etag).join(',')].join('|');
    const requestId = requests.current.get(key) ?? crypto.randomUUID();
    requests.current.set(key, requestId);
    void run(
      async () => {
        const result = await actions.reorderTasks(ordered, task.id, lane, requestId);
        requests.current.delete(key);
        return result;
      },
      {
        // A reorder changes the siblings' revisions too; their next writes need the returned etags.
        pending: next.map(pendingTask),
        predict: predictLaneOrder(lane, next),
      },
    );
    return true;
  };
}

/**
 * A card reordered keeps keyboard focus on its grip, though React moves its node. `cards` selects
 * the cards in the container, each naming its outcome in `data-outcome-id`; the grip is the
 * `.review-drag-handle` beside the card. Focus moves only where it was lost or is still in the
 * container; it is never pulled back from elsewhere. Returns the container's ref and the call that
 * names the moved card.
 */
export function useGripRefocus<T extends HTMLElement>(cards: string) {
  const container = useRef<T>(null);
  const [moved, setMoved] = useState<{ id: string }>();
  const handled = useRef<object>(undefined);
  useEffect(() => {
    const root = container.current;
    if (!moved || handled.current === moved || !root) return;
    handled.current = moved;
    const active = (root.getRootNode() as Document | ShadowRoot).activeElement;
    if (active && active !== document.body && !root.contains(active)) return;
    [...root.querySelectorAll<HTMLElement>(cards)]
      .find((card) => card.dataset.outcomeId === moved.id)
      ?.parentElement?.querySelector<HTMLElement>('.review-drag-handle')
      ?.focus();
  }, [moved, cards]);
  return { container, refocus: (id: string) => setMoved({ id }) };
}

/**
 * Where a card dragged over a sortable one lands: before it when moving earlier, after it when
 * moving later. None unless `over` (the drag is over this card from another one) and the drag's
 * own position `from` is known.
 */
export function insertSide(position: number, from: number | undefined, over: boolean): 'before' | 'after' | undefined {
  if (!over || from === undefined) return undefined;
  return position < from ? 'before' : 'after';
}
