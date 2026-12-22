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
}

/** The plugin, for `plugins` in vite.config.ts. */
export function offlineShell(options?: OfflineShellOptions): { name: string };

/** dist/sw.js for these files. */
export function workerScript(build: Build | null): string;

/** What the worker is told of a build: each file's name under dist with its digest, the page, and which are later. */
export function buildOf(built: ReadonlyMap<string, string>, page: string, isLater: (path: string) => boolean): Build;
