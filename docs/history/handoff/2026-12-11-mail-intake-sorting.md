# Mail intake, summaries and sorting

Branch: claude/project-thread-ni06l6
Status: merged
Archived: 2026-12-11

## Done

- Mail Hero sorts each incoming mail into `trusted` (the owner's own forwarding, checked against the receiving
  server's top authentication header) or `untrusted` before it reserves space (`sender-class.ts`), and counts both in
  status. `INGEST_SENDER_POLICY` is `observe`; `enforce` gives untrusted mail its own daily, per-sender and capacity
  shares (`intake.ts`). The coordinator records refused reservations by reason and the newest saved upload; status
  reports `ingest_rejecting` and, while forwarding, `inbound_silent` after 36 quiet hours. Home names both on the
  intake stage.
- Todofy reads at most 48 KiB of a body for its summary and says so in the summary when it cut; automatic summaries
  use at most 80% of the day's token budget; a mail held by the day's budget goes behind fresh mail in the due order.
  Its rendered summaries show links as `[链接: host]`.
- Tasks shows a mail summary as inert Markdown: links and addresses cannot render as links, the footer stays.
- Mailsort never archives an authenticated account-security sender's mail (`dmarc.ts` `SECURITY_SENDERS`), rescues
  Spam only for an authenticated sender, caps model decisions at 500 per UTC day in every mode, masks standalone
  letter-and-digit codes, and reports `prompt_changed` (info) for seven days after a prompt save. The default prompt
  gains one line on account-security mail. The Gmail scope comments now say what the scope allows and where the setup
  notes are.

## Next

- After the observe period, decide from the counters whether Mail Hero's sender policy moves to `enforce`, in its own
  change.
- A rolling retention for Mailsort's second copy would follow Mail Hero's pattern if the owner chooses it.
