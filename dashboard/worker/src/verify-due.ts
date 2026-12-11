/**
 * `backup_verify_due` (docs/backup.md "Verification due"): Home's own inbox condition that an app's newest backup
 * verification ended VERIFY_DUE_DAYS ago or more, or that it has none while it has a complete backup, so a T1 rule of
 * the private policy can start that app's `backup_verify`. One per app whose catalog declares the operation (Home's own
 * under its source `dashboard`), from what the backup overview reads (each app's last status, HomeState's KV), and only
 * while the policy is approved: a draft policy runs nothing, so its items would wait for no one. Info severity: the
 * strip and the apps' levels never show it. It is absent once a verification ends within the bound, which recovers its
 * item at the next tick. Pure: the caller reads the overview.
 */
import type { BackupOverview } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import type { InboxCondition } from './items/project.ts';
import type { RegistryDef } from './registry-types.ts';
import { DAY_MS } from './time.ts';

export const VERIFY_DUE_CODE = 'backup_verify_due';
/** How long a verification counts: each app is verified about once a month. */
export const VERIFY_DUE_DAYS = 30;

/** The due conditions at `now`: one per verifying app whose newest verification is too old or missing. */
export function verifyDueConditions(registry: RegistryDef, overview: BackupOverview, now: number): InboxCondition[] {
  const verifying = new Set(
    registry.operations.filter((operation) => operation.id === 'backup_verify').map((operation) => operation.entry),
  );
  const home = registry.entries.find((entry) => entry.status.type === 'self')?.id;
  return overview.apps.flatMap((app): InboxCondition[] => {
    if (!verifying.has(app.entry) || app.backup?.last_backup_time === undefined) return [];
    const ended = app.backup.verification?.end_time;
    const at = ended === undefined ? null : Date.parse(ended);
    if (at !== null && Number.isFinite(at) && now - at < VERIFY_DUE_DAYS * DAY_MS) return [];
    const metrics =
      at === null || !Number.isFinite(at)
        ? { has_verify: 0 }
        : { has_verify: 1, age_seconds: Math.floor((now - at) / 1000) };
    return [
      {
        source: app.entry === home ? 'dashboard' : app.entry,
        code: VERIFY_DUE_CODE,
        severity: 'info',
        metrics,
        since: null,
      },
    ];
  });
}
