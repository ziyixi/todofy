/**
 * The owner's offline copy of the credentials a rebuild cannot make again (docs/rebuild.md): each app reports the
 * fingerprints of the ones it holds (ops-v1 OpsStatus.credentials, @ziyixi/ops-kit credentials.ts). Home holds none of
 * them; it has the copy's fingerprints in the optional Worker secret VAULT_FINGERPRINTS (a JSON array of fingerprints,
 * no name, no value), which only the owner's machine writes from the copy. A held credential whose fingerprint the copy
 * lacks would come back from it old, or not at all: `vault_copy_stale` (warning, the app's source, metric
 * credentials_unmatched). Without a readable copy of the fingerprints nothing is compared, which a rebuild could not
 * trust either: `vault_copy_unchecked` (warning, source dashboard), only while some app reports a credential.
 * Pure functions; no value is kept, logged or compared here.
 */

/** VAULT_FINGERPRINTS holds at most this many. */
export const MAX_VAULT_FINGERPRINTS = 256;
const FINGERPRINT = /^[0-9a-f]{16}$/;

/** The copy's fingerprints, or why there are none to compare with. */
export type VaultCopy = ReadonlySet<string> | 'unset' | 'invalid';

/** One credential's fingerprint as a status reports it. */
export interface ReportedCredential {
  readonly name: string;
  readonly fingerprint: string;
}

/** The credentials one app's fresh status reports. */
export interface CredentialReport {
  readonly source: string;
  readonly credentials: readonly ReportedCredential[];
}

/** One of the copy's conditions (digest.ts takes them as they are). */
export interface VaultCopyCondition {
  readonly source: string;
  readonly code: 'vault_copy_stale' | 'vault_copy_unchecked';
  readonly severity: 'warning';
  readonly metrics: Readonly<Record<string, number>>;
}

/** VAULT_FINGERPRINTS read strictly: a JSON array of at most MAX_VAULT_FINGERPRINTS fingerprints. */
export function vaultCopy(text: string | undefined): VaultCopy {
  if (text === undefined || text.trim() === '') return 'unset';
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return 'invalid';
  }
  if (!Array.isArray(value) || value.length > MAX_VAULT_FINGERPRINTS) return 'invalid';
  if (!value.every((item): item is string => typeof item === 'string' && FINGERPRINT.test(item))) return 'invalid';
  return new Set(value);
}

/** The copy's conditions over every report (an app's status that names no credential reports none). */
export function vaultCopyConditions(copy: VaultCopy, reports: readonly CredentialReport[]): VaultCopyCondition[] {
  const reporting = reports.filter((report) => report.credentials.length > 0);
  if (reporting.length === 0) return [];
  if (copy === 'unset' || copy === 'invalid') {
    const reported = reporting.reduce((sum, report) => sum + report.credentials.length, 0);
    return [
      {
        source: 'dashboard',
        code: 'vault_copy_unchecked',
        severity: 'warning',
        metrics: { credentials_reported: reported, fingerprints_invalid: copy === 'invalid' ? 1 : 0 },
      },
    ];
  }
  const out: VaultCopyCondition[] = [];
  for (const report of reporting) {
    const unmatched = report.credentials.filter((credential) => !copy.has(credential.fingerprint)).length;
    if (unmatched === 0) continue;
    out.push({
      source: report.source,
      code: 'vault_copy_stale',
      severity: 'warning',
      metrics: { credentials_unmatched: unmatched, credentials_reported: report.credentials.length },
    });
  }
  return out;
}
