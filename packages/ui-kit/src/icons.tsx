import { KIT_ICON_PATHS, type KitIconName } from './glyphs.ts';

export type { KitIconName } from './glyphs.ts';

/** One of the kit's own icons, hidden from assistive technology (the control around it carries the name). */
export function KitIcon({ name, strokeWidth = 1.8 }: { name: KitIconName; strokeWidth?: number }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d={KIT_ICON_PATHS[name]} />
    </svg>
  );
}
