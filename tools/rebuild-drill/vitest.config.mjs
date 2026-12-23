import { serviceTests } from '../service-kit/testing/vitest-config.mjs';

const config = serviceTests({ service: '', tests: ['tools/rebuild-drill/src/*.test.ts'] });
// One account after the other: the phases and the apps' checks are one story.
export default { ...config, test: { ...config.test, sequence: { concurrent: false } } };
