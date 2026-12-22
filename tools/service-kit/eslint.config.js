// The kit's own scripts and test library, and every fault test: service_test (defs.bzl) lints its files with this config.
import { scripts } from '../config/eslint.mjs';

export default scripts(import.meta.dirname);
