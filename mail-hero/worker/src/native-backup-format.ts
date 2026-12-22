/** Ordinary files in private R2: a snapshot's own under `snapshots-v2/<date>/<id>/`, and the bytes of the mail files
 * once for every snapshot, under `content/` by their SHA-256. Original R2 metadata lives in source-manifest.json. */
export interface NativeBackupObject {
  key: string;
  size: number;
  etag: string;
  uploaded: string;
  customMetadata: Record<string, string>;
  httpMetadata: Record<string, unknown>;
}
export interface NativeBackupFile {
  path: string;
  bytes: number;
  sha256: string;
  kind: 'control' | 'schema' | 'database' | 'object' | 'source_manifest' | 'deletions';
  object_key?: string;
  /** Its bytes are at contentKey(sha256), not under the snapshot's prefix. Absent on a file the snapshot holds itself:
   * every one that is not a mail file, and the mail files of the snapshots made before 2026-12-23. */
  shared?: true;
}

/** Where the bucket keeps the mail files' bytes. */
export const CONTENT_ROOT = 'content/';
const CONTENT_KEY = /^content\/[0-9a-f]{64}\.bin$/;
/** The key of the mail files with these bytes: every snapshot that holds them names this one. */
export const contentKey = (sha256: string): string => `${CONTENT_ROOT}${sha256}.bin`;
export const isContentKey = (key: unknown): key is string => typeof key === 'string' && CONTENT_KEY.test(key);
/** Where the bucket holds a snapshot's file; `prefix` is the snapshot's, with its final slash. */
export const fileKey = (prefix: string, file: Pick<NativeBackupFile, 'path' | 'sha256' | 'shared'>): string =>
  file.shared === true ? contentKey(file.sha256) : prefix + file.path;

export interface NativeBackupManifest {
  version: 2;
  format: 'mailhero.native-backup.v2';
  encrypted: false;
  backup_id: string;
  created_at: string;
  cut_at: string;
  cut_seq: number;
  build_sha: string | null;
  source_manifest_sha256: string;
  credential_key_included: false;
  files: NativeBackupFile[];
}
export interface NativeBackupMarker {
  version: 2;
  backup_id: string;
  key: string;
  sha256: string;
  manifest_sha256: string;
  created_at: string;
  verified_at: string;
  size_bytes: number;
  object_count: number;
  proof: 'native_readback_verified';
}
