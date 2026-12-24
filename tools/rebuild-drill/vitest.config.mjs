import { serviceTests } from '../service-kit/testing/vitest-config.mjs';

// What an app writes between its daily backup and the end of the old account depends on the time of the day at which the
// drill begins, and is named as lost. So it begins at the same time whenever it runs, far from every daily job.
const BEGINS_AT = process.env.SERVICE_TEST_TIME || '18:00';

const config = serviceTests({ service: '', tests: ['tools/rebuild-drill/src/*.test.ts'] });
// One account after the other: the phases and the apps' checks are one story.
export default {
  ...config,
  test: { ...config.test, env: { SERVICE_TEST_TIME: BEGINS_AT }, sequence: { concurrent: false } },
};
