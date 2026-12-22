# Readable toasts over windows, charts inside their room, and no sign-in page of one button

Branch: claude/project-thread-0ckcg7
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

The first part of using every app like its owner, on a computer and on a phone, with invented data. What broke in the
single apps follows app by app on the same branch.

## Done

- A toast can be read and pressed while a window is open: the region stands in the open dialog, in the top layer
  (`packages/ui-kit/src/above.ts`), for the React kit and for `ui-dom`.
- The column under the pointer lights up no more than the plot, and a long value in a detail row wraps instead of
  widening the page on a phone.
- `onShownAgain` of `packages/ui-dom` reads a page again when it is shown after some minutes or on a new day, for the
  apps that go on showing yesterday's numbers as today's. No app uses it yet; each does with its own change.
- The sign-in of the owner apps goes straight to GitHub, the only way in, instead of showing a page with that one button
  once a day per app. Who may come in, how long a session lasts, the service tokens, and Personal MCP's sign-in stay as
  they were. A private application has had the same setting for some time: its sign-in page sends the browser on by
  itself and keeps the address's fragment, its sign-out page does not, and a page's own read still gets the redirect
  that tells it to renew the login.

## Checks after the merge

- Infra auto apply changes the owner applications in place, and nothing else; the next reconcile is clean.
- Without a session, an app's sign-in page carries the address at GitHub (`data-auto-redirect-url`).
- Home's 后台任务 does not scroll sideways at 375 px.
