// The UI's JavaScript budget (finish-dist.mjs runs it on every build, so `npm run build` in CI fails over it), measured
// by the shared tools/bundle-size. The page loads every chunk of dist/assets on its first visit, so their gzip total is
// what the owner's phone downloads. A ratchet at about 1.2 times the first measured total (../docs/design.md §8.8):
// 51.2 KiB on 2026-10-10 (no framework; the protobuf-es runtime, the embedded recall.ui.v1 descriptors, the shared
// HTTP client, the shared segmenter's rule and the four views), budget 62. Raise it only in the commit that needs it,
// saying why there.
import { assetsJsSize, uiProblem } from '../../../tools/bundle-size/bundle-size.mjs';

// October 12: the requested one-shot diagnostic view and its closed proto fields measure 62.2 KiB in CI.
// A 64 KiB budget covers that addition; Worker runtime and cost budgets are unchanged.
// December 7: the shared app switcher (@ziyixi/ui-shell: its menu, keyboard handling and app icons) adds about 3 KiB,
// 63.8 KiB measured; 68 KiB keeps the usual headroom.
export const JS_BUDGET_GZIP_BYTES = 68 * 1024;

/** Raw and gzip bytes of every .js file directly in `assetsDir`. */
export const jsSize = assetsJsSize;

/** null when the total fits the budget, else the problem. */
export function jsBudgetProblem(size) {
  const problem = uiProblem(size, JS_BUDGET_GZIP_BYTES);
  return problem === null ? null : `the UI's JavaScript is ${problem}`;
}
