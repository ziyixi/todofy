# Mailsort's retired flow counters

Branch: claude/project-thread-ny1htl
Status: merged
Archived: 2026-12-22

The code behind the flow diagram of Mailsort's former overview. [The mail suite's
overview](2026-12-22-mail-suite-overview.md) counts the decisions themselves with `SummarizeMail`, so no page had read
the counters since.

## Done

- `GetMailFlow`, its request and `flow.proto` are gone and listed in `proto/retired.json`.
- Mailsort no longer writes the counters: `flow.ts` and the calls in the pipeline, the Gmail writes and the verdicts are
  deleted. What a mail is decided, written or corrected to is unchanged; only the counting beside it went.
- The `flow` table stays in the schema and in the backup, so older backups restore as before. No row is deleted by this
  change; the daily cleanup removes them 400 days after their day, as it always did.

## Checks

`//mailsort/...`, `//proto:check` and the retirement check against `main` pass.

## After the release

Nothing for the owner. The overview reads nothing that changed.
