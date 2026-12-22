/**
 * Files many backups share (docs/restore-drill.md): a manifest's `evidence` section names files kept once under
 * `evidence/` beside the backup folders, as Watch's page copies and the trace store's day files are. A drill reads
 * each through and checks its size and SHA-256 (drill.ts CHECK_ONLY parts): they are not rows the scratch could load.
 */
import { isCount, isPath, isRecord, type SnapshotFile } from './drill-snapshot.ts';

export const EVIDENCE_ROOT = 'evidence/';
const SHA256 = /^[0-9a-f]{64}$/;

/** The files a manifest names under `evidence/`: none without the section, null when it is malformed. */
export function evidenceFiles(manifest: Record<string, unknown>): SnapshotFile[] | null {
  const section = manifest.evidence;
  if (section === undefined) return [];
  if (!isRecord(section) || section.root !== EVIDENCE_ROOT || !Array.isArray(section.objects)) return null;
  const files: SnapshotFile[] = [];
  for (const object of section.objects as unknown[]) {
    if (!isRecord(object) || !isPath(object.key) || !isCount(object.bytes)) return null;
    if (typeof object.sha256 !== 'string' || !SHA256.test(object.sha256)) return null;
    files.push({ key: EVIDENCE_ROOT + object.key, bytes: object.bytes, sha256: object.sha256 });
  }
  return files;
}
