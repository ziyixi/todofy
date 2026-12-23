# What a program's grant opens, checked again

Branch: claude/project-thread-sq969o
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

The methods of all fourteen apps were read again, a second session reviewed the entry and used its page. What they found:

- Eleven methods said too little of what they do or start:
  - they spend: `ReconcileMailEvent` (a summary asked for again), Books' `CreateBook`, `FinishUpload` and `ConvertBook` (a
    model reads a scan), Model Router's `AwaitTurn` (a paused turn goes on in a new batch);
  - they delete for good: Piano's `ChangeNotes`, Recall's `UpdateSettings`, Mailsort's
    `UpdateClassificationPrompt`, Model Router's `CloseConversation`;
  - it sends: Mail Hero's `ReparseMessage` (a mail received to be forwarded is delivered once it parses);
  - it stops work: Storage's `UpdateQuota`, which can end the writes of several apps.
- `RestoreBackup` is the owner's alone in every app (`EFFECT_PAGE_ONLY`). Watch refused it from a binding, the others did
  not.
- A method is named with its app in a grant, the record and the tools for agents
  (`books/common.backup.v1.BackupService.GetBackupStatus`). Six apps answer the backup service, and one app's grant had
  opened it in all of them. An `Idempotency-Key` stands for the app too. No program existed yet, so no stored grant changes.
- A change is made once for its number all day: its answer went with the oldest calls once 20,000 newer ones were there.
- A method that spends has 15 minutes for its answer and a call 3 MiB, as Model Router gives and takes.
- A malformed escape in an address is 400, and 401 without a key; it was 503. `UpdateProgram` needs its `update_mask`:
  without one a new name had started a stopped program again.
- Methods that no program could ever use are not offered: Model Router's private batches (`leave_out` of `programs_api`)
  and Mailsort's three for the finished label consolidation, which are gone from its API (`proto/retired.json`).
- The page says in Chinese what each method that is given on its own does (`alone` of `programs_api`; the build wants it),
  shows and takes back methods given piece by piece, and drops names that are gone. The key's window closes only by its
  button; a key whose answer was lost is replaced at once; 停用, 换钥匙 and 删除 wait while a change is not saved; a phone
  shows a call's result beside its time.
- A converted book's figure is found with the slash of its name written as `%2F`, as clients generated from the OpenAPI
  document write it.
- Mail Hero's CPU test: a warm `status()` has a bound of its own, 4 reference ms. One CI run read 3.25 without a change to
  its code.
- Watch's test of a hostile reading measures how the CPU time grows with the text. It allowed two seconds on the clock, and a
  runner busy with four tests needed 2.6.
- Tasks' CPU test gives every first run in an isolate 12 reference ms, as its first request had. Unchanged code read 10.37
  for the reorder of 100 tasks against 10, and 8.6 to 10.0 in twelve runs here, six of them with the older `worker-kit`.

## Verified on this machine

- The tests of the entry with its page in a browser, Books, Mailsort, the component library, the protos, the plugin and
  Personal MCP; `//proto:breaking` against `main`.
- The CPU test 20 times, 10 with and 10 without the change of the run that failed: 2.33 and 2.38 ms.

## After merging

[api-first-release.md](../../../handoff/api-first-release.md).
