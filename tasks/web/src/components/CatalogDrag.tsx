import { configure } from '@dnd-kit/abstract';
import { KeyboardSensor, PointerSensor, useDraggable, useDroppable } from '@dnd-kit/react';
import { PointerActivationConstraints } from '@dnd-kit/dom';
import { pointerIntersection } from '@dnd-kit/collision';
import type { CatalogDrag } from '../task-drag';
import { CATALOG_DRAG_HINT, useTaskDragState } from './TaskDrag';

/** Sensors of their own: dnd-kit keeps one set of options per sensor class, and tasks' rows have theirs. */
class CatalogPointerSensor extends PointerSensor {}
class CatalogKeyboardSensor extends KeyboardSensor {}

/**
 * A project's link and a section's heading pick it up with the mouse, or with Space: Enter still opens the project. A
 * finger scrolls the sidebar and opens the menu, so it does not drag.
 */
const sensors = [
  configure(CatalogPointerSensor, {
    activationConstraints: [new PointerActivationConstraints.Distance({ value: 6 })],
    preventActivation: (event) => event.pointerType === 'touch',
  }),
  configure(CatalogKeyboardSensor, {
    keyboardCodes: {
      start: ['Space'],
      cancel: ['Escape'],
      end: ['Space', 'Enter', 'Tab'],
      up: ['ArrowUp'],
      down: ['ArrowDown'],
      left: ['ArrowLeft'],
      right: ['ArrowRight'],
    },
  }),
];

/**
 * Makes a project or section movable among its siblings. With nowhere to go (`fixed`, or no sibling) it hands out no
 * refs: dnd-kit would mark the link itself as disabled.
 */
export function useCatalogDrag(drag: CatalogDrag, fixed = false) {
  const disabled = fixed || drag.siblings.length < 2;
  const { ref, handleRef, isDragSource } = useDraggable({
    id: `${drag.kind}:${drag.item.id}`,
    data: { catalog: drag },
    disabled,
    sensors,
  });
  if (disabled) return { isDragSource: false };
  return { ref, handle: { ref: handleRef, 'aria-describedby': CATALOG_DRAG_HINT }, isDragSource };
}

function PlaceZone({ drag, after, disabled }: { drag: CatalogDrag; after: boolean; disabled: boolean }) {
  const { ref, isDropTarget } = useDroppable({
    id: `${drag.kind}:${drag.item.id}:${after ? 'after' : 'before'}`,
    data: { place: { target: drag.item, after } },
    collisionDetector: pointerIntersection,
    disabled,
  });
  return (
    <span
      ref={ref}
      className={`task-drop-zone is-half drop-${after ? 'after' : 'before'}${isDropTarget ? ' is-over' : ''}`}
      aria-hidden
    />
  );
}

/** While a sibling is dragged: the halves of this project's branch, or of this section, that put it before or after. */
export function CatalogDropZones({ drag }: { drag: CatalogDrag }) {
  const { placing } = useTaskDragState();
  const sibling =
    placing?.kind === drag.kind &&
    placing.item.id !== drag.item.id &&
    placing.siblings.some((item) => item.id === drag.item.id);
  return (
    <>
      <PlaceZone drag={drag} after={false} disabled={!sibling} />
      <PlaceZone drag={drag} after disabled={!sibling} />
    </>
  );
}
