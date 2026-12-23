# Readable toasts over windows, charts inside their room, and what broke in Mailsort and Links

Branch: claude/project-thread-0ckcg7
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

The first part of using every app like its owner, on a computer and on a phone, with invented data. What broke in the
other apps follows app by app on the same branch.

## Done

- A toast can be read and pressed while a window is open: the region stands in the open dialog, in the top layer
  (`packages/ui-kit/src/above.ts`), for the React kit and for `ui-dom`.
- The column under the pointer lights up no more than the plot, and a long value in a detail row wraps instead of
  widening the page on a phone.
- `onShownAgain` of `packages/ui-dom` reads a page again when it is shown after some minutes or on a new day, for the
  apps that go on showing yesterday's numbers as today's. Mailsort's 总览 uses it; the others follow with their own change.
- 摘要健康 is a page (`/status`) from every mail app and after a reload; at `/health` the front door answered JSON.
- Mailsort: old mail that waits in a batch no longer counts as arrived today; a lost login and a switched off sorting say
  what is wrong and what to do; typed rules survive a change of tab; one day can be undone; a sender's number is the same
  in the row and in its window.
- Links: a short link opens before the list has loaded; a filled form is not thrown away without a way back; an edit
  conflict keeps what was typed; the reason why a link did not open stands first; an import says what came in and what did
  not.

## Left

- The wish list agreed for these two: a question with the number of mails before 整理当前未读 and a way to stop it, and
  the last column of the flow chart on a phone.
- The owner's sign-in could go straight to GitHub without Access's page of one button (`auto_redirect_to_identity` in
  `infra/access.tf`). It is not part of this change: first try on one app that signing out does not lead straight back in.

## Checks after the merge

- Home's 后台任务 does not scroll sideways at 375 px.
- Mailsort's 总览 at 375 px shows 今天到信 without the old mail of a running batch.
