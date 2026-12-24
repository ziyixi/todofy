/** The apps whose status Fleet answers: its own, and every VPS app whose app.toml says `provider = "fleet"`. */
import { SIGNALS } from './signals.ts';

export type App = keyof typeof SIGNALS;

/** Whether Fleet answers for this app besides itself; Fleet's own status leaves such an app's workloads to it. */
export const answersFor = (app: unknown): app is Exclude<App, 'fleet'> =>
  typeof app === 'string' && app !== 'fleet' && Object.hasOwn(SIGNALS, app);
