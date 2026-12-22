/** Bindings of the Worker "books" (../../wrangler.toml), besides the variables every owner app has. */
import type { ModelBinding } from '@ziyixi/ai-kit';
import type { BackupObjects } from '@ziyixi/backup-copy';
import type { ShellAppsSource } from '@ziyixi/ui-shell/inject';
import type { OwnerServiceEnv } from '@ziyixi/worker-kit/owner-service';
import type { BooksState } from './state.ts';

export interface Env extends OwnerServiceEnv {
  /** The single SQLite-backed object "books-v1": the shelf, the places, the marks and what was read. */
  readonly BOOKS: DurableObjectNamespace<BooksState>;
  /** The page's static files (web/dist). */
  readonly ASSETS: Fetcher;
  /** Home's ShellApps entrypoint: the private apps' rows of the app switcher, for the page this Worker serves. */
  readonly SHELL?: ShellAppsSource;
  /**
   * The private bucket books-files: the converted books, `<book>/<revision>/<path>`, and what was read off scanned pages,
   * `<book>/read/…` (pages.ts); a conversion makes both again.
   */
  readonly FILES: R2Bucket;
  /** The private bucket books-backups: the owner's own files (files.ts) and the daily backup (backup.ts). */
  readonly BACKUPS: R2Bucket;
  /** Storage's BackupObjects, props {app: books, namespace: books-copies}: the second copy of both (backup.ts). */
  readonly BACKUP_COPIES?: BackupObjects;
  /** The Model Router's Inference, props {app: books}: it reads the pages of scanned books (pages.ts). */
  readonly MODEL_ROUTER?: ModelBinding;
  /** The SHA-256 (hex) of the converter's bearer token (deploy/deploy-vars.mjs); every call is refused without it. */
  readonly CONVERT_TOKEN_SHA256?: string;
  /** The digest of the token being replaced, accepted beside it while its source key changes. */
  readonly CONVERT_TOKEN_SHA256_PREVIOUS?: string;
}

export const booksState = (env: Env): DurableObjectStub<BooksState> => env.BOOKS.get(env.BOOKS.idFromName('books-v1'));
