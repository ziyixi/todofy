/** Type checks the files of a `service_test` (../defs.bzl) with everything they import, as the test itself sees them. */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const at = (path) => resolve(process.cwd(), path);
const modules = at('tools/bazel/js-deps/node_modules');
const folders = (path) => (existsSync(at(path)) ? readdirSync(at(path)) : []);
const packages = folders('packages').flatMap((name) => [
  [`@ziyixi/${name}`, [at(`packages/${name}/src/index.ts`)]],
  [`@ziyixi/${name}/*`, [at(`packages/${name}/src/*.ts`)]],
]);

const config = join(process.env.TEST_TMPDIR, 'tsconfig.json');
writeFileSync(
  config,
  JSON.stringify({
    extends: at('tools/config/tsconfig.worker.json'),
    compilerOptions: {
      // Node, with the web types it shares with a browser and `await using`.
      lib: ['ES2024', 'DOM', 'DOM.Iterable', 'ESNext.Disposable'],
      types: ['node'],
      typeRoots: [join(modules, '@types')],
      paths: {
        ...Object.fromEntries(packages),
        '@ziyixi/service-test': [at('tools/service-kit/testing/src/index.ts')],
        '@ziyixi/service-test/*': [at('tools/*/testing/index.ts')],
        '@ziyixi/proto/*': [at('proto/ts/*.ts')],
        miniflare: [join(modules, 'miniflare')],
        vitest: [join(modules, 'vitest')],
      },
    },
    files: process.argv.slice(2).map(at),
  }),
);
const { status } = spawnSync(process.execPath, [at('node_modules/@typescript/native/bin/tsc'), '-p', config], {
  stdio: 'inherit',
});
process.exitCode = status ?? 1;
