/** The Vitest configuration of every `service_test` (../defs.bzl): the test files, the service, and where imports lead. */
import { resolve } from 'node:path';

export function serviceTests({ service, tests }) {
  const at = (path) => resolve(process.cwd(), path);
  return {
    root: process.cwd(),
    resolve: {
      preserveSymlinks: true,
      alias: [
        // A plugin's fakes and fault tests: @ziyixi/service-test/ai is tools/ai/testing/index.ts.
        { find: /^@ziyixi\/service-test\/([a-z-]+)$/, replacement: `${at('tools')}/$1/testing/index.ts` },
        { find: /^@ziyixi\/service-test$/, replacement: at('tools/service-kit/testing/src/index.ts') },
        { find: /^@ziyixi\/proto\/(.*)$/, replacement: `${at('proto/ts')}/$1.ts` },
        // The workspace packages a plugin's fakes import, from their sources, as every package.json exports them.
        { find: /^@ziyixi\/([a-z-]+)\/([a-z-]+)$/, replacement: `${at('packages')}/$1/src/$2.ts` },
        { find: /^@ziyixi\/([a-z-]+)$/, replacement: `${at('packages')}/$1/src/index.ts` },
        { find: /^(miniflare|vitest)$/, replacement: `${at('tools/bazel/js-deps/node_modules')}/$1` },
      ],
    },
    test: {
      include: tests,
      env: { SERVICE_TEST_LAUNCH: at(service) },
      // Real time, not a bound on the service: a full CI run keeps every core busy, and a wait may take 20 s of it.
      testTimeout: 60_000,
      // Each test has its own service, ports and data, so the tests of a file run side by side.
      sequence: { concurrent: true },
      maxConcurrency: 4,
    },
  };
}
