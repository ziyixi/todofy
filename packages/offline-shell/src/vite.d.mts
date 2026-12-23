import type { Build } from './shapes.ts';

/** Files of an npm package that the page reads at run time, not through an import. */
export interface PackageFiles {
  readonly package: string;
  /** They are at `/<to>-<the package's version>/`. */
  readonly to: string;
  /** The page has that path, with its last slash, as `import.meta.env.<env>`: a name that begins with VITE_. */
  readonly env: `VITE_${string}`;
  /** The directory there: the package's directory. */
  readonly directories: Readonly<Record<string, string>>;
  /** Files to leave out, each tested as `<the package's directory>/<file>`. */
  readonly leaveOut?: readonly RegExp[];
}

export interface OfflineShellOptions {
  /**
   * Built files, by their path, to keep the first time each is read and not when the version installs: big ones, whose
   * path changes when they change. The copies are always among them.
   */
  readonly later?: readonly RegExp[];
  readonly copies?: readonly PackageFiles[];
  /**
   * Beginnings of paths, each with its last slash, whose files the page puts into caches of its own (`caches.open`):
   * the worker answers them from there, else from the network. For files that never change under their path.
   */
  readonly pageKeeps?: readonly string[];
  /** Paths of the service besides /api, /upload, /files and /health: an address that starts a download, say. */
  readonly network?: readonly string[];
  /**
   * False: a new version takes over by itself once it is whole, and the next open or reload shows it; for a page that
   * has nothing to lose. Otherwise it waits until the page calls `apply()`.
   */
  readonly waits?: boolean;
  /** A plain script of the app, from its root: what its worker does besides, such as showing notifications. */
  readonly more?: string;
}

/** The plugin, for `plugins` in vite.config.ts. */
export function offlineShell(options?: OfflineShellOptions): { name: string };

/** What the page runs first (again.ts): its text, and its name under the page's path. */
export function againScript(): { readonly code: string; readonly fileName: string };

/** dist/sw.js for these files, with the app's own script after it. */
export function workerScript(build: Build | null, more?: string): string;

/** What the worker is told of a build: each file's name under dist with its digest, the page, and which are later. */
export function buildOf(
  built: ReadonlyMap<string, string>,
  page: string,
  isLater: (path: string) => boolean,
  paths?: Partial<Pick<Build, 'base' | 'waits' | 'pageKeeps' | 'network'>>,
): Build;

/** What the Vite configuration of every such React page says alike; `port` is the app's own `wrangler dev`. */
export function ownerPage(port: number): {
  resolve: { dedupe: string[] };
  build: { assetsInlineLimit: number };
  server: { proxy: Record<string, { target: string; changeOrigin: boolean; headers: { origin: string } }> };
};
