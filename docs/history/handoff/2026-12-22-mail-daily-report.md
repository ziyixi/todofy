# The daily report's page, and the reads between the mail apps

Branch: claude/project-thread-ny1htl
Status: merged
Archived: 2026-12-22

The first of three changes that redraw the pages of the 邮件 suite after the redesign the owner approved on 2026-12-22
(Tasks is left out). Mail Hero, Todofy and Mailsort stay three apps; what one page shows of another app is
read Worker to Worker and never stored.

## Done

- Three read-only answers for the other two apps, with no public route: Mail Hero's `MailIntake`
  ([proto](../../../proto/mailhero/intake/v1/intake.proto)), Mailsort's `MailTiers`
  ([proto](../../../proto/mailsort/tiers/v1/tiers.proto)), and `BatchGetMailItems` and `CountMailItems` of Todofy's Mail
  entry ([Mail API](../../../todofy/docs/mail-api.md)).
- 日报 (`/digest`): 30 days of summaries, their delay and tokens beside today's report, and a window for one day.
- The owner UI says when summaries wait for the next UTC day's budget (they stop at 80% of it, so a banner that waited
  for all of it never came), and the health page names the daily backup.

## Release order

A binding needs its entrypoint in production first. This change and Mail Hero's pages may ship together, because Deploy
releases Todofy and Mailsort before Mail Hero. The suite's overview ships after both are live: Mailsort then binds Mail
Hero, which already binds Mailsort, and Deploy does not order a circle.
