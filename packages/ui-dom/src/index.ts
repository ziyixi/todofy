/**
 * @ziyixi/ui-dom: the plain-DOM helpers and components the framework-free web UIs (Links, Mailsort, Recall, Watch)
 * share. No framework. The kit's controls (select, check box, date and time fields, confirmation) draw the markup of
 * @ziyixi/ui-kit's React components from its React-free part (`@ziyixi/ui-kit/plain`); an app loads
 * `@ziyixi/ui-kit/kit.css` for them. An app keeps its own components where only it uses them.
 */
export {
  button,
  el,
  fill,
  kitButton,
  kitIconButton,
  kitLink,
  typing,
  type Attributes,
  type Child,
  type KitButtonKind,
  type KitButtonOptions,
} from './dom.ts';
export { OLD_AFTER_MS, onShownAgain } from './again.ts';
export { card, emptyState, kpi, meter, segmented } from './components.ts';
export { checkbox, type CheckboxOptions } from './checkbox.ts';
export { confirmDialog, confirmMessage, type ConfirmOptions } from './confirm.ts';
export {
  dateField,
  openDatePanel,
  timeField,
  type DateFieldOptions,
  type DatePanelOptions,
  type TimeFieldOptions,
} from './dates.ts';
export { markInvalid, textField, type TextFieldOptions } from './fields.ts';
export { kitIcon, openPopover, type CloseReason, type Popover, type PopoverOptions } from './popover.ts';
export { selectField, type DomOption, type SelectFieldOptions } from './select.ts';
export { TOAST_ACTION_MS, TOAST_MS, toast, toastRegion, type ToastOptions, type ToastTone } from './toast.ts';
