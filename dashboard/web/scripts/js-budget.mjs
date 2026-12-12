// The UI's JavaScript budget (check-dist.mjs runs it on every build, so `npm run build` in CI fails over it), measured
// by the shared tools/bundle-size. The page loads every chunk of dist/assets on its first visit, so their gzip total is
// what the owner's phone downloads. A ratchet set on 2026-10-02 at about 1.2 times the measured total when the UI moved
// onto dashboard.ui.v1's typed client (157.9 KiB gzip, 112.7 before: React, TanStack Query, lucide's icons, and now the
// protobuf-es runtime, the wire codec, the HTTP client and the embedded descriptors of dashboard.ui.v1, ops.v1 and
// google/api); raise it only in the commit that needs it, saying why there. Raised to 200 KiB on 2026-11-29 for 用量's
// usage history (components/UsagePanel.tsx and the descriptors of its messages and methods): 190.9 -> 197.2 KiB.
// Raised to 205 KiB on 2026-11-29 for the app pages' review fixes (Home's own level and conditions, the entry's own
// reason on every page, run codes in words, the shared item card, the owner's controls without the record): 200.5 KiB
// as Bazel's node measures it, over the 200 it had. Raised to 210 KiB on 2026-11-30 for the backup verifications on 备份
// and an app's page (Tasks', Personal MCP's and Home's own: the fact, its warning and every code a verification's run
// or warning carries in words): 205.7 KiB as Bazel's node measures it, over the 205 it had. Raised to 212 KiB on
// 2026-12-10 for the second copy's retention hold (its label, metrics and guidance): 210.2 KiB as Bazel's node measures
// it, over the 210 it had. Raised to 214 KiB on 2026-12-11 for the code backup (the labels and guidance of
// code_backup_stale, code_drill_stale and actions_code_backup_failed, and the metric has_drill): 212.1 KiB in CI, over
// the 212 it had. Raised to 216 KiB on 2026-12-11 for the passkey on Home's relaxations (the proofs of a quota plan,
// a guard clear, an undo, a close or shelve and another passkey's registration, the passkeys' activity line on 首页 and
// their descriptors, about 0.9 KiB) and the day's other new signal labels. The lint ceilings' refactors (long components
// split into named ones, state that follows the route set while rendering instead of in effects, the modal backdrop's
// role) add under 0.1 KiB and fit under the same 216.
import { assetsJsSize, uiProblem } from '../../../tools/bundle-size/bundle-size.mjs';

export const JS_BUDGET_GZIP_BYTES = 216 * 1024;

/** Raw and gzip bytes of every .js file directly in `assetsDir`. */
export const jsSize = assetsJsSize;

/** null when the total fits the budget, else the problem. */
export function jsBudgetProblem(size) {
  const problem = uiProblem(size, JS_BUDGET_GZIP_BYTES);
  return problem === null ? null : `the UI's JavaScript is ${problem}`;
}
