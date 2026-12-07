/**
 * @ziyixi/ui-shell: the parts of the Personal Cloud frame every owner UI shares. Import `@ziyixi/ui-tokens/tokens.css`
 * and `@ziyixi/ui-shell/shell.css` before the app's own styles.
 */
export { APPS, GROUPS, appName, appUrl, type AppGroup, type ShellApp } from './apps.ts'
export { ICONS, icon, type IconName } from './icons.ts'
export { mountAppSwitcher, type SwitcherOptions } from './switcher.ts'
export { switcherHtml, type SwitcherHtmlOptions } from './markup.ts'
