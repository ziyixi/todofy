// deploy-vars-inputs exec: GITHUB_SHA
// deploy-vars-inputs secrets: STORAGE_ACCESS_OWNER STORAGE_ACCESS_OWNER_ALIASES DASHBOARD_WORKER_SECRETS FLEET_REPORT_HMAC_KEY
import { hkdfSync } from 'node:crypto';
import { BUILD_SHA, workerDeploy } from '../../tools/cloud-config/worker-deploy.mjs';

/**
 * The VPS backup job's Storage key (storage/docs/vps-backup.md): HKDF-SHA256 of the Fleet report key the VPS already
 * holds, under its own info string, as an application key (`sto_` and 43 base64url characters). The VPS job derives the
 * same key (platform/src/personal_cloud/backup/upload.py); Storage receives only this one-way result.
 */
export const VPS_BACKUP_INFO = 'todofy storage vps-backup v1';

export function vpsBackupKey(reportKey) {
  return (
    'sto_' +
    Buffer.from(hkdfSync('sha256', Buffer.from(reportKey, 'hex'), Buffer.alloc(0), VPS_BACKUP_INFO, 32)).toString(
      'base64url',
    )
  );
}

const deploy = workerDeploy(import.meta.url, {
  worker: 'storage',
  injected: [BUILD_SHA],
  owner: 'STORAGE_ACCESS_OWNER',
  guard: { ACCESS_AUDIENCE: 'strict' },
  derived: [
    { name: 'VPS_BACKUP_KEY', from: 'FLEET_REPORT_HMAC_KEY', pattern: /^[0-9a-fA-F]{64}$/, derive: vpsBackupKey },
  ],
});

export const {
  CONFIG,
  INJECTED,
  SettingError,
  injectedVars,
  wranglerArgs,
  generateSecrets,
  placeholderIn,
  writeSecrets,
  refusal,
  run,
} = deploy;

deploy.main();
