import { icon, ICONS, type IconName } from '@ziyixi/ui-shell';
import type { Accent, IconKey } from '../../../worker/src/api-types.ts';

const drawn = (name: IconKey): name is IconName => Object.hasOwn(ICONS, name);

/** An entry's icon on its accent chip outside React, for a chart that draws its own elements (EntryIcon is React's). */
export function entryChip(entry: { readonly icon: IconKey; readonly accent: Accent }): HTMLElement {
  const chip = document.createElement('span');
  chip.className = `icon-chip icon-chip-small accent-${entry.accent}`;
  chip.append(icon(drawn(entry.icon) ? entry.icon : 'link'));
  return chip;
}
