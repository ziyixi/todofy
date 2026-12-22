/** The app's `[[jobs]]` (app.toml), which `python3 tools/service-catalog/catalog.py` writes here; docs/jobs.md. */
import type { Job } from '@ziyixi/worker-jobs';

// prettier-ignore
export const JOBS = {
  // BEGIN service-catalog jobs
  'model-router-cleanup': { id: 'model-router-cleanup', schedule: '40 4 * * *', timeZone: 'Etc/UTC', catchUp: 'latest', timeoutMinutes: 30, giveUpHours: 24 },
  'model-router-backup': { id: 'model-router-backup', schedule: '47 4 * * *', timeZone: 'Etc/UTC', catchUp: 'latest', timeoutMinutes: 120, giveUpHours: 24 },
  // END service-catalog jobs
} as const satisfies Readonly<Record<string, Job>>;
