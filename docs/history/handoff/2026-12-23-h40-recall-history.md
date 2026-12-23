# Preserve browsing context and backup progress

Branch: codex/h40-recall-history
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23

## Done

Recall refreshes the visible overview and diary after a local date change or five minutes since rendering.
It preserves scroll and leaves open windows, active fields and unfinished searches alone. Back follows the
chart selections in this tab, including the scroll position when returning from a page. The shared chart
detail still uses the kit's normal Back handling unless the caller supplies its own route close callback.

A successful partial upload clears an earlier transient failure. The archive confirmation sequence still
advances only after the state file is written. A pending connection accepts one click or Enter and unlocks
on failure. Search explains which visit it counts and which visits the time filter finds. A site-only rule
links to earlier pages for individual review. Recording defaults and deletion policy are unchanged.

## Merge order

Review the shared chart and Recall changes together through the ordinary public checks.

## Evidence

Synthetic tests first saw a stale next-day button, three connection attempts, a stale failure after files
started uploading again and a missing window after Back. The default chart already closed on Back. A
separate test showed that the kit would insert a second history entry on top of the app's own entry.

Local Bazel ran all 45 targets from the Recall, chart, CSS and Tasks parity checks without cached test results.
These include 183 web cases, 132 runtime cases, the CPU and scale checks, the fake Dropbox smoke test and
Chromium checks. The partial pass cleared its backoff while its confirmed sequence was still zero.
No online service or real browsing records were used.

## After release

Check the ordinary workflows and backup status. Physical phone acceptance remains paused.
