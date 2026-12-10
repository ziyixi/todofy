# Shared plain-DOM helpers and dist check for the framework-free web UIs

Branch: claude/project-thread-b2kqyz
Status: in-progress
Updated: 2026-12-10

## Done

- `packages/ui-dom` (`@ziyixi/ui-dom`): `el`, `fill`, `button`, `toast` (with its optional 撤销 action), `TOAST_MS`,
  `typing`, and the components Mailsort and Recall drew the same way: `card`, `kpi`, `meter` (it announces `now`,
  the value by default), `segmented` (no choice pressed when `current` is null) and `emptyState`. Own tests and type
  check (`//packages/ui-dom:check`).
- Mailsort, Recall and Watch import it; their three `dom.ts` copies are gone. Mailsort's and Recall's `components.ts`
  re-export the shared components and keep only their own (Mailsort's chip and label picker; Recall's meter announcing
  a rounded value, disclosure, ⋯ menu, keys hint, skeleton, error line, site badge and site picker).
- `tools/bundle-size/finish-dist.mjs` (`checkDist`, `finishDist`): the dist check Links, Mailsort, Recall and Watch had
  copied (layout, same-origin rules, the JavaScript budget), with `base: '_/'` for Links' launcher. Each app's
  `web/scripts/finish-dist.mjs` is now a call with its budget. It is its own target (`//tools/bundle-size:finish_dist`),
  apart from `:library`, which Worker release graphs read. A missing assets directory is a problem, not a crash, and
  files are checked in sorted order.

## Evidence

- `bazel test //packages/ui-dom:check //tools/bundle-size:check //mailsort/web/... //recall/web/... //links/web/...
  //watch/web/...`: all pass (35 web tests: lint, type checks, unit tests, bundles with their budgets).
- Bundles, gzip bytes after the owner-client change → after this one: Mailsort 66,998 → 67,001, Recall 64,551 →
  64,610 (the toast's action code), Links 42,320 and Watch 56,050 unchanged.
- Copy baseline: source lines in copies 3,870 → 3,597; tests unchanged (3,034).
- Release: Links, Mailsort, Recall and Watch (their UI assets or build checks change); no other Worker.

## Next

- C6 of the shared-components review: the Python job kit and Access helper.
