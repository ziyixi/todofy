// The page's JavaScript against the guard every UI shares (tools/bundle-size/bundle-size.mjs): the Vite build runs it
// after every build through tools/bazel/js.bzl, which reads these two names from a postbuild file called js-budget.mjs.
export { jsBudgetProblem, jsSize } from '../../../tools/bundle-size/bundle-size.mjs';
