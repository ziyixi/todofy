/** Every component page's content, by its registry id (App.test.tsx checks the two lists are the same). */
import { button, iconButton, linkButton } from './actions.tsx';
import { checkbox, choiceCards, pager, pills, segmented, select, switchDoc, tabs } from './choice.tsx';
import { dateField, timeField } from './dates.tsx';
import { card, emptyState, loading, markdown, progress, stat, table, tag } from './display.tsx';
import { confirm, dialog, menu, popover, textField, toast } from './overlays.tsx';
import type { ComponentDoc } from './types.ts';

export const DOCS: Readonly<Record<string, ComponentDoc>> = {
  button,
  'icon-button': iconButton,
  'link-button': linkButton,
  segmented,
  tabs,
  pager,
  checkbox,
  pills,
  'choice-cards': choiceCards,
  switch: switchDoc,
  select,
  'text-field': textField,
  'date-field': dateField,
  'time-field': timeField,
  menu,
  popover,
  dialog,
  confirm,
  toast,
  tag,
  card,
  stat,
  progress,
  loading,
  'empty-state': emptyState,
  table,
  markdown,
};
