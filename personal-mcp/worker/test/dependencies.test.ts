/** The store's limits (src/dependencies.ts) are the ones app.toml declares for the same bindings. */
import { readFileSync } from 'node:fs';
import { URL as NodeURL } from 'node:url';
import { parse } from 'smol-toml';
import { expect, it } from 'vitest';
import { WAIT_MS } from '../src/dependencies.ts';

it('waits for each declared dependency as long as app.toml says', () => {
  const manifest = parse(readFileSync(new NodeURL('../../app.toml', import.meta.url), 'utf8')) as unknown as {
    dependencies: { name: string; attempt_ms: number }[];
  };
  const declared = manifest.dependencies.map(({ name, attempt_ms }) => [name, attempt_ms] as const);
  // The backup bucket is the Worker's own; the second copy's limit is @ziyixi/backup-copy's.
  const { BACKUPS: _bucket, ...services } = WAIT_MS;
  expect(services).toEqual(Object.fromEntries(declared.filter(([name]) => name !== 'BACKUP_COPIES')));
});
