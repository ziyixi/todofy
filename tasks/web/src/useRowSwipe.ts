import { useRef, useState, type MouseEvent, type PointerEvent } from "react";

/** How far a finger must travel sideways before a released swipe acts. */
export const SWIPE_ACT = 80;
/** Sideways travel that claims the gesture from vertical scrolling. */
const SWIPE_START = 12;
const SWIPE_MAX = 120;

export type SwipeSide = "complete" | "schedule";

/**
 * A finger's sideways swipe on a task row: to the right completes, to the left opens the date chooser. Only touch
 * pointers swipe; a mostly vertical move is left to scrolling, and a still long press to the row's menu. The row
 * follows the finger until release; a release short of `SWIPE_ACT` does nothing. The click that ends a swipe is
 * swallowed so it does not also open the task.
 */
export function useRowSwipe(
  enabled: boolean,
  onSwipe: (side: SwipeSide, x: number, y: number) => void,
) {
  const start = useRef<{
    x: number;
    y: number;
    id: number;
    height: number;
  } | null>(null);
  const claimed = useRef(false);
  const swallowClick = useRef(false);
  const [offset, setOffset] = useState(0);
  // The swiped row's height, for the action shown behind it (the row's subtasks follow below it).
  const [height, setHeight] = useState(0);
  function reset() {
    start.current = null;
    claimed.current = false;
    setOffset(0);
  }
  return {
    offset,
    side: (offset > 0 ? "complete" : offset < 0 ? "schedule" : undefined) as
      | SwipeSide
      | undefined,
    ready: Math.abs(offset) >= SWIPE_ACT,
    height,
    handlers: {
      onPointerDown(event: PointerEvent<HTMLElement>) {
        // A click that a swipe ended came before this touch, or never came.
        swallowClick.current = false;
        if (!enabled || event.pointerType !== "touch" || !event.isPrimary)
          return;
        const target = event.target as Element;
        if (target.closest("input, select, textarea, .task-more-button"))
          return;
        start.current = {
          x: event.clientX,
          y: event.clientY,
          id: event.pointerId,
          height: event.currentTarget.offsetHeight,
        };
        claimed.current = false;
      },
      onPointerMove(event: PointerEvent<HTMLElement>) {
        const from = start.current;
        if (!from || event.pointerId !== from.id) return;
        const dx = event.clientX - from.x;
        const dy = event.clientY - from.y;
        if (!claimed.current) {
          if (Math.abs(dy) > SWIPE_START && Math.abs(dy) >= Math.abs(dx)) {
            start.current = null;
            return;
          }
          if (Math.abs(dx) < SWIPE_START || Math.abs(dx) < 1.5 * Math.abs(dy))
            return;
          claimed.current = true;
          setHeight(from.height);
        }
        setOffset(Math.max(-SWIPE_MAX, Math.min(SWIPE_MAX, dx)));
      },
      onPointerUp(event: PointerEvent<HTMLElement>) {
        const from = start.current;
        if (!from || event.pointerId !== from.id) return;
        const dx = event.clientX - from.x;
        const acted = claimed.current && Math.abs(dx) >= SWIPE_ACT;
        if (claimed.current) swallowClick.current = true;
        reset();
        if (acted)
          onSwipe(
            dx > 0 ? "complete" : "schedule",
            event.clientX,
            event.clientY,
          );
      },
      onPointerCancel() {
        reset();
      },
      onClickCapture(event: MouseEvent<HTMLElement>) {
        if (!swallowClick.current) return;
        swallowClick.current = false;
        event.preventDefault();
        event.stopPropagation();
      },
    },
  };
}
