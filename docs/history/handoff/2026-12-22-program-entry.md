# Whatever a page can do, a program can do

Branch: claude/project-thread-sq969o
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- `common.effect.v1.effect`: what a method does, beside it in the proto; Watch, Links and the backup's service say it.
- The plugin `programs` (`tools/programs`): an app opens the methods its page calls with one build file and three lines in
  `app.toml`. The build refuses a page that calls anything a program cannot.
- The app `api` (程序入口): a page where the owner gives a program a key and what it may do, and the addresses programs
  call. Rate limits, repeatable changes, a record of calls without content, backup, second copy, drill, status for Home.
- Watch, Links, Storage and Fleet are open to it. No key exists yet. Storage's credentials, its connection to Dropbox and
  its cleanup switch stay on its page.
- Model usage, money, browsing and mail sorting are open to it too, each marked as private content. Home has the entrypoint
  (`HomeUiApi`) and says what each of its methods does; approvals, passkeys and whatever opens more stay on its page.
- `POST /mcp` of the same address and key: the methods as four tools for coding agents (find, describe, read, change). A
  key that may only read does not see the fourth.

## Verified on this machine

- Unit, runtime and fault tests of `api` and the applications named above, the page at two widths, the plugin's
  compiler.

## Not here yet

- Uploads and downloads that are no methods, so Books, Piano and Mail Hero cannot join yet.
- Home's own binding: it waits for `api` to be released, so `api` can only bind an entrypoint that Home already has. The
  next pull request gives Home the plugin.
- Tasks and the mail summaries. Model Router keeps what its callers sent, mail included: a coding agent's key gets its
  counters by the method, never the whole application.

## After merging

[api-first-release.md](../../../handoff/api-first-release.md).
