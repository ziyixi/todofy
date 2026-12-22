/**
 * @ziyixi/settings-kit: the plugin `settings` (docs/service-plugins.md). A setting is a file in the repository that is
 * checked and published on its own (docs/ci-cd.md "Settings"); the service reads the newest published version while it
 * runs, so a value changes without a release. Which values are sound is the service's own `parse`: a version it refuses,
 * or cannot read, leaves the last one it accepted in force.
 */
export { PushedSetting, SettingRefused, type Kept, type Published, type SettingOptions } from './setting.ts';
export { listSettings, refusedSettings, type Refusals } from './report.ts';
export { keptInTable, settingsTable, type SettingsDatabase } from './table.ts';
