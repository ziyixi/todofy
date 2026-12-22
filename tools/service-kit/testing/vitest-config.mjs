/** The Vitest configuration of every `service_test` (../defs.bzl): the test files, the service, and where imports lead. */
import { resolve } from 'node:path';

export function serviceTests({ service, tests }) {
  const at = (path) => resolve(process.cwd(), path);
  return {
    root: process.cwd(),
    resolve: {
      preserveSymlinks: true,
      alias: [
        { find: '@ziyixi/service-test', replacement: at('tools/service-kit/testing/src/index.ts') },
        { find: /^@ziyixi\/proto\/(.*)$/, replacement: `${at('proto/ts')}/$1.ts` },
        { find: /^(miniflare|vitest)$/, replacement: `${at('tools/bazel/js-deps/node_modules')}/$1` },
      ],
    },
    test: {
      include: tests,
      env: { SERVICE_TEST_LAUNCH: at(service) },
      testTimeout: 30_000,
      // Each test has its own service, ports and data, so the tests of a file run side by side.
      sequence: { concurrent: true },
      maxConcurrency: 4,
    },
  };
}
