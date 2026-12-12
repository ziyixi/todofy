// deploy-vars-inputs exec: GITHUB_SHA
// deploy-vars-inputs secrets: STORAGE_ACCESS_OWNER STORAGE_ACCESS_OWNER_ALIASES DASHBOARD_WORKER_SECRETS FLEET_REPORT_HMAC_KEY
// deploy-vars-inputs secrets: FLEET_REPORT_HMAC_KEY_PREVIOUS
import { hkdfSync } from 'node:crypto';
import { BUILD_SHA, workerDeploy } from '../../tools/cloud-config/worker-deploy.mjs';

/**
 * The VPS backup job's Storage key (storage/docs/vps-backup.md): HKDF-SHA256 of the Fleet report key the VPS already
 * holds, under its own info string, as an application key (`sto_` and 43 base64url characters). The VPS job derives the
 * same key (platform/src/personal_cloud/backup/upload.py); Storage receives only this one-way result. While the Fleet
 * key changes, VPS_BACKUP_KEY_PREVIOUS is derived from FLEET_REPORT_HMAC_KEY_PREVIOUS the same way, so the VPS keeps
 * its access until it holds the new key; unset, that slot is cleared at the next deploy.
 */
export const VPS_BACKUP_INFO = 'todofy storage vps-backup v1';
/**
 * The code backup workflow's Storage key (storage/docs/code-backup.md): the same derivation under its own info string.
 * The workflow derives it from the same Fleet report key secret (tools/code-backup/backup.py). CODE_BACKUP_KEY_PREVIOUS
 * follows FLEET_REPORT_HMAC_KEY_PREVIOUS like the VPS one.
 */
export const CODE_BACKUP_INFO = 'todofy storage code-backup v1';
/**
 * The KV store's backup key: derived from the same Fleet report key under its own info string, create-only in the
 * `kv-copies` namespace (never replaces or deletes). KV_BACKUP_KEY_PREVIOUS follows FLEET_REPORT_HMAC_KEY_PREVIOUS.
 */
export const KV_BACKUP_INFO = 'todofy storage kv-backup v1';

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

export function kvBackupKey(reportKey) {
  return derivedKey(reportKey, KV_BACKUP_INFO);
}

const deploy = workerDeploy(import.meta.url, {
  worker: 'storage',
  injected: [BUILD_SHA],
  owner: 'STORAGE_ACCESS_OWNER',
  guard: { ACCESS_AUDIENCE: 'strict' },
  derived: [
    { name: 'VPS_BACKUP_KEY', from: 'FLEET_REPORT_HMAC_KEY', pattern: /^[0-9a-fA-F]{64}$/, derive: vpsBackupKey },
    { name: 'CODE_BACKUP_KEY', from: 'FLEET_REPORT_HMAC_KEY', pattern: /^[0-9a-fA-F]{64}$/, derive: codeBackupKey },
    { name: 'KV_BACKUP_KEY', from: 'FLEET_REPORT_HMAC_KEY', pattern: /^[0-9a-fA-F]{64}$/, derive: kvBackupKey },
    {
      name: 'VPS_BACKUP_KEY_PREVIOUS',
      from: 'FLEET_REPORT_HMAC_KEY_PREVIOUS',
      pattern: /^[0-9a-fA-F]{64}$/,
      derive: vpsBackupKey,
      clear: true,
    },
    {
      name: 'CODE_BACKUP_KEY_PREVIOUS',
      from: 'FLEET_REPORT_HMAC_KEY_PREVIOUS',
      pattern: /^[0-9a-fA-F]{64}$/,
      derive: codeBackupKey,
      clear: true,
    },
    {
      name: 'KV_BACKUP_KEY_PREVIOUS',
      from: 'FLEET_REPORT_HMAC_KEY_PREVIOUS',
      pattern: /^[0-9a-fA-F]{64}$/,
      derive: kvBackupKey,
      clear: true,
    },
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
