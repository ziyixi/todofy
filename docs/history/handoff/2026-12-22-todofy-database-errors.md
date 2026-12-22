# An error of the database costs no mail its attempts

Branch: claude/project-thread-dhdwco
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Why

Todofy's core gives up on a mail after three crashes. An error of D1 counted as one, so a database that failed three
times while a summary was stored cost the mail its summary, and each time the model was asked and paid again.

## Done

- The core keeps the model's answer in its own storage before it writes it to D1 (`todofy/worker/src/runtime/ending.ts`)
  and deletes it when D1 has it. Errors, silence and crashes in between ask the model nothing.
- An error at the start of a summary counts no more than a silence. The model settings are read before the start, so an
  error there leaves the mail as it was.
- There is an end: ten tries in about an hour, or three when D1 rejects the statement. Then the mail is
  `failed_summary` and shown, and the next one goes on. While D1 takes no write at all, nothing is given up.
- `fail(message, { after })` in the fault-test library does the work and then says it failed.
- Seven new fault tests failed on the old core: five errors while storing, a start that was stored and reported as
  failed, errors while reading the settings, a crash after the answer, an outage of two hours, a rejected summary and an
  error that never ends. Another one covers an operation that retries failed summaries.

## Checks after the merge

- `todofy-core` runs the merged commit, new mail is summed up, and no mail waits.
