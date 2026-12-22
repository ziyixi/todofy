/**
 * Home's setting `fix_splits`: what a code change may name in each private app's directory. Home reads no private tree,
 * so the parent splits each directory a guarded path of the private ops policy touches without covering it, as
 * repo-layout.ts splitTree splits a public one (tools/service-catalog/fix_splits.py), and the Settings workflow writes
 * the table beside the policy, from the same private commit. It is always whole: one Home cannot read, a path of
 * another form included, is refused and the last one stays in force. repo-layout.ts privateFixScope checks each path
 * against the policy again when it serves one.
 */
import { SettingRefused } from '@ziyixi/settings-kit';
import { isScopePath } from './items/schema.ts';

/** The table's bound, the generator's too: some twenty times today's need, in a D1 row and an object value of 2 MB. */
export const FIX_SPLITS_MAX_BYTES = 256 * 1024;
export const FIX_SPLITS_ERROR = 'FIX_SPLITS_INVALID';

/** By private app directory (`private/<dir>`), its files and directories that no guarded path touches, sorted. */
export type FixSplits = Readonly<Record<string, readonly string[]>>;

function need(valid: boolean): asserts valid {
  if (!valid) throw new Error(FIX_SPLITS_ERROR);
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** The table of a published text (`{"splits":{"private/<dir>":["<path in it>", ...]},"version":1}`). */
export function parseFixSplits(body: string): FixSplits {
  if (new TextEncoder().encode(body).byteLength > FIX_SPLITS_MAX_BYTES) throw new SettingRefused('limit_exceeded');
  const value: unknown = JSON.parse(body);
  need(record(value) && Object.keys(value).sort().join() === 'splits,version');
  const { splits, version } = value;
  need(version === 1 && record(splits));
  return Object.fromEntries(
    Object.entries(splits).map(([root, names]) => {
      need(root.startsWith('private/') && Array.isArray(names) && names.every((name) => typeof name === 'string'));
      const paths = names.map((name) => `${root}/${name}`);
      need(paths.every(isScopePath) && new Set(paths).size === paths.length);
      return [root, paths];
    }),
  );
}
