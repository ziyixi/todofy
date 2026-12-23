# Restore a trashed batch and keep charts usable

Branch: codex/h51-page-controls
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23
Area: storage, dashboard, ui-charts

## Done

- 移回 in Storage opens a confirmation on Home. The new page-only RestoreStorageBatch call uses the existing
  owner-only T2 operation, a passkey proof for that namespace and manifest, and one request receipt. The Alarm sends
  it. The owner can return to 回收站 to check progress or switch cleanup back on after a restore.
- A key shown only once stays visible through a refresh, Escape, a stray press and the browser's Back.
- Shared charts keep focus without scrolling after a repaint, return to the new mark after a window closes, and
  leave modified arrows to the browser. A timeline keeps the visible time on resize, and dragging a history edge
  out and back restores the hours. Flow diagrams fit the phone through the last column.
- Removed the unused option for starting a timeline at its lowest value. Negative data still fit the axis.
  Corrected the reference to lists-react.tsx. The ui-dom list and both Home clock fixes were already current.

## Merge order

- The app pages follow separately. The operation and both service bindings are already in the catalog.

## Evidence

- The old code failed nine chart and key cases. A 350 px flow took 540 px, a zoomed plot lost the selected mark on
  resize and a history showed one daily column in place of 24 hours. The old Home route answered 404, the old
  passkey purpose check refused the new action, and Storage offered no link or switch on the trash page.
- On macOS with test result caching off, 55 of 58 Bazel targets passed on the first run. After fixing the three lints,
  all 13 affected web and Worker checks passed, including 147 Home runtime tests, 964 Worker unit tests and 433 Home
  and 64 Storage web cases. Chromium checked both sites with synthetic data at 1440 and 390 px. The 92 shared chart
  cases, CSS, Tasks parity, proto lint, API lint and compatibility against the merged base passed too.
- Workerd and a synthetic authenticator verified refusal of a draft policy and wrong or reused proofs, and one
  queued Home run for the exact batch on repeated submission. No actual key or file was changed.

- A 390 px Mailsort overview leaves the flow only 313 px. Its shortened labels lost the last letter of two
  provider names and failed the spoken-name check. The narrow columns now keep the first word whole when it fits.
  Both provider cases passed at 288, 313 and 350 px. The 16 follow-up targets passed with test caching off, including
  Chromium at 1440 and 390 on Mailsort, the brief console and the component site, the charts, CSS and Tasks parity.

## After release

- Check both pages at phone width. An accepted run confirms queueing only. The batch status in Storage shows
  how the move ended and which files were held.
