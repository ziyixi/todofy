# What broke in daily use of the windows, the common controls, Home, Storage and the server page

Branch: claude/project-thread-0ckcg7
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

The second part of using every app like its owner, on a computer and on a phone, with invented data. The first part is
[toasts, sorting and short links](2026-12-22-toasts-sorting-and-short-links.md).

## Done

- The browser's Back, and the phone's back gesture, close an open window and stay on the page
  (`closeOnBack` in `packages/ui-kit/src/back.ts`, for the React kit, `ui-dom` and the detail windows of `ui-charts`).
- Common controls: Tab goes on from the button that opened a list or a calendar; a time is typed straight over the old
  one; small controls take a finger's press; a row of choices wider than a phone goes on in a second line; the reads that
  an app does not keep are not asked again for every kept answer that is replaced.
- Charts: a tap opens the place under the finger, and narrow charts name their lines and rows.
- Home: its pages say only what was read. An allowance nobody has read is not called enough, a day nobody could read is
  not called fine, a page that failed says so with a way to try again, and the overview says when the checks stopped.
  The number of things that wait stands beside their page in the bar. The newest finished item comes first.
- Storage: the clean-up switch of an app can be changed again; a new key is not lost to a second press; the way back from
  Dropbox always ends in the console; a window drawn anew stays where it was with what was typed.
- The server page: an old or half-read report is never called healthy, and a failed day of a job opens its runs.

## Left

- Agreed, not built: a 移回 button in Storage's trash; Storage's window of a new key that only its own button closes; the
  first line of Home that names the apps with a problem.
- `packages/ui-charts`: a zoomed timeline that goes blank when its width changes, the focus behind a repainted chart, and
  Alt+Left on a focused mark.

## Checks after the merge

- On a phone, Back closes a window in Home, Storage and the server page and stays on the page.
- Storage: the clean-up switch of one app answers a press (owner's own setting; look only).
