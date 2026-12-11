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
/**
 * The code backup workflow's Storage key (storage/docs/code-backup.md): the same derivation under its own info string.
 * The workflow derives it from the same Fleet report key secret (tools/code-backup/backup.py).
 */
export const CODE_BACKUP_INFO = 'todofy storage code-backup v1';

function derivedKey(reportKey, info) {
  return (
    'sto_' +
    Buffer.from(hkdfSync('sha256', Buffer.from(reportKey, 'hex'), Buffer.alloc(0), info, 32)).toString('base64url')
  );
}

export function vpsBackupKey(reportKey) {
  return derivedKey(reportKey, VPS_BACKUP_INFO);
}

export function codeBackupKey(reportKey) {
  return derivedKey(reportKey, CODE_BACKUP_INFO);
}

const deploy = workerDeploy(import.meta.url, {
  worker: 'storage',
  injected: [BUILD_SHA],
  owner: 'STORAGE_ACCESS_OWNER',
  guard: { ACCESS_AUDIENCE: 'strict' },
  derived: [
    { name: 'VPS_BACKUP_KEY', from: 'FLEET_REPORT_HMAC_KEY', pattern: /^[0-9a-fA-F]{64}$/, derive: vpsBackupKey },
    { name: 'CODE_BACKUP_KEY', from: 'FLEET_REPORT_HMAC_KEY', pattern: /^[0-9a-fA-F]{64}$/, derive: codeBackupKey },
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
