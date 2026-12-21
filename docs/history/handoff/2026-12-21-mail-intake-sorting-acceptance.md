# Mail intake and sorting acceptance after deploy

Branch: none
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21
Area: mail-hero, mailsort
Check: owner: verify Mail Hero trusted/untrusted ingest counters after deploy

## Remaining

1. After the Mail Hero deploy, its status carries `ingest_today_trusted`, `ingest_today_untrusted`,
   `ingest_today_unverified`, `ingest_rejected_today` and `last_mail_age_seconds` (Home folds them under 原始计数),
   and the owner's forwarded mail counts as trusted. Forwarded mail counted as untrusted means the forwarding
   source's envelope address is not `ACCESS_OWNER` or one of `ACCESS_OWNER_ALIASES`.
2. A day without forwarded mail for 36 hours raises `inbound_silent` on Home's intake stage, and the next saved mail
   clears it; the canary alone does not clear it.
3. After the Todofy deploy, a summary of a body over 48 KiB carries the cut notice, and links read `[链接: host]`.
4. After the Tasks deploy, a mail task's description shows no clickable links and keeps its footer.
5. After the Mailsort deploy, a sign-in alert from a listed sender stays in the Inbox with its label; a prompt save
   shows `prompt_changed` on Mailsort's entry for seven days. A saved owner prompt keeps its own text: the new
   default line reaches it only if the owner copies it in.

Archive this file once 1 to 5 are observed.

## Disposition

The outstanding checks moved to `handoff/mail-mcp-brief-checks.md`. Consolidation does not establish live acceptance.
