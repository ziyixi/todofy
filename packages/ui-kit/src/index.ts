/**
 * @ziyixi/ui-kit: the Personal Cloud component library for React. Import the stylesheets once, at the app's entry:
 *
 *   import '@ziyixi/ui-tokens/tokens.css';
 *   import '@ziyixi/ui-kit/kit.css';
 *
 * Every component writes the kit's markup (`.pc-*` classes, kit.css); framework-free pages use the same classes
 * through @ziyixi/ui-dom or by hand. components.toml lists each component with its Mac counterpart.
 */
export { Button, IconButton, LinkButton, type ButtonKind, type ButtonProps, type IconButtonProps } from './Button.tsx';
export {
  ChoiceCards,
  Pager,
  Pills,
  Segmented,
  Tabs,
  type Choice,
  type ChoiceCard,
  type ChoiceCardsProps,
  type PagerProps,
  type Pill,
  type PillsProps,
  type SegmentedProps,
  type TabsProps,
} from './choice.tsx';
export { Checkbox, Switch, type CheckboxProps, type SwitchProps } from './toggles.tsx';
export { TextArea, TextField, type TextAreaProps, type TextFieldProps } from './fields.tsx';
export { Select, type SelectOption, type SelectProps } from './Select.tsx';
export {
  Calendar,
  DateField,
  TimeField,
  type CalendarProps,
  type DateFieldProps,
  type TimeFieldProps,
} from './dates.tsx';
export { dayLabel, dayOf, shiftDay } from './days.ts';
export { Popover, type Anchor, type CloseReason, type PopoverProps } from './Popover.tsx';
export {
  Menu,
  MenuButton,
  useContextMenu,
  type MenuAction,
  type MenuButtonProps,
  type MenuItem,
  type MenuProps,
} from './Menu.tsx';
export { type Row } from './list.tsx';
export { moveIndex, typeahead } from './keys.ts';
export { Dialog, type DialogProps } from './Dialog.tsx';
export { KitLanguageScope, KitProvider, useKit, type ConfirmOptions, type ToastOptions } from './feedback.tsx';
export { TOAST_ACTION_MS, TOAST_MS } from './toast.ts';
export { KIT_WORDS, type KitLanguage, type KitWords } from './words.ts';
export {
  Card,
  EmptyState,
  Loading,
  ProgressBar,
  Stat,
  Tag,
  share,
  type CardProps,
  type EmptyStateProps,
  type ProgressBarProps,
  type TagProps,
  type TagTone,
} from './display.tsx';
export { KitIcon, type KitIconName } from './icons.tsx';
export { onScrimPress } from './scrim.ts';
export { place, pointRect, type Placement, type Rect, type Size } from './place.ts';
export { withViewTransition } from './viewTransition.ts';
