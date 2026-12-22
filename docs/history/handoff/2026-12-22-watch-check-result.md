# Watch shows what 立即检查 found without a reload

Branch: claude/project-thread-qgqu6v
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

Found while looking at the live pages: after 立即检查 the page loaded the watch once, before its check had run, so the
result showed only after a reload.

## Done

- `watch/web/src/check-now.ts` holds the button for the list and for a watch's page. It asks for the check, then reads that
  watch every 3 seconds until its last check is a new one, and draws the page again. Meanwhile the button says 正在检查…, or
  已安排检查 while the page's 15 minutes since its last fetch run.
- It goes on through the second read that confirms a change, stops after two minutes without a result and when the page is
  left, and does not wait for a check more than 20 minutes away (a site that asked to slow down).
- A new watch's page shows its first check the same way.
- Only the page changed; the Worker, its limits and the number of fetches are the same.

## Evidence

- `bazel test //watch/web:check`: the steps above with a synthetic server and a clock the test moves.

## After release

- Look once at the live page: a temporary watch of a public page, 立即检查, the result without a reload, then delete it.
