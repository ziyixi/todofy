# Mailsort: rescue real mail from Gmail Spam

Branch: claude/project-thread-4ajsj3
Status: merged
Archived: 2026-12-07

## Done

- Owner decision 2026-12-07 ("自动救回误判"): while writes are live, each normal batch also lists the last two days of
  Spam without P1-P4 (at most 25, one page; guard op `spam_list`). Those mails join the ordinary queue and model call
  with `"gmail_spam": true` and a fixed extra instruction after the owner's prompt.
- P1-P3: the classify removes SPAM (P1 also adds INBOX, P2/P3 stay archived); the ledger's base labels keep SPAM so the
  undo puts the mail back. P4 (and real junk): no write, decision `suggested` with reason `spam_kept`.
- The guard accepts SPAM only in those two shapes for a row recorded in Spam; the independent table, the client
  check and the fuzz cover them. History never queues Spam; a decided mail is never listed again.
- Rescued mail does not reach Mail Hero or Tasks' Mail entry (Gmail never forwarded it).

## Evidence

- Local: `tsc`, eslint, unit tests (222, incl. guard and fuzz) and the workerd suite (138, incl. the new rescue,
  keep, no-relist, undo and shadow-mode cases) with synthetic Gmail and model fakes. Branch CI is the acceptance gate.

## After release

- On Mailsort's next live batches, Gmail calls include one `spam_list` per batch; rescued mail shows up under P1-P3.
