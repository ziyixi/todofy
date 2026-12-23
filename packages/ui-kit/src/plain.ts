/**
 * The kit without React (`@ziyixi/ui-kit/plain`): where a panel floats, the kit's words, calendar days, list keys,
 * icon strokes, a dialog's scrim, how long a toast stays and what it stands above. The plain-DOM builders of
 * @ziyixi/ui-dom draw the same components from these, so a select, a date panel or a toast behaves and reads alike in the
 * React and the framework-free interfaces.
 */
export { GAP, MARGIN, place, pointRect, type Placement, type Rect, type Size } from './place.ts';
export { KIT_WORDS, type KitLanguage, type KitWords } from './language.ts';
export { dayLabel, dayOf, dayWords, monthDays, shiftDay, shiftMonth, stepDay, weekdayOf } from './days.ts';
export { moveIndex, typeahead } from './keys.ts';
export { onScrimPress } from './scrim.ts';
export { KIT_ICON_PATHS, type KitIconName } from './glyphs.ts';
export { TOAST_ACTION_MS, TOAST_MS } from './toast.ts';
export { standAbove } from './above.ts';
export { withViewTransition } from './viewTransition.ts';
