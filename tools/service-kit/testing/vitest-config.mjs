/** The Vitest configuration of every `service_test` (../defs.bzl): the test files, the service, and where imports lead. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * `SERVICE_TEST_TIME=23:58` (UTC) runs a Worker's tests as if they had started then, and this is how far their clocks
 * are ahead for it. Nothing else about a test changes, so one that fails at some times of the day only is found on
 * purpose and not by a build that happens to run then. A VPS program reads the machine's own clock.
 */
export function aheadMs(time, now) {
  if (!time) return 0;
  const [, hours, minutes] = /^([01]\d|2[0-3]):([0-5]\d)$/u.exec(time) ?? [];
  if (hours === undefined) throw new Error('SERVICE_TEST_TIME is a time of the day in UTC, as 23:58');
  const day = 24 * 60 * 60_000;
  return ((Number(hours) * 60 + Number(minutes)) * 60_000 - (now % day) + day) % day;
}

const isWorker = (launch) => JSON.parse(readFileSync(launch, 'utf8')).kind === 'worker';

export function serviceTests({ service, tests }) {
  const at = (path) => resolve(process.cwd(), path);
  const ahead = service !== '' && isWorker(at(service)) ? aheadMs(process.env.SERVICE_TEST_TIME, Date.now()) : 0;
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
      env: { SERVICE_TEST_LAUNCH: at(service), SERVICE_TEST_AHEAD_MS: String(ahead) },
      setupFiles: [at('tools/service-kit/testing/src/time-of-day.ts')],
      // Real time, not a bound on the service: a full CI run keeps every core busy, and a wait may take 20 s of it.
      testTimeout: 60_000,
      // Each test has its own service, ports and data, so the tests of a file run side by side.
      sequence: { concurrent: true },
      maxConcurrency: 4,
    },
  };
}
